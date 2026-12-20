import type { Plugin } from "@opencode/plugin"
import { assertSafeName, isEnoent, withLock } from "./storage"
import {
  DEFAULT_LEADER_AGENT,
  DEFAULT_MAX_REWORKS,
  createDefaultTeamConfig,
  parseModel,
  readAgent,
  readTeamSessions,
  resolveTeamRoles,
  teamConfigExists,
  teamConfigRead,
  toPermissionRules,
  writeTeamSessions,
} from "./teamConfig"
import {
  assertGroupLeader,
  assertLeader,
  assertNotDisallowedRole,
  assertTeamParticipant,
  replaceTeamSessionIdentities,
} from "./sessionRegistry"
import {
  archiveRunState,
  buildDagGraph,
  createRunState,
  getBlockedNodes,
  getReadyNodes,
  loadRunState,
  markNodeRunning,
  resetNodeAndDownstream,
  saveRunState,
  transitionNode,
} from "./dagSchedule"
import { claimUnreadMail, sendMail } from "./teamMailbox"
import { publishGroupEntry, queryGroupEntries, updateGroupEntryStatus } from "./groupBoard"
import { dispatchMember } from "./teamMember"
import type {
  AgentInfo,
  GroupEntryStatus,
  GroupEntryType,
  SessionIdentity,
  TeamConfig,
  TeamMemberConfig,
  TeamMemberResult,
} from "./teamDefine"

const DEFAULT_LEADER_TIMEOUT_MS = 60 * 60 * 1000
const SUMMARY_MAX_CHARS = 1500
const runningTeams = new Set<string>()

const DEFAULT_LEADER_PROMPT = `You are the Team Leader and sole orchestrator of this team.
1. Call \`team_dag_status\` to see ready/blocked nodes, then dispatch ready workers in parallel via \`team_dispatch\`.
2. Write concise handoff briefs (changed paths, artifact paths, focus points — no huge raw logs).
3. On failure or rejection: check \`group_query\` (if in a Group) for known issues, call \`team_rework\` for local fixes (within maxReworks), or \`group_publish\` with a \`matchKey\` for new cross-team issues/changes/blockers.
4. Check \`mailbox_read\` between waves for teammate updates or escalations.
5. Finish only when all required DAG nodes are completed or an unrecoverable blocker is documented.`

const jsonReply = (data: unknown) => ({ content: JSON.stringify(data, null, 2) })

async function runWithConcurrency<T, R>(items: readonly T[], limit: number | undefined, fn: (item: T) => Promise<R>): Promise<R[]> {
  const n = limit && limit > 0 ? Math.min(limit, items.length) : items.length
  const out = new Array<R>(items.length)
  let next = 0
  await Promise.all(
    Array.from({ length: n }, async () => {
      while (next < items.length) {
        const i = next++
        out[i] = await fn(items[i])
      }
    }),
  )
  return out
}

async function isSessionAlive(session: Plugin.Context["session"], id?: string): Promise<boolean> {
  if (!id) return false
  return session.get({ sessionID: id }).then(() => true, () => false)
}

/** Fall back to the built-in leader prompt only on ENOENT for implicit or default "team-leader" agents. */
async function loadLeaderAgent(root: string, ref: string, isImplicitDefault: boolean): Promise<AgentInfo> {
  try {
    const info = await readAgent(root, ref)
    return { ...info, prompt: info.prompt.trim() || DEFAULT_LEADER_PROMPT }
  } catch (err) {
    if ((isImplicitDefault || ref === DEFAULT_LEADER_AGENT) && isEnoent(err)) {
      return { prompt: DEFAULT_LEADER_PROMPT }
    }
    throw err
  }
}

async function ensureOneSession(
  ctx: Plugin.Context,
  config: TeamConfig,
  member: TeamMemberConfig,
  storedId: string | undefined,
  parentID: string,
  loader: (root: string, ref: string) => Promise<AgentInfo>,
): Promise<string> {
  if (await isSessionAlive(ctx.session, storedId)) return storedId!
  const agent = await loader(ctx.location.directory, member.agent)
  const model = parseModel(agent.model)
  const created = await ctx.session.create({
    parentID,
    title: `team:${config.name}:${member.id}`,
    model: model ? { providerID: model.providerID, id: model.modelID } : undefined,
    permissions: toPermissionRules({ ...agent.permission, ...member.permission }),
  })
  return created.id
}

/** Incrementally ensure live sessions for the leader and all workers, then refresh the session registry. */
async function ensureTeamSessions(
  ctx: Plugin.Context,
  config: TeamConfig,
  parentSessionID: string,
): Promise<Record<string, string>> {
  const root = ctx.location.directory
  const { leader, workers, isImplicitDefault } = resolveTeamRoles(config)
  const stored = await readTeamSessions(root, config.name)
  const sessions: Record<string, string> = {}
  const leaderLoader = (r: string, ref: string) => loadLeaderAgent(r, ref, isImplicitDefault)

  sessions[leader.id] = await ensureOneSession(ctx, config, leader, stored[leader.id], parentSessionID, leaderLoader)
  const identities: SessionIdentity[] = [
    { sessionId: sessions[leader.id], teamName: config.name, role: "leader", memberId: leader.id, group: config.group },
  ]

  for (const w of workers) {
    sessions[w.id] = await ensureOneSession(ctx, config, w, stored[w.id], sessions[leader.id], readAgent)
    identities.push({ sessionId: sessions[w.id], teamName: config.name, role: "member", memberId: w.id, group: config.group })
  }

  await writeTeamSessions(root, config.name, sessions)
  await replaceTeamSessionIdentities(root, config.name, identities)
  return sessions
}

async function loadLeaderContext(root: string, sessionID: string) {
  const auth = await assertLeader(root, sessionID)
  const config = await teamConfigRead(root, auth.teamName)
  const { leader, workers } = resolveTeamRoles(config)
  const graph = buildDagGraph(config)
  const state = await loadRunState(root, auth.teamName)
  if (!state) throw new Error(`No active run state found for team "${auth.teamName}".`)
  return { config, leader, workers, graph, state }
}

export async function registerTeamTools(ctx: Plugin.Context): Promise<void> {
  const root = ctx.location.directory

  await ctx.tool.transform((editor) => {
    // --- 1. Team lifecycle entry points: team_create / team_run ---
    editor.add({
      name: "team_create",
      description: "Create a new team config (if absent) and initialize sessions for its leader and members.",
      input: {
        type: "object",
        properties: { team: { type: "string", description: "Team name under .opencode/teams/" } },
        required: ["team"],
        additionalProperties: false,
      },
      async execute(input, context) {
        await assertNotDisallowedRole(root, context.sessionID, ["member"])
        const team = assertSafeName((input as { team: string }).team, "team name")
        const exists = await teamConfigExists(root, team)
        if (exists) {
          const recorded = await readTeamSessions(root, team)
          const alive = await Promise.all(Object.values(recorded).map((id) => isSessionAlive(ctx.session, id)))
          if (alive.some(Boolean)) {
            return { content: `Team "${team}" already exists with active sessions. Choose another name.` }
          }
        }
        const config = exists ? await teamConfigRead(root, team) : await createDefaultTeamConfig(root, team)
        const sessions = await ensureTeamSessions(ctx, config, context.sessionID)
        return jsonReply({ team: config.name, sessions })
      },
    })

    editor.add({
      name: "team_run",
      description: "Start a team run orchestrated by its leader according to the configured DAG.",
      input: {
        type: "object",
        properties: {
          team: { type: "string", description: "Team name under .opencode/teams/" },
          task: { type: "string", description: "Objective for the team" },
        },
        required: ["team", "task"],
        additionalProperties: false,
      },
      async execute(input, context) {
        const { task } = input as { team: string; task: string }
        const team = assertSafeName((input as { team: string }).team, "team name")
        const caller = await assertNotDisallowedRole(root, context.sessionID, ["member"])
        if (caller && caller.teamName !== team) {
          throw new Error(`Permission denied: session belongs to "${caller.teamName}", cannot run "${team}".`)
        }
        if (runningTeams.has(team)) throw new Error(`Team "${team}" already has an active run in progress.`)

        runningTeams.add(team)
        try {
          const config = await teamConfigRead(root, team)
          const { leader, workers, isImplicitDefault } = resolveTeamRoles(config)
          const graph = buildDagGraph(config)
          const sessions = await ensureTeamSessions(ctx, config, context.sessionID)

          const runState = await withLock(`run:${config.name}`, async () => {
            const prev = await loadRunState(root, config.name, true)
            if (prev) await archiveRunState(root, config.name, prev)
            const next = createRunState(config, task, graph)
            await saveRunState(root, next)
            return next
          })

          const dagText = graph.topoOrder
            .map((id) => {
              const deps = graph.dependencies.get(id) ?? []
              return deps.length ? `${id} <- [${deps.join(", ")}]` : `${id} (root)`
            })
            .join("; ")

          const teamContext = [
            `### Team Context`,
            `- Team: ${config.name} | Leader: ${leader.id} | Group: ${config.group ?? "(none)"}`,
            `- Run ID: ${runState.runId} | Max reworks: ${leader.maxReworks ?? DEFAULT_MAX_REWORKS}`,
            `- Concurrency: ${config.concurrency && config.concurrency > 0 ? config.concurrency : "unlimited"}`,
            `- Workers: ${workers.map((w) => `${w.id}(${w.agent})`).join(", ") || "(none)"}`,
            `- DAG: ${dagText || "(empty)"}`,
          ].join("\n")

          const unread = await claimUnreadMail({ root, teamName: config.name, recipient: leader.id })
          const leaderRes = await dispatchMember({
            member: leader,
            sessionID: sessions[leader.id],
            root,
            session: ctx.session,
            teamName: config.name,
            leaderId: leader.id,
            includeProtocol: false,
            unreadMessages: unread,
            extraContext: teamContext,
            task: `${task}\n\nStart by checking \`group_query\` (if in a Group) and \`team_dag_status\`.`,
            timeoutMs: leader.timeoutMs ?? DEFAULT_LEADER_TIMEOUT_MS,
            agentLoader: (r, ref) => loadLeaderAgent(r, ref, isImplicitDefault),
          })
          if (leaderRes.error) throw new Error(leaderRes.error)

          return jsonReply({
            runId: runState.runId,
            state: await loadRunState(root, config.name),
            leaderSummary: leaderRes.output ?? "",
          })
        } finally {
          runningTeams.delete(team)
        }
      },
    })

    // --- 2. Leader-only DAG scheduling tools ---
    editor.add({
      name: "team_dag_status",
      description: "[Leader only] Inspect DAG node states, ready nodes, and blocked dependencies.",
      input: { type: "object", properties: {}, additionalProperties: false },
      async execute(_input, context) {
        const { graph, state } = await loadLeaderContext(root, context.sessionID)
        return jsonReply({
          runId: state.runId,
          status: state.status,
          readyToDispatch: getReadyNodes(graph, state),
          blocked: getBlockedNodes(graph, state),
          nodes: state.nodes,
        })
      },
    })

    editor.add({
      name: "team_dispatch",
      description: "[Leader only] Dispatch one or more DAG-ready worker members in parallel.",
      input: {
        type: "object",
        properties: {
          dispatches: {
            type: "array",
            minItems: 1,
            items: {
              type: "object",
              properties: {
                memberId: { type: "string" },
                handoffPrompt: { type: "string", description: "Instructions plus upstream artifact paths" },
              },
              required: ["memberId", "handoffPrompt"],
              additionalProperties: false,
            },
          },
        },
        required: ["dispatches"],
        additionalProperties: false,
      },
      async execute(input, context) {
        const { dispatches } = input as { dispatches: { memberId: string; handoffPrompt: string }[] }
        if (!dispatches.length) throw new Error("`dispatches` must not be empty.")
        const auth = await assertLeader(root, context.sessionID)

        // Phase 1 (locked): validate readiness and mark nodes running
        const prep = await withLock(`run:${auth.teamName}`, async () => {
          const { config, leader, workers, graph, state } = await loadLeaderContext(root, context.sessionID)
          if (state.status === "cancelled") throw new Error("Cannot dispatch: current run is cancelled.")
          const ready = new Set(getReadyNodes(graph, state))
          const seen = new Set<string>()
          for (const d of dispatches) {
            if (seen.has(d.memberId)) throw new Error(`Duplicate memberId "${d.memberId}" in batch.`)
            seen.add(d.memberId)
            if (!ready.has(d.memberId)) throw new Error(`Node "${d.memberId}" is not ready (ready: [${[...ready].join(", ")}]).`)
          }
          for (const d of dispatches) markNodeRunning(graph, state, d.memberId)
          await saveRunState(root, state)
          return { config, leader, workers, graph, runId: state.runId }
        })

        // Phase 2 (unlocked): dispatch workers concurrently
        const sessions = await readTeamSessions(root, prep.config.name)
        const workerMap = new Map(prep.workers.map((w) => [w.id, w]))
        const results = await runWithConcurrency(dispatches, prep.config.concurrency, async (d): Promise<TeamMemberResult> => {
          const member = workerMap.get(d.memberId)
          const sessionID = sessions[d.memberId]
          if (!member || !sessionID) {
            return { id: d.memberId, agent: member?.agent ?? "unknown", role: "member", error: `No session for "${d.memberId}".`, durationMs: 0 }
          }
          const unreadMessages = await claimUnreadMail({ root, teamName: prep.config.name, recipient: member.id })
          return dispatchMember({
            member,
            sessionID,
            task: d.handoffPrompt,
            root,
            session: ctx.session,
            teamName: prep.config.name,
            leaderId: prep.leader.id,
            unreadMessages,
          })
        })

        // Phase 3 (locked): reload latest state before writing results to avoid overwriting concurrent dispatches
        const summary = await withLock(`run:${auth.teamName}`, async () => {
          const fresh = await loadRunState(root, prep.config.name)
          if (!fresh || fresh.runId !== prep.runId) {
            throw new Error(`Run "${prep.runId}" is no longer active.`)
          }
          for (const r of results) {
            transitionNode(fresh, r.id, {
              status: r.error ? "failed" : "completed",
              summary: r.output?.slice(0, SUMMARY_MAX_CHARS),
              error: r.error,
            })
          }
          await saveRunState(root, fresh)
          return {
            runStatus: fresh.status,
            results,
            nextReady: getReadyNodes(prep.graph, fresh),
            blocked: getBlockedNodes(prep.graph, fresh),
          }
        })
        return jsonReply(summary)
      },
    })

    editor.add({
      name: "team_rework",
      description: "[Leader only] Reset a worker node and its downstream dependents back to pending.",
      input: {
        type: "object",
        properties: {
          memberId: { type: "string" },
          reason: { type: "string" },
          clearOutputs: { type: "boolean" },
        },
        required: ["memberId", "reason"],
        additionalProperties: false,
      },
      async execute(input, context) {
        const { memberId, reason, clearOutputs = true } = input as {
          memberId: string
          reason: string
          clearOutputs?: boolean
        }
        const auth = await assertLeader(root, context.sessionID)
        const res = await withLock(`run:${auth.teamName}`, async () => {
          const { leader, graph, state } = await loadLeaderContext(root, context.sessionID)
          const resetNodes = resetNodeAndDownstream(graph, state, memberId, {
            maxAttempts: (leader.maxReworks ?? DEFAULT_MAX_REWORKS) + 1,
            clearOutputs,
          })
          await saveRunState(root, state)
          return { resetNodes, reason, runStatus: state.status, ready: getReadyNodes(graph, state) }
        })
        return jsonReply(res)
      },
    })

    // --- 3. Intra-team mailbox tools ---
    editor.add({
      name: "mailbox_send",
      description: "Send an async message to a teammate by memberId (or '*' to broadcast).",
      input: {
        type: "object",
        properties: { to: { type: "string" }, topic: { type: "string" }, body: { type: "string" } },
        required: ["to", "body"],
        additionalProperties: false,
      },
      async execute(input, context) {
        const sender = await assertTeamParticipant(root, context.sessionID)
        const config = await teamConfigRead(root, sender.teamName)
        const state = await loadRunState(root, sender.teamName, true)
        return jsonReply(
          await sendMail({
            root,
            config,
            from: sender.memberId,
            ...(input as { to: string; topic?: string; body: string }),
            runId: state?.runId,
          }),
        )
      },
    })

    editor.add({
      name: "mailbox_read",
      description: "Claim and read all unread mailbox messages addressed to you.",
      input: { type: "object", properties: {}, additionalProperties: false },
      async execute(_input, context) {
        const me = await assertTeamParticipant(root, context.sessionID)
        const messages = await claimUnreadMail({ root, teamName: me.teamName, recipient: me.memberId })
        return jsonReply({ count: messages.length, messages })
      },
    })

    // --- 4. Cross-team group blackboard tools (leader-only) ---
    editor.add({
      name: "group_publish",
      description: "[Leader only] Publish an entry to the shared Group blackboard.",
      input: {
        type: "object",
        properties: {
          type: { type: "string", description: "Recommended: issue, blocker, change, decision, milestone, note" },
          title: { type: "string" },
          summary: { type: "string" },
          matchKey: { type: "string", description: "Optional lookup/dedup key" },
          tags: { type: "array", items: { type: "string" } },
          artifacts: { type: "array", items: { type: "string" } },
        },
        required: ["type", "title", "summary"],
        additionalProperties: false,
      },
      async execute(input, context) {
        const leader = await assertGroupLeader(root, context.sessionID)
        return jsonReply(
          await publishGroupEntry(root, {
            group: leader.group,
            team: leader.teamName,
            ...(input as {
              type: GroupEntryType
              title: string
              summary: string
              matchKey?: string
              tags?: string[]
              artifacts?: string[]
            }),
          }),
        )
      },
    })

    editor.add({
      name: "group_query",
      description: "[Leader only] Query entries in the shared Group blackboard.",
      input: {
        type: "object",
        properties: {
          type: { type: "string" },
          status: { type: "string", enum: ["open", "in_progress", "resolved", "archived"] },
          matchKey: { type: "string" },
          tag: { type: "string" },
          keyword: { type: "string" },
          since: { type: "string" },
          limit: { type: "number" },
        },
        additionalProperties: false,
      },
      async execute(input, context) {
        const leader = await assertGroupLeader(root, context.sessionID)
        const entries = await queryGroupEntries(root, {
          group: leader.group,
          ...(input as {
            type?: GroupEntryType
            status?: GroupEntryStatus
            matchKey?: string
            tag?: string
            keyword?: string
            since?: string
            limit?: number
          }),
        })
        return jsonReply({ group: leader.group, count: entries.length, entries })
      },
    })

    editor.add({
      name: "group_update_entry",
      description: "[Leader only] Update status or append notes to a Group entry.",
      input: {
        type: "object",
        properties: {
          entryId: { type: "string" },
          status: { type: "string", enum: ["open", "in_progress", "resolved", "archived"] },
          appendSummary: { type: "string" },
        },
        required: ["entryId"],
        additionalProperties: false,
      },
      async execute(input, context) {
        const leader = await assertGroupLeader(root, context.sessionID)
        const { entryId, status, appendSummary } = input as {
          entryId: string
          status?: GroupEntryStatus
          appendSummary?: string
        }
        return jsonReply(await updateGroupEntryStatus(root, leader.group, entryId, { status, appendSummary }))
      },
    })
  })
}

import type { Plugin } from "@opencode/plugin"
import { readAgent } from "./teamConfig"
import { formatMailBlock } from "./teamMailbox"
import type { AgentInfo, MailboxMessage, TeamMemberConfig, TeamMemberResult } from "./teamDefine"

export const DEFAULT_MEMBER_TIMEOUT_MS = 15 * 60 * 1000

type SessionClient = Plugin.Context["session"]
type SessionMessage = Awaited<ReturnType<SessionClient["context"]>>[number]

export type DispatchMemberParams = {
  member: TeamMemberConfig
  sessionID: string
  task: string | undefined
  root: string
  session: SessionClient
  teamName?: string
  leaderId?: string
  unreadMessages?: MailboxMessage[]
  extraContext?: string
  includeProtocol?: boolean
  timeoutMs?: number
  agentLoader?: (root: string, agentRef: string) => Promise<AgentInfo>
}

const msgId = (m: SessionMessage | undefined) =>
  m && typeof m === "object" && typeof (m as { id?: unknown }).id === "string"
    ? (m as { id: string }).id
    : undefined

const msgText = (m: SessionMessage) =>
  m.type === "assistant"
    ? m.content.filter((p) => p.type === "text").map((p) => p.text).join("").trim()
    : ""

function findLastAssistant(messages: readonly SessionMessage[]): number {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].type === "assistant") return i
  }
  return -1
}

function buildProtocol(memberId: string, teamName?: string, leaderId?: string): string {
  const who = teamName
    ? `You are member "${memberId}" in team "${teamName}"${leaderId ? ` (leader: "${leaderId}")` : ""}.`
    : `You are executing as member "${memberId}".`
  const mail = teamName
    ? `Use \`mailbox_send\` / \`mailbox_read\` to coordinate${leaderId ? ` or escalate to "${leaderId}"` : ""}.`
    : ""
  return `[Execution Protocol] ${[
    who,
    mail,
    "Reply concisely with status, changed paths, artifact paths, and key findings or blockers — avoid dumping huge raw logs.",
  ].filter(Boolean).join(" ")}`
}

export async function waitWithTimeout(
  session: SessionClient,
  sessionID: string,
  timeoutMs: number | undefined,
  label: string,
): Promise<void> {
  const waitPromise = session.wait({ sessionID })
  if (!timeoutMs || timeoutMs <= 0 || !Number.isFinite(timeoutMs)) {
    await waitPromise
    return
  }

  let timer: ReturnType<typeof setTimeout> | undefined
  waitPromise.catch(() => {}) // Prevent unhandled rejection if waitPromise rejects after timeout
  try {
    await Promise.race([
      waitPromise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs)
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/** Dispatch a task to one member: lazy-loads prompts on turn 1, snapshots history to detect stale replies, and captures errors in result.error. */
export async function dispatchMember(params: DispatchMemberParams): Promise<TeamMemberResult> {
  const {
    member,
    sessionID,
    task,
    root,
    session,
    teamName,
    leaderId,
    unreadMessages,
    extraContext,
    includeProtocol = true,
    timeoutMs,
    agentLoader = readAgent,
  } = params

  const startedAt = Date.now()
  const result: TeamMemberResult = { id: member.id, agent: member.agent, role: member.role ?? "member", sessionId: sessionID }

  try {
    const beforeMsgs = await session.context({ sessionID })
    const beforeIdx = findLastAssistant(beforeMsgs)
    const beforeId = beforeIdx >= 0 ? msgId(beforeMsgs[beforeIdx]) : undefined
    const isFirstTurn = !beforeMsgs.some((m) => m.type === "user" || m.type === "assistant")

    const agentPrompt = isFirstTurn ? (await agentLoader(root, member.agent)).prompt : undefined
    const text = [
      agentPrompt?.trim(),
      isFirstTurn ? member.prompt?.trim() : undefined,
      isFirstTurn && includeProtocol ? buildProtocol(member.id, teamName, leaderId) : undefined,
      isFirstTurn && member.workdir?.trim()
        ? `[Workspace Isolation] Use "${member.workdir.trim()}" as your dedicated working directory.`
        : undefined,
      extraContext?.trim(),
      unreadMessages?.length ? formatMailBlock(unreadMessages) : undefined,
      task?.trim() ? `### Task\n${task.trim()}` : undefined,
    ]
      .filter(Boolean)
      .join("\n\n")

    if (!text) throw new Error(`Cannot dispatch "${member.id}": assembled prompt is empty.`)

    await session.prompt({ sessionID, text, delivery: "steer" })
    await waitWithTimeout(session, sessionID, timeoutMs ?? member.timeoutMs ?? DEFAULT_MEMBER_TIMEOUT_MS, `Member "${member.id}"`)

    const afterMsgs = await session.context({ sessionID })
    const afterIdx = findLastAssistant(afterMsgs)
    const afterId = afterIdx >= 0 ? msgId(afterMsgs[afterIdx]) : undefined
    const isStale =
      afterIdx < 0 ||
      (beforeId !== undefined && afterId !== undefined
        ? afterId === beforeId
        : afterMsgs.length >= beforeMsgs.length && afterIdx < beforeMsgs.length)

    if (isStale) throw new Error(`No new assistant response received from "${member.id}".`)
    result.output = msgText(afterMsgs[afterIdx])
  } catch (err) {
    result.error = err instanceof Error ? err.message : String(err)
  }

  result.durationMs = Date.now() - startedAt
  return result
}

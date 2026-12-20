import fs from "node:fs/promises"
import path from "node:path"
import { parse as parseYaml, stringify as stringifyYaml } from "yaml"
import {
  assertSafeName,
  isEnoent,
  readJsonIfExists,
  readTextIfExists,
  writeJsonAtomic,
  writeTextAtomic,
} from "./storage"
import type { AgentInfo, Permission, TeamConfig, TeamMemberConfig, TeamSummary } from "./teamDefine"

export const DEFAULT_LEADER_ID = "leader"
export const DEFAULT_LEADER_AGENT = "team-leader"
export const DEFAULT_MAX_REWORKS = 2

const FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n([\s\S]*))?$/

const DEFAULT_TEMPLATE: Omit<TeamConfig, "name"> = {
  description: "Plan, implement, review, and verify tasks in a coordinated workflow.",
  members: [
    {
      id: DEFAULT_LEADER_ID,
      agent: DEFAULT_LEADER_AGENT,
      role: "leader",
      maxReworks: DEFAULT_MAX_REWORKS,
      prompt: "Coordinate workers per the workflow DAG, review results, and trigger rework when needed.",
    },
    { id: "builder", agent: "builder", role: "member", prompt: "Implement changes and report modified paths." },
    {
      id: "reviewer",
      agent: "reviewer",
      role: "member",
      permission: { edit: "deny" },
      prompt: "Review outputs without editing files and flag blocking issues.",
    },
    { id: "verifier", agent: "verifier", role: "member", prompt: "Run checks/tests and report concise results." },
  ],
  workflow: { type: "sequential", steps: ["builder", "reviewer", "verifier"] },
}

const teamDir = (root: string, name: string) =>
  path.join(root, ".opencode", "teams", assertSafeName(name, "team name"))

/** Split the single leader and workers; falls back to the built-in default leader if omitted. */
export function resolveTeamRoles(config: TeamConfig): {
  leader: TeamMemberConfig
  workers: TeamMemberConfig[]
  isImplicitDefault: boolean
} {
  const seen = new Set<string>()
  const leaders: TeamMemberConfig[] = []
  const workers: TeamMemberConfig[] = []

  for (const m of config.members) {
    const id = m.id?.trim()
    if (!id) throw new Error(`Team "${config.name}" contains an empty member id.`)
    if (seen.has(id)) throw new Error(`Team "${config.name}" has duplicate member id "${id}".`)
    seen.add(id)
    if (m.role === "leader") leaders.push(m)
    else workers.push(m)
  }

  if (leaders.length > 1) {
    throw new Error(`Team "${config.name}" defines multiple leaders (${leaders.map((l) => l.id).join(", ")}).`)
  }
  if (leaders.length === 1) return { leader: leaders[0], workers, isImplicitDefault: false }
  if (seen.has(DEFAULT_LEADER_ID)) {
    throw new Error(`Team "${config.name}" has no leader, and default id "${DEFAULT_LEADER_ID}" is taken by a worker.`)
  }

  return {
    leader: { id: DEFAULT_LEADER_ID, agent: DEFAULT_LEADER_AGENT, role: "leader", maxReworks: DEFAULT_MAX_REWORKS },
    workers,
    isImplicitDefault: true,
  }
}

/** Read teamConfig.json (preferred) or teamConfig.md (YAML frontmatter) and validate name alignment. */
export async function teamConfigRead(root: string, name: string): Promise<TeamConfig> {
  const safeName = assertSafeName(name, "team name")
  const base = path.join(teamDir(root, safeName), "teamConfig")
  let raw: unknown

  const json = await readTextIfExists(`${base}.json`)
  if (json !== undefined) {
    raw = JSON.parse(json)
  } else {
    const md = await readTextIfExists(`${base}.md`)
    if (md === undefined) throw new Error(`Team config not found: ${base}.json or ${base}.md`)
    const match = md.match(FRONTMATTER_RE)
    if (!match) throw new Error(`Team markdown requires YAML frontmatter: ${base}.md`)
    raw = parseYaml(match[1])
  }

  if (!raw || typeof raw !== "object") throw new Error("Team config must be an object.")
  const cfg = raw as TeamConfig
  if (!Array.isArray(cfg.members)) throw new Error(`Team "${safeName}" config must contain a members array.`)
  if (cfg.name && cfg.name.trim() !== safeName) {
    throw new Error(`Team config name "${cfg.name}" does not match directory "${safeName}".`)
  }
  cfg.name = safeName
  for (const m of cfg.members) m.permission = m.permission ?? {}
  return cfg
}

export async function teamConfigExists(root: string, name: string): Promise<boolean> {
  const base = path.join(teamDir(root, name), "teamConfig")
  return (await readTextIfExists(`${base}.json`)) !== undefined || (await readTextIfExists(`${base}.md`)) !== undefined
}

export async function createDefaultTeamConfig(root: string, name: string): Promise<TeamConfig> {
  const safeName = assertSafeName(name, "team name")
  const file = path.join(teamDir(root, safeName), "teamConfig.md")
  const frontmatter = stringifyYaml({ name: safeName, ...DEFAULT_TEMPLATE })
  await writeTextAtomic(file, `---\n${frontmatter}---\n\nA general-purpose team orchestrated by a leader.\n`)
  return teamConfigRead(root, safeName)
}

export async function readTeamSessions(root: string, name: string): Promise<Record<string, string>> {
  const data = await readJsonIfExists<{ members?: unknown }>(path.join(teamDir(root, name), "sessions.json"), true)
  const out: Record<string, string> = {}
  if (data?.members && typeof data.members === "object") {
    for (const [id, sid] of Object.entries(data.members)) {
      if (typeof sid === "string") out[id] = sid
    }
  }
  return out
}

export const writeTeamSessions = (root: string, name: string, sessions: Record<string, string>) =>
  writeJsonAtomic(path.join(teamDir(root, name), "sessions.json"), { members: sessions })

export function toPermissionRules(
  permission?: Permission,
): { action: string; resource: string; effect: "allow" | "deny" | "ask" }[] {
  if (!permission) return []
  return Object.entries(permission)
    .filter((e): e is [string, "allow" | "deny" | "ask"] => e[1] === "allow" || e[1] === "deny" || e[1] === "ask")
    .map(([action, effect]) => ({ action, resource: "*", effect }))
}

/** Load an agent markdown file by relative path or short name under .opencode/agents/; throws ENOENT if missing. */
export async function readAgent(root: string, agentRef: string): Promise<AgentInfo> {
  const direct = path.resolve(root, agentRef)
  const byName = path.join(root, ".opencode", "agents", agentRef.endsWith(".md") ? agentRef : `${agentRef}.md`)
  const text = (await readTextIfExists(direct)) ?? (await readTextIfExists(byName))
  if (text === undefined) {
    const err = new Error(`Agent file not found for "${agentRef}" (checked "${direct}" and "${byName}").`)
    ;(err as NodeJS.ErrnoException).code = "ENOENT"
    throw err
  }

  const match = text.match(FRONTMATTER_RE)
  if (!match) return { prompt: text.trim() }
  const fm = parseYaml(match[1]) as { model?: unknown; permission?: Permission } | null
  return {
    model: typeof fm?.model === "string" ? fm.model : undefined,
    permission: fm?.permission,
    prompt: (match[2] ?? "").trim(),
  }
}

export function parseModel(model?: string): { providerID: string; modelID: string } | undefined {
  if (!model) return undefined
  const idx = model.indexOf("/")
  if (idx <= 0 || idx === model.length - 1) return undefined
  return { providerID: model.slice(0, idx), modelID: model.slice(idx + 1) }
}

/** List all valid team configs, skipping internal "_" directories and invalid entries. */
export async function teamList(root: string): Promise<TeamSummary[]> {
  const teamsRoot = path.join(root, ".opencode", "teams")
  let entries
  try {
    entries = await fs.readdir(teamsRoot, { withFileTypes: true })
  } catch (err) {
    if (isEnoent(err)) return []
    throw err
  }

  const teams: TeamSummary[] = []
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith("_")) continue
    try {
      const cfg = await teamConfigRead(root, entry.name)
      teams.push({
        name: cfg.name,
        description: cfg.description,
        group: cfg.group,
        members: cfg.members.map((m) => ({ id: m.id, agent: m.agent, role: m.role ?? "member" })),
      })
    } catch {
      // Skip invalid directories
    }
  }
  return teams.sort((a, b) => a.name.localeCompare(b.name))
}

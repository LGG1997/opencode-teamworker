import path from "node:path"
import { hashKey, listJsonFiles, readJsonIfExists, removeIfExists, withLock, writeJsonAtomic } from "./storage"
import type { SessionIdentity, TeamMemberRole } from "./teamDefine"

export class SessionAuthError extends Error {
  constructor(public readonly code: string, message: string) {
    super(message)
    this.name = "SessionAuthError"
  }
}

export type GuardOptions = {
  teamName?: string
  requireGroup?: boolean
  group?: string
  allowedRoles?: readonly TeamMemberRole[]
}

const registryDir = (root: string) => path.join(root, ".opencode", "teams", "_sessions")
const sessionFile = (root: string, sessionId: string) => path.join(registryDir(root), `${hashKey(sessionId)}.json`)

function normalizeIdentity(id: SessionIdentity): SessionIdentity {
  const req = (v: unknown, field: string) => {
    if (typeof v !== "string" || !v.trim()) throw new SessionAuthError("INVALID_IDENTITY", `Missing "${field}".`)
    return v.trim()
  }
  const role = req(id.role, "role")
  if (role !== "leader" && role !== "member") throw new SessionAuthError("INVALID_IDENTITY", `Invalid role "${role}".`)
  const group = id.group?.trim() || undefined
  return {
    sessionId: req(id.sessionId, "sessionId"),
    teamName: req(id.teamName, "teamName"),
    role,
    memberId: req(id.memberId, "memberId"),
    ...(group ? { group } : {}),
  }
}

async function readRecord(file: string, tolerateCorrupt = false): Promise<SessionIdentity | undefined> {
  const raw = await readJsonIfExists<SessionIdentity>(file, tolerateCorrupt)
  if (!raw) return undefined
  try {
    return normalizeIdentity(raw)
  } catch (err) {
    if (tolerateCorrupt) return undefined
    throw new SessionAuthError("CORRUPT_RECORD", `Invalid session record at "${file}": ${(err as Error).message}`)
  }
}

/** Atomically replace a team's active session roster: write new records before removing stale ones. */
export async function replaceTeamSessionIdentities(
  root: string,
  teamName: string,
  identities: SessionIdentity[],
): Promise<void> {
  const target = teamName.trim()
  const cleaned = identities.map(normalizeIdentity)
  const keep = new Map<string, SessionIdentity>()
  for (const id of cleaned) {
    if (id.teamName !== target) {
      throw new SessionAuthError("WRONG_TEAM", `Session "${id.sessionId}" belongs to "${id.teamName}", not "${target}".`)
    }
    keep.set(id.sessionId, id)
  }

  await withLock(`sessions:${target}`, async () => {
    await Promise.all([...keep.values()].map((id) => writeJsonAtomic(sessionFile(root, id.sessionId), id)))

    const dir = registryDir(root)
    const files = await listJsonFiles(dir)
    await Promise.all(
      files.map(async (name) => {
        const file = path.join(dir, name)
        const rec = await readRecord(file, true)
        if (rec?.teamName === target && !keep.has(rec.sessionId)) await removeIfExists(file)
      }),
    )
  })
}

export async function getSessionIdentity(root: string, sessionID: string): Promise<SessionIdentity | undefined> {
  if (!sessionID) return undefined
  const rec = await readRecord(sessionFile(root, sessionID))
  return rec?.sessionId === sessionID ? rec : undefined
}

export async function unregisterTeamSessions(root: string, teamName: string): Promise<number> {
  const dir = registryDir(root)
  const files = await listJsonFiles(dir)
  let removed = 0
  await Promise.all(
    files.map(async (name) => {
      const file = path.join(dir, name)
      const rec = await readRecord(file, true)
      if (rec?.teamName === teamName.trim()) {
        await removeIfExists(file)
        removed++
      }
    }),
  )
  return removed
}

/** Unified auth guard: checks registration, team, role, and group membership in order. */
export async function assertAccess(
  root: string,
  sessionID: string,
  guard: GuardOptions = {},
): Promise<SessionIdentity> {
  const rec = await getSessionIdentity(root, sessionID)
  if (!rec) throw new SessionAuthError("UNREGISTERED", `Permission denied: session "${sessionID}" is not registered.`)
  if (guard.teamName && rec.teamName !== guard.teamName) {
    throw new SessionAuthError("WRONG_TEAM", `Permission denied: expected team "${guard.teamName}", got "${rec.teamName}".`)
  }
  if (guard.allowedRoles && !guard.allowedRoles.includes(rec.role)) {
    throw new SessionAuthError("FORBIDDEN_ROLE", `Permission denied: role "${rec.role}" cannot invoke this tool.`)
  }
  if ((guard.requireGroup || guard.group) && !rec.group) {
    throw new SessionAuthError("NO_GROUP", `Permission denied: team "${rec.teamName}" is not assigned to a Group.`)
  }
  if (guard.group && rec.group !== guard.group) {
    throw new SessionAuthError("GROUP_MISMATCH", `Permission denied: expected group "${guard.group}", got "${rec.group}".`)
  }
  return rec
}

export const assertLeader = (root: string, sessionID: string, teamName?: string) =>
  assertAccess(root, sessionID, { teamName, allowedRoles: ["leader"] })

export const assertGroupLeader = (root: string, sessionID: string, group?: string) =>
  assertAccess(root, sessionID, { allowedRoles: ["leader"], requireGroup: true, group }) as Promise<
    SessionIdentity & { group: string }
  >

export const assertTeamParticipant = (root: string, sessionID: string, teamName?: string) =>
  assertAccess(root, sessionID, { teamName })

/** Allow unregistered top-level user sessions while blocking specified roles (e.g., preventing nested team runs by workers). */
export async function assertNotDisallowedRole(
  root: string,
  sessionID: string,
  disallowedRoles: readonly TeamMemberRole[],
): Promise<SessionIdentity | undefined> {
  const rec = await getSessionIdentity(root, sessionID)
  if (rec && disallowedRoles.includes(rec.role)) {
    throw new SessionAuthError("FORBIDDEN_ROLE", `Permission denied: role "${rec.role}" cannot invoke this operation.`)
  }
  return rec
}

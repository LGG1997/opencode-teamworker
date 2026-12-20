import crypto from "node:crypto"
import path from "node:path"
import { assertSafeName, listJsonFiles, readJsonIfExists, withLock, writeJsonAtomic } from "./storage"
import type { GroupEntry, GroupEntryStatus, GroupEntryType } from "./teamDefine"

const groupDir = (root: string, group: string) =>
  path.join(root, ".opencode", "groups", assertSafeName(group, "group name"), "entries")

/** Publish a new entry to the shared group blackboard. */
export async function publishGroupEntry(
  root: string,
  input: {
    group: string
    team: string
    type: GroupEntryType
    title: string
    summary: string
    matchKey?: string
    tags?: string[]
    artifacts?: string[]
  },
): Promise<GroupEntry> {
  const title = input.title.trim()
  const summary = input.summary.trim()
  if (!title || !summary) throw new Error("Group entry requires non-empty title and summary.")

  const dir = groupDir(root, input.group)
  const now = new Date().toISOString()
  const id = `${String(Date.now()).padStart(13, "0")}-${crypto.randomUUID().slice(0, 6)}`
  const entry: GroupEntry = {
    id,
    group: input.group,
    team: input.team,
    type: input.type,
    title,
    summary,
    ...(input.matchKey?.trim() ? { matchKey: input.matchKey.trim() } : {}),
    tags: input.tags ?? [],
    status: "open",
    artifacts: input.artifacts ?? [],
    createdAt: now,
    updatedAt: now,
  }
  await writeJsonAtomic(path.join(dir, `${id}.json`), entry)
  return entry
}

/** Query group entries newest-first with optional filters on type, status, matchKey, tag, keyword, and timestamp. */
export async function queryGroupEntries(
  root: string,
  filter: {
    group: string
    type?: GroupEntryType
    status?: GroupEntryStatus
    matchKey?: string
    tag?: string
    keyword?: string
    since?: string
    limit?: number
  },
): Promise<GroupEntry[]> {
  const limit = filter.limit === undefined ? 30 : Math.max(0, Math.floor(filter.limit))
  if (limit === 0) return []

  const dir = groupDir(root, filter.group)
  const files = (await listJsonFiles(dir)).reverse()
  const kw = filter.keyword?.toLowerCase()
  const out: GroupEntry[] = []

  for (const file of files) {
    if (out.length >= limit) break
    const e = await readJsonIfExists<GroupEntry>(path.join(dir, file), true)
    if (!e) continue
    if (filter.type && e.type !== filter.type) continue
    if (filter.status && e.status !== filter.status) continue
    if (filter.matchKey && e.matchKey !== filter.matchKey) continue
    if (filter.tag && !(e.tags ?? []).includes(filter.tag)) continue
    if (filter.since && e.updatedAt <= filter.since) continue
    if (kw && !`${e.title} ${e.summary} ${e.matchKey ?? ""} ${(e.tags ?? []).join(" ")}`.toLowerCase().includes(kw)) {
      continue
    }
    out.push(e)
  }
  return out
}

/** Update an existing group entry's status and/or append timestamped notes under a per-entry lock. */
export async function updateGroupEntryStatus(
  root: string,
  group: string,
  entryId: string,
  patch: { status?: GroupEntryStatus; appendSummary?: string },
): Promise<GroupEntry> {
  if (!patch.status && !patch.appendSummary?.trim()) {
    throw new Error("Provide at least one of `status` or `appendSummary` to update.")
  }
  const safeGroup = assertSafeName(group, "group name")
  const safeId = assertSafeName(entryId, "entryId")
  const file = path.join(groupDir(root, safeGroup), `${safeId}.json`)

  return withLock(`group:${safeGroup}:${safeId}`, async () => {
    const entry = await readJsonIfExists<GroupEntry>(file)
    if (!entry) throw new Error(`Group entry "${safeId}" not found in group "${safeGroup}".`)
    const now = new Date().toISOString()
    if (patch.status) entry.status = patch.status
    if (patch.appendSummary?.trim()) {
      entry.summary = `${entry.summary}\n\n[Update ${now}] ${patch.appendSummary.trim()}`
    }
    entry.updatedAt = now
    await writeJsonAtomic(file, entry)
    return entry
  })
}

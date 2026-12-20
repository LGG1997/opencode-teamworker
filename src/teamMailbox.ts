import crypto from "node:crypto"
import fs from "node:fs/promises"
import path from "node:path"
import { assertSafeName, hashKey, isEnoent, listJsonFiles, readJsonIfExists, writeJsonAtomic } from "./storage"
import { resolveTeamRoles } from "./teamConfig"
import type { MailboxLimits, MailboxMessage, TeamConfig } from "./teamDefine"

const DEFAULT_LIMITS: Required<MailboxLimits> = {
  maxMessageBytes: 32 * 1024,
  maxUnreadBytes: 256 * 1024,
  maxMessagesPerRun: 500,
  deliveringTtlMs: 10 * 60 * 1000,
}

function inboxDirs(root: string, teamName: string, recipient: string) {
  const base = path.join(
    root,
    ".opencode",
    "teams",
    assertSafeName(teamName, "team name"),
    "mailbox",
    assertSafeName(recipient, "recipient id"),
  )
  return { unread: path.join(base, "unread"), processed: path.join(base, "processed") }
}

async function dirSizeBytes(dir: string): Promise<number> {
  const files = await listJsonFiles(dir)
  const stats = await Promise.all(files.map((f) => fs.stat(path.join(dir, f)).catch(() => null)))
  return stats.reduce((sum, st) => sum + (st?.size ?? 0), 0)
}

/** Count messages for a run via the 8-char runTag embedded in filenames (avoids reading JSON files). */
async function countRunMessages(root: string, teamName: string, ids: readonly string[], runTag: string): Promise<number> {
  const marker = `-${runTag}-`
  let total = 0
  for (const id of ids) {
    const dirs = inboxDirs(root, teamName, id)
    const [u, p] = await Promise.all([listJsonFiles(dirs.unread), listJsonFiles(dirs.processed)])
    total += u.filter((f) => f.includes(marker)).length + p.filter((f) => f.includes(marker)).length
  }
  return total
}

/** Atomically write direct or broadcast mail; validates all recipient quotas upfront to avoid partial delivery. */
export async function sendMail(params: {
  root: string
  config: TeamConfig
  from: string
  to: string
  topic?: string
  body: string
  runId?: string
}): Promise<{ deliveredTo: string[]; messageIds: string[] }> {
  const { root, config, from, to, topic, body, runId } = params
  const limits = { ...DEFAULT_LIMITS, ...config.mailbox }
  const payloadBytes = Buffer.byteLength(body, "utf8")
  if (payloadBytes > limits.maxMessageBytes) {
    throw new Error(`Message exceeds maxMessageBytes (${payloadBytes} > ${limits.maxMessageBytes}). Send file path instead.`)
  }

  const { leader, workers } = resolveTeamRoles(config)
  const validIds = [leader.id, ...workers.map((w) => w.id)]
  const validSet = new Set(validIds)
  if (!validSet.has(from)) throw new Error(`Unknown mailbox sender "${from}" in team "${config.name}".`)

  const recipients = to === "*" ? validIds.filter((id) => id !== from) : [to]
  if (to !== "*" && !validSet.has(to)) throw new Error(`Unknown mailbox recipient "${to}" in team "${config.name}".`)

  const runTag = runId ? hashKey(runId).slice(0, 8) : "00000000"
  if (runId && limits.maxMessagesPerRun > 0) {
    const sent = await countRunMessages(root, config.name, validIds, runTag)
    if (sent + recipients.length > limits.maxMessagesPerRun) {
      throw new Error(`Run "${runId}" reached maxMessagesPerRun (${limits.maxMessagesPerRun}).`)
    }
  }

  const now = new Date().toISOString()
  const ts = String(Date.now()).padStart(13, "0")
  const pending = await Promise.all(
    recipients.map(async (recipient) => {
      const dirs = inboxDirs(root, config.name, recipient)
      const id = `${ts}-${runTag}-${crypto.randomUUID().slice(0, 8)}`
      const msg: MailboxMessage = { id, runId, from, to: recipient, topic, body, createdAt: now }
      const used = await dirSizeBytes(dirs.unread)
      if (used + payloadBytes > limits.maxUnreadBytes) {
        throw new Error(`Recipient "${recipient}" inbox quota exceeded (${limits.maxUnreadBytes} bytes).`)
      }
      return { file: path.join(dirs.unread, `${id}.json`), msg }
    }),
  )

  await Promise.all(pending.map((item) => writeJsonAtomic(item.file, item.msg)))
  return { deliveredTo: recipients, messageIds: pending.map((i) => i.msg.id) }
}

/** Atomically claim unread mail: unread -> .delivering -> processed (quarantines corrupt files). */
export async function claimUnreadMail(params: {
  root: string
  teamName: string
  recipient: string
  deliveringTtlMs?: number
}): Promise<MailboxMessage[]> {
  const { root, teamName, recipient, deliveringTtlMs = DEFAULT_LIMITS.deliveringTtlMs } = params
  const dirs = inboxDirs(root, teamName, recipient)

  let entries: string[]
  try {
    entries = await fs.readdir(dirs.unread)
  } catch (err) {
    if (isEnoent(err)) return []
    throw err
  }

  const now = Date.now()
  const candidates = new Set<string>()
  for (const name of entries) {
    if (name.startsWith(".delivering-") && name.endsWith(".json")) {
      const full = path.join(dirs.unread, name)
      const st = await fs.stat(full).catch(() => null)
      if (st && now - st.mtimeMs > deliveringTtlMs) {
        const recovered = name.slice(".delivering-".length)
        const ok = await fs.rename(full, path.join(dirs.unread, recovered)).then(() => true, () => false)
        if (ok) candidates.add(recovered)
      }
    } else if (!name.startsWith(".") && name.endsWith(".json")) {
      candidates.add(name)
    }
  }

  const messages: MailboxMessage[] = []
  for (const file of [...candidates].sort()) {
    const src = path.join(dirs.unread, file)
    const inflight = path.join(dirs.unread, `.delivering-${file}`)
    const claimed = await fs.rename(src, inflight).then(() => true, () => false)
    if (!claimed) continue

    const msg = await readJsonIfExists<MailboxMessage>(inflight, true)
    if (!msg) {
      // Quarantine corrupt messages instead of requeuing them into an infinite retry loop
      await fs.rename(inflight, path.join(dirs.unread, `.corrupt-${file}`)).catch(() => {})
      continue
    }

    messages.push(msg)
    await fs.mkdir(dirs.processed, { recursive: true })
    await fs.rename(inflight, path.join(dirs.processed, file)).catch(() => {})
  }
  return messages
}

export function formatMailBlock(messages: readonly MailboxMessage[]): string {
  if (messages.length === 0) return ""
  const lines = messages.map((m) => `- [${m.createdAt}] from **${m.from}**${m.topic ? ` (${m.topic})` : ""}:\n  ${m.body}`)
  return `### Unread Mailbox Messages\n${lines.join("\n")}`
}

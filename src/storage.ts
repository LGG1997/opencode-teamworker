import crypto from "node:crypto"
import fs from "node:fs/promises"
import path from "node:path"

const lockTails = new Map<string, Promise<void>>()

export function isEnoent(err: unknown): boolean {
  return (err as NodeJS.ErrnoException)?.code === "ENOENT"
}

/** Validate a directory/file identifier to reject empty values and path traversal. */
export function assertSafeName(value: string, label: string): string {
  const name = typeof value === "string" ? value.trim() : ""
  if (!name || name === "." || name === ".." || /[\\/\0]/.test(name)) {
    throw new Error(`Invalid ${label}: "${value}"`)
  }
  return name
}

export function hashKey(value: string): string {
  return crypto.createHash("sha256").update(value).digest("hex")
}

/** Serialize in-process read-modify-write operations by key to prevent concurrent overwrites. */
export async function withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = lockTails.get(key) ?? Promise.resolve()
  let release!: () => void
  const next = new Promise<void>((r) => { release = r })
  const tail = prev.then(() => next)
  lockTails.set(key, tail)

  await prev
  try {
    return await fn()
  } finally {
    release()
    if (lockTails.get(key) === tail) lockTails.delete(key)
  }
}

export async function readTextIfExists(file: string): Promise<string | undefined> {
  try {
    return await fs.readFile(file, "utf8")
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code
    if (code === "ENOENT" || code === "EISDIR") return undefined
    throw err
  }
}

export async function readJsonIfExists<T>(file: string, tolerateCorrupt = false): Promise<T | undefined> {
  const raw = await readTextIfExists(file)
  if (raw === undefined) return undefined
  try {
    return JSON.parse(raw) as T
  } catch (err) {
    if (tolerateCorrupt) return undefined
    throw new Error(`Corrupted JSON at "${file}": ${(err as Error).message}`)
  }
}

/** Atomically write text via a dot-prefixed temp file and rename; cleans up on error. */
export async function writeTextAtomic(file: string, content: string): Promise<void> {
  const dir = path.dirname(file)
  await fs.mkdir(dir, { recursive: true })
  const tmp = path.join(dir, `.${path.basename(file)}.tmp-${process.pid}-${crypto.randomUUID().slice(0, 8)}`)
  try {
    await fs.writeFile(tmp, content, "utf8")
    await fs.rename(tmp, file)
  } catch (err) {
    await fs.unlink(tmp).catch(() => {})
    throw err
  }
}

export const writeJsonAtomic = (file: string, data: unknown) =>
  writeTextAtomic(file, `${JSON.stringify(data, null, 2)}\n`)

export async function removeIfExists(file: string): Promise<void> {
  await fs.unlink(file).catch((err) => {
    if (!isEnoent(err)) throw err
  })
}

/** List sorted .json filenames in a directory, ignoring dot-prefixed temp/in-flight files. */
export async function listJsonFiles(dir: string): Promise<string[]> {
  try {
    return (await fs.readdir(dir)).filter((f) => !f.startsWith(".") && f.endsWith(".json")).sort()
  } catch (err) {
    if (isEnoent(err)) return []
    throw err
  }
}

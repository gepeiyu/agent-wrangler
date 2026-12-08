import { createHash, randomBytes } from 'node:crypto'
import { mkdir, open, readFile, rename, rm, stat } from 'node:fs/promises'
import path from 'node:path'
import { ToolRunError } from './types.js'

export const LOCKS_DIR_NAME = 'locks'
export const DEFAULT_METADATA_LOCK_STALE_MS = 30_000
const DEFAULT_INITIAL_RETRY_MS = 25
const DEFAULT_MAX_RETRY_MS = 150
const CORRUPT_LOCK_GRACE_MS = 1_500

export interface LockFilePayload {
  pid: number
  token: string
  createdAt: string
  key: string
}

export interface AcquireFileLockOptions {
  signal?: AbortSignal
  /** Max time to wait before throwing a lock timeout error. Undefined means wait indefinitely (until acquired or aborted). */
  waitTimeoutMs?: number
  /**
   * Consider an existing lock stale if its age exceeds `staleMs` (in addition to dead-PID checks).
   * Pass `null` (or `Infinity`) to rely purely on PID liveness (recommended for long-running slot/job locks).
   * Defaults to 30_000ms.
   */
  staleMs?: number | null
  initialRetryMs?: number
  maxRetryMs?: number
}

export interface FileLockHandle {
  lockPath: string
  token: string
  key: string
  release: () => Promise<void>
}

/**
 * Cross-platform PID liveness probe using `process.kill(pid, 0)`.
 * - `ESRCH` -> provably not alive (`false`)
 * - `EPERM` -> process exists under different privileges (`true`)
 */
export function isPidAlive(pid: number | undefined | null): boolean {
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) {
    return false
  }
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code
    if (code === 'EPERM') {
      return true
    }
    return false
  }
}

export function sanitizeLockName(key: string): string {
  const sanitized = key
    .replace(/[^a-zA-Z0-9_-]/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 48)
  return sanitized.length > 0 ? sanitized : 'lock'
}

/**
 * Compute `<stateDir>/locks/<sha256-prefix>-<sanitizedName>.lock` (REQ-JOB-01).
 */
export function getLockFilePath(stateDirPath: string, key: string): string {
  const hashPrefix = createHash('sha256').update(key).digest('hex').slice(0, 12)
  const sanitized = sanitizeLockName(key)
  return path.join(stateDirPath, LOCKS_DIR_NAME, `${hashPrefix}-${sanitized}.lock`)
}

function parseLockPayload(raw: string): LockFilePayload | null {
  try {
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null
    const obj = parsed as Record<string, unknown>
    if (
      typeof obj.pid !== 'number' ||
      !Number.isInteger(obj.pid) ||
      typeof obj.token !== 'string' ||
      obj.token.length === 0 ||
      typeof obj.createdAt !== 'string' ||
      typeof obj.key !== 'string'
    ) {
      return null
    }
    return {
      pid: obj.pid,
      token: obj.token,
      createdAt: obj.createdAt,
      key: obj.key,
    }
  } catch {
    return null
  }
}

async function readLockPayloadSafe(
  lockPath: string,
): Promise<{ exists: boolean; payload: LockFilePayload | null; mtimeMs?: number }> {
  try {
    const raw = await readFile(lockPath, 'utf8')
    const payload = parseLockPayload(raw)
    if (payload) {
      return { exists: true, payload }
    }
    const info = await stat(lockPath).catch(() => null)
    return { exists: true, payload: null, mtimeMs: info?.mtimeMs }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code
    if (code === 'ENOENT') {
      return { exists: false, payload: null }
    }
    return { exists: true, payload: null }
  }
}

async function tryReclaimStaleLock(
  lockPath: string,
  expectedToken: string | null,
): Promise<boolean> {
  // Re-verify before reclaiming so we never remove a freshly acquired lock from another process.
  const current = await readLockPayloadSafe(lockPath)
  if (!current.exists) {
    return true
  }
  if (expectedToken !== null) {
    if (!current.payload || current.payload.token !== expectedToken) {
      return false
    }
  } else if (current.payload !== null) {
    return false
  }

  const staleTmp = `${lockPath}.stale.${randomBytes(4).toString('hex')}`
  try {
    await rename(lockPath, staleTmp)
    await rm(staleTmp, { force: true }).catch(() => undefined)
    return true
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code
    if (code === 'ENOENT') {
      return true
    }
    // Windows fallback when rename races with a reader; re-verify token before unlink.
    if (process.platform === 'win32' && (code === 'EPERM' || code === 'EACCES' || code === 'EBUSY')) {
      const recheck = await readLockPayloadSafe(lockPath)
      if (!recheck.exists) return true
      if (expectedToken !== null && recheck.payload?.token === expectedToken) {
        await rm(lockPath, { force: true }).catch(() => undefined)
        return true
      }
      if (expectedToken === null && recheck.payload === null) {
        await rm(lockPath, { force: true }).catch(() => undefined)
        return true
      }
    }
    return false
  }
}

function abortableSleep(ms: number, signal: AbortSignal | undefined, key: string): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new ToolRunError('aborted', `Aborted while waiting for file lock "${key}"`))
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer)
      reject(new ToolRunError('aborted', `Aborted while waiting for file lock "${key}"`))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * Acquire an advisory cross-process lock file under `<stateDir>/locks/` using atomic `wx` creation,
 * dead-PID & stale-age reclamation, owner-token verification on release, and abortable jittered backoff.
 */
export async function acquireFileLock(
  stateDirPath: string,
  key: string,
  options: AcquireFileLockOptions = {},
): Promise<FileLockHandle> {
  const { signal, waitTimeoutMs } = options
  const staleMs = options.staleMs === undefined ? DEFAULT_METADATA_LOCK_STALE_MS : options.staleMs
  const initialRetryMs = Math.max(5, options.initialRetryMs ?? DEFAULT_INITIAL_RETRY_MS)
  const maxRetryMs = Math.max(initialRetryMs, options.maxRetryMs ?? DEFAULT_MAX_RETRY_MS)

  if (signal?.aborted) {
    throw new ToolRunError('aborted', `Aborted while waiting for file lock "${key}"`)
  }

  const lockPath = getLockFilePath(stateDirPath, key)
  const locksDir = path.dirname(lockPath)
  await mkdir(locksDir, { recursive: true })

  const token = randomBytes(16).toString('hex')
  const deadline =
    typeof waitTimeoutMs === 'number' && Number.isFinite(waitTimeoutMs)
      ? Date.now() + Math.max(0, waitTimeoutMs)
      : null
  let currentBackoff = initialRetryMs

  while (true) {
    if (signal?.aborted) {
      throw new ToolRunError('aborted', `Aborted while waiting for file lock "${key}"`)
    }

    const payload: LockFilePayload = {
      pid: process.pid,
      token,
      createdAt: new Date().toISOString(),
      key,
    }

    try {
      const fh = await open(lockPath, 'wx')
      try {
        await fh.writeFile(JSON.stringify(payload) + '\n', 'utf8')
      } catch (writeErr) {
        await fh.close().catch(() => undefined)
        await rm(lockPath, { force: true }).catch(() => undefined)
        throw writeErr
      }
      await fh.close()

      let released = false
      return {
        lockPath,
        token,
        key,
        release: async () => {
          if (released) return
          released = true
          const current = await readLockPayloadSafe(lockPath)
          if (!current.exists) return
          if (current.payload?.token === token) {
            await rm(lockPath, { force: true }).catch(() => undefined)
          }
        },
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code
      if (code === 'ENOENT') {
        await mkdir(locksDir, { recursive: true })
        continue
      }
      if (code !== 'EEXIST') {
        throw err
      }
    }

    // Lock exists — check for dead PID or stale age before sleeping.
    const existing = await readLockPayloadSafe(lockPath)
    if (!existing.exists) {
      continue
    }

    let reclaimed = false
    if (existing.payload) {
      const pidDead = !isPidAlive(existing.payload.pid)
      const createdMs = Date.parse(existing.payload.createdAt)
      const ageMs = Number.isFinite(createdMs) ? Date.now() - createdMs : Number.POSITIVE_INFINITY
      const expiredByAge =
        typeof staleMs === 'number' &&
        Number.isFinite(staleMs) &&
        staleMs > 0 &&
        ageMs > staleMs

      if (pidDead || expiredByAge) {
        reclaimed = await tryReclaimStaleLock(lockPath, existing.payload.token)
      }
    } else if (
      existing.mtimeMs !== undefined &&
      Date.now() - existing.mtimeMs > CORRUPT_LOCK_GRACE_MS
    ) {
      // Unreadable / half-written lock older than grace window — reclaim safely.
      reclaimed = await tryReclaimStaleLock(lockPath, null)
    }

    if (reclaimed) {
      continue
    }

    if (deadline !== null && Date.now() >= deadline) {
      throw new Error(
        `Timed out after ${waitTimeoutMs}ms waiting for cross-process lock "${key}" (${lockPath})`,
      )
    }

    const jitter = 0.75 + Math.random() * 0.5
    let delayMs = Math.min(maxRetryMs, Math.max(5, Math.round(currentBackoff * jitter)))
    if (deadline !== null) {
      delayMs = Math.min(delayMs, Math.max(1, deadline - Date.now()))
    }
    currentBackoff = Math.min(maxRetryMs, Math.round(currentBackoff * 1.5))

    await abortableSleep(delayMs, signal, key)
  }
}

export async function withFileLock<T>(
  stateDirPath: string,
  key: string,
  options: AcquireFileLockOptions,
  fn: () => Promise<T>,
): Promise<T> {
  const handle = await acquireFileLock(stateDirPath, key, options)
  try {
    return await fn()
  } finally {
    await handle.release()
  }
}

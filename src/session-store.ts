import { access, copyFile, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import type { SessionStoreData, SlotRecord } from './types.js'
import { ToolRunError } from './types.js'
import { normalizePathForCompare } from './workdir.js'

export const PRIMARY_STATE_DIR = '.agent-wrangler'
export const LEGACY_STATE_DIR = '.dsh-agent-wrangler'
export const STATE_DIR_NAME = PRIMARY_STATE_DIR
export const SESSIONS_FILE_NAME = 'sessions.json'

export interface ResolvedStateDir {
  dirName: string
  dirPath: string
  filePath: string
  isLegacy: boolean
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath)
    return true
  } catch {
    return false
  }
}

/**
 * Resolve project-local session state directory:
 * 1. Prefer `<workdir>/.agent-wrangler/sessions.json` if it exists.
 * 2. Otherwise reuse `<workdir>/.dsh-agent-wrangler/sessions.json` if it already exists
 *    (preserves sessions for existing projects migrated from DSH).
 * 3. For new projects, default to `<workdir>/.agent-wrangler/`.
 */
export async function resolveStateDir(workdir: string): Promise<ResolvedStateDir> {
  const primaryDir = path.join(workdir, PRIMARY_STATE_DIR)
  const primaryFile = path.join(primaryDir, SESSIONS_FILE_NAME)
  if (await fileExists(primaryFile)) {
    return {
      dirName: PRIMARY_STATE_DIR,
      dirPath: primaryDir,
      filePath: primaryFile,
      isLegacy: false,
    }
  }

  const legacyDir = path.join(workdir, LEGACY_STATE_DIR)
  const legacyFile = path.join(legacyDir, SESSIONS_FILE_NAME)
  if (await fileExists(legacyFile)) {
    return {
      dirName: LEGACY_STATE_DIR,
      dirPath: legacyDir,
      filePath: legacyFile,
      isLegacy: true,
    }
  }

  return {
    dirName: PRIMARY_STATE_DIR,
    dirPath: primaryDir,
    filePath: primaryFile,
    isLegacy: false,
  }
}

function createAbortError(context: string): ToolRunError {
  return new ToolRunError('aborted', `Aborted while waiting for ${context}`)
}

/**
 * Abort-aware per-key FIFO mutex. Waiters that abort while queued are removed
 * immediately without blocking on the active holder.
 */
class AbortableKeyedLock {
  private readonly states = new Map<
    string,
    { active: boolean; queue: Array<{ grant: () => void; reject: (err: Error) => void }> }
  >()

  async run<T>(key: string, signal: AbortSignal | undefined, fn: () => Promise<T>): Promise<T> {
    if (signal?.aborted) {
      throw createAbortError(`lock "${key}"`)
    }

    let state = this.states.get(key)
    if (!state) {
      state = { active: false, queue: [] }
      this.states.set(key, state)
    }

    if (state.active) {
      await new Promise<void>((resolve, reject) => {
        const entry = {
          grant: () => {
            signal?.removeEventListener('abort', onAbort)
            resolve()
          },
          reject: (err: Error) => {
            signal?.removeEventListener('abort', onAbort)
            reject(err)
          },
        }
        const onAbort = () => {
          const idx = state!.queue.indexOf(entry)
          if (idx >= 0) {
            state!.queue.splice(idx, 1)
          }
          if (!state!.active && state!.queue.length === 0) {
            this.states.delete(key)
          }
          reject(createAbortError(`lock "${key}"`))
        }
        signal?.addEventListener('abort', onAbort, { once: true })
        state!.queue.push(entry)
      })
    } else {
      state.active = true
    }

    try {
      return await fn()
    } finally {
      const next = state.queue.shift()
      if (next) {
        next.grant()
      } else {
        state.active = false
        this.states.delete(key)
      }
    }
  }
}

/**
 * Abort-aware per-workdir counting semaphore for bounding concurrent CLI calls.
 */
class AbortableKeyedSemaphore {
  private readonly states = new Map<
    string,
    { active: number; queue: Array<{ grant: () => void; reject: (err: Error) => void }> }
  >()

  async run<T>(
    key: string,
    limit: number,
    signal: AbortSignal | undefined,
    fn: () => Promise<T>,
  ): Promise<T> {
    if (signal?.aborted) {
      throw createAbortError(`workdir concurrency slot`)
    }
    const maxConcurrent = Math.max(1, limit)
    let state = this.states.get(key)
    if (!state) {
      state = { active: 0, queue: [] }
      this.states.set(key, state)
    }

    if (state.active >= maxConcurrent) {
      await new Promise<void>((resolve, reject) => {
        const entry = {
          grant: () => {
            signal?.removeEventListener('abort', onAbort)
            resolve()
          },
          reject: (err: Error) => {
            signal?.removeEventListener('abort', onAbort)
            reject(err)
          },
        }
        const onAbort = () => {
          const idx = state!.queue.indexOf(entry)
          if (idx >= 0) {
            state!.queue.splice(idx, 1)
          }
          if (state!.active === 0 && state!.queue.length === 0) {
            this.states.delete(key)
          }
          reject(createAbortError('workdir concurrency slot'))
        }
        signal?.addEventListener('abort', onAbort, { once: true })
        state!.queue.push(entry)
      })
    } else {
      state.active++
    }

    try {
      return await fn()
    } finally {
      const next = state.queue.shift()
      if (next) {
        // Transfer active slot directly to next waiter.
        next.grant()
      } else {
        state.active--
        if (state.active <= 0 && state.queue.length === 0) {
          this.states.delete(key)
        }
      }
    }
  }
}

const slotLocks = new AbortableKeyedLock()
const stateFileLocks = new AbortableKeyedLock()
const workdirSemaphores = new AbortableKeyedSemaphore()

export function withSlotLock<T>(
  workdir: string,
  slot: string,
  signal: AbortSignal | undefined,
  fn: () => Promise<T>,
): Promise<T> {
  const key = `${normalizePathForCompare(workdir)}\0${slot}`
  return slotLocks.run(key, signal, fn)
}

export function withWorkdirSemaphore<T>(
  workdir: string,
  maxConcurrent: number,
  signal: AbortSignal | undefined,
  fn: () => Promise<T>,
): Promise<T> {
  const key = normalizePathForCompare(workdir)
  return workdirSemaphores.run(key, maxConcurrent, signal, fn)
}

function emptyStore(): SessionStoreData {
  return { version: 1, slots: {} }
}

function parseStoreData(raw: unknown): SessionStoreData | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null
  const obj = raw as Record<string, unknown>
  if (obj.version !== 1) return null
  if (typeof obj.slots !== 'object' || obj.slots === null || Array.isArray(obj.slots)) return null
  return {
    version: 1,
    slots: { ...(obj.slots as Record<string, SlotRecord>) },
  }
}

async function readStoreWithRecovery(workdir: string): Promise<{
  data: SessionStoreData
  corruptedRecovered: boolean
  stateDir: ResolvedStateDir
}> {
  const stateDir = await resolveStateDir(workdir)
  let rawText: string
  try {
    rawText = await readFile(stateDir.filePath, 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return { data: emptyStore(), corruptedRecovered: false, stateDir }
    }
    throw err
  }

  try {
    const parsed: unknown = JSON.parse(rawText)
    const store = parseStoreData(parsed)
    if (store) {
      return { data: store, corruptedRecovered: false, stateDir }
    }
  } catch {
    // Fall through to backup recovery.
  }

  const bakPath = `${stateDir.filePath}.bak`
  try {
    await copyFile(stateDir.filePath, bakPath)
  } catch {
    // Best-effort backup.
  }
  return { data: emptyStore(), corruptedRecovered: true, stateDir }
}

export async function readSlot(
  workdir: string,
  slot: string,
): Promise<{ record: SlotRecord | undefined; corruptedRecovered: boolean; stateDirName: string }> {
  const { data, corruptedRecovered, stateDir } = await readStoreWithRecovery(workdir)
  return { record: data.slots[slot], corruptedRecovered, stateDirName: stateDir.dirName }
}

export async function listSlots(workdir: string): Promise<{
  stateDirName: string
  slots: Record<string, SlotRecord>
  corruptedRecovered: boolean
}> {
  const { data, corruptedRecovered, stateDir } = await readStoreWithRecovery(workdir)
  return {
    stateDirName: stateDir.dirName,
    slots: data.slots,
    corruptedRecovered,
  }
}

async function atomicRenameWithRetry(tmpPath: string, targetPath: string): Promise<void> {
  const maxAttempts = process.platform === 'win32' ? 5 : 1
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      await rename(tmpPath, targetPath)
      return
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code
      if (attempt < maxAttempts && (code === 'EPERM' || code === 'EACCES' || code === 'EBUSY')) {
        await new Promise((r) => setTimeout(r, attempt * 25))
        continue
      }
      throw err
    }
  }
}

export async function commitSlot(
  workdir: string,
  slot: string,
  record: SlotRecord | null,
): Promise<{ createdDir: boolean; stateDirName: string }> {
  const fileKey = normalizePathForCompare(workdir)
  return stateFileLocks.run(fileKey, undefined, async () => {
    const { data, stateDir } = await readStoreWithRecovery(workdir)
    let createdDir = false
    try {
      const created = await mkdir(stateDir.dirPath, { recursive: true })
      createdDir = created !== undefined
    } catch {
      await mkdir(stateDir.dirPath, { recursive: true })
    }

    if (record === null) {
      delete data.slots[slot]
    } else {
      data.slots[slot] = record
    }

    const tmpPath = path.join(stateDir.dirPath, `.sessions.${randomBytes(6).toString('hex')}.tmp`)
    try {
      await writeFile(tmpPath, JSON.stringify(data, null, 2) + '\n', 'utf8')
      await atomicRenameWithRetry(tmpPath, stateDir.filePath)
    } catch (err) {
      await rm(tmpPath, { force: true }).catch(() => undefined)
      throw err
    }

    return { createdDir, stateDirName: stateDir.dirName }
  })
}

export async function clearSlot(
  workdir: string,
  slot: string,
  signal?: AbortSignal,
): Promise<{ cleared: boolean; stateDirName: string }> {
  return withSlotLock(workdir, slot, signal, async () => {
    const { record, stateDirName } = await readSlot(workdir, slot)
    if (!record) {
      return { cleared: false, stateDirName }
    }
    const res = await commitSlot(workdir, slot, null)
    return { cleared: true, stateDirName: res.stateDirName }
  })
}

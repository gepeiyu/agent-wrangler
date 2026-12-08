import { access, copyFile, mkdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { DEFAULT_METADATA_LOCK_STALE_MS, getLockFilePath, isPidAlive, withFileLock } from './file-lock.js'
import type { SessionStoreData, SlotRecord } from './types.js'
import { ToolRunError } from './types.js'
import { isPathWithinRoot, normalizePathForCompare, tryResolveGitRepoRoot } from './workdir.js'

export const STATE_DIR_NAME = '.agent-wrangler'
export const SESSIONS_FILE_NAME = 'sessions.json'

export interface ResolvedStateDir {
  dirName: string
  stateRoot: string
  dirPath: string
  filePath: string
  relativeSubdir: string
}

export interface SessionKeyOptions {
  relativeSubdir?: string
  worktreeName?: string
}

/**
 * Construct a canonical session storage key supporting monorepo subdirectory scoping
 * and isolated worktree scoping (per specs/README.md & SPEC-001 REQ-WT-03).
 */
export function buildSessionKey(sessionSlot: string, options: SessionKeyOptions = {}): string {
  const worktreeSuffix = options.worktreeName ? `@wt:${options.worktreeName}` : ''
  const subdirPrefix = options.relativeSubdir ? `sub:${options.relativeSubdir}#` : ''
  return `${subdirPrefix}${sessionSlot}${worktreeSuffix}`
}

/**
 * Resolve the project-local state directory `<stateRoot>/.agent-wrangler/sessions.json`.
 *
 * Normative anchor rule (specs/README.md):
 * 1. If `workdir` is inside a Git repository AND the canonical `<repoRoot>` is within
 *    `allowedRoots`, `<stateRoot>` resolves to `<repoRoot>`.
 * 2. Otherwise (not a Git repo, `allowedRoots` not supplied, or `<repoRoot>` is outside
 *    `allowedRoots`), `<stateRoot>` remains `<workdir>` (preserving INV-02).
 * 3. When `<stateRoot>` resolves to `<repoRoot>` and `workdir !== repoRoot`,
 *    `relativeSubdir` holds the POSIX relative path for `sub:<rel>#` session scoping.
 */
export async function resolveStateDir(
  workdir: string,
  allowedRoots?: readonly string[],
): Promise<ResolvedStateDir> {
  const canonicalWorkdir = await realpath(workdir).catch(() => path.resolve(workdir))
  let stateRoot = canonicalWorkdir

  if (allowedRoots && allowedRoots.length > 0) {
    const canonicalRoots: string[] = []
    for (const root of allowedRoots) {
      try {
        canonicalRoots.push(await realpath(root))
      } catch {
        // Skip roots unavailable at runtime.
      }
    }

    if (canonicalRoots.length > 0) {
      const repoRoot = await tryResolveGitRepoRoot(canonicalWorkdir)
      if (
        repoRoot &&
        canonicalRoots.some((root) => isPathWithinRoot(repoRoot, root)) &&
        isPathWithinRoot(canonicalWorkdir, repoRoot)
      ) {
        stateRoot = repoRoot
      }
    }
  }

  let relativeSubdir = ''
  if (normalizePathForCompare(canonicalWorkdir) !== normalizePathForCompare(stateRoot)) {
    const rel = path.relative(stateRoot, canonicalWorkdir)
    if (rel && rel !== '.' && !rel.startsWith('..') && !path.isAbsolute(rel)) {
      relativeSubdir = rel.split(path.sep).join('/')
    }
  }

  const dirPath = path.join(stateRoot, STATE_DIR_NAME)
  const filePath = path.join(dirPath, SESSIONS_FILE_NAME)
  return {
    dirName: STATE_DIR_NAME,
    stateRoot,
    dirPath,
    filePath,
    relativeSubdir,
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

  async run<T>(
    key: string,
    signal: AbortSignal | undefined,
    fn: () => Promise<T>,
    options?: { nonBlocking?: boolean },
  ): Promise<T> {
    if (signal?.aborted) {
      throw createAbortError(`lock "${key}"`)
    }

    let state = this.states.get(key)
    if (!state) {
      state = { active: false, queue: [] }
      this.states.set(key, state)
    }

    if (state.active) {
      if (options?.nonBlocking) {
        throw new Error(`Lock "${key}" is currently held`)
      }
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

  isLocked(key: string): boolean {
    return this.states.get(key)?.active === true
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

  getActiveCount(key: string): number {
    return this.states.get(key)?.active ?? 0
  }
}

const slotLocks = new AbortableKeyedLock()
const worktreeLocks = new AbortableKeyedLock()
const stateFileLocks = new AbortableKeyedLock()
const workdirSemaphores = new AbortableKeyedSemaphore()

export class WorktreeBusyError extends Error {
  constructor(public readonly worktreeName: string) {
    super(
      `Refusing to clean up worktree "${worktreeName}": another worker is currently active in this worktree. Wait for it to finish or cancel the active job first.`,
    )
    this.name = 'WorktreeBusyError'
  }
}

export function withSlotLock<T>(
  workdir: string,
  slot: string,
  signal: AbortSignal | undefined,
  fn: () => Promise<T>,
): Promise<T> {
  const key = `${normalizePathForCompare(workdir)}\0${slot}`
  const stateDirPath = path.join(workdir, STATE_DIR_NAME)
  return slotLocks.run(key, signal, () =>
    withFileLock(stateDirPath, `slot:${slot}`, { signal, staleMs: null }, fn),
  )
}

export async function isWorktreeLockActive(
  stateRoot: string,
  worktreeName: string,
): Promise<boolean> {
  const key = `${normalizePathForCompare(stateRoot)}\0wt:${worktreeName}`
  if (worktreeLocks.isLocked(key)) {
    return true
  }
  const stateDirPath = path.join(stateRoot, STATE_DIR_NAME)
  const lockPath = getLockFilePath(stateDirPath, `wt:${worktreeName}`)
  try {
    const raw = await readFile(lockPath, 'utf8')
    const parsed = JSON.parse(raw) as { pid?: unknown }
    return typeof parsed.pid === 'number' && isPidAlive(parsed.pid)
  } catch {
    return false
  }
}

/**
 * Serialize cross-process and in-process access to a managed worktree by name (REQ-JOB-05).
 * Always acquire BEFORE `withSlotLock` (`wt:<name>` -> `slot:<key>` -> metadata locks)
 * to preserve strict lock ordering and prevent deadlocks.
 */
export async function withWorktreeLock<T>(
  stateRoot: string,
  worktreeName: string,
  signal: AbortSignal | undefined,
  fn: () => Promise<T>,
  options?: { nonBlocking?: boolean },
): Promise<T> {
  const key = `${normalizePathForCompare(stateRoot)}\0wt:${worktreeName}`
  const stateDirPath = path.join(stateRoot, STATE_DIR_NAME)
  try {
    return await worktreeLocks.run(
      key,
      signal,
      () =>
        withFileLock(
          stateDirPath,
          `wt:${worktreeName}`,
          {
            signal,
            staleMs: null,
            ...(options?.nonBlocking ? { waitTimeoutMs: 0 } : {}),
          },
          fn,
        ),
      { nonBlocking: options?.nonBlocking },
    )
  } catch (err) {
    if (
      options?.nonBlocking &&
      err instanceof Error &&
      (err.message.includes('is currently held') || err.message.includes('Timed out after 0ms'))
    ) {
      throw new WorktreeBusyError(worktreeName)
    }
    throw err
  }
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

export function getInProcessActiveCount(workdir: string): number {
  return workdirSemaphores.getActiveCount(normalizePathForCompare(workdir))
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

async function readStoreWithRecovery(
  workdir: string,
  allowedRoots?: readonly string[],
  preResolvedStateDir?: ResolvedStateDir,
): Promise<{
  data: SessionStoreData
  corruptedRecovered: boolean
  stateDir: ResolvedStateDir
}> {
  const stateDir = preResolvedStateDir ?? (await resolveStateDir(workdir, allowedRoots))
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
  allowedRoots?: readonly string[],
  preResolvedStateDir?: ResolvedStateDir,
): Promise<{ record: SlotRecord | undefined; corruptedRecovered: boolean; stateDirName: string }> {
  const { data, corruptedRecovered, stateDir } = await readStoreWithRecovery(
    workdir,
    allowedRoots,
    preResolvedStateDir,
  )
  return { record: data.slots[slot], corruptedRecovered, stateDirName: stateDir.dirName }
}

export async function listSlots(
  workdir: string,
  allowedRoots?: readonly string[],
): Promise<{
  stateDirName: string
  stateRoot: string
  slots: Record<string, SlotRecord>
  corruptedRecovered: boolean
}> {
  const { data, corruptedRecovered, stateDir } = await readStoreWithRecovery(workdir, allowedRoots)
  return {
    stateDirName: stateDir.dirName,
    stateRoot: stateDir.stateRoot,
    slots: data.slots,
    corruptedRecovered,
  }
}

export async function atomicRenameWithRetry(tmpPath: string, targetPath: string): Promise<void> {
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

async function dirExists(dirPath: string): Promise<boolean> {
  try {
    await access(dirPath)
    return true
  } catch {
    return false
  }
}

export async function commitSlot(
  workdir: string,
  slot: string,
  record: SlotRecord | null,
  allowedRoots?: readonly string[],
  preResolvedStateDir?: ResolvedStateDir,
): Promise<{ createdDir: boolean; stateDirName: string }> {
  const resolved = preResolvedStateDir ?? (await resolveStateDir(workdir, allowedRoots))
  const fileKey = normalizePathForCompare(resolved.stateRoot)
  return stateFileLocks.run(fileKey, undefined, async () => {
    const existedBefore = await dirExists(resolved.dirPath)
    return withFileLock(
      resolved.dirPath,
      'sessions',
      { staleMs: DEFAULT_METADATA_LOCK_STALE_MS },
      async () => {
        const { data, stateDir } = await readStoreWithRecovery(workdir, allowedRoots, resolved)
        let createdDir = !existedBefore
        try {
          const created = await mkdir(stateDir.dirPath, { recursive: true })
          if (created !== undefined) createdDir = true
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
      },
    )
  })
}

export async function clearSlot(
  workdir: string,
  slot: string,
  signal?: AbortSignal,
  allowedRoots?: readonly string[],
): Promise<{ cleared: boolean; stateDirName: string; resolvedSlotKey: string }> {
  const resolved = await resolveStateDir(workdir, allowedRoots)
  const targetSlotKey =
    resolved.relativeSubdir && !slot.startsWith('sub:')
      ? buildSessionKey(slot, { relativeSubdir: resolved.relativeSubdir })
      : slot
  return withSlotLock(resolved.stateRoot, targetSlotKey, signal, async () => {
    const { record, stateDirName } = await readSlot(workdir, targetSlotKey, allowedRoots, resolved)
    if (!record) {
      return { cleared: false, stateDirName, resolvedSlotKey: targetSlotKey }
    }
    const res = await commitSlot(workdir, targetSlotKey, null, allowedRoots, resolved)
    return { cleared: true, stateDirName: res.stateDirName, resolvedSlotKey: targetSlotKey }
  })
}

/**
 * Remove all worktree-scoped session records matching `*@wt:<worktreeName>` from
 * `<stateDir>/sessions.json` without affecting `isolation: "none"` slots or other worktrees.
 */
export async function clearWorktreeSlots(
  workdir: string,
  worktreeName: string,
  allowedRoots?: readonly string[],
): Promise<{ clearedSlots: string[]; stateDirName: string }> {
  const resolved = await resolveStateDir(workdir, allowedRoots)
  const fileKey = normalizePathForCompare(resolved.stateRoot)
  const suffix = `@wt:${worktreeName}`

  return stateFileLocks.run(fileKey, undefined, () =>
    withFileLock(
      resolved.dirPath,
      'sessions',
      { staleMs: DEFAULT_METADATA_LOCK_STALE_MS },
      async () => {
        const { data, stateDir } = await readStoreWithRecovery(workdir, allowedRoots)
        const matched = Object.keys(data.slots).filter((key) => key.endsWith(suffix))
        if (matched.length === 0) {
          return { clearedSlots: [], stateDirName: stateDir.dirName }
        }

        for (const key of matched) {
          delete data.slots[key]
        }

        await mkdir(stateDir.dirPath, { recursive: true })
        const tmpPath = path.join(stateDir.dirPath, `.sessions.${randomBytes(6).toString('hex')}.tmp`)
        try {
          await writeFile(tmpPath, JSON.stringify(data, null, 2) + '\n', 'utf8')
          await atomicRenameWithRetry(tmpPath, stateDir.filePath)
        } catch (err) {
          await rm(tmpPath, { force: true }).catch(() => undefined)
          throw err
        }

        return { clearedSlots: matched, stateDirName: stateDir.dirName }
      },
    ),
  )
}

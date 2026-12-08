import { spawn } from 'node:child_process'
import { closeSync, existsSync, openSync } from 'node:fs'
import { access, mkdir } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadConfig } from './config.js'
import {
  DEFAULT_METADATA_LOCK_STALE_MS,
  isPidAlive,
  withFileLock,
} from './file-lock.js'
import {
  consumeJobPromptHandoff,
  extractShortJobId,
  generateJobId,
  getJobLogPath,
  getJobRecord,
  getJobsDirPath,
  hasJobCancelMarker,
  isTerminalJobStatus,
  listJobRecordsAtStateDir,
  readJobRecordAtStateDir,
  removeJobCancelMarker,
  removeJobPromptHandoff,
  updateJobRecord,
  validateJobId,
  writeJobCancelMarker,
  writeJobPromptHandoff,
  writeJobRecordAtomic,
} from './job-store.js'
import { killPidTree } from './process.js'
import {
  STATE_DIR_NAME,
  getInProcessActiveCount,
  resolveStateDir,
} from './session-store.js'
import {
  ToolRunError,
  type IsolationMode,
  type JobRecord,
  type JobStatus,
  type VerificationSummary,
  type WranglerConfig,
} from './types.js'
import { resolveWorkdir, tryResolveGitRepoRoot } from './workdir.js'
import {
  WORKTREE_BRANCH_PREFIX,
  WORKTREES_DIR_NAME,
  computeVerificationSummary,
  inspectGitRepo,
  readWorktreeMetadataStore,
  validateWorktreeName,
  type GitRepoInspection,
} from './worktree.js'
import { executeWrangle } from './wrangler.js'

const CANCEL_POLL_INTERVAL_MS = 200
const DEFAULT_WAIT_POLL_MS = 200

export interface StartJobArgs {
  role: string
  workdir: string
  prompt: string
  resume?: boolean
  resetSession?: boolean
  isolation?: IsolationMode
  worktreeName?: string
  baseRef?: string
  keepWorktree?: boolean
}

export interface StartJobOptions {
  /** Resolved path to config.json passed explicitly to `__job-runner` (REQ-JOB-03). */
  configPath: string
  /** Optional CLI entrypoint override (defaults to `dist/cli.js`, injectable for unit tests). */
  cliEntrypoint?: string
  /** Optional Node executable override (defaults to `process.execPath`, injectable for tests). */
  execPath?: string
  signal?: AbortSignal
}

export interface StartJobResult {
  jobId: string
  status: JobStatus
  worktreeName?: string
  branch?: string
  logPath: string
  job: JobRecord
}

export interface CancelJobResult {
  job: JobRecord
  alreadyTerminal: boolean
}

export interface WaitForJobOptions {
  timeoutMs?: number
  pollIntervalMs?: number
  signal?: AbortSignal
}

export function resolveDefaultCliEntrypoint(): string {
  const here = path.dirname(fileURLToPath(import.meta.url))
  const sibling = path.resolve(here, 'cli.js')
  if (existsSync(sibling)) {
    return sibling
  }
  const distCandidate = path.resolve(here, '..', 'dist', 'cli.js')
  if (existsSync(distCandidate)) {
    return distCandidate
  }
  throw new Error(
    `Built CLI entrypoint not found (checked "${sibling}" and "${distCandidate}"). Run "npm run build" first.`,
  )
}

async function tryComputePartialWorktreeVerification(
  job: JobRecord,
  stateDirPath: string,
): Promise<VerificationSummary | undefined> {
  if (job.isolation !== 'worktree' || !job.worktreeName || !job.worktreePath) {
    return undefined
  }
  try {
    await access(job.worktreePath)
  } catch {
    return undefined
  }

  try {
    const repoRoot = path.dirname(stateDirPath)
    const metaStore = await readWorktreeMetadataStore(repoRoot)
    const meta = metaStore.worktrees[job.worktreeName]
    return await computeVerificationSummary({
      isolation: 'worktree',
      targetRoot: job.worktreePath,
      worktreeName: job.worktreeName,
      worktreePath: job.worktreePath,
      branch: job.branch ?? `${WORKTREE_BRANCH_PREFIX}${job.worktreeName}`,
      baseRef: meta?.baseRef ?? job.baseRef ?? 'HEAD',
      baseSha: meta?.baseSha,
    })
  } catch {
    return undefined
  }
}

/**
 * Start a daemonless async job by writing initial `queued` state + private `.prompt` handoff
 * under the workdir cross-process lock, then spawning a short-lived detached `__job-runner`
 * wrapper that exits immediately when its single worker finishes (REQ-JOB-03, REQ-JOB-05).
 */
export async function startJob(
  config: WranglerConfig,
  args: StartJobArgs,
  options: StartJobOptions,
): Promise<StartJobResult> {
  const role = config.rolesByName[args.role]
  if (!role) {
    const available = config.roles.map((r) => r.name).join(', ')
    throw new Error(`Unknown role: "${args.role}". Available roles: ${available}`)
  }

  const tool = config.toolsByName[role.tool]
  if (!tool) {
    throw new Error(`Role "${role.name}" references missing tool "${role.tool}"`)
  }

  if (
    args.isolation !== undefined &&
    args.isolation !== 'none' &&
    args.isolation !== 'worktree'
  ) {
    throw new Error(
      `Invalid isolation "${String(args.isolation)}": must be "none" or "worktree".`,
    )
  }

  const effectiveIsolation: IsolationMode =
    args.isolation ?? config.defaults.defaultIsolation ?? 'none'

  if (effectiveIsolation !== 'worktree') {
    const invalidParams: string[] = []
    if (args.worktreeName !== undefined) invalidParams.push('worktreeName')
    if (args.baseRef !== undefined) invalidParams.push('baseRef')
    if (args.keepWorktree !== undefined) invalidParams.push('keepWorktree')
    if (invalidParams.length > 0) {
      throw new Error(
        `Parameter(s) ${invalidParams.join(', ')} are only valid when effective isolation is "worktree" (got "${effectiveIsolation}").`,
      )
    }
  }

  const allowedRoots = config.security.canonicalAllowedRoots
  const canonicalWorkdir = await resolveWorkdir(args.workdir, allowedRoots)
  const resolvedConfigPath = path.resolve(options.configPath)

  let repoInfo: GitRepoInspection | null = null
  let stateRoot: string
  let stateDirPath: string

  if (effectiveIsolation === 'worktree') {
    repoInfo = await inspectGitRepo(canonicalWorkdir, allowedRoots, options.signal)
    stateRoot = repoInfo.repoRoot
    stateDirPath = path.join(stateRoot, STATE_DIR_NAME)
  } else {
    const stateDir = await resolveStateDir(canonicalWorkdir, allowedRoots)
    stateRoot = stateDir.stateRoot
    stateDirPath = stateDir.dirPath
  }

  const cliEntrypoint = options.cliEntrypoint ?? resolveDefaultCliEntrypoint()
  const nodeExecPath = options.execPath ?? process.execPath

  const explicitWorktreeName =
    effectiveIsolation === 'worktree' && args.worktreeName !== undefined
      ? validateWorktreeName(args.worktreeName)
      : undefined

  // Atomic TOCTOU-free reservation under workdir cross-process lock (REQ-JOB-01 & REQ-JOB-03).
  const initialRecord = await withFileLock(
    stateDirPath,
    'workdir',
    { staleMs: DEFAULT_METADATA_LOCK_STALE_MS, signal: options.signal },
    async () => {
      const activeJobs = await listJobRecordsAtStateDir(stateDirPath, {
        statusFilter: 'active',
        reconcile: true,
        signal: options.signal,
      })
      const inProcessActive = getInProcessActiveCount(stateRoot)
      const totalActive = activeJobs.length + inProcessActive
      if (totalActive >= config.defaults.maxConcurrentPerWorkdir) {
        const activeIds = activeJobs.map((j) => `${j.jobId}(${j.status})`).join(', ')
        const details = activeIds
          ? ` Active jobs: ${activeIds}`
          : ` (${inProcessActive} in-process synchronous run(s) active)`
        throw new Error(
          `Concurrency limit reached for workdir "${canonicalWorkdir}" (${totalActive}/${config.defaults.maxConcurrentPerWorkdir}).${details}. Wait for an active job to finish, cancel one, or raise defaults.maxConcurrentPerWorkdir.`,
        )
      }

      const now = new Date()
      const jobId = generateJobId(now)
      const effectiveWorktreeName =
        effectiveIsolation === 'worktree'
          ? (explicitWorktreeName ?? `job-${extractShortJobId(jobId)}`)
          : undefined

      const worktreePath =
        effectiveIsolation === 'worktree' && repoInfo && effectiveWorktreeName
          ? path.join(repoInfo.repoRoot, STATE_DIR_NAME, WORKTREES_DIR_NAME, effectiveWorktreeName)
          : undefined
      const effectiveCwd =
        worktreePath && repoInfo
          ? repoInfo.relativeSubdir
            ? path.join(worktreePath, repoInfo.relativeSubdir)
            : worktreePath
          : canonicalWorkdir
      const branch =
        effectiveIsolation === 'worktree' && effectiveWorktreeName
          ? `${WORKTREE_BRANCH_PREFIX}${effectiveWorktreeName}`
          : undefined

      const logPath = getJobLogPath(stateDirPath, jobId)
      const record: JobRecord = {
        version: 1,
        jobId,
        status: 'queued',
        role: role.name,
        tool: role.tool,
        access: role.access,
        workdir: canonicalWorkdir,
        effectiveCwd,
        sessionSlot: role.sessionSlot,
        isolation: effectiveIsolation,
        ...(effectiveWorktreeName ? { worktreeName: effectiveWorktreeName } : {}),
        ...(worktreePath ? { worktreePath } : {}),
        ...(branch ? { branch } : {}),
        ...(args.baseRef ? { baseRef: args.baseRef } : {}),
        createdAt: now.toISOString(),
        logPath,
      }

      await mkdir(getJobsDirPath(stateDirPath), { recursive: true })
      await writeJobPromptHandoff(stateDirPath, jobId, {
        prompt: args.prompt,
        ...(args.resume !== undefined ? { resume: args.resume } : {}),
        ...(args.resetSession !== undefined ? { resetSession: args.resetSession } : {}),
        ...(args.keepWorktree !== undefined ? { keepWorktree: args.keepWorktree } : {}),
      })
      try {
        await writeJobRecordAtomic(stateDirPath, record)
      } catch (err) {
        await removeJobPromptHandoff(stateDirPath, jobId)
        throw err
      }
      return record
    },
  )

  // Spawn short-lived detached wrapper with shell: false (INV-01, INV-03, REQ-JOB-03).
  let logFd: number | undefined
  const markSpawnFailed = async (err: unknown): Promise<never> => {
    const message = err instanceof Error ? err.message : String(err)
    await removeJobPromptHandoff(stateDirPath, initialRecord.jobId)
    await updateJobRecord(stateDirPath, initialRecord.jobId, (cur) => ({
      ...cur,
      status: 'failed',
      finishedAt: new Date().toISOString(),
      durationMs: Math.max(0, Date.now() - Date.parse(cur.createdAt)),
      reusedSession: cur.reusedSession ?? false,
      resumeFallback: cur.resumeFallback ?? false,
      truncated: cur.truncated ?? false,
      changedFilesCount: cur.changedFilesCount ?? 0,
      error: `Failed to spawn detached job wrapper: ${message}`,
    })).catch(() => undefined)
    throw new Error(`Failed to spawn detached job wrapper for "${initialRecord.jobId}": ${message}`)
  }

  let wrapperPid: number
  try {
    logFd = openSync(initialRecord.logPath, 'a')
    const child = spawn(
      nodeExecPath,
      [
        cliEntrypoint,
        '__job-runner',
        '--workdir',
        canonicalWorkdir,
        '--job-id',
        initialRecord.jobId,
        '--config',
        resolvedConfigPath,
      ],
      {
        cwd: canonicalWorkdir,
        shell: false,
        detached: true,
        windowsHide: true,
        stdio: ['ignore', logFd, logFd],
      },
    )

    if (typeof child.pid !== 'number') {
      const spawnErr = await new Promise<Error>((resolve) => {
        const timer = setTimeout(
          () => resolve(new Error('Detached wrapper failed to obtain a process ID')),
          2000,
        )
        timer.unref?.()
        child.once('error', (e) => {
          clearTimeout(timer)
          resolve(e)
        })
      })
      throw spawnErr
    }

    // Prevent unhandled error events if the child emits an async error later.
    child.on('error', () => {
      // Handled lazily by PID liveness reconciliation if wrapper fails post-spawn.
    })

    wrapperPid = child.pid
    child.unref()
  } catch (err) {
    if (logFd !== undefined) {
      try {
        closeSync(logFd)
      } catch {
        // ignore
      }
      logFd = undefined
    }
    return await markSpawnFailed(err)
  } finally {
    if (logFd !== undefined) {
      try {
        closeSync(logFd)
      } catch {
        // ignore
      }
    }
  }

  const updated =
    (await updateJobRecord(stateDirPath, initialRecord.jobId, (cur) => ({
      ...cur,
      wrapperPid: cur.wrapperPid ?? wrapperPid,
    }))) ?? { ...initialRecord, wrapperPid }

  return {
    jobId: updated.jobId,
    status: updated.status,
    ...(updated.worktreeName ? { worktreeName: updated.worktreeName } : {}),
    ...(updated.branch ? { branch: updated.branch } : {}),
    logPath: updated.logPath,
    job: updated,
  }
}

async function failEarlyDetachedJob(
  rawWorkdir: string,
  safeJobId: string,
  errorMessage: string,
): Promise<JobRecord | null> {
  const candidates = new Set<string>()
  const resolved = path.resolve(rawWorkdir)
  candidates.add(path.join(resolved, STATE_DIR_NAME))
  const repoRoot = await tryResolveGitRepoRoot(resolved)
  if (repoRoot) {
    candidates.add(path.join(repoRoot, STATE_DIR_NAME))
  }

  let updated: JobRecord | null = null
  for (const stateDirPath of candidates) {
    await removeJobPromptHandoff(stateDirPath, safeJobId)
    const rec = await updateJobRecord(stateDirPath, safeJobId, (cur) => ({
      ...cur,
      wrapperPid: process.pid,
      status: 'failed',
      finishedAt: new Date().toISOString(),
      durationMs: Math.max(0, Date.now() - Date.parse(cur.createdAt)),
      reusedSession: cur.reusedSession ?? false,
      resumeFallback: cur.resumeFallback ?? false,
      truncated: cur.truncated ?? false,
      changedFilesCount: cur.changedFilesCount ?? 0,
      error: errorMessage,
    })).catch(() => null)
    if (rec) {
      updated = rec
    }
  }
  return updated
}

/**
 * Entrypoint executed inside the short-lived detached `__job-runner` child process (REQ-JOB-03).
 * Runs one worker to completion (or timeout / cancellation), persists final state, and returns
 * so the wrapper process can exit immediately (`INV-03`).
 */
export async function runDetachedJob(params: {
  configPath: string
  workdir: string
  jobId: string
}): Promise<JobRecord | null> {
  const safeJobId = validateJobId(params.jobId)

  let loaded
  let canonicalWorkdir: string
  let stateDir
  try {
    loaded = await loadConfig(params.configPath)
    const allowedRoots = loaded.config.security.canonicalAllowedRoots
    canonicalWorkdir = await resolveWorkdir(params.workdir, allowedRoots)
    stateDir = await resolveStateDir(canonicalWorkdir, allowedRoots)
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    console.error(`[__job-runner] Failed to initialize job "${safeJobId}": ${message}`)
    return await failEarlyDetachedJob(
      params.workdir,
      safeJobId,
      `Failed to initialize job runner: ${message}`,
    )
  }

  const stateDirPath = stateDir.dirPath

  // Always read and immediately delete `<jobId>.prompt` in try/finally (REQ-JOB-03).
  let handoff
  try {
    handoff = await consumeJobPromptHandoff(stateDirPath, safeJobId)
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    return await updateJobRecord(stateDirPath, safeJobId, (cur) => ({
      ...cur,
      wrapperPid: process.pid,
      status: 'failed',
      finishedAt: new Date().toISOString(),
      durationMs: Math.max(0, Date.now() - Date.parse(cur.createdAt)),
      reusedSession: cur.reusedSession ?? false,
      resumeFallback: cur.resumeFallback ?? false,
      truncated: cur.truncated ?? false,
      changedFilesCount: cur.changedFilesCount ?? 0,
      error: `Failed to read job prompt handoff: ${message}`,
    }))
  }

  const existing = await readJobRecordAtStateDir(stateDirPath, safeJobId)
  if (!existing) {
    throw new Error(`Job record "${safeJobId}" not found under ${stateDirPath}`)
  }
  if (isTerminalJobStatus(existing.status)) {
    return existing
  }

  if (await hasJobCancelMarker(stateDirPath, safeJobId)) {
    const cancelledRecord = await updateJobRecord(stateDirPath, safeJobId, (cur) => ({
      ...cur,
      wrapperPid: process.pid,
      status: 'cancelled',
      finishedAt: new Date().toISOString(),
      durationMs: Math.max(0, Date.now() - Date.parse(cur.createdAt)),
      reusedSession: cur.reusedSession ?? false,
      resumeFallback: cur.resumeFallback ?? false,
      truncated: cur.truncated ?? false,
      changedFilesCount: cur.changedFilesCount ?? 0,
      error: 'Job cancelled before worker started',
    }))
    await removeJobCancelMarker(stateDirPath, safeJobId)
    return cancelledRecord
  }

  // Record live wrapperPid while still `queued`; transition `queued -> running` once the cross-process
  // slot lock is acquired (REQ-JOB-03) so serialized jobs accurately remain `queued` while waiting.
  const queuedWithPid = await updateJobRecord(stateDirPath, safeJobId, (cur) => ({
    ...cur,
    wrapperPid: process.pid,
  }))
  if (!queuedWithPid || isTerminalJobStatus(queuedWithPid.status)) {
    return queuedWithPid
  }

  let activeRecord: JobRecord = queuedWithPid
  let startedMs = Date.now()

  const ac = new AbortController()
  let cancelRequested = false
  let currentWorkerPid: number | undefined
  let workerPidWriteChain: Promise<unknown> = Promise.resolve()

  const triggerCancel = () => {
    if (cancelRequested) return
    cancelRequested = true
    ac.abort(new Error('Job cancelled'))
    if (currentWorkerPid !== undefined) {
      void killPidTree(currentWorkerPid)
    }
  }

  const onSigTerm = () => triggerCancel()
  const onSigInt = () => triggerCancel()
  process.on('SIGTERM', onSigTerm)
  process.on('SIGINT', onSigInt)

  const cancelPollTimer = setInterval(() => {
    void hasJobCancelMarker(stateDirPath, safeJobId).then((marked) => {
      if (marked) triggerCancel()
    })
  }, CANCEL_POLL_INTERVAL_MS)
  cancelPollTimer.unref?.()

  const cleanupSignalHooks = () => {
    clearInterval(cancelPollTimer)
    process.off('SIGTERM', onSigTerm)
    process.off('SIGINT', onSigInt)
  }

  try {
    const result = await executeWrangle(
      loaded.config,
      {
        role: activeRecord.role,
        workdir: activeRecord.workdir,
        prompt: handoff.prompt,
        resume: handoff.resume,
        resetSession: handoff.resetSession,
        isolation: activeRecord.isolation,
        worktreeName: activeRecord.worktreeName,
        baseRef: activeRecord.baseRef,
        keepWorktree: handoff.keepWorktree,
      },
      ac.signal,
      {
        skipWorkdirSemaphore: true,
        onSlotLockAcquired: async () => {
          if (cancelRequested || ac.signal.aborted || (await hasJobCancelMarker(stateDirPath, safeJobId))) {
            triggerCancel()
            throw new ToolRunError('aborted', 'Job cancelled before worker started')
          }
          startedMs = Date.now()
          const startedAt = new Date(startedMs).toISOString()
          const transitioned = await updateJobRecord(stateDirPath, safeJobId, (cur) => ({
            ...cur,
            status: 'running',
            wrapperPid: process.pid,
            startedAt: cur.startedAt ?? startedAt,
          }))
          if (!transitioned || isTerminalJobStatus(transitioned.status)) {
            triggerCancel()
            throw new ToolRunError('aborted', 'Job reached terminal state before worker started')
          }
          activeRecord = transitioned
        },
        onSpawn: (pid) => {
          currentWorkerPid = pid
          if (cancelRequested || ac.signal.aborted) {
            void killPidTree(pid)
            return
          }
          workerPidWriteChain = workerPidWriteChain.then(() =>
            updateJobRecord(stateDirPath, safeJobId, (cur) => ({
              ...cur,
              workerPid: pid,
            })).catch(() => undefined),
          )
        },
      },
    )

    await workerPidWriteChain
    const finishedAt = new Date().toISOString()
    const resolvedEffectiveCwd =
      result.verification?.worktreePath && activeRecord.isolation === 'worktree'
        ? stateDir.relativeSubdir
          ? path.join(result.verification.worktreePath, ...stateDir.relativeSubdir.split('/'))
          : result.verification.worktreePath
        : activeRecord.effectiveCwd
    const finalRecord = await updateJobRecord(stateDirPath, safeJobId, (cur) => ({
      ...cur,
      status: 'succeeded',
      wrapperPid: process.pid,
      ...(currentWorkerPid !== undefined ? { workerPid: currentWorkerPid } : {}),
      effectiveCwd: resolvedEffectiveCwd,
      ...(result.verification?.worktreePath ? { worktreePath: result.verification.worktreePath } : {}),
      ...(result.verification?.branch ? { branch: result.verification.branch } : {}),
      finishedAt,
      durationMs: result.durationMs,
      exitCode: 0,
      sessionId: result.sessionId,
      reusedSession: result.reusedSession,
      resumeFallback: result.resumeFallback,
      truncated: result.truncated,
      changedFilesCount: result.verification?.changedFilesCount ?? 0,
      ...(result.reportPath ? { reportPath: result.reportPath } : {}),
      ...(result.verification ? { verification: result.verification } : {}),
      summary: result.output,
    }))
    await removeJobCancelMarker(stateDirPath, safeJobId)
    return finalRecord
  } catch (err) {
    await workerPidWriteChain
    const isCancelMarked = cancelRequested || (await hasJobCancelMarker(stateDirPath, safeJobId))
    let terminalStatus: JobStatus = 'failed'
    let exitCode: number | null | undefined

    if (isCancelMarked || (err instanceof ToolRunError && err.kind === 'aborted')) {
      terminalStatus = 'cancelled'
    } else if (err instanceof ToolRunError && err.kind === 'timeout') {
      terminalStatus = 'timed_out'
    } else if (err instanceof ToolRunError && err.exitCode !== undefined) {
      exitCode = err.exitCode
    }

    const partialVerification = await tryComputePartialWorktreeVerification(
      activeRecord,
      stateDirPath,
    )
    const finishedAt = new Date().toISOString()
    const durationMs = Math.max(0, Date.now() - startedMs)
    const errorMessage =
      terminalStatus === 'cancelled'
        ? 'Job cancelled'
        : err instanceof Error
          ? err.message
          : String(err)

    const finalRecord = await updateJobRecord(stateDirPath, safeJobId, (cur) => ({
      ...cur,
      status: terminalStatus,
      wrapperPid: process.pid,
      ...(currentWorkerPid !== undefined ? { workerPid: currentWorkerPid } : {}),
      finishedAt,
      durationMs,
      reusedSession: cur.reusedSession ?? false,
      resumeFallback: cur.resumeFallback ?? false,
      truncated: cur.truncated ?? false,
      changedFilesCount: partialVerification?.changedFilesCount ?? cur.changedFilesCount ?? 0,
      ...(exitCode !== undefined ? { exitCode } : {}),
      ...(partialVerification ? { verification: partialVerification } : {}),
      error: errorMessage,
    }))
    await removeJobCancelMarker(stateDirPath, safeJobId)
    return finalRecord
  } finally {
    cleanupSignalHooks()
  }
}

/**
 * Cancel an active job by writing `.cancel`, killing worker tree first then wrapper tree via
 * `killPidTree`, and marking the job `cancelled` under lock if not already terminal (REQ-JOB-04).
 */
export async function cancelJob(
  workdir: string,
  allowedRoots: readonly string[],
  jobId: string,
  signal?: AbortSignal,
): Promise<CancelJobResult> {
  const canonicalWorkdir = await resolveWorkdir(workdir, allowedRoots)
  const safeId = validateJobId(jobId)
  const { job: initial, stateDir } = await getJobRecord(canonicalWorkdir, allowedRoots, safeId, {
    reconcile: true,
    signal,
  })

  if (!initial) {
    throw new Error(`Job "${safeId}" not found for workdir "${canonicalWorkdir}".`)
  }
  if (isTerminalJobStatus(initial.status)) {
    return { job: initial, alreadyTerminal: true }
  }

  // 1. Write cancel marker first (reliable on both Windows and POSIX).
  await writeJobCancelMarker(stateDir.dirPath, safeId)

  // Re-read in case workerPid was just populated.
  const latest = (await readJobRecordAtStateDir(stateDir.dirPath, safeId)) ?? initial

  // 2. Kill worker tree first, then wrapper tree.
  if (latest.workerPid !== undefined && isPidAlive(latest.workerPid)) {
    await killPidTree(latest.workerPid)
  }
  if (latest.wrapperPid !== undefined && isPidAlive(latest.wrapperPid)) {
    await killPidTree(latest.wrapperPid)
  }

  const partialVerification = await tryComputePartialWorktreeVerification(latest, stateDir.dirPath)
  const finishedAt = new Date().toISOString()

  // 3. Mark cancelled under per-job lock (no-op if wrapper already wrote a terminal state).
  const finalRecord = await updateJobRecord(
    stateDir.dirPath,
    safeId,
    (cur) => {
      if (isTerminalJobStatus(cur.status)) return null
      const startMs = Date.parse(cur.startedAt ?? cur.createdAt)
      return {
        ...cur,
        status: 'cancelled',
        finishedAt,
        durationMs: Number.isFinite(startMs) ? Math.max(0, Date.now() - startMs) : 0,
        reusedSession: cur.reusedSession ?? false,
        resumeFallback: cur.resumeFallback ?? false,
        truncated: cur.truncated ?? false,
        changedFilesCount: partialVerification?.changedFilesCount ?? cur.changedFilesCount ?? 0,
        ...(partialVerification ? { verification: partialVerification } : {}),
        error: 'Job cancelled by caller',
      }
    },
    { signal },
  )

  await removeJobPromptHandoff(stateDir.dirPath, safeId)
  await removeJobCancelMarker(stateDir.dirPath, safeId)

  const resolved = finalRecord ?? latest
  return {
    job: resolved,
    alreadyTerminal: resolved.status !== 'cancelled',
  }
}

/**
 * Poll a job on demand (with PID liveness reconciliation) until it reaches a terminal state,
 * `timeoutMs` elapses, or `signal` is aborted.
 */
export async function waitForJob(
  workdir: string,
  allowedRoots: readonly string[],
  jobId: string,
  options: WaitForJobOptions = {},
): Promise<JobRecord | null> {
  const canonicalWorkdir = await resolveWorkdir(workdir, allowedRoots)
  const safeId = validateJobId(jobId)
  const pollIntervalMs = Math.max(25, options.pollIntervalMs ?? DEFAULT_WAIT_POLL_MS)
  const timeoutMs = options.timeoutMs ?? 0
  const deadline = timeoutMs > 0 ? Date.now() + timeoutMs : null

  while (true) {
    const { job } = await getJobRecord(canonicalWorkdir, allowedRoots, safeId, {
      reconcile: true,
      signal: options.signal,
    })
    if (!job || isTerminalJobStatus(job.status)) {
      return job
    }
    if (deadline === null || Date.now() >= deadline) {
      return job
    }
    if (options.signal?.aborted) {
      return job
    }

    const sleepMs = Math.min(pollIntervalMs, Math.max(10, deadline - Date.now()))
    await new Promise<void>((resolve) => {
      const onAbort = () => {
        clearTimeout(timer)
        resolve()
      }
      const timer = setTimeout(() => {
        options.signal?.removeEventListener('abort', onAbort)
        resolve()
      }, sleepMs)
      options.signal?.addEventListener('abort', onAbort, { once: true })
    })
  }
}

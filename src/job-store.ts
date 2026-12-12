import { randomBytes } from 'node:crypto'
import { access, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { DEFAULT_METADATA_LOCK_STALE_MS, isPidAlive, withFileLock } from './file-lock.js'
import { REPORTS_DIR_NAME, formatReportTimestamp } from './reports.js'
import { atomicRenameWithRetry, resolveStateDir, type ResolvedStateDir } from './session-store.js'
import type { HandoffMode, JobRecord, JobStatus } from './types.js'
import { normalizePathForCompare } from './workdir.js'

export const JOBS_DIR_NAME = 'jobs'
export const QUEUED_STALE_RECONCILE_MS = 15_000
export const DEFAULT_JOB_RETENTION_HOURS = 168

const JOB_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{3,79}$/

export const TERMINAL_JOB_STATUSES: ReadonlySet<JobStatus> = new Set([
  'succeeded',
  'failed',
  'timed_out',
  'cancelled',
])

export const ACTIVE_JOB_STATUSES: ReadonlySet<JobStatus> = new Set(['queued', 'running'])

export type JobStatusFilter = 'all' | 'active' | 'terminal'

export interface JobPromptHandoff {
  prompt: string
  resume?: boolean
  resetSession?: boolean
  keepWorktree?: boolean
  taskId?: string
  fromSteps?: number[]
  contextFiles?: string[]
  handoffMode?: HandoffMode
}

export interface ReconcileJobOptions {
  queuedGraceMs?: number
  nowMs?: number
  signal?: AbortSignal
}

export interface PruneJobsOptions {
  olderThanHours?: number
  allTerminal?: boolean
  includeReports?: boolean
  nowMs?: number
  signal?: AbortSignal
}

export interface PruneJobsResult {
  pruned: string[]
  kept: number
  skippedActive: number
  prunedReports: string[]
}

export function isTerminalJobStatus(status: JobStatus): boolean {
  return TERMINAL_JOB_STATUSES.has(status)
}

export function isActiveJobStatus(status: JobStatus): boolean {
  return ACTIVE_JOB_STATUSES.has(status)
}

/**
 * Generate a unique, sortable, filesystem-safe jobId: `job-<YYYYMMDD-HHMMSS>-<6-hex>` (REQ-JOB-02).
 */
export function generateJobId(
  now: Date = new Date(),
  shortHex: string = randomBytes(3).toString('hex'),
): string {
  return `job-${formatReportTimestamp(now)}-${shortHex}`
}

/**
 * Extract the short suffix from a jobId (e.g. `job-20261208-120000-a1b2c3` -> `a1b2c3`)
 * for auto-allocated worktree naming `job-<shortJobId>` (REQ-JOB-05).
 */
export function extractShortJobId(jobId: string): string {
  const parts = jobId.split('-')
  const tail = parts[parts.length - 1]
  if (tail && /^[a-zA-Z0-9]{4,16}$/.test(tail)) {
    return tail.toLowerCase()
  }
  return jobId.replace(/[^a-zA-Z0-9]/g, '').slice(-8).toLowerCase() || 'async'
}

export function validateJobId(jobId: string): string {
  const trimmed = jobId.trim()
  if (!JOB_ID_RE.test(trimmed) || trimmed.includes('..') || trimmed.includes('/') || trimmed.includes('\\')) {
    throw new Error(
      `Invalid jobId "${jobId}": must match ${JOB_ID_RE.source} without path separators.`,
    )
  }
  return trimmed
}

export function getJobsDirPath(stateDirPath: string): string {
  return path.join(stateDirPath, JOBS_DIR_NAME)
}

export function getJobRecordPath(stateDirPath: string, jobId: string): string {
  const safeId = validateJobId(jobId)
  return path.join(getJobsDirPath(stateDirPath), `${safeId}.json`)
}

export function getJobLogPath(stateDirPath: string, jobId: string): string {
  const safeId = validateJobId(jobId)
  return path.join(getJobsDirPath(stateDirPath), `${safeId}.log`)
}

export function getJobPromptPath(stateDirPath: string, jobId: string): string {
  const safeId = validateJobId(jobId)
  return path.join(getJobsDirPath(stateDirPath), `${safeId}.prompt`)
}

export function getJobCancelPath(stateDirPath: string, jobId: string): string {
  const safeId = validateJobId(jobId)
  return path.join(getJobsDirPath(stateDirPath), `${safeId}.cancel`)
}

function isValidJobRecord(raw: unknown): raw is JobRecord {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return false
  const obj = raw as Record<string, unknown>
  return (
    obj.version === 1 &&
    typeof obj.jobId === 'string' &&
    typeof obj.status === 'string' &&
    typeof obj.role === 'string' &&
    typeof obj.tool === 'string' &&
    typeof obj.workdir === 'string' &&
    typeof obj.effectiveCwd === 'string' &&
    typeof obj.sessionSlot === 'string' &&
    typeof obj.createdAt === 'string' &&
    typeof obj.logPath === 'string'
  )
}

export async function readJobRecordAtStateDir(
  stateDirPath: string,
  jobId: string,
): Promise<JobRecord | null> {
  const recordPath = getJobRecordPath(stateDirPath, jobId)
  try {
    const raw = await readFile(recordPath, 'utf8')
    const parsed: unknown = JSON.parse(raw)
    return isValidJobRecord(parsed) ? parsed : null
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code
    if (code === 'ENOENT') return null
    return null
  }
}

export async function writeJobRecordAtomic(
  stateDirPath: string,
  record: JobRecord,
): Promise<void> {
  const jobsDir = getJobsDirPath(stateDirPath)
  await mkdir(jobsDir, { recursive: true })
  const recordPath = getJobRecordPath(stateDirPath, record.jobId)
  const tmpPath = path.join(jobsDir, `.${record.jobId}.${randomBytes(4).toString('hex')}.tmp`)
  try {
    await writeFile(tmpPath, JSON.stringify(record, null, 2) + '\n', 'utf8')
    await atomicRenameWithRetry(tmpPath, recordPath)
  } catch (err) {
    await rm(tmpPath, { force: true }).catch(() => undefined)
    throw err
  }
}

/**
 * Update a JobRecord under a per-job cross-process lock, strictly enforcing terminal state
 * immutability (REQ-JOB-02): once a job reaches `succeeded`, `failed`, `timed_out`, or `cancelled`,
 * subsequent updates are ignored and the existing terminal record is returned unchanged.
 */
export async function updateJobRecord(
  stateDirPath: string,
  jobId: string,
  updater: (current: JobRecord) => JobRecord | null,
  options?: { signal?: AbortSignal },
): Promise<JobRecord | null> {
  const safeId = validateJobId(jobId)
  return withFileLock(
    stateDirPath,
    `job:${safeId}`,
    { staleMs: DEFAULT_METADATA_LOCK_STALE_MS, signal: options?.signal },
    async () => {
      const current = await readJobRecordAtStateDir(stateDirPath, safeId)
      if (!current) return null
      if (isTerminalJobStatus(current.status)) {
        return current
      }
      const next = updater(current)
      if (!next) {
        return current
      }
      await writeJobRecordAtomic(stateDirPath, next)
      return next
    },
  )
}

/**
 * Write private prompt handoff file `<stateDir>/jobs/<jobId>.prompt` with `mode: 0o600` (REQ-JOB-03).
 */
export async function writeJobPromptHandoff(
  stateDirPath: string,
  jobId: string,
  handoff: JobPromptHandoff,
): Promise<string> {
  const jobsDir = getJobsDirPath(stateDirPath)
  await mkdir(jobsDir, { recursive: true })
  const promptPath = getJobPromptPath(stateDirPath, jobId)
  await writeFile(promptPath, JSON.stringify(handoff), { encoding: 'utf8', mode: 0o600 })
  return promptPath
}

/**
 * Read and immediately unlink `<stateDir>/jobs/<jobId>.prompt` inside a `try/finally` block
 * so raw prompts are never left permanently on disk (REQ-JOB-03).
 */
export async function consumeJobPromptHandoff(
  stateDirPath: string,
  jobId: string,
): Promise<JobPromptHandoff> {
  const promptPath = getJobPromptPath(stateDirPath, jobId)
  try {
    const raw = await readFile(promptPath, 'utf8')
    try {
      const parsed: unknown = JSON.parse(raw)
      if (
        typeof parsed === 'object' &&
        parsed !== null &&
        !Array.isArray(parsed) &&
        typeof (parsed as Record<string, unknown>).prompt === 'string'
      ) {
        const obj = parsed as Record<string, unknown>
        const handoffMode =
          obj.handoffMode === 'excerpt' || obj.handoffMode === 'pointer' || obj.handoffMode === 'none'
            ? obj.handoffMode
            : undefined
        const fromSteps = Array.isArray(obj.fromSteps)
          ? obj.fromSteps.filter((n): n is number => typeof n === 'number' && Number.isInteger(n))
          : undefined
        const contextFiles = Array.isArray(obj.contextFiles)
          ? obj.contextFiles.filter((f): f is string => typeof f === 'string')
          : undefined
        return {
          prompt: obj.prompt as string,
          ...(typeof obj.resume === 'boolean' ? { resume: obj.resume } : {}),
          ...(typeof obj.resetSession === 'boolean' ? { resetSession: obj.resetSession } : {}),
          ...(typeof obj.keepWorktree === 'boolean' ? { keepWorktree: obj.keepWorktree } : {}),
          ...(typeof obj.taskId === 'string' ? { taskId: obj.taskId } : {}),
          ...(fromSteps && fromSteps.length > 0 ? { fromSteps } : {}),
          ...(contextFiles && contextFiles.length > 0 ? { contextFiles } : {}),
          ...(handoffMode ? { handoffMode } : {}),
        }
      }
    } catch {
      // Fall back to treating raw content as plain prompt text.
    }
    return { prompt: raw }
  } finally {
    await rm(promptPath, { force: true }).catch(() => undefined)
  }
}

export async function removeJobPromptHandoff(stateDirPath: string, jobId: string): Promise<void> {
  await rm(getJobPromptPath(stateDirPath, jobId), { force: true }).catch(() => undefined)
}

export async function writeJobCancelMarker(stateDirPath: string, jobId: string): Promise<string> {
  const jobsDir = getJobsDirPath(stateDirPath)
  await mkdir(jobsDir, { recursive: true })
  const cancelPath = getJobCancelPath(stateDirPath, jobId)
  await writeFile(cancelPath, new Date().toISOString() + '\n', 'utf8')
  return cancelPath
}

export async function hasJobCancelMarker(stateDirPath: string, jobId: string): Promise<boolean> {
  try {
    await access(getJobCancelPath(stateDirPath, jobId))
    return true
  } catch {
    return false
  }
}

export async function removeJobCancelMarker(stateDirPath: string, jobId: string): Promise<void> {
  await rm(getJobCancelPath(stateDirPath, jobId), { force: true }).catch(() => undefined)
}

/**
 * On-demand PID liveness check & crash reconciliation for a single job (REQ-JOB-04).
 */
export async function reconcileJobRecordAtStateDir(
  stateDirPath: string,
  jobId: string,
  options: ReconcileJobOptions = {},
): Promise<JobRecord | null> {
  const current = await readJobRecordAtStateDir(stateDirPath, jobId)
  if (!current || isTerminalJobStatus(current.status)) {
    return current
  }

  const nowMs = options.nowMs ?? Date.now()
  const queuedGraceMs = options.queuedGraceMs ?? QUEUED_STALE_RECONCILE_MS

  if (current.status === 'queued') {
    const createdMs = Date.parse(current.createdAt)
    const ageMs = Number.isFinite(createdMs) ? nowMs - createdMs : queuedGraceMs + 1
    const wrapperAlive = current.wrapperPid !== undefined && isPidAlive(current.wrapperPid)
    if (ageMs <= queuedGraceMs || wrapperAlive) {
      return current
    }

    // Re-read once to eliminate race where wrapper just transitioned the job.
    const reread = await readJobRecordAtStateDir(stateDirPath, jobId)
    if (!reread || reread.status !== 'queued') {
      return reread
    }
    if (reread.wrapperPid !== undefined && isPidAlive(reread.wrapperPid)) {
      return reread
    }

    const updated = await updateJobRecord(
      stateDirPath,
      jobId,
      (fresh) => {
        if (fresh.status !== 'queued') return null
        if (fresh.wrapperPid !== undefined && isPidAlive(fresh.wrapperPid)) return null
        const startMs = Date.parse(fresh.createdAt)
        return {
          ...fresh,
          status: 'failed',
          finishedAt: new Date(nowMs).toISOString(),
          durationMs: Number.isFinite(startMs) ? Math.max(0, nowMs - startMs) : 0,
          reusedSession: fresh.reusedSession ?? false,
          resumeFallback: fresh.resumeFallback ?? false,
          truncated: fresh.truncated ?? false,
          changedFilesCount: fresh.changedFilesCount ?? 0,
          error: 'Job wrapper exited before starting worker',
        }
      },
      { signal: options.signal },
    )
    if (updated?.status === 'failed') {
      await removeJobPromptHandoff(stateDirPath, jobId)
    }
    return updated
  }

  // status === 'running'
  const wrapperPid = current.wrapperPid
  if (wrapperPid !== undefined && isPidAlive(wrapperPid)) {
    return current
  }

  // Re-read once to eliminate race where wrapper finished right between read and liveness check.
  const reread = await readJobRecordAtStateDir(stateDirPath, jobId)
  if (!reread || reread.status !== 'running') {
    return reread
  }
  if (reread.wrapperPid !== undefined && isPidAlive(reread.wrapperPid)) {
    return reread
  }

  const deadPid = reread.wrapperPid ?? wrapperPid ?? 0
  const updated = await updateJobRecord(
    stateDirPath,
    jobId,
    (fresh) => {
      if (fresh.status !== 'running') return null
      if (fresh.wrapperPid !== undefined && isPidAlive(fresh.wrapperPid)) return null
      const baseMs = Date.parse(fresh.startedAt ?? fresh.createdAt)
      return {
        ...fresh,
        status: 'failed',
        finishedAt: new Date(nowMs).toISOString(),
        durationMs: Number.isFinite(baseMs) ? Math.max(0, nowMs - baseMs) : 0,
        reusedSession: fresh.reusedSession ?? false,
        resumeFallback: fresh.resumeFallback ?? false,
        truncated: fresh.truncated ?? false,
        changedFilesCount: fresh.verification?.changedFilesCount ?? fresh.changedFilesCount ?? 0,
        error: `Job wrapper process terminated unexpectedly (PID ${fresh.wrapperPid ?? deadPid} not running)`,
      }
    },
    { signal: options.signal },
  )
  if (updated?.status === 'failed') {
    await removeJobPromptHandoff(stateDirPath, jobId)
    await removeJobCancelMarker(stateDirPath, jobId)
  }
  return updated
}

export async function listJobRecordsAtStateDir(
  stateDirPath: string,
  options: {
    statusFilter?: JobStatusFilter
    reconcile?: boolean
    queuedGraceMs?: number
    nowMs?: number
    signal?: AbortSignal
  } = {},
): Promise<JobRecord[]> {
  const jobsDir = getJobsDirPath(stateDirPath)
  let entries: string[]
  try {
    entries = await readdir(jobsDir)
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return []
    }
    throw err
  }

  const shouldReconcile = options.reconcile ?? true
  const statusFilter = options.statusFilter ?? 'all'
  const records: JobRecord[] = []

  for (const name of entries) {
    if (!name.endsWith('.json') || name.startsWith('.')) continue
    const jobId = name.slice(0, -5)
    if (!JOB_ID_RE.test(jobId)) continue
    const record = shouldReconcile
      ? await reconcileJobRecordAtStateDir(stateDirPath, jobId, {
          queuedGraceMs: options.queuedGraceMs,
          nowMs: options.nowMs,
          signal: options.signal,
        })
      : await readJobRecordAtStateDir(stateDirPath, jobId)
    if (!record) continue

    if (statusFilter === 'active' && !isActiveJobStatus(record.status)) continue
    if (statusFilter === 'terminal' && !isTerminalJobStatus(record.status)) continue
    records.push(record)
  }

  records.sort((a, b) => {
    const tA = Date.parse(a.createdAt)
    const tB = Date.parse(b.createdAt)
    if (Number.isFinite(tA) && Number.isFinite(tB) && tA !== tB) {
      return tB - tA
    }
    return b.jobId.localeCompare(a.jobId)
  })

  return records
}

export async function getJobRecord(
  workdir: string,
  allowedRoots: readonly string[],
  jobId: string,
  options: ReconcileJobOptions & { reconcile?: boolean } = {},
): Promise<{ job: JobRecord | null; stateDir: ResolvedStateDir }> {
  const safeId = validateJobId(jobId)
  const stateDir = await resolveStateDir(workdir, allowedRoots)
  const shouldReconcile = options.reconcile ?? true
  const job = shouldReconcile
    ? await reconcileJobRecordAtStateDir(stateDir.dirPath, safeId, options)
    : await readJobRecordAtStateDir(stateDir.dirPath, safeId)
  return { job, stateDir }
}

export async function listJobs(
  workdir: string,
  allowedRoots: readonly string[],
  options: {
    statusFilter?: JobStatusFilter
    reconcile?: boolean
    queuedGraceMs?: number
    nowMs?: number
    signal?: AbortSignal
  } = {},
): Promise<{ jobs: JobRecord[]; stateDir: ResolvedStateDir }> {
  const stateDir = await resolveStateDir(workdir, allowedRoots)
  const jobs = await listJobRecordsAtStateDir(stateDir.dirPath, options)
  return { jobs, stateDir }
}

/**
 * Remove terminal job metadata & logs matching retention criteria.
 * MUST NEVER delete `queued` or `running` jobs (after liveness reconciliation) (REQ-JOB-06).
 */
export async function pruneJobs(
  workdir: string,
  allowedRoots: readonly string[],
  options: PruneJobsOptions = {},
): Promise<PruneJobsResult> {
  const stateDir = await resolveStateDir(workdir, allowedRoots)
  const allJobs = await listJobRecordsAtStateDir(stateDir.dirPath, {
    statusFilter: 'all',
    reconcile: true,
    nowMs: options.nowMs,
    signal: options.signal,
  })

  const nowMs = options.nowMs ?? Date.now()
  const olderThanHours = options.olderThanHours ?? DEFAULT_JOB_RETENTION_HOURS
  const thresholdMs = Math.max(0, olderThanHours) * 3_600_000

  const pruned: string[] = []
  const prunedReports: string[] = []
  let kept = 0
  let skippedActive = 0
  const reportsDir = path.resolve(stateDir.dirPath, REPORTS_DIR_NAME)

  for (const job of allJobs) {
    if (isActiveJobStatus(job.status)) {
      skippedActive++
      kept++
      continue
    }

    let shouldPrune = false
    if (options.allTerminal) {
      shouldPrune = true
    } else {
      const refTime = Date.parse(job.finishedAt ?? job.createdAt)
      if (Number.isFinite(refTime) && nowMs - refTime >= thresholdMs) {
        shouldPrune = true
      }
    }

    if (!shouldPrune) {
      kept++
      continue
    }

    await rm(getJobRecordPath(stateDir.dirPath, job.jobId), { force: true }).catch(() => undefined)
    await rm(getJobLogPath(stateDir.dirPath, job.jobId), { force: true }).catch(() => undefined)
    await rm(getJobPromptPath(stateDir.dirPath, job.jobId), { force: true }).catch(() => undefined)
    await rm(getJobCancelPath(stateDir.dirPath, job.jobId), { force: true }).catch(() => undefined)
    if (options.includeReports && job.reportPath) {
      const resolvedReport = path.resolve(job.reportPath)
      const reportParent = path.dirname(resolvedReport)
      const base = path.basename(resolvedReport)
      if (
        normalizePathForCompare(reportParent) === normalizePathForCompare(reportsDir) &&
        !base.startsWith('.') &&
        base.toLowerCase().endsWith('.md')
      ) {
        try {
          await access(resolvedReport)
          await rm(resolvedReport, { force: true })
          prunedReports.push(base)
        } catch {
          // Already absent or inaccessible
        }
      }
    }
    pruned.push(job.jobId)
  }

  return { pruned, kept, skippedActive, prunedReports }
}

export interface JobMetricsSummary {
  total: number
  active: number
  succeeded: number
  failed: number
  timedOut: number
  cancelled: number
  totalDurationMs: number
  medianDurationMs: number | null
}

/**
 * Compute lightweight on-demand summary metrics from scanned JobRecords (REQ-OPS-03).
 * No separate metrics database or daemon is used.
 */
export function summarizeJobMetrics(jobs: readonly JobRecord[]): JobMetricsSummary {
  let active = 0
  let succeeded = 0
  let failed = 0
  let timedOut = 0
  let cancelled = 0
  let totalDurationMs = 0
  const durations: number[] = []

  for (const job of jobs) {
    if (isActiveJobStatus(job.status)) {
      active++
    } else if (job.status === 'succeeded') {
      succeeded++
    } else if (job.status === 'failed') {
      failed++
    } else if (job.status === 'timed_out') {
      timedOut++
    } else if (job.status === 'cancelled') {
      cancelled++
    }

    if (typeof job.durationMs === 'number' && Number.isFinite(job.durationMs) && job.durationMs >= 0) {
      totalDurationMs += job.durationMs
      durations.push(job.durationMs)
    }
  }

  let medianDurationMs: number | null = null
  if (durations.length > 0) {
    durations.sort((a, b) => a - b)
    const mid = Math.floor(durations.length / 2)
    medianDurationMs =
      durations.length % 2 === 1
        ? durations[mid]!
        : Math.round((durations[mid - 1]! + durations[mid]!) / 2)
  }

  return {
    total: jobs.length,
    active,
    succeeded,
    failed,
    timedOut,
    cancelled,
    totalDurationMs,
    medianDurationMs,
  }
}

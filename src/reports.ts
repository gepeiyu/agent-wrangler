import { randomBytes } from 'node:crypto'
import { mkdir, readdir, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import {
  atomicRenameWithRetry,
  resolveStateDir,
  type ResolvedStateDir,
} from './session-store.js'
import type { Access, VerificationSummary } from './types.js'
import { resolveWorkdir } from './workdir.js'

export const REPORTS_DIR_NAME = 'reports'
export const DEFAULT_REPORT_RETENTION_HOURS = 168

const MAX_ROLE_SEGMENT_LENGTH = 64

export type ReportStatus = 'succeeded' | 'failed' | 'timed_out' | 'cancelled'

export interface WorkerReportInput {
  id: string
  timestamp: string
  status: ReportStatus
  role: string
  tool: string
  access: Access
  sessionSlot: string
  sessionId: string
  reusedSession: boolean
  resumeFallback: boolean
  truncated: boolean
  durationMs: number
  workdir: string
  exitCode?: number | null
  verification?: VerificationSummary
  workerOutput: string
  taskId?: string
  step?: number
  parentSteps?: number[]
  jobId?: string
}

export interface PersistWorkerReportParams {
  workdir: string
  allowedRoots?: readonly string[]
  resolvedStateDir?: ResolvedStateDir
  status: ReportStatus
  role: string
  tool: string
  access: Access
  sessionSlot: string
  sessionId: string
  reusedSession: boolean
  resumeFallback: boolean
  truncated: boolean
  durationMs: number
  exitCode?: number | null
  verification?: VerificationSummary
  workerOutput: string
  now?: Date
  taskId?: string
  step?: number
  parentSteps?: number[]
  jobId?: string
  targetFilePath?: string
}

export interface FailureDiagnosticInput {
  errorMessage: string
  exitCode?: number | null
  stderrExcerpt?: string
  stdoutExcerpt?: string
}

export interface PruneReportsOptions {
  olderThanHours?: number
  all?: boolean
  nowMs?: number
}

export interface PruneReportsResult {
  pruned: string[]
  kept: number
}

export interface PersistedWorkerReport {
  id: string
  reportPath: string
  stateDir: ResolvedStateDir
}

/**
 * Sanitize an arbitrary role name so it is always safe as a filename segment on Windows and POSIX.
 */
export function sanitizeRoleForFilename(role: string): string {
  const sanitized = role.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, MAX_ROLE_SEGMENT_LENGTH)
  return sanitized.length > 0 ? sanitized : 'role'
}

/**
 * Format a UTC timestamp as `YYYYMMDD-HHMMSS` for deterministic sortable report filenames.
 */
export function formatReportTimestamp(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0')
  return (
    `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}` +
    `-${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}`
  )
}

/**
 * Build a deterministic, filesystem-safe report ID: `<YYYYMMDD-HHMMSS>-<sanitizedRole>-<shortHexId>`.
 */
export function buildReportId(
  role: string,
  now: Date = new Date(),
  shortHexId: string = randomBytes(3).toString('hex'),
): string {
  return `${formatReportTimestamp(now)}-${sanitizeRoleForFilename(role)}-${shortHexId}`
}

/**
 * Render the complete Markdown worker report with valid YAML 1.2 JSON-quoted string frontmatter
 * (REQ-MD-04, aligned with SPEC-004 REQ-OPS-03 metrics). Never writes the raw user prompt.
 */
export function formatReportMarkdown(input: WorkerReportInput): string {
  const ver = input.verification
  const isolation = ver?.isolation ?? 'none'
  const changedFilesCount = ver?.changedFilesCount ?? 0
  const untrackedFilesCount = ver?.untrackedFilesCount ?? 0

  const frontmatterLines: string[] = [
    '---',
    `id: ${JSON.stringify(input.id)}`,
  ]
  if (input.taskId !== undefined) {
    frontmatterLines.push(`taskId: ${JSON.stringify(input.taskId)}`)
  }
  if (input.step !== undefined) {
    frontmatterLines.push(`step: ${input.step}`)
  }
  if (input.parentSteps !== undefined) {
    frontmatterLines.push(`parentSteps: [${input.parentSteps.join(', ')}]`)
  }
  if (input.jobId !== undefined) {
    frontmatterLines.push(`jobId: ${JSON.stringify(input.jobId)}`)
  }
  frontmatterLines.push(
    `timestamp: ${JSON.stringify(input.timestamp)}`,
    `status: ${JSON.stringify(input.status)}`,
    `role: ${JSON.stringify(input.role)}`,
    `tool: ${JSON.stringify(input.tool)}`,
    `access: ${JSON.stringify(input.access)}`,
    `sessionSlot: ${JSON.stringify(input.sessionSlot)}`,
    `sessionId: ${JSON.stringify(input.sessionId)}`,
    `reusedSession: ${input.reusedSession}`,
    `resumeFallback: ${input.resumeFallback}`,
    `truncated: ${input.truncated}`,
  )
  frontmatterLines.push(`durationMs: ${input.durationMs}`)
  if (input.exitCode !== undefined && input.exitCode !== null) {
    frontmatterLines.push(`exitCode: ${input.exitCode}`)
  }
  frontmatterLines.push(`workdir: ${JSON.stringify(input.workdir)}`)
  frontmatterLines.push(`isolation: ${JSON.stringify(isolation)}`)

  if (ver?.worktreeName !== undefined) {
    frontmatterLines.push(`worktreeName: ${JSON.stringify(ver.worktreeName)}`)
  }
  if (ver?.worktreePath !== undefined) {
    frontmatterLines.push(`worktreePath: ${JSON.stringify(ver.worktreePath)}`)
  }
  if (ver?.branch !== undefined) {
    frontmatterLines.push(`branch: ${JSON.stringify(ver.branch)}`)
  }

  frontmatterLines.push(`changedFilesCount: ${changedFilesCount}`)
  frontmatterLines.push(`untrackedFilesCount: ${untrackedFilesCount}`)
  frontmatterLines.push('---')

  const diffStatBlock = ver?.diffStat && ver.diffStat.trim().length > 0
    ? ver.diffStat.trimEnd()
    : '(no git changes)'

  const heading =
    input.taskId && input.step !== undefined
      ? `# Task Step #${input.step}: ${input.role} (${input.tool})`
      : `# Worker Report: ${input.role} (${input.tool})`

  const sections = [
    frontmatterLines.join('\n'),
    '',
    heading,
    '',
    '## Verification Summary',
    '',
    '```text',
    diffStatBlock,
    '```',
    '',
    '## Worker Output',
    '',
    input.workerOutput,
    '',
  ]

  return sections.join('\n')
}

/**
 * Atomically persist an un-truncated Markdown worker report to
 * `<stateDir>/reports/<YYYYMMDD-HHMMSS>-<sanitizedRole>-<shortHexId>.md` (REQ-MD-04).
 */
export async function persistWorkerReport(
  params: PersistWorkerReportParams,
): Promise<PersistedWorkerReport> {
  const now = params.now ?? new Date()
  const stateDir =
    params.resolvedStateDir ?? (await resolveStateDir(params.workdir, params.allowedRoots))
  const id = buildReportId(params.role, now)
  const reportPath = params.targetFilePath
    ? path.resolve(params.targetFilePath)
    : path.join(stateDir.dirPath, REPORTS_DIR_NAME, `${id}.md`)
  const targetDir = path.dirname(reportPath)
  await mkdir(targetDir, { recursive: true })

  const markdown = formatReportMarkdown({
    id,
    timestamp: now.toISOString(),
    status: params.status,
    role: params.role,
    tool: params.tool,
    access: params.access,
    sessionSlot: params.sessionSlot,
    sessionId: params.sessionId,
    reusedSession: params.reusedSession,
    resumeFallback: params.resumeFallback,
    truncated: params.truncated,
    durationMs: params.durationMs,
    workdir: params.workdir,
    ...(params.exitCode !== undefined ? { exitCode: params.exitCode } : {}),
    verification: params.verification,
    workerOutput: params.workerOutput,
    ...(params.taskId !== undefined ? { taskId: params.taskId } : {}),
    ...(params.step !== undefined ? { step: params.step } : {}),
    ...(params.parentSteps !== undefined ? { parentSteps: params.parentSteps } : {}),
    ...(params.jobId !== undefined ? { jobId: params.jobId } : {}),
  })

  const tmpPath = path.join(targetDir, `.report.${id}.${randomBytes(4).toString('hex')}.tmp`)
  try {
    await writeFile(tmpPath, markdown, 'utf8')
    await atomicRenameWithRetry(tmpPath, reportPath)
  } catch (err) {
    await rm(tmpPath, { force: true }).catch(() => undefined)
    throw err
  }

  return { id, reportPath, stateDir }
}

/**
 * Build a deterministic bounded head+tail (~65% head, ~35% tail) summary pointing to `reportPath`
 * when `rawOutput` exceeds `effectiveSummaryLimit` (REQ-MD-05).
 */
export function buildBoundedSummary(
  rawOutput: string,
  effectiveSummaryLimit: number,
  reportPath: string,
): { text: string; truncated: boolean } {
  if (rawOutput.length <= effectiveSummaryLimit) {
    return { text: rawOutput, truncated: false }
  }

  const makeMarker = (omitted: number): string =>
    `\n\n...[omitted ${omitted} chars; full output saved to ${reportPath}]...\n\n`

  let omitted = Math.max(1, rawOutput.length - effectiveSummaryLimit)
  let marker = makeMarker(omitted)
  let headLen = 0
  let tailLen = 0

  for (let iter = 0; iter < 3; iter++) {
    const budget = Math.max(0, effectiveSummaryLimit - marker.length)
    headLen = Math.floor(budget * 0.65)
    tailLen = budget - headLen
    const nextOmitted = Math.max(0, rawOutput.length - headLen - tailLen)
    const nextMarker = makeMarker(nextOmitted)
    omitted = nextOmitted
    marker = nextMarker
    if (headLen + tailLen + marker.length <= effectiveSummaryLimit) {
      break
    }
  }

  const head = headLen > 0 ? rawOutput.slice(0, headLen) : ''
  const tail = tailLen > 0 ? rawOutput.slice(rawOutput.length - tailLen) : ''
  return {
    text: `${head}${marker}${tail}`,
    truncated: true,
  }
}

/**
 * Render a structured diagnostic body for failed, timed-out, or cancelled runs (REQ-HRD-03).
 * Never accepts or writes the raw user prompt.
 */
export function formatFailureDiagnosticOutput(input: FailureDiagnosticInput): string {
  const sections: string[] = [`Error: ${input.errorMessage}`]
  if (input.exitCode !== undefined && input.exitCode !== null) {
    sections.push(`Exit code: ${input.exitCode}`)
  }
  if (input.stderrExcerpt && input.stderrExcerpt.trim().length > 0) {
    sections.push('', '### Diagnostic stderr', '', '```text', input.stderrExcerpt.trimEnd(), '```')
  }
  if (input.stdoutExcerpt && input.stdoutExcerpt.trim().length > 0) {
    sections.push('', '### Diagnostic stdout', '', '```text', input.stdoutExcerpt.trimEnd(), '```')
  }
  return sections.join('\n')
}

/**
 * Prune `.md` report files under `<stateDir>/reports/` older than `olderThanHours`
 * (default `DEFAULT_REPORT_RETENTION_HOURS`), or all `.md` report files when `all: true` (REQ-HRD-07).
 * Strictly validates `workdir` against `allowedRoots` (INV-02) and never removes non-report files.
 */
export async function pruneReports(
  workdir: string,
  allowedRoots: readonly string[],
  options: PruneReportsOptions = {},
): Promise<PruneReportsResult> {
  const canonicalWorkdir = await resolveWorkdir(workdir, allowedRoots)
  const stateDir = await resolveStateDir(canonicalWorkdir, allowedRoots)
  const reportsDir = path.join(stateDir.dirPath, REPORTS_DIR_NAME)

  let entries
  try {
    entries = await readdir(reportsDir, { withFileTypes: true })
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return { pruned: [], kept: 0 }
    }
    throw err
  }

  const nowMs = options.nowMs ?? Date.now()
  const olderThanHours = options.olderThanHours ?? DEFAULT_REPORT_RETENTION_HOURS
  const thresholdMs = Math.max(0, olderThanHours) * 3_600_000

  const pruned: string[] = []
  let kept = 0

  for (const entry of entries) {
    // Only operate on direct regular `.md` files inside `<stateDir>/reports/` (skip symlinks/dirs/temp/non-md).
    if (!entry.isFile() || entry.isSymbolicLink()) continue
    if (entry.name.startsWith('.') || !entry.name.toLowerCase().endsWith('.md')) continue

    const filePath = path.join(reportsDir, entry.name)
    let shouldPrune = false
    if (options.all) {
      shouldPrune = true
    } else {
      try {
        const info = await stat(filePath)
        if (nowMs - info.mtimeMs >= thresholdMs) {
          shouldPrune = true
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
          continue
        }
        throw err
      }
    }

    if (!shouldPrune) {
      kept++
      continue
    }

    await rm(filePath, { force: true }).catch(() => undefined)
    pruned.push(entry.name)
  }

  pruned.sort()
  return { pruned, kept }
}

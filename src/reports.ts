import { randomBytes } from 'node:crypto'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import {
  atomicRenameWithRetry,
  resolveStateDir,
  type ResolvedStateDir,
} from './session-store.js'
import type { Access, VerificationSummary } from './types.js'

export const REPORTS_DIR_NAME = 'reports'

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
  verification?: VerificationSummary
  workerOutput: string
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
  verification?: VerificationSummary
  workerOutput: string
  now?: Date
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
    `durationMs: ${input.durationMs}`,
    `workdir: ${JSON.stringify(input.workdir)}`,
    `isolation: ${JSON.stringify(isolation)}`,
  ]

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

  const sections = [
    frontmatterLines.join('\n'),
    '',
    `# Worker Report: ${input.role} (${input.tool})`,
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
  const reportsDir = path.join(stateDir.dirPath, REPORTS_DIR_NAME)
  await mkdir(reportsDir, { recursive: true })

  const id = buildReportId(params.role, now)
  const reportPath = path.join(reportsDir, `${id}.md`)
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
    verification: params.verification,
    workerOutput: params.workerOutput,
  })

  const tmpPath = path.join(reportsDir, `.report.${id}.${randomBytes(4).toString('hex')}.tmp`)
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

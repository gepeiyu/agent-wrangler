import { randomBytes } from 'node:crypto'
import { access, copyFile, lstat, mkdir, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { DEFAULT_METADATA_LOCK_STALE_MS, withFileLock } from './file-lock.js'
import { persistWorkerReport, sanitizeRoleForFilename, type ReportStatus } from './reports.js'
import { atomicRenameWithRetry, resolveStateDir, type ResolvedStateDir } from './session-store.js'
import type {
  Access,
  TaskListItem,
  TaskNoteRecord,
  TaskRecord,
  TaskStatus,
  TaskStepRecord,
  VerificationSummary,
} from './types.js'
import { isPathWithinRoot, resolveWorkdir } from './workdir.js'

export const TASKS_DIR_NAME = 'tasks'
export const TASK_STEPS_DIR_NAME = 'steps'
export const TASK_META_FILE_NAME = 'task.json'
export const TASK_BRIEF_FILE_NAME = 'BRIEF.md'
export const TASK_HANDOFF_FILE_NAME = 'HANDOFF.md'
export const TASK_TIMELINE_FILE_NAME = 'TIMELINE.md'
export const DEFAULT_TASK_RETENTION_HOURS = 720
export const DEFAULT_STEP_HANDOFF_EXCERPT_CHARS = 1_200

const TASK_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{1,79}$/
const WINDOWS_RESERVED_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i

export type TaskStatusFilter = TaskStatus | 'all'

export interface TaskWorkspacePaths {
  stateDir: ResolvedStateDir
  taskDir: string
  metaPath: string
  briefPath: string
  handoffPath: string
  timelinePath: string
  stepsDir: string
}

export interface CreateTaskOptions {
  workdir: string
  allowedRoots: readonly string[]
  title: string
  taskId?: string
  brief?: string
  resolvedStateDir?: ResolvedStateDir
  now?: Date
  signal?: AbortSignal
}

export interface CreateTaskResult {
  task: TaskRecord
  paths: TaskWorkspacePaths
}

export interface GetTaskOptions {
  includeBrief?: boolean
  includeHandoff?: boolean
  includeTimeline?: boolean
  step?: number
  resolvedStateDir?: ResolvedStateDir
}

export interface GetTaskResult {
  task: TaskRecord
  paths: TaskWorkspacePaths
  brief?: string
  handoff?: string
  timeline?: string
  stepContent?: string
  stepPath?: string
}

export interface UpdateTaskOptions {
  note?: string
  author?: string
  status?: 'open' | 'blocked'
  appendBrief?: string
  resolvedStateDir?: ResolvedStateDir
  now?: Date
  signal?: AbortSignal
}

export interface CloseTaskOptions {
  status?: 'completed' | 'archived'
  note?: string
  resolvedStateDir?: ResolvedStateDir
  now?: Date
  signal?: AbortSignal
}

export interface CommitTaskStepParams {
  workdir: string
  allowedRoots: readonly string[]
  resolvedStateDir?: ResolvedStateDir
  taskId: string
  parentSteps: number[]
  status: ReportStatus
  role: string
  tool: string
  access: Access
  sessionSlot: string
  sessionKey?: string
  sessionId: string
  reusedSession: boolean
  resumeFallback: boolean
  truncated: boolean
  durationMs: number
  exitCode?: number | null
  verification?: VerificationSummary
  workerOutput: string
  jobId?: string
  error?: string
  now?: Date
  signal?: AbortSignal
}

export interface CommitTaskStepResult {
  task: TaskRecord
  stepRecord: TaskStepRecord
  reportPath: string
  paths: TaskWorkspacePaths
}

export interface PruneTasksOptions {
  olderThanHours?: number
  allClosed?: boolean
  nowMs?: number
  signal?: AbortSignal
}

export interface PruneTasksResult {
  pruned: string[]
  kept: number
  skippedOpen: number
}

export interface ExportTaskResult {
  taskId: string
  outDir: string
  exportedFiles: string[]
}

export function validateTaskId(raw: string): string {
  const trimmed = raw.trim()
  if (
    !TASK_ID_RE.test(trimmed) ||
    trimmed.includes('..') ||
    trimmed.includes('/') ||
    trimmed.includes('\\') ||
    WINDOWS_RESERVED_RE.test(trimmed)
  ) {
    throw new Error(
      `Invalid taskId "${raw}": must match ${TASK_ID_RE.source}, contain no path separators or "..", and not be a reserved device name.`,
    )
  }
  return trimmed
}

export function generateTaskId(
  titleOrSlug: string,
  now: Date = new Date(),
  shortHex: string = randomBytes(3).toString('hex'),
): string {
  const pad = (n: number) => String(n).padStart(2, '0')
  const datePart = `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}`
  const asciiSlug = titleOrSlug
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32)
  const slug = asciiSlug.length > 0 ? asciiSlug : 'task'
  return `${datePart}-${slug}-${shortHex}`
}

export function formatStepNumber(step: number): string {
  return String(Math.max(1, Math.trunc(step))).padStart(3, '0')
}

export function buildStepFilename(step: number, role: string, tool: string): string {
  return `${formatStepNumber(step)}-${sanitizeRoleForFilename(role)}-${sanitizeRoleForFilename(tool)}.md`
}

export function getTasksDirPath(stateDirPath: string): string {
  return path.join(stateDirPath, TASKS_DIR_NAME)
}

export function getTaskWorkspacePaths(stateDir: ResolvedStateDir, taskId: string): TaskWorkspacePaths {
  const safeId = validateTaskId(taskId)
  const taskDir = path.join(getTasksDirPath(stateDir.dirPath), safeId)
  return {
    stateDir,
    taskDir,
    metaPath: path.join(taskDir, TASK_META_FILE_NAME),
    briefPath: path.join(taskDir, TASK_BRIEF_FILE_NAME),
    handoffPath: path.join(taskDir, TASK_HANDOFF_FILE_NAME),
    timelinePath: path.join(taskDir, TASK_TIMELINE_FILE_NAME),
    stepsDir: path.join(taskDir, TASK_STEPS_DIR_NAME),
  }
}

export function withTaskLock<T>(
  stateDirPath: string,
  taskId: string,
  signal: AbortSignal | undefined,
  fn: () => Promise<T>,
): Promise<T> {
  const safeId = validateTaskId(taskId)
  return withFileLock(
    stateDirPath,
    `task-${safeId}`,
    {
      staleMs: DEFAULT_METADATA_LOCK_STALE_MS,
      waitTimeoutMs: 30_000,
      signal,
    },
    fn,
  )
}

async function writeTextAtomic(filePath: string, content: string): Promise<void> {
  const dir = path.dirname(filePath)
  await mkdir(dir, { recursive: true })
  const base = path.basename(filePath)
  const tmpPath = path.join(dir, `.${base}.${randomBytes(4).toString('hex')}.tmp`)
  try {
    await writeFile(tmpPath, content, 'utf8')
    await atomicRenameWithRetry(tmpPath, filePath)
  } catch (err) {
    await rm(tmpPath, { force: true }).catch(() => undefined)
    throw err
  }
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath)
    return true
  } catch {
    return false
  }
}

function isValidTaskRecord(raw: unknown): raw is TaskRecord {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false
  const r = raw as Partial<TaskRecord>
  return (
    r.version === 1 &&
    typeof r.taskId === 'string' &&
    typeof r.title === 'string' &&
    (r.status === 'open' || r.status === 'blocked' || r.status === 'completed' || r.status === 'archived') &&
    typeof r.workdir === 'string' &&
    typeof r.createdAt === 'string' &&
    typeof r.updatedAt === 'string' &&
    typeof r.nextStepNumber === 'number' &&
    Array.isArray(r.steps) &&
    Array.isArray(r.notes)
  )
}

async function readTaskRecordFromDisk(metaPath: string): Promise<TaskRecord | null> {
  let rawText: string
  try {
    rawText = await readFile(metaPath, 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return null
    }
    throw err
  }
  const parsed = JSON.parse(rawText) as unknown
  if (!isValidTaskRecord(parsed)) {
    throw new Error(`Corrupted task metadata at ${metaPath}`)
  }
  return parsed
}

/**
 * Deterministically extract the `## Handoff` (or `### Handoff`) section from worker Markdown output,
 * ignoring headings inside fenced code blocks. Falls back to a bounded excerpt when absent (REQ-TSK-04).
 */
export function extractHandoffSection(
  output: string,
  maxChars: number = DEFAULT_STEP_HANDOFF_EXCERPT_CHARS,
): string {
  const normalized = output.replace(/\r\n/g, '\n').trim()
  if (normalized.length === 0) return '(empty output)'

  const lines = normalized.split('\n')
  let inFence = false
  let fenceChar = ''
  let captureLevel = 0
  const captured: string[] = []

  for (const line of lines) {
    const trimmed = line.trimStart()
    const fenceMatch = trimmed.match(/^(`{3,}|~{3,})/)
    if (fenceMatch) {
      const markerChar = fenceMatch[1]![0]!
      if (!inFence) {
        inFence = true
        fenceChar = markerChar
      } else if (markerChar === fenceChar) {
        inFence = false
        fenceChar = ''
      }
      if (captureLevel > 0) captured.push(line)
      continue
    }

    if (!inFence) {
      const headingMatch = line.match(/^(#{1,6})\s+(.+?)\s*#*\s*$/)
      if (headingMatch) {
        const level = headingMatch[1]!.length
        const headingText = headingMatch[2]!.trim()
        if (captureLevel === 0) {
          if (level >= 2 && level <= 3 && /^handoff\b/i.test(headingText)) {
            captureLevel = level
          }
          continue
        }
        if (level <= captureLevel) {
          break
        }
      }
    }

    if (captureLevel > 0) {
      captured.push(line)
    }
  }

  const candidate = captured.join('\n').trim()
  const chosen = candidate.length > 0 ? candidate : normalized
  if (chosen.length <= maxChars) return chosen
  return `${chosen.slice(0, Math.max(0, maxChars - 16)).trimEnd()}\n...(truncated)`
}

/**
 * Compute current DAG leaf step numbers (steps not yet referenced as a parent of another step).
 */
export function getLeafStepNumbers(task: Pick<TaskRecord, 'steps'>): number[] {
  if (task.steps.length === 0) return []
  const referenced = new Set<number>()
  for (const s of task.steps) {
    for (const p of s.parentSteps) {
      referenced.add(p)
    }
  }
  const leaves = task.steps
    .map((s) => s.step)
    .filter((num) => !referenced.has(num))
  return leaves.length > 0 ? leaves : [task.steps[task.steps.length - 1]!.step]
}

export function renderBriefMarkdown(params: {
  taskId: string
  title: string
  workdir: string
  createdAt: string
  brief?: string
}): string {
  const body =
    params.brief && params.brief.trim().length > 0
      ? params.brief.trim()
      : [
          '## Goal',
          params.title,
          '',
          '## Scope & Constraints',
          '- (Add key files, boundaries, and acceptance criteria via `wrangle_task` update or edit this file.)',
        ].join('\n')

  return [
    '---',
    `taskId: ${JSON.stringify(params.taskId)}`,
    `title: ${JSON.stringify(params.title)}`,
    `workdir: ${JSON.stringify(params.workdir)}`,
    `createdAt: ${JSON.stringify(params.createdAt)}`,
    '---',
    '',
    `# Task Brief: ${params.title}`,
    '',
    body,
    '',
  ].join('\n')
}

export function renderHandoffMarkdown(
  task: TaskRecord,
  paths: TaskWorkspacePaths,
  briefContent: string,
): string {
  const leafNumbers = getLeafStepNumbers(task)
  const leafSet = new Set(leafNumbers)
  const leafSteps = task.steps.filter((s) => leafSet.has(s.step))
  const latestWorktrees = new Set<string>()
  for (const s of task.steps) {
    if (s.worktreeName) {
      latestWorktrees.add(`${s.worktreeName}${s.branch ? ` (${s.branch})` : ''}`)
    }
  }

  const lines: string[] = [
    '---',
    `taskId: ${JSON.stringify(task.taskId)}`,
    `title: ${JSON.stringify(task.title)}`,
    `status: ${JSON.stringify(task.status)}`,
    `updatedAt: ${JSON.stringify(task.updatedAt)}`,
    `stepCount: ${task.steps.length}`,
    `leafSteps: [${leafNumbers.join(', ')}]`,
    '---',
    '',
    `# Current Handoff: ${task.title}`,
    '',
    `- **Task ID**: \`${task.taskId}\``,
    `- **Status**: \`${task.status}\``,
    `- **Steps completed**: ${task.steps.length}`,
    `- **Brief**: \`${paths.briefPath}\``,
    `- **Timeline**: \`${paths.timelinePath}\``,
  ]

  if (latestWorktrees.size > 0) {
    lines.push(`- **Active/Referenced Worktrees**: ${Array.from(latestWorktrees).map((w) => `\`${w}\``).join(', ')}`)
  }

  // Strip frontmatter from BRIEF.md for concise summary
  const strippedBrief = briefContent.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n*/, '').trim()
  const briefExcerpt =
    strippedBrief.length <= 800
      ? strippedBrief
      : `${strippedBrief.slice(0, 780).trimEnd()}\n...(read BRIEF.md for full details)`

  lines.push('', '## Brief Summary', '', briefExcerpt || task.title)

  if (task.notes.length > 0) {
    lines.push('', '## Decisions & Notes', '')
    const recentNotes = task.notes.slice(-6)
    for (const n of recentNotes) {
      const who = n.author ? ` (${n.author})` : ''
      lines.push(`- \`${n.timestamp}\`${who}: ${n.text}`)
    }
  }

  lines.push('', '## Latest Step Handoff')
  if (leafSteps.length === 0) {
    lines.push('', '_No steps executed yet. Start step #1 using this taskId._')
  } else {
    for (const step of leafSteps) {
      const parents = step.parentSteps.length > 0 ? step.parentSteps.map((p) => `#${p}`).join(', ') : 'root'
      lines.push(
        '',
        `### Step #${step.step}: ${step.role} (${step.tool}) — ${step.status}`,
        '',
        `- **Parents**: ${parents}`,
        `- **Artifact**: \`${step.reportPath}\``,
        `- **Isolation**: \`${step.isolation}\`${step.worktreeName ? ` (\`${step.worktreeName}\`, branch \`${step.branch ?? ''}\`)` : ''}`,
        `- **Changes**: ${step.changedFilesCount} changed, ${step.untrackedFilesCount} untracked${step.commitsAhead ? `, ${step.commitsAhead} commit(s) ahead` : ''}`,
      )
      if (step.error) {
        lines.push(`- **Error**: ${step.error}`)
      }
      if (step.diffStat && step.diffStat.trim().length > 0) {
        lines.push('', '```text', step.diffStat.trimEnd(), '```')
      }
      lines.push('', step.handoffExcerpt)
    }
  }

  lines.push('')
  return lines.join('\n')
}

function escapeMarkdownCell(text: string): string {
  return text.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ')
}

export function renderTimelineMarkdown(task: TaskRecord): string {
  const lines: string[] = [
    `# Task Timeline: ${task.title}`,
    '',
    `- **Task ID**: \`${task.taskId}\``,
    `- **Status**: \`${task.status}\``,
    `- **Created**: \`${task.createdAt}\``,
    `- **Updated**: \`${task.updatedAt}\``,
  ]
  if (task.closedAt) {
    lines.push(`- **Closed**: \`${task.closedAt}\``)
  }

  lines.push(
    '',
    '## Execution Chain',
    '',
    '| Step | Parents | Timestamp | Role (Tool) | Mode / Worktree | Status | Changed | Duration | Artifact |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- |',
  )

  if (task.steps.length === 0) {
    lines.push('| — | — | — | _(no steps yet)_ | — | — | — | — | — |')
  } else {
    for (const s of task.steps) {
      const parents = s.parentSteps.length > 0 ? s.parentSteps.map((p) => `#${p}`).join(', ') : 'root'
      const mode =
        s.isolation === 'worktree' && s.worktreeName
          ? `worktree (${s.worktreeName})`
          : s.isolation
      const changed = `${s.changedFilesCount}${s.untrackedFilesCount > 0 ? ` (+${s.untrackedFilesCount} untracked)` : ''}`
      const dur = `${s.durationMs}ms`
      const relArtifact = `./${TASK_STEPS_DIR_NAME}/${s.reportFile}`
      lines.push(
        `| #${s.step} | ${parents} | \`${s.timestamp}\` | ${escapeMarkdownCell(`${s.role} (${s.tool})`)} | ${escapeMarkdownCell(mode)} | \`${s.status}\` | ${changed} | ${dur} | [${s.reportFile}](${relArtifact}) |`,
      )
    }
  }

  if (task.notes.length > 0) {
    lines.push('', '## Decisions & Notes', '')
    for (const n of task.notes) {
      const who = n.author ? ` **${n.author}**:` : ''
      lines.push(`- \`${n.timestamp}\`${who} ${n.text}`)
    }
  }

  lines.push('')
  return lines.join('\n')
}

async function writeTaskViews(task: TaskRecord, paths: TaskWorkspacePaths, briefContent?: string): Promise<void> {
  const brief =
    briefContent ?? (await readFile(paths.briefPath, 'utf8').catch(() => `# Task Brief: ${task.title}\n`))
  await writeTextAtomic(paths.metaPath, `${JSON.stringify(task, null, 2)}\n`)
  await writeTextAtomic(paths.handoffPath, renderHandoffMarkdown(task, paths, brief))
  await writeTextAtomic(paths.timelinePath, renderTimelineMarkdown(task))
}

export async function createTask(options: CreateTaskOptions): Promise<CreateTaskResult> {
  const title = options.title.trim()
  if (!title) {
    throw new Error('Task title must be a non-empty string.')
  }
  const canonicalWorkdir = await resolveWorkdir(options.workdir, options.allowedRoots)
  const stateDir =
    options.resolvedStateDir ?? (await resolveStateDir(canonicalWorkdir, options.allowedRoots))
  const now = options.now ?? new Date()
  const taskId = options.taskId ? validateTaskId(options.taskId) : generateTaskId(title, now)
  const paths = getTaskWorkspacePaths(stateDir, taskId)

  return withTaskLock(stateDir.dirPath, taskId, options.signal, async () => {
    if (await fileExists(paths.metaPath)) {
      throw new Error(`Task "${taskId}" already exists at ${paths.taskDir}.`)
    }
    await mkdir(paths.stepsDir, { recursive: true })
    const nowIso = now.toISOString()
    const task: TaskRecord = {
      version: 1,
      taskId,
      title,
      status: 'open',
      workdir: canonicalWorkdir,
      createdAt: nowIso,
      updatedAt: nowIso,
      nextStepNumber: 1,
      steps: [],
      notes: [],
      slotLastStep: {},
    }
    const briefContent = renderBriefMarkdown({
      taskId,
      title,
      workdir: canonicalWorkdir,
      createdAt: nowIso,
      brief: options.brief,
    })
    await writeTextAtomic(paths.briefPath, briefContent)
    await writeTaskViews(task, paths, briefContent)
    return { task, paths }
  })
}

export async function listTasks(
  workdir: string,
  allowedRoots: readonly string[],
  options: { statusFilter?: TaskStatusFilter; resolvedStateDir?: ResolvedStateDir } = {},
): Promise<{ workdir: string; tasks: TaskListItem[] }> {
  const canonicalWorkdir = await resolveWorkdir(workdir, allowedRoots)
  const stateDir =
    options.resolvedStateDir ?? (await resolveStateDir(canonicalWorkdir, allowedRoots))
  const tasksDir = getTasksDirPath(stateDir.dirPath)
  const statusFilter: TaskStatusFilter = options.statusFilter ?? 'all'

  let entries
  try {
    entries = await readdir(tasksDir, { withFileTypes: true })
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return { workdir: canonicalWorkdir, tasks: [] }
    }
    throw err
  }

  const items: TaskListItem[] = []
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue
    let paths: TaskWorkspacePaths
    try {
      paths = getTaskWorkspacePaths(stateDir, entry.name)
    } catch {
      continue
    }
    let task: TaskRecord | null
    try {
      task = await readTaskRecordFromDisk(paths.metaPath)
    } catch {
      continue
    }
    if (!task) continue
    if (statusFilter !== 'all' && task.status !== statusFilter) continue
    const latest = task.steps.length > 0 ? task.steps[task.steps.length - 1] : undefined
    items.push({
      taskId: task.taskId,
      title: task.title,
      status: task.status,
      createdAt: task.createdAt,
      updatedAt: task.updatedAt,
      ...(task.closedAt ? { closedAt: task.closedAt } : {}),
      stepCount: task.steps.length,
      ...(latest
        ? {
            latestStep: latest.step,
            latestRole: latest.role,
            latestStatus: latest.status,
          }
        : {}),
      taskDir: paths.taskDir,
      handoffPath: paths.handoffPath,
      timelinePath: paths.timelinePath,
    })
  }

  items.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  return { workdir: canonicalWorkdir, tasks: items }
}

export async function getTask(
  workdir: string,
  allowedRoots: readonly string[],
  taskId: string,
  options: GetTaskOptions = {},
): Promise<GetTaskResult | null> {
  const canonicalWorkdir = await resolveWorkdir(workdir, allowedRoots)
  const stateDir =
    options.resolvedStateDir ?? (await resolveStateDir(canonicalWorkdir, allowedRoots))
  const paths = getTaskWorkspacePaths(stateDir, taskId)
  const task = await readTaskRecordFromDisk(paths.metaPath)
  if (!task) return null

  const result: GetTaskResult = { task, paths }
  if (options.includeBrief) {
    result.brief = await readFile(paths.briefPath, 'utf8').catch(() => '')
  }
  if (options.includeHandoff) {
    result.handoff = await readFile(paths.handoffPath, 'utf8').catch(() => '')
  }
  if (options.includeTimeline) {
    result.timeline = await readFile(paths.timelinePath, 'utf8').catch(() => '')
  }
  if (options.step !== undefined) {
    const foundStep = task.steps.find((s) => s.step === options.step)
    if (!foundStep) {
      throw new Error(`Step #${options.step} not found in task "${task.taskId}".`)
    }
    const stepFullPath = path.join(paths.stepsDir, foundStep.reportFile)
    result.stepPath = stepFullPath
    result.stepContent = await readFile(stepFullPath, 'utf8')
  }
  return result
}

/**
 * Resolve an existing task for execution, or auto-create it when `taskTitle` is explicitly provided (REQ-TSK-05).
 */
export async function ensureTaskForExecution(params: {
  workdir: string
  allowedRoots: readonly string[]
  resolvedStateDir?: ResolvedStateDir
  taskId: string
  taskTitle?: string
  brief?: string
  signal?: AbortSignal
}): Promise<{ task: TaskRecord; paths: TaskWorkspacePaths; created: boolean }> {
  const canonicalWorkdir = await resolveWorkdir(params.workdir, params.allowedRoots)
  const stateDir =
    params.resolvedStateDir ?? (await resolveStateDir(canonicalWorkdir, params.allowedRoots))
  const safeId = validateTaskId(params.taskId)
  const paths = getTaskWorkspacePaths(stateDir, safeId)

  const existing = await readTaskRecordFromDisk(paths.metaPath)
  if (existing) {
    return { task: existing, paths, created: false }
  }

  if (params.taskTitle && params.taskTitle.trim().length > 0) {
    const created = await createTask({
      workdir: canonicalWorkdir,
      allowedRoots: params.allowedRoots,
      resolvedStateDir: stateDir,
      taskId: safeId,
      title: params.taskTitle,
      brief: params.brief,
      signal: params.signal,
    })
    return { task: created.task, paths: created.paths, created: true }
  }

  const openList = await listTasks(canonicalWorkdir, params.allowedRoots, {
    statusFilter: 'open',
    resolvedStateDir: stateDir,
  })
  const openHint =
    openList.tasks.length > 0
      ? ` Open tasks: ${openList.tasks.map((t) => t.taskId).join(', ')}.`
      : ' No open tasks exist yet.'
  throw new Error(
    `Task "${safeId}" not found.${openHint} Create it first via wrangle_task(action="create") / "agent-wrangler tasks create", or pass taskTitle to auto-create.`,
  )
}

export async function updateTask(
  workdir: string,
  allowedRoots: readonly string[],
  taskId: string,
  options: UpdateTaskOptions,
): Promise<{ task: TaskRecord; paths: TaskWorkspacePaths }> {
  const canonicalWorkdir = await resolveWorkdir(workdir, allowedRoots)
  const stateDir =
    options.resolvedStateDir ?? (await resolveStateDir(canonicalWorkdir, allowedRoots))
  const safeId = validateTaskId(taskId)
  const paths = getTaskWorkspacePaths(stateDir, safeId)

  return withTaskLock(stateDir.dirPath, safeId, options.signal, async () => {
    const task = await readTaskRecordFromDisk(paths.metaPath)
    if (!task) {
      throw new Error(`Task "${safeId}" not found.`)
    }
    const nowIso = (options.now ?? new Date()).toISOString()
    let briefContent = await readFile(paths.briefPath, 'utf8').catch(() =>
      renderBriefMarkdown({
        taskId: task.taskId,
        title: task.title,
        workdir: task.workdir,
        createdAt: task.createdAt,
      }),
    )

    if (options.appendBrief && options.appendBrief.trim().length > 0) {
      briefContent = `${briefContent.trimEnd()}\n\n## Update (${nowIso})\n\n${options.appendBrief.trim()}\n`
      await writeTextAtomic(paths.briefPath, briefContent)
    }
    if (options.note && options.note.trim().length > 0) {
      const noteRecord: TaskNoteRecord = {
        timestamp: nowIso,
        text: options.note.trim(),
        ...(options.author ? { author: options.author.trim() } : {}),
      }
      task.notes.push(noteRecord)
    }
    if (options.status) {
      task.status = options.status
      delete task.closedAt
    }
    task.updatedAt = nowIso
    await writeTaskViews(task, paths, briefContent)
    return { task, paths }
  })
}

export async function closeTask(
  workdir: string,
  allowedRoots: readonly string[],
  taskId: string,
  options: CloseTaskOptions = {},
): Promise<{ task: TaskRecord; paths: TaskWorkspacePaths }> {
  const canonicalWorkdir = await resolveWorkdir(workdir, allowedRoots)
  const stateDir =
    options.resolvedStateDir ?? (await resolveStateDir(canonicalWorkdir, allowedRoots))
  const safeId = validateTaskId(taskId)
  const paths = getTaskWorkspacePaths(stateDir, safeId)
  const targetStatus = options.status ?? 'completed'

  return withTaskLock(stateDir.dirPath, safeId, options.signal, async () => {
    const task = await readTaskRecordFromDisk(paths.metaPath)
    if (!task) {
      throw new Error(`Task "${safeId}" not found.`)
    }
    const nowIso = (options.now ?? new Date()).toISOString()
    if (options.note && options.note.trim().length > 0) {
      task.notes.push({ timestamp: nowIso, text: options.note.trim() })
    }
    task.status = targetStatus
    task.closedAt = nowIso
    task.updatedAt = nowIso
    await writeTaskViews(task, paths)
    return { task, paths }
  })
}

export async function commitTaskStep(params: CommitTaskStepParams): Promise<CommitTaskStepResult> {
  const canonicalWorkdir = await resolveWorkdir(params.workdir, params.allowedRoots)
  const stateDir =
    params.resolvedStateDir ?? (await resolveStateDir(canonicalWorkdir, params.allowedRoots))
  const safeId = validateTaskId(params.taskId)
  const paths = getTaskWorkspacePaths(stateDir, safeId)

  return withTaskLock(stateDir.dirPath, safeId, params.signal, async () => {
    const task = await readTaskRecordFromDisk(paths.metaPath)
    if (!task) {
      throw new Error(`Task "${safeId}" not found when committing step.`)
    }

    const now = params.now ?? new Date()
    const nowIso = now.toISOString()
    const stepNumber = Math.max(1, task.nextStepNumber)
    task.nextStepNumber = stepNumber + 1

    const reportFile = buildStepFilename(stepNumber, params.role, params.tool)
    const targetFilePath = path.join(paths.stepsDir, reportFile)

    const validParents = Array.from(
      new Set(params.parentSteps.filter((n) => Number.isInteger(n) && n > 0 && n < stepNumber)),
    ).sort((a, b) => a - b)

    const persisted = await persistWorkerReport({
      workdir: canonicalWorkdir,
      allowedRoots: params.allowedRoots,
      resolvedStateDir: stateDir,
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
      exitCode: params.exitCode,
      verification: params.verification,
      workerOutput: params.workerOutput,
      now,
      taskId: safeId,
      step: stepNumber,
      parentSteps: validParents,
      jobId: params.jobId,
      targetFilePath,
    })

    const ver = params.verification
    const stepRecord: TaskStepRecord = {
      step: stepNumber,
      parentSteps: validParents,
      timestamp: nowIso,
      status: params.status,
      role: params.role,
      tool: params.tool,
      access: params.access,
      sessionSlot: params.sessionSlot,
      sessionId: params.sessionId,
      reusedSession: params.reusedSession,
      resumeFallback: params.resumeFallback,
      durationMs: params.durationMs,
      isolation: ver?.isolation ?? 'none',
      ...(ver?.worktreeName ? { worktreeName: ver.worktreeName } : {}),
      ...(ver?.branch ? { branch: ver.branch } : {}),
      changedFilesCount: ver?.changedFilesCount ?? 0,
      untrackedFilesCount: ver?.untrackedFilesCount ?? 0,
      ...(ver?.commitsAhead !== undefined ? { commitsAhead: ver.commitsAhead } : {}),
      diffStat: ver?.diffStat ?? '',
      reportFile,
      reportPath: persisted.reportPath,
      ...(params.jobId ? { jobId: params.jobId } : {}),
      handoffExcerpt: extractHandoffSection(params.workerOutput),
      ...(params.error ? { error: params.error } : {}),
    }

    task.steps.push(stepRecord)
    if (params.sessionKey) {
      task.slotLastStep = task.slotLastStep ?? {}
      task.slotLastStep[params.sessionKey] = stepNumber
    }
    task.updatedAt = nowIso

    await writeTaskViews(task, paths)
    return {
      task,
      stepRecord,
      reportPath: persisted.reportPath,
      paths,
    }
  })
}

export async function pruneTasks(
  workdir: string,
  allowedRoots: readonly string[],
  options: PruneTasksOptions = {},
): Promise<PruneTasksResult> {
  const canonicalWorkdir = await resolveWorkdir(workdir, allowedRoots)
  const stateDir = await resolveStateDir(canonicalWorkdir, allowedRoots)
  const tasksDir = getTasksDirPath(stateDir.dirPath)

  let entries
  try {
    entries = await readdir(tasksDir, { withFileTypes: true })
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return { pruned: [], kept: 0, skippedOpen: 0 }
    }
    throw err
  }

  const nowMs = options.nowMs ?? Date.now()
  const olderThanHours = options.olderThanHours ?? DEFAULT_TASK_RETENTION_HOURS
  const thresholdMs = Math.max(0, olderThanHours) * 3_600_000

  const pruned: string[] = []
  let kept = 0
  let skippedOpen = 0

  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue
    let paths: TaskWorkspacePaths
    try {
      paths = getTaskWorkspacePaths(stateDir, entry.name)
    } catch {
      continue
    }
    let task: TaskRecord | null
    try {
      task = await readTaskRecordFromDisk(paths.metaPath)
    } catch {
      continue
    }
    if (!task) continue

    if (task.status !== 'completed' && task.status !== 'archived') {
      skippedOpen++
      continue
    }

    const refTimeMs = Date.parse(task.closedAt ?? task.updatedAt)
    const isOldEnough = Number.isFinite(refTimeMs) ? nowMs - refTimeMs >= thresholdMs : false
    if (!options.allClosed && !isOldEnough) {
      kept++
      continue
    }

    await withTaskLock(stateDir.dirPath, task.taskId, options.signal, async () => {
      await rm(paths.taskDir, { recursive: true, force: true })
    })
    pruned.push(task.taskId)
  }

  pruned.sort()
  return { pruned, kept, skippedOpen }
}

async function resolveSafeExportDir(
  outDir: string,
  allowedRoots: readonly string[],
): Promise<string> {
  const resolvedOut = path.resolve(outDir)
  // Walk up until we find an existing ancestor to canonicalize via realpath (prevents symlink escapes).
  let probe = resolvedOut
  const trailingSegments: string[] = []
  while (true) {
    try {
      const st = await lstat(probe)
      if (st.isSymbolicLink()) {
        const canonicalTarget = await realpath(probe)
        const within = allowedRoots.some((root) => isPathWithinRoot(canonicalTarget, root))
        if (!within) {
          throw new Error(
            `Export path "${outDir}" resolves outside security.allowedRoots (${canonicalTarget}).`,
          )
        }
        return path.join(canonicalTarget, ...trailingSegments.reverse())
      }
      const canonicalAncestor = await realpath(probe)
      const within = allowedRoots.some((root) => isPathWithinRoot(canonicalAncestor, root))
      if (!within) {
        throw new Error(
          `Export path "${outDir}" is outside security.allowedRoots (resolved ancestor: ${canonicalAncestor}).`,
        )
      }
      return path.join(canonicalAncestor, ...trailingSegments.reverse())
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        throw err
      }
      const parent = path.dirname(probe)
      if (parent === probe) {
        throw new Error(`Export path "${outDir}" has no existing ancestor directory.`)
      }
      trailingSegments.push(path.basename(probe))
      probe = parent
    }
  }
}

export async function exportTask(
  workdir: string,
  allowedRoots: readonly string[],
  taskId: string,
  outDir: string,
): Promise<ExportTaskResult> {
  const canonicalWorkdir = await resolveWorkdir(workdir, allowedRoots)
  const stateDir = await resolveStateDir(canonicalWorkdir, allowedRoots)
  const safeId = validateTaskId(taskId)
  const paths = getTaskWorkspacePaths(stateDir, safeId)
  const task = await readTaskRecordFromDisk(paths.metaPath)
  if (!task) {
    throw new Error(`Task "${safeId}" not found.`)
  }

  const canonicalRoots: string[] = []
  for (const r of allowedRoots) {
    canonicalRoots.push(await realpath(r).catch(() => path.resolve(r)))
  }
  const safeOutDir = await resolveSafeExportDir(outDir, canonicalRoots)
  const outStepsDir = path.join(safeOutDir, TASK_STEPS_DIR_NAME)
  await mkdir(outStepsDir, { recursive: true })

  const exportedFiles: string[] = []
  for (const [src, name] of [
    [paths.briefPath, TASK_BRIEF_FILE_NAME],
    [paths.handoffPath, TASK_HANDOFF_FILE_NAME],
    [paths.timelinePath, TASK_TIMELINE_FILE_NAME],
  ] as const) {
    if (await fileExists(src)) {
      const dest = path.join(safeOutDir, name)
      await copyFile(src, dest)
      exportedFiles.push(dest)
    }
  }

  for (const step of task.steps) {
    const src = path.join(paths.stepsDir, step.reportFile)
    if (await fileExists(src)) {
      const info = await stat(src)
      if (info.isFile()) {
        const dest = path.join(outStepsDir, step.reportFile)
        await copyFile(src, dest)
        exportedFiles.push(dest)
      }
    }
  }

  return {
    taskId: safeId,
    outDir: safeOutDir,
    exportedFiles,
  }
}

export type Access = 'readonly' | 'write'

export type IsolationMode = 'none' | 'worktree'

export type PromptVia = 'argv' | 'stdin'

export type HandoffMode = 'excerpt' | 'pointer' | 'none'

export type TaskStatus = 'open' | 'blocked' | 'completed' | 'archived'

export interface Logger {
  info(message: string): void
  warn(message: string): void
  error(message: string): void
}

export interface AccessArgs {
  readonly: string[]
  write: string[]
}

export type ResultExtractor =
  | { from: 'stdout' }
  | { from: 'file' }
  | { from: 'json'; path: string }

export interface ToolConfig {
  name: string
  description: string
  command: string
  createTemplate: string[]
  resumeTemplate: string[]
  accessArgs?: AccessArgs
  promptVia?: PromptVia
  result: ResultExtractor
  sessionIdPath?: string
  sessionIdRegex?: string
  resumeFailurePattern?: string
  env?: Record<string, string>
  timeoutMs?: number
}

export interface RoleConfig {
  name: string
  tool: string
  sessionSlot: string
  access: Access
  description: string
}

export interface DefaultsConfig {
  resume: boolean
  timeoutMs: number
  maxOutputChars: number
  maxConcurrentPerWorkdir?: number
  defaultIsolation?: IsolationMode
  injectWranglerMd?: boolean
  maxWranglerMdChars?: number
  maxSummaryChars?: number
  jobRetentionHours?: number
  reportRetentionHours?: number
  defaultHandoffMode?: HandoffMode
  maxHandoffChars?: number
  taskRetentionHours?: number
}

export interface SecurityConfig {
  allowedRoots: string[]
}

export interface RawWranglerConfig {
  $schema?: string
  tools: ToolConfig[]
  roles: RoleConfig[]
  defaults: DefaultsConfig
  security: SecurityConfig
}

export interface ResolvedDefaultsConfig {
  resume: boolean
  timeoutMs: number
  maxOutputChars: number
  maxConcurrentPerWorkdir: number
  defaultIsolation: IsolationMode
  injectWranglerMd: boolean
  maxWranglerMdChars: number
  maxSummaryChars: number
  jobRetentionHours: number
  reportRetentionHours: number
  defaultHandoffMode: HandoffMode
  maxHandoffChars: number
  taskRetentionHours: number
}

export interface WranglerConfig {
  tools: ToolConfig[]
  roles: RoleConfig[]
  defaults: ResolvedDefaultsConfig
  security: {
    allowedRoots: string[]
    canonicalAllowedRoots: string[]
  }
  toolsByName: Record<string, ToolConfig>
  rolesByName: Record<string, RoleConfig>
}

export interface ValidationIssue {
  path: string
  message: string
}

export interface ValidationResult {
  config: WranglerConfig
  warnings: string[]
}

export interface ToolRunRequest {
  prompt: string
  cwd: string
  access: Access
  sessionId?: string
  signal?: AbortSignal
  onSpawn?: (pid: number) => void
}

export interface ToolRunResult {
  text: string
  sessionId?: string
  truncated: boolean
  resumeFailed: boolean
  readonlyViolations?: string[]
}

export type ToolRunErrorKind = 'timeout' | 'aborted' | 'exit' | 'spawn' | 'arg_limit'

export class ToolRunError extends Error {
  public readonly exitCode?: number | null
  public readonly stdoutExcerpt?: string
  public readonly stderrExcerpt?: string
  public reportPath?: string

  constructor(
    public readonly kind: ToolRunErrorKind,
    message: string,
    options?: {
      cause?: unknown
      exitCode?: number | null
      stdoutExcerpt?: string
      stderrExcerpt?: string
      reportPath?: string
    },
  ) {
    super(message, options)
    this.name = 'ToolRunError'
    if (options && 'exitCode' in options) {
      this.exitCode = options.exitCode
    }
    if (options?.stdoutExcerpt !== undefined) {
      this.stdoutExcerpt = options.stdoutExcerpt
    }
    if (options?.stderrExcerpt !== undefined) {
      this.stderrExcerpt = options.stderrExcerpt
    }
    if (options?.reportPath !== undefined) {
      this.reportPath = options.reportPath
    }
  }
}

export interface SlotRecord {
  tool: string
  access: Access
  sessionId: string
  createdAt: string
  lastUsedAt: string
}

export interface SessionStoreData {
  version: 1
  slots: Record<string, SlotRecord>
}

export interface VerificationSummary {
  isGitRepo: boolean
  isolation: IsolationMode
  worktreeName?: string
  worktreePath?: string
  branch?: string
  baseRef?: string
  commitsAhead?: number
  changedFilesCount: number
  untrackedFilesCount: number
  diffStat: string
  mainWorktreeDirty?: boolean
}

export interface WorktreeMetadataRecord {
  name: string
  branch: string
  baseRef: string
  baseSha: string
  sessionKey: string
  createdAt: string
}

export interface WorktreeMetadataStore {
  version: 1
  worktrees: Record<string, WorktreeMetadataRecord>
}

export interface WorktreeListItem {
  name: string
  path: string
  branch: string
  baseRef: string
  headSha: string
  commitsAhead: number
  changedFilesCount: number
  untrackedFilesCount: number
  dirty: boolean
}

export interface WorktreeDiffResult {
  name: string
  path: string
  branch: string
  baseRef: string
  commitsAhead: number
  changedFilesCount: number
  untrackedFilesCount: number
  statusLines: string[]
  diffStat: string
  patch: string
  truncated: boolean
}

export interface WorktreeCleanupResult {
  name: string
  path: string
  removedWorktree: boolean
  deletedBranch: boolean
  clearedSessionSlots: string[]
}

export interface ProjectConventionsSummary {
  found: boolean
  path?: string
  chars?: number
  truncatedForInjection?: boolean
  preview?: string
}

export interface WrangleOutput {
  output: string
  tool: string
  role: string
  access: Access
  sessionSlot: string
  sessionId: string
  reusedSession: boolean
  resumeFallback: boolean
  truncated: boolean
  durationMs: number
  verification?: VerificationSummary
  reportPath?: string
  wranglerMdInjected?: boolean
  taskId?: string
  taskStep?: number
  parentSteps?: number[]
  handoffInjected?: boolean
  handoffDegradedToPointer?: boolean
}

export interface ProbeResult {
  ok: boolean
  command: string
  resolvedPath?: string
  viaNodeScript?: string
  version?: string
  error?: string
  durationMs: number
}

export interface RoundtripStep {
  name: 'create' | 'extractSessionId' | 'resume' | 'verifyMemory'
  ok: boolean
  detail: string
  durationMs: number
}

export interface RoundtripTestResult {
  ok: boolean
  toolName: string
  accessUsed: Access
  sessionId?: string
  steps: RoundtripStep[]
  totalDurationMs: number
}

export interface DescriptionLintHint {
  path: string
  level: 'warning' | 'info'
  message: string
}

export type JobStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'timed_out' | 'cancelled'

export interface JobRecord {
  version: 1
  jobId: string
  status: JobStatus
  role: string
  tool: string
  access: Access
  workdir: string
  effectiveCwd: string
  sessionSlot: string
  isolation: IsolationMode
  worktreeName?: string
  worktreePath?: string
  branch?: string
  baseRef?: string
  wrapperPid?: number
  workerPid?: number
  createdAt: string
  startedAt?: string
  finishedAt?: string
  durationMs?: number
  exitCode?: number | null
  sessionId?: string
  reusedSession?: boolean
  resumeFallback?: boolean
  truncated?: boolean
  changedFilesCount?: number
  reportPath?: string
  logPath: string
  verification?: VerificationSummary
  summary?: string
  error?: string
  taskId?: string
  taskStep?: number
  parentSteps?: number[]
}

export type TaskStepStatus = 'succeeded' | 'failed' | 'timed_out' | 'cancelled'

export interface TaskStepRecord {
  step: number
  parentSteps: number[]
  timestamp: string
  status: TaskStepStatus
  role: string
  tool: string
  access: Access
  sessionSlot: string
  sessionId: string
  reusedSession: boolean
  resumeFallback: boolean
  durationMs: number
  isolation: IsolationMode
  worktreeName?: string
  branch?: string
  changedFilesCount: number
  untrackedFilesCount: number
  commitsAhead?: number
  diffStat: string
  reportFile: string
  reportPath: string
  jobId?: string
  handoffExcerpt: string
  error?: string
}

export interface TaskNoteRecord {
  timestamp: string
  text: string
  author?: string
}

export interface TaskRecord {
  version: 1
  taskId: string
  title: string
  status: TaskStatus
  workdir: string
  createdAt: string
  updatedAt: string
  closedAt?: string
  nextStepNumber: number
  steps: TaskStepRecord[]
  notes: TaskNoteRecord[]
  slotLastStep?: Record<string, number>
}

export interface TaskListItem {
  taskId: string
  title: string
  status: TaskStatus
  createdAt: string
  updatedAt: string
  closedAt?: string
  stepCount: number
  latestStep?: number
  latestRole?: string
  latestStatus?: TaskStepStatus
  taskDir: string
  handoffPath: string
  timelinePath: string
}

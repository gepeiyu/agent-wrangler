export type Access = 'readonly' | 'write'

export type PromptVia = 'argv' | 'stdin'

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
}

export interface SecurityConfig {
  allowedRoots: string[]
}

export interface RawPluginConfig {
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
}

export interface PluginConfig {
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
  config: PluginConfig
  warnings: string[]
}

export interface ToolRunRequest {
  prompt: string
  cwd: string
  access: Access
  sessionId?: string
  signal?: AbortSignal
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
  constructor(
    public readonly kind: ToolRunErrorKind,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options)
    this.name = 'ToolRunError'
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

export type HostConfigStatus = 'ready' | 'unconfigured' | 'invalid'

export interface WranglerRpcStateResponse {
  status: HostConfigStatus
  configPath: string
  config: RawPluginConfig | null
  issues: ValidationIssue[]
  warnings: string[]
  descriptionPreview: string
  descriptionHints: DescriptionLintHint[]
  presets: Record<string, ToolConfig>
  defaultRoles: RoleConfig[]
  platform: string
}

export interface WranglerPreviewResponse {
  valid: boolean
  issues: ValidationIssue[]
  warnings: string[]
  descriptionPreview: string
  descriptionHints: DescriptionLintHint[]
}

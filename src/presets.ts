import { resolveExecutable } from './process.js'
import type { RawWranglerConfig, RoleConfig, ToolConfig } from './types.js'

export type HostTarget =
  | 'agy'
  | 'claude'
  | 'codex'
  | 'cursor'
  | 'qoder'
  | 'gemini'
  | 'opencode'
  | 'generic'

export const ALL_PRESET_NAMES = [
  'antigravity',
  'codex',
  'claude',
  'cursor',
  'qoder',
  'gemini',
  'opencode',
] as const
export type PresetName = (typeof ALL_PRESET_NAMES)[number]

export type WritePolicy = 'full' | 'safe'
export type WritePolicyMap = Partial<Record<string, WritePolicy>>

export const CONFIG_SCHEMA_URL =
  'https://raw.githubusercontent.com/gepeiyu/agent-wrangler/main/config.schema.json'

export const WRITE_POLICY_ARGS: Record<PresetName, Record<WritePolicy, string[]>> = {
  antigravity: {
    full: ['--dangerously-skip-permissions'],
    safe: ['--mode', 'accept-edits'],
  },
  codex: {
    full: ['--dangerously-bypass-approvals-and-sandbox'],
    safe: ['--full-auto'],
  },
  claude: {
    full: ['--dangerously-skip-permissions'],
    safe: ['--permission-mode', 'acceptEdits'],
  },
  cursor: {
    full: ['--force'],
    safe: [],
  },
  qoder: {
    full: ['--yolo'],
    safe: ['--permission-mode', 'accept_edits'],
  },
  gemini: {
    full: ['--approval-mode', 'yolo'],
    safe: ['--approval-mode', 'auto_edit'],
  },
  opencode: {
    full: ['--auto'],
    safe: [],
  },
}

export const TOOL_PRESETS: Record<PresetName, ToolConfig> = {
  antigravity: {
    name: 'antigravity',
    description: 'Long-context architecture planning, multi-file implementation, and code review via agy CLI',
    command: 'agy',
    promptVia: 'argv',
    createTemplate: [
      '{{accessArgs}}',
      '-p',
      '{{prompt}}',
      '--output-format',
      'json',
      '--print-timeout',
      '30m',
    ],
    resumeTemplate: [
      '{{accessArgs}}',
      '--conversation',
      '{{sessionId}}',
      '-p',
      '{{prompt}}',
      '--output-format',
      'json',
      '--print-timeout',
      '30m',
    ],
    accessArgs: {
      readonly: ['--mode', 'plan'],
      write: [...WRITE_POLICY_ARGS.antigravity.full],
    },
    result: { from: 'json', path: 'response' },
    sessionIdPath: 'conversation_id',
  },
  codex: {
    name: 'codex',
    description: 'Fast, accurate cross-file implementation and targeted fixes once a plan is clear',
    command: 'codex',
    promptVia: 'stdin',
    createTemplate: [
      'exec',
      '--json',
      '{{accessArgs}}',
      '--output-last-message',
      '{{outputFile}}',
      '-',
    ],
    resumeTemplate: [
      'exec',
      'resume',
      '{{sessionId}}',
      '--json',
      '{{accessArgs}}',
      '--output-last-message',
      '{{outputFile}}',
      '-',
    ],
    accessArgs: {
      readonly: ['-c', 'sandbox_mode="read-only"'],
      write: [...WRITE_POLICY_ARGS.codex.full],
    },
    result: { from: 'file' },
    sessionIdPath: 'thread_id',
    sessionIdRegex: 'thread_id[^A-Za-z0-9]+([A-Za-z0-9-]+)',
  },
  claude: {
    name: 'claude',
    description: 'Strong complex refactoring and cross-model review (requires API key)',
    command: 'claude',
    promptVia: 'stdin',
    createTemplate: ['-p', '--output-format', 'json', '{{accessArgs}}'],
    resumeTemplate: [
      '-p',
      '--resume',
      '{{sessionId}}',
      '--output-format',
      'json',
      '{{accessArgs}}',
    ],
    accessArgs: {
      readonly: ['--permission-mode', 'plan'],
      write: [...WRITE_POLICY_ARGS.claude.full],
    },
    result: { from: 'json', path: 'result' },
    sessionIdPath: 'session_id',
  },
  cursor: {
    name: 'cursor',
    description: 'Fast repo-level search and localized edits via Cursor CLI Agent',
    command: 'agent',
    promptVia: 'argv',
    createTemplate: ['-p', '--trust', '{{accessArgs}}', '--output-format', 'json', '{{prompt}}'],
    resumeTemplate: [
      '-p',
      '--trust',
      '--resume',
      '{{sessionId}}',
      '{{accessArgs}}',
      '--output-format',
      'json',
      '{{prompt}}',
    ],
    accessArgs: {
      readonly: ['--mode', 'plan'],
      write: [...WRITE_POLICY_ARGS.cursor.full],
    },
    result: { from: 'json', path: 'result' },
    sessionIdPath: 'session_id',
    sessionIdRegex: '"(?:session_id|chatId)"\\s*:\\s*"([^"]+)"',
  },
  qoder: {
    name: 'qoder',
    description: 'Project-wide code understanding and multi-file refactoring via qodercli',
    command: 'qodercli',
    promptVia: 'argv',
    createTemplate: ['-p', '{{prompt}}', '--output-format', 'json', '{{accessArgs}}'],
    resumeTemplate: [
      '-p',
      '{{prompt}}',
      '--output-format',
      'json',
      '--resume',
      '{{sessionId}}',
      '{{accessArgs}}',
    ],
    accessArgs: {
      readonly: ['--permission-mode', 'dont_ask'],
      write: [...WRITE_POLICY_ARGS.qoder.full],
    },
    result: { from: 'json', path: 'result' },
    sessionIdPath: 'session_id',
  },
  gemini: {
    name: 'gemini',
    description: 'Long-context code analysis, refactoring, and repo edits via Gemini CLI',
    command: 'gemini',
    promptVia: 'argv',
    createTemplate: ['-p', '{{prompt}}', '--output-format', 'json', '{{accessArgs}}'],
    resumeTemplate: [
      '--resume',
      '{{sessionId}}',
      '-p',
      '{{prompt}}',
      '--output-format',
      'json',
      '{{accessArgs}}',
    ],
    accessArgs: {
      readonly: ['--approval-mode', 'plan'],
      write: [...WRITE_POLICY_ARGS.gemini.full],
    },
    result: { from: 'json', path: 'response' },
    sessionIdPath: 'session_id',
  },
  opencode: {
    name: 'opencode',
    description: 'Multi-model code editing, analysis, and planning via OpenCode CLI',
    command: 'opencode',
    promptVia: 'stdin',
    createTemplate: ['run', '--format', 'json', '{{accessArgs}}'],
    resumeTemplate: ['run', '--format', 'json', '-s', '{{sessionId}}', '{{accessArgs}}'],
    accessArgs: {
      readonly: ['--agent', 'plan'],
      write: [...WRITE_POLICY_ARGS.opencode.full],
    },
    result: { from: 'json', path: 'part.text' },
    sessionIdPath: 'sessionID',
    sessionIdRegex: '"sessionID"\\s*:\\s*"([^"]+)"',
  },
}

export const DEFAULT_ROLES: RoleConfig[] = [
  {
    name: 'planning',
    tool: 'antigravity',
    sessionSlot: 'planning',
    access: 'readonly',
    description:
      'Use for: architecture design and implementation planning. Avoid: trivial edits or coding. Precondition: clear goal. Output: structured design and step-by-step plan.',
  },
  {
    name: 'review',
    tool: 'antigravity',
    sessionSlot: 'planning',
    access: 'readonly',
    description:
      'Use for: deep readonly review of plans or diffs (resumes planning slot). Avoid: editing files. Precondition: plan or workspace diff. Output: prioritized issues and fixes.',
  },
  {
    name: 'agy_exec',
    tool: 'antigravity',
    sessionSlot: 'agy_exec',
    access: 'write',
    description:
      'Use for: multi-file code implementation, refactoring, and edits via Antigravity CLI. Avoid: trivial edits or reviews. Precondition: clear goal. Output: changes and summary.',
  },
  {
    name: 'execution',
    tool: 'codex',
    sessionSlot: 'execution',
    access: 'write',
    description:
      'Use for: multi-file code implementation from a clear plan. Avoid: trivial edits or vague tasks. Precondition: clear goal/plan. Output: code changes and test summary.',
  },
  {
    name: 'rework',
    tool: 'codex',
    sessionSlot: 'execution',
    access: 'write',
    description:
      'Use for: targeted fixes from review or test feedback (resumes execution slot). Avoid: greenfield work or reviews. Precondition: issue list. Output: fixes and test results.',
  },
  {
    name: 'claude_exec',
    tool: 'claude',
    sessionSlot: 'claude_exec',
    access: 'write',
    description:
      'Use for: complex refactoring, tricky debugging, or hard edits (API key). Avoid: trivial edits or reviews. Precondition: clear scope. Output: code changes and summary.',
  },
  {
    name: 'second_opinion',
    tool: 'claude',
    sessionSlot: 'second_opinion',
    access: 'readonly',
    description:
      'Use for: cross-model readonly review of critical architecture or diffs. Avoid: editing code or routine checks. Precondition: plan or diff. Output: risks and advice.',
  },
  {
    name: 'cursor_exec',
    tool: 'cursor',
    sessionSlot: 'cursor_exec',
    access: 'write',
    description:
      'Use for: fast repo-level search and localized edits via Cursor Agent. Avoid: trivial edits or Q&A. Precondition: clear goal and bounds. Output: edits and summary.',
  },
  {
    name: 'qoder_exec',
    tool: 'qoder',
    sessionSlot: 'qoder_exec',
    access: 'write',
    description:
      'Use for: project-wide code comprehension and multi-file edits via Qoder CLI. Avoid: trivial edits or Q&A. Precondition: clear scope. Output: edits and summary.',
  },
  {
    name: 'gemini_exec',
    tool: 'gemini',
    sessionSlot: 'gemini_exec',
    access: 'write',
    description:
      'Use for: long-context code analysis, multi-file edits, and refactoring via Gemini CLI. Avoid: trivial edits or Q&A. Precondition: clear goal. Output: edits and summary.',
  },
  {
    name: 'opencode_exec',
    tool: 'opencode',
    sessionSlot: 'opencode_exec',
    access: 'write',
    description:
      'Use for: multi-model code editing, refactoring, and debugging via OpenCode CLI. Avoid: trivial edits or Q&A. Precondition: clear goal. Output: edits and summary.',
  },
]

export function isPresetName(name: string): name is PresetName {
  return (ALL_PRESET_NAMES as readonly string[]).includes(name)
}

export function normalizePresetName(raw: string): string {
  const lower = raw.trim().toLowerCase()
  if (lower === 'agy') return 'antigravity'
  if (lower === 'qodercli') return 'qoder'
  if (lower === 'gemini-cli' || lower === 'geminicli') return 'gemini'
  if (lower === 'open-code') return 'opencode'
  return lower
}

export function expandPresetNames(rawNames: readonly string[]): string[] {
  const result: string[] = []
  const seen = new Set<string>()
  for (const raw of rawNames) {
    const normalized = normalizePresetName(raw)
    if (!normalized) continue
    if (normalized === 'all') {
      for (const preset of ALL_PRESET_NAMES) {
        if (!seen.has(preset)) {
          seen.add(preset)
          result.push(preset)
        }
      }
      continue
    }
    if (!seen.has(normalized)) {
      seen.add(normalized)
      result.push(normalized)
    }
  }
  return result
}

export function hostToPresetName(host?: HostTarget): PresetName | undefined {
  switch (host) {
    case 'agy':
      return 'antigravity'
    case 'claude':
      return 'claude'
    case 'codex':
      return 'codex'
    case 'cursor':
      return 'cursor'
    case 'qoder':
      return 'qoder'
    case 'gemini':
      return 'gemini'
    case 'opencode':
      return 'opencode'
    case 'generic':
    case undefined:
      return undefined
  }
}

export function getDefaultPresetsForHost(host?: HostTarget): PresetName[] {
  switch (host) {
    case 'agy':
      return ['codex', 'claude']
    case 'claude':
      return ['antigravity', 'codex']
    case 'codex':
      return ['antigravity', 'claude']
    case 'cursor':
    case 'qoder':
    case 'gemini':
    case 'opencode':
    case 'generic':
    case undefined:
      return ['antigravity', 'codex', 'claude']
  }
}

export function getWritePolicyArgs(toolName: string, policy: WritePolicy): string[] | undefined {
  const normalized = normalizePresetName(toolName)
  if (!isPresetName(normalized)) return undefined
  return [...WRITE_POLICY_ARGS[normalized][policy]]
}

export function applyWritePolicy(tool: ToolConfig, policy: WritePolicy): boolean {
  const writeArgs = getWritePolicyArgs(tool.name, policy)
  if (!writeArgs) return false
  const readonlyArgs = tool.accessArgs?.readonly
    ? [...tool.accessArgs.readonly]
    : [...(TOOL_PRESETS[normalizePresetName(tool.name) as PresetName]?.accessArgs?.readonly ?? [])]
  tool.accessArgs = {
    readonly: readonlyArgs,
    write: writeArgs,
  }
  return true
}

export function parseWritePolicySpec(raw: string): {
  defaultPolicy?: WritePolicy
  perTool: WritePolicyMap
} {
  const items = raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
  if (items.length === 0) {
    throw new Error('Empty --write-policy value. Expected "full", "safe", or "tool=full|safe,...".')
  }

  let defaultPolicy: WritePolicy | undefined
  const perTool: WritePolicyMap = {}

  for (const item of items) {
    const eqIdx = item.indexOf('=')
    if (eqIdx === -1) {
      const lowered = item.toLowerCase()
      if (lowered !== 'full' && lowered !== 'safe') {
        throw new Error(
          `Invalid write policy "${item}". Expected "full", "safe", or "<tool>=full|safe".`,
        )
      }
      defaultPolicy = lowered
      continue
    }

    const rawTool = item.slice(0, eqIdx).trim()
    const rawPolicy = item.slice(eqIdx + 1).trim().toLowerCase()
    const toolName = normalizePresetName(rawTool)
    if (!isPresetName(toolName)) {
      throw new Error(
        `Unknown tool "${rawTool}" in --write-policy. Built-in presets: ${ALL_PRESET_NAMES.join(', ')}`,
      )
    }
    if (rawPolicy !== 'full' && rawPolicy !== 'safe') {
      throw new Error(
        `Invalid policy "${rawPolicy}" for tool "${toolName}". Expected "full" or "safe".`,
      )
    }
    perTool[toolName] = rawPolicy
  }

  return { defaultPolicy, perTool }
}

export async function detectInstalledPresets(options?: {
  excludeHost?: HostTarget
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
}): Promise<PresetName[]> {
  const excluded = hostToPresetName(options?.excludeHost)
  const candidates = ALL_PRESET_NAMES.filter((name) => name !== excluded)
  const checks = await Promise.all(
    candidates.map(async (name) => {
      const preset = TOOL_PRESETS[name]
      try {
        await resolveExecutable(preset.command, options?.env ?? process.env, options?.platform)
        return name
      } catch {
        return null
      }
    }),
  )
  return checks.filter((name): name is PresetName => name !== null)
}

export function clonePreset(name: string, writePolicy: WritePolicy = 'full'): ToolConfig | undefined {
  const normalized = normalizePresetName(name)
  if (!isPresetName(normalized)) return undefined
  const copy = structuredClone(TOOL_PRESETS[normalized])
  applyWritePolicy(copy, writePolicy)
  return copy
}

export function createStarterConfig(options: {
  allowedRoots: string[]
  presetNames?: string[]
  host?: HostTarget
  writePolicy?: WritePolicy
  writePolicies?: WritePolicyMap
}): RawWranglerConfig {
  const defaultPolicy: WritePolicy = options.writePolicy ?? 'full'
  const names =
    options.presetNames && options.presetNames.length > 0
      ? expandPresetNames(options.presetNames)
      : getDefaultPresetsForHost(options.host)
  const tools: ToolConfig[] = []
  for (const name of names) {
    const normalized = normalizePresetName(name)
    const policy = options.writePolicies?.[normalized] ?? defaultPolicy
    const preset = clonePreset(normalized, policy)
    if (preset) tools.push(preset)
  }
  if (tools.length === 0) {
    const fallbackPolicy = options.writePolicies?.codex ?? defaultPolicy
    tools.push(clonePreset('codex', fallbackPolicy)!)
  }

  const toolSet = new Set(tools.map((t) => t.name))
  const firstTool = tools[0]!.name
  const roles = DEFAULT_ROLES.filter((r) => toolSet.has(r.tool)).map((r) => structuredClone(r))

  if (roles.length === 0) {
    roles.push(
      {
        name: 'execution',
        tool: firstTool,
        sessionSlot: 'execution',
        access: 'write',
        description:
          'Use for: code changes once requirements are clear. Avoid: ambiguous requests. Precondition: clear goal. Output: code changes and verification summary.',
      },
      {
        name: 'second_opinion',
        tool: firstTool,
        sessionSlot: 'second_opinion',
        access: 'readonly',
        description:
          'Use for: readonly review of plans or completed diffs. Avoid: modifying code directly. Precondition: plan or workspace diff. Output: risks and recommendations.',
      },
    )
  }

  return {
    $schema: CONFIG_SCHEMA_URL,
    tools,
    roles,
    defaults: {
      resume: true,
      timeoutMs: 1_800_000,
      maxOutputChars: 20_000,
      maxConcurrentPerWorkdir: 4,
    },
    security: {
      allowedRoots: [...options.allowedRoots],
    },
  }
}

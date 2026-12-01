import type { RawPluginConfig, RoleConfig, ToolConfig } from './types.js'

export type HostTarget = 'agy' | 'claude' | 'codex' | 'cursor' | 'qoder' | 'generic'

export const ALL_PRESET_NAMES = ['antigravity', 'codex', 'claude', 'cursor', 'qoder'] as const

export const TOOL_PRESETS: Record<string, ToolConfig> = {
  antigravity: {
    name: 'antigravity',
    description: '长上下文架构规划、复杂推理与代码审查强，支持 agy 无头调用',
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
      write: ['--dangerously-skip-permissions'],
    },
    result: { from: 'json', path: 'response' },
    sessionIdPath: 'conversation_id',
  },
  codex: {
    name: 'codex',
    description: '代码修改执行快、工程落地准确，适合明确方案后的实现',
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
      '--output-last-message',
      '{{outputFile}}',
      '-',
    ],
    accessArgs: {
      readonly: ['--sandbox', 'read-only'],
      write: ['--sandbox', 'workspace-write'],
    },
    result: { from: 'file' },
    sessionIdPath: 'thread_id',
    sessionIdRegex: 'thread_id[^A-Za-z0-9]+([A-Za-z0-9-]+)',
  },
  claude: {
    name: 'claude',
    description: '复杂重构与跨模型复核稳健（需第三方 API Key）',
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
      write: ['--permission-mode', 'acceptEdits'],
    },
    result: { from: 'json', path: 'result' },
    sessionIdPath: 'session_id',
  },
  cursor: {
    name: 'cursor',
    description: '仓库级检索与局部编辑响应快，需先安装 Cursor CLI Agent',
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
      write: ['--force'],
    },
    result: { from: 'json', path: 'result' },
    sessionIdPath: 'session_id',
    sessionIdRegex: '"(?:session_id|chatId)"\\s*:\\s*"([^"]+)"',
  },
  qoder: {
    name: 'qoder',
    description: '工程级代码理解与多文件重构强，需先安装 Qoder CLI (qodercli)',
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
      write: ['--permission-mode', 'accept_edits'],
    },
    result: { from: 'json', path: 'result' },
    sessionIdPath: 'session_id',
  },
}

export const DEFAULT_ROLES: RoleConfig[] = [
  {
    name: 'planning',
    tool: 'antigravity',
    sessionSlot: 'planning',
    access: 'readonly',
    description:
      '适用：复杂需求拆解、架构权衡与实现方案规划。不适用：简单改动或直接改代码。前置：已有明确业务目标或背景。产出：结构化设计方案与实施步骤。',
  },
  {
    name: 'review',
    tool: 'antigravity',
    sessionSlot: 'planning',
    access: 'readonly',
    description:
      '适用：对代码改动或实现方案做深度只读审查（自动复用 planning 会话）。不适用：直接修改代码。前置：已有待审查的方案或工作区改动。产出：缺陷清单与改进建议。',
  },
  {
    name: 'execution',
    tool: 'codex',
    sessionSlot: 'execution',
    access: 'write',
    description:
      '适用：方案已明确、需要实际修改代码的任务。不适用：简单改动或需求尚未明确时。前置：已有明确目标或规划结论。产出：代码改动与验证摘要。',
  },
  {
    name: 'rework',
    tool: 'codex',
    sessionSlot: 'execution',
    access: 'write',
    description:
      '适用：按主代理或审查角色给出的意见进行针对性整改（自动复用执行会话）。不适用：首次开发或纯只读审查。前置：已有审查意见清单。产出：整改后的代码改动与复验结果。',
  },
  {
    name: 'claude_exec',
    tool: 'claude',
    sessionSlot: 'claude_exec',
    access: 'write',
    description:
      '适用：复杂重构、棘手排障或高难度代码实现（第三方 Key）。不适用：简单改动或纯只读评审。前置：已有明确目标与上下文。产出：代码改动与验证摘要。',
  },
  {
    name: 'second_opinion',
    tool: 'claude',
    sessionSlot: 'second_opinion',
    access: 'readonly',
    description:
      '适用：对关键方案或已完成改动做只读跨模型交叉审查。不适用：直接修改代码或常规简单审查。前置：已有方案文本或工作区改动。产出：风险点与改进建议清单。',
  },
  {
    name: 'cursor_exec',
    tool: 'cursor',
    sessionSlot: 'cursor_exec',
    access: 'write',
    description:
      '适用：需要 Cursor Agent 仓库级检索与局部快速编码修改的任务。不适用：简单单行改动或纯只读问答。前置：已有明确目标与改动边界。产出：代码改动与验证摘要。',
  },
  {
    name: 'qoder_exec',
    tool: 'qoder',
    sessionSlot: 'qoder_exec',
    access: 'write',
    description:
      '适用：需要 Qoder CLI 工程级上下文理解、多文件开发或重构的任务。不适用：简单单行改动或纯只读问答。前置：已有明确目标与改动边界。产出：代码改动与验证摘要。',
  },
]

export function normalizePresetName(raw: string): string {
  const lower = raw.trim().toLowerCase()
  if (lower === 'agy') return 'antigravity'
  if (lower === 'qodercli') return 'qoder'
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

export function getDefaultPresetsForHost(host?: HostTarget): string[] {
  switch (host) {
    case 'agy':
      return ['codex', 'claude']
    case 'claude':
      return ['antigravity', 'codex']
    case 'codex':
      return ['antigravity', 'claude']
    case 'cursor':
    case 'qoder':
    case 'generic':
    case undefined:
      return ['antigravity', 'codex', 'claude']
  }
}

export function clonePreset(name: string): ToolConfig | undefined {
  const preset = TOOL_PRESETS[normalizePresetName(name)]
  return preset ? structuredClone(preset) : undefined
}

export function createStarterConfig(options: {
  allowedRoots: string[]
  presetNames?: string[]
  host?: HostTarget
}): RawPluginConfig {
  const names =
    options.presetNames && options.presetNames.length > 0
      ? expandPresetNames(options.presetNames)
      : getDefaultPresetsForHost(options.host)
  const tools: ToolConfig[] = []
  for (const name of names) {
    const preset = clonePreset(name)
    if (preset) tools.push(preset)
  }
  if (tools.length === 0) {
    tools.push(structuredClone(TOOL_PRESETS.codex!))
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
          '适用：方案已明确、需要实际修改代码的任务。不适用：需求尚未明确时。前置：已有明确目标。产出：代码改动与验证摘要。',
      },
      {
        name: 'second_opinion',
        tool: firstTool,
        sessionSlot: 'second_opinion',
        access: 'readonly',
        description:
          '适用：对方案或已完成改动做只读交叉审查。不适用：直接修改代码。前置：已有方案或工作区改动。产出：风险与改进建议清单。',
      },
    )
  }

  return {
    $schema: './config.schema.json',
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

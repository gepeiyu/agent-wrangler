import type { RawPluginConfig, RoleConfig, ToolConfig } from './types.js'

export const TOOL_PRESETS: Record<string, ToolConfig> = {
  antigravity: {
    name: 'antigravity',
    description: '长上下文架构规划与代码审查强，改代码偏慢',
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
    result: { from: 'stdout' },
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
    description: '复杂重构与推理稳健，适合高难度代码实现与排障',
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
    createTemplate: ['-p', '{{accessArgs}}', '--output-format', 'json', '{{prompt}}'],
    resumeTemplate: [
      'resume',
      '{{sessionId}}',
      '-p',
      '{{accessArgs}}',
      '--output-format',
      'json',
      '{{prompt}}',
    ],
    accessArgs: {
      readonly: [],
      write: ['--force'],
    },
    result: { from: 'stdout' },
    sessionIdPath: 'chatId',
  },
}

export const DEFAULT_ROLES: RoleConfig[] = [
  {
    name: 'planning',
    tool: 'antigravity',
    sessionSlot: 'planning',
    access: 'readonly',
    description:
      '适用：需要方案设计、架构权衡的复杂需求。不适用：简单改动或直接改代码。前置：无。产出：设计方案与实施步骤。',
  },
  {
    name: 'execution',
    tool: 'codex',
    sessionSlot: 'execution',
    access: 'write',
    description:
      '适用：方案已明确、需要实际修改代码的任务。不适用：需求尚未明确时。前置：已有明确目标或规划结论。产出：代码改动与验证摘要。',
  },
  {
    name: 'review',
    tool: 'antigravity',
    sessionSlot: 'planning',
    access: 'readonly',
    description:
      '适用：对已完成改动做审查并给整改意见。不适用：直接改代码或尚无改动时。前置：工作区已有改动。产出：问题清单，需整改时再调 rework。',
  },
  {
    name: 'rework',
    tool: 'codex',
    sessionSlot: 'execution',
    access: 'write',
    description:
      '适用：根据审查意见进行针对性整改。不适用：首次开发或纯只读审查。前置：已有审查意见清单。产出：整改后的代码改动与复验结果。',
  },
]

export function clonePreset(name: string): ToolConfig | undefined {
  const preset = TOOL_PRESETS[name]
  return preset ? structuredClone(preset) : undefined
}

export function createStarterConfig(options: {
  allowedRoots: string[]
  presetNames?: string[]
}): RawPluginConfig {
  const names =
    options.presetNames && options.presetNames.length > 0
      ? options.presetNames
      : ['antigravity', 'codex', 'claude']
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
        name: 'planning',
        tool: firstTool,
        sessionSlot: 'planning',
        access: 'readonly',
        description:
          '适用：需要方案设计、架构权衡的复杂需求。不适用：简单改动或直接改代码。前置：无。产出：设计方案与实施步骤。',
      },
      {
        name: 'execution',
        tool: firstTool,
        sessionSlot: 'execution',
        access: 'write',
        description:
          '适用：方案已明确、需要实际修改代码的任务。不适用：需求尚未明确时。前置：已有明确目标。产出：代码改动与验证摘要。',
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

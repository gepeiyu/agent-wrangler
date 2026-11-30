import type { RawPluginConfig, RoleConfig, ToolConfig } from './types.js'

export const TOOL_PRESETS: Record<string, ToolConfig> = {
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
  antigravity: {
    name: 'antigravity',
    description: '长上下文规划与审查强（需配合 GEMINI_API_KEY / Vertex AI）',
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
}

export const DEFAULT_ROLES: RoleConfig[] = [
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
      '适用：按 Antigravity 审查意见进行针对性整改（自动复用执行会话）。不适用：首次开发或纯只读审查。前置：已有审查意见清单。产出：整改后的代码改动与复验结果。',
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
      : ['codex', 'claude']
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

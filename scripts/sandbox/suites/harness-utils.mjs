import assert from 'node:assert/strict'
import { readFile, writeFile, mkdir } from 'node:fs/promises'
import path from 'node:path'

export { assert }

export function createSuiteCollector(suiteId, title) {
  const cases = []
  return {
    suiteId,
    title,
    async test(id, name, fn) {
      const t0 = Date.now()
      try {
        const detail = await fn()
        cases.push({
          id,
          name,
          status: 'PASS',
          durationMs: Date.now() - t0,
          detail: typeof detail === 'string' ? detail : '',
        })
      } catch (err) {
        cases.push({
          id,
          name,
          status: 'FAIL',
          durationMs: Date.now() - t0,
          error: err instanceof Error ? err.message : String(err),
          stack: err instanceof Error ? err.stack : undefined,
        })
      }
    },
    skip(id, name, reason) {
      cases.push({
        id,
        name,
        status: 'SKIP',
        durationMs: 0,
        detail: reason,
      })
    },
    result() {
      const passed = cases.filter((c) => c.status === 'PASS').length
      const failed = cases.filter((c) => c.status === 'FAIL').length
      const skipped = cases.filter((c) => c.status === 'SKIP').length
      return {
        suiteId,
        title,
        passed,
        failed,
        skipped,
        total: cases.length,
        durationMs: cases.reduce((s, c) => s + c.durationMs, 0),
        cases,
      }
    },
  }
}

export async function readJsonFile(filePath) {
  return JSON.parse(await readFile(filePath, 'utf8'))
}

export async function writeJsonFile(filePath, data) {
  await mkdir(path.dirname(filePath), { recursive: true })
  await writeFile(filePath, `${JSON.stringify(data, null, 2)}\n`, 'utf8')
}

export async function readJsonlFile(filePath) {
  try {
    const raw = await readFile(filePath, 'utf8')
    return raw
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
      .map((l) => JSON.parse(l))
  } catch (err) {
    if (err?.code === 'ENOENT') return []
    throw err
  }
}

/**
 * Create a deterministic custom-tools config pointing at sandboxed `mockcli` for black-box E2E tests.
 */
export function buildMockToolsConfig({ allowedRoots, extraTools = [], extraRoles = [], defaults = {} }) {
  const baseTools = [
    {
      name: 'mock_json',
      description: 'Mock JSON worker (argv prompt, json result)',
      command: 'mockcli',
      promptVia: 'argv',
      createTemplate: ['--mode', 'json', '{{accessArgs}}', '--prompt', '{{prompt}}'],
      resumeTemplate: [
        '--mode',
        'json',
        '--resume',
        '{{sessionId}}',
        '{{accessArgs}}',
        '--prompt',
        '{{prompt}}',
      ],
      accessArgs: {
        readonly: ['--access', 'readonly'],
        write: ['--access', 'write'],
      },
      result: { from: 'json', path: 'result' },
      sessionIdPath: 'session_id',
    },
    {
      name: 'mock_file',
      description: 'Mock File/JSONL worker (stdin prompt, outputFile result)',
      command: 'mockcli',
      promptVia: 'stdin',
      createTemplate: [
        '--mode',
        'file',
        '--stdin',
        '{{accessArgs}}',
        '--output-file',
        '{{outputFile}}',
      ],
      resumeTemplate: [
        '--mode',
        'file',
        '--stdin',
        '--resume',
        '{{sessionId}}',
        '{{accessArgs}}',
        '--output-file',
        '{{outputFile}}',
      ],
      accessArgs: {
        readonly: ['--access', 'readonly'],
        write: ['--access', 'write'],
      },
      result: { from: 'file' },
      sessionIdPath: 'thread_id',
    },
    {
      name: 'mock_jsonl',
      description: 'Mock JSONL stream worker',
      command: 'mockcli',
      promptVia: 'argv',
      createTemplate: ['--mode', 'jsonl', '{{accessArgs}}', '--prompt', '{{prompt}}'],
      resumeTemplate: [
        '--mode',
        'jsonl',
        '--resume',
        '{{sessionId}}',
        '{{accessArgs}}',
        '--prompt',
        '{{prompt}}',
      ],
      accessArgs: {
        readonly: ['--access', 'readonly'],
        write: ['--access', 'write'],
      },
      result: { from: 'json', path: 'result' },
      sessionIdPath: 'thread_id',
    },
    {
      name: 'mock_stdout',
      description: 'Mock raw stdout worker (regex sessionId)',
      command: 'mockcli',
      promptVia: 'argv',
      createTemplate: ['--mode', 'stdout', '{{accessArgs}}', '--prompt', '{{prompt}}'],
      resumeTemplate: [
        '--mode',
        'stdout',
        '--resume',
        '{{sessionId}}',
        '{{accessArgs}}',
        '--prompt',
        '{{prompt}}',
      ],
      accessArgs: {
        readonly: ['--access', 'readonly'],
        write: ['--access', 'write'],
      },
      result: { from: 'stdout' },
      sessionIdRegex: 'session=([A-Za-z0-9-]+)',
    },
  ]

  const baseRoles = [
    {
      name: 'planning',
      tool: 'mock_json',
      sessionSlot: 'planning',
      access: 'readonly',
      description:
        'Use for: architecture planning. Avoid: code edits. Precondition: clear goal. Output: plan.',
    },
    {
      name: 'review',
      tool: 'mock_json',
      sessionSlot: 'planning',
      access: 'readonly',
      description:
        'Use for: readonly diff review. Avoid: edits. Precondition: diff. Output: issues.',
    },
    {
      name: 'execution',
      tool: 'mock_file',
      sessionSlot: 'execution',
      access: 'write',
      description:
        'Use for: multi-file code implementation. Avoid: vague goals. Precondition: plan. Output: edits.',
    },
    {
      name: 'rework',
      tool: 'mock_file',
      sessionSlot: 'execution',
      access: 'write',
      description:
        'Use for: targeted fixes from review. Avoid: greenfield work. Precondition: issue list. Output: fixes.',
    },
    {
      name: 'jsonl_worker',
      tool: 'mock_jsonl',
      sessionSlot: 'jsonl_slot',
      access: 'write',
      description:
        'Use for: JSONL mode validation. Avoid: none. Precondition: prompt. Output: text.',
    },
    {
      name: 'stdout_worker',
      tool: 'mock_stdout',
      sessionSlot: 'stdout_slot',
      access: 'readonly',
      description:
        'Use for: stdout regex mode validation. Avoid: edits. Precondition: prompt. Output: text.',
    },
  ]

  return {
    tools: [...baseTools, ...extraTools],
    roles: [...baseRoles, ...extraRoles],
    defaults: {
      resume: true,
      timeoutMs: 15_000,
      maxOutputChars: 20_000,
      maxConcurrentPerWorkdir: 4,
      maxSummaryChars: 4_000,
      injectWranglerMd: true,
      maxWranglerMdChars: 4_000,
      ...defaults,
    },
    security: {
      allowedRoots,
    },
  }
}

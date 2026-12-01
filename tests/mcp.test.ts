import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { validateConfig } from '../src/config.js'
import { buildWrangleDescription } from '../src/description.js'
import type { RawWranglerConfig } from '../src/types.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(__dirname, '..')
const distMcpJs = path.join(repoRoot, 'dist', 'mcp.js')
const mockCliPath = path.join(__dirname, 'fixtures', 'mock-cli.mjs')

let tmpRoot: string
let workProject: string
let outsideDir: string

function makeMockConfig(allowedRoots: string[], extra?: { sleepMs?: number }): RawWranglerConfig {
  const sleepArgs = extra?.sleepMs ? ['--sleep-ms', String(extra.sleepMs)] : []
  return {
    tools: [
      {
        name: 'codex-mock',
        description: '快速代码执行与整改',
        command: process.execPath,
        promptVia: 'stdin',
        createTemplate: [
          mockCliPath,
          '--mode',
          'file',
          '--stdin',
          ...sleepArgs,
          '{{accessArgs}}',
          '--output-file',
          '{{outputFile}}',
        ],
        resumeTemplate: [
          mockCliPath,
          '--mode',
          'file',
          '--stdin',
          ...sleepArgs,
          '{{accessArgs}}',
          '--resume',
          '{{sessionId}}',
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
        name: 'claude-mock',
        description: '跨模型交叉评审稳健',
        command: process.execPath,
        promptVia: 'argv',
        createTemplate: [
          mockCliPath,
          '--mode',
          'json',
          ...sleepArgs,
          '{{accessArgs}}',
          '--prompt',
          '{{prompt}}',
        ],
        resumeTemplate: [
          mockCliPath,
          '--mode',
          'json',
          ...sleepArgs,
          '{{accessArgs}}',
          '--resume',
          '{{sessionId}}',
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
    ],
    roles: [
      {
        name: 'execution',
        tool: 'codex-mock',
        sessionSlot: 'execution',
        access: 'write',
        description: '适用：执行代码改动。不适用：方案未明。前置：方案确定。产出：代码变更。',
      },
      {
        name: 'rework',
        tool: 'codex-mock',
        sessionSlot: 'execution',
        access: 'write',
        description: '适用：按审查意见整改。不适用：首次开发。前置：审查意见。产出：整改改动。',
      },
      {
        name: 'second_opinion',
        tool: 'claude-mock',
        sessionSlot: 'second_opinion',
        access: 'readonly',
        description: '适用：只读跨模型审查。不适用：修改代码。前置：已有方案或改动。产出：意见清单。',
      },
    ],
    defaults: {
      resume: true,
      timeoutMs: 15_000,
      maxOutputChars: 10_000,
      maxConcurrentPerWorkdir: 4,
    },
    security: {
      allowedRoots,
    },
  }
}

async function connectMcpClient(configPath: string): Promise<{
  client: Client
  close: () => Promise<void>
}> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [distMcpJs, '--config', configPath],
    env: {
      ...Object.fromEntries(
        Object.entries(process.env).filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
      ),
      AGENT_WRANGLER_CONFIG: configPath,
    },
    stderr: 'pipe',
  })

  const client = new Client({ name: 'mcp-test-client', version: '1.0.0' })
  await client.connect(transport)
  return {
    client,
    close: async () => {
      await client.close()
    },
  }
}

beforeAll(async () => {
  tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'aw-mcp-test-'))
  workProject = path.join(tmpRoot, 'project')
  outsideDir = path.join(tmpRoot, 'outside')
  await mkdir(workProject, { recursive: true })
  await mkdir(outsideDir, { recursive: true })
})

afterAll(async () => {
  await rm(tmpRoot, { recursive: true, force: true })
})

describe('Universal stdio MCP Server (dist/mcp.js)', () => {
  it('exposes 4 tools, matches buildWrangleDescription byte-for-byte, handles execution->rework reuse, list/check/reset, and hot reload', async () => {
    const cfgPath = path.join(tmpRoot, 'config.json')
    const rawCfg = makeMockConfig([workProject])
    await writeFile(cfgPath, JSON.stringify(rawCfg, null, 2), 'utf8')
    const { config: validatedCfg } = await validateConfig(rawCfg)

    const { client, close } = await connectMcpClient(cfgPath)
    try {
      // 1. listTools returns 4 tools with exact description & role enum
      const listed = await client.listTools()
      const names = listed.tools.map((t) => t.name)
      expect(names).toEqual([
        'wrangle_agent',
        'wrangle_list_roles',
        'wrangle_check',
        'wrangle_reset_slot',
      ])

      const wrangleTool = listed.tools.find((t) => t.name === 'wrangle_agent')!
      expect(wrangleTool.description).toBe(buildWrangleDescription(validatedCfg))
      const roleProp = (wrangleTool.inputSchema.properties as Record<string, { enum?: string[] }>).role
      expect(roleProp?.enum).toEqual(['execution', 'rework', 'second_opinion'])

      // 2. execution -> rework reuses session & returns metadata header + structuredContent
      const execCall = await client.callTool({
        name: 'wrangle_agent',
        arguments: {
          role: 'execution',
          workdir: workProject,
          prompt: 'Implement endpoint A',
        },
      })
      expect(execCall.isError).toBeFalsy()
      const execText = (execCall.content as Array<{ type: string; text: string }>)[0]!.text
      expect(execText).toContain('[wrangle role=execution tool=codex-mock access=write slot=execution')
      expect(execText).toContain('reused=false')
      const execStruct = execCall.structuredContent as Record<string, unknown>
      expect(execStruct.reusedSession).toBe(false)
      expect(typeof execStruct.sessionId).toBe('string')
      expect((execStruct.sessionId as string).startsWith('sess-')).toBe(true)

      const reworkCall = await client.callTool({
        name: 'wrangle_agent',
        arguments: {
          role: 'rework',
          workdir: workProject,
          prompt: 'Fix edge case from review',
        },
      })
      expect(reworkCall.isError).toBeFalsy()
      const reworkText = (reworkCall.content as Array<{ type: string; text: string }>)[0]!.text
      expect(reworkText).toContain('role=rework')
      expect(reworkText).toContain('reused=true')
      expect(reworkText).toContain('turns=2')
      const reworkStruct = reworkCall.structuredContent as Record<string, unknown>
      expect(reworkStruct.reusedSession).toBe(true)
      expect(reworkStruct.sessionId).toBe(execStruct.sessionId)

      // 3. wrangle_list_roles with workdir shows active slot
      const rolesCall = await client.callTool({
        name: 'wrangle_list_roles',
        arguments: { workdir: workProject },
      })
      expect(rolesCall.isError).toBeFalsy()
      const rolesData = rolesCall.structuredContent as {
        configPath: string
        roles: Array<{ name: string }>
        workdirSlots?: { stateDirName: string; slots: Record<string, { sessionId: string }> }
      }
      expect(rolesData.configPath).toBe(path.resolve(cfgPath))
      expect(rolesData.roles.map((r) => r.name)).toEqual(['execution', 'rework', 'second_opinion'])
      expect(rolesData.workdirSlots?.stateDirName).toBe('.agent-wrangler')
      expect(rolesData.workdirSlots?.slots.execution?.sessionId).toBe(execStruct.sessionId)

      // 4. wrangle_check probes all configured tools
      const checkCall = await client.callTool({
        name: 'wrangle_check',
        arguments: {},
      })
      expect(checkCall.isError).toBeFalsy()
      const checkData = checkCall.structuredContent as {
        ok: boolean
        tools: Array<{ name: string; ok: boolean; version?: string }>
      }
      expect(checkData.ok).toBe(true)
      expect(checkData.tools).toHaveLength(2)
      expect(checkData.tools.every((t) => t.ok && !!t.version)).toBe(true)

      // 5. wrangle_reset_slot enforces allowedRoots and resets slot so next execution starts fresh
      const badReset = await client.callTool({
        name: 'wrangle_reset_slot',
        arguments: { workdir: outsideDir, sessionSlot: 'execution' },
      })
      expect(badReset.isError).toBe(true)

      const resetCall = await client.callTool({
        name: 'wrangle_reset_slot',
        arguments: { workdir: workProject, sessionSlot: 'execution' },
      })
      expect(resetCall.isError).toBeFalsy()
      expect((resetCall.structuredContent as { cleared: boolean }).cleared).toBe(true)

      const afterResetCall = await client.callTool({
        name: 'wrangle_agent',
        arguments: {
          role: 'execution',
          workdir: workProject,
          prompt: 'Start fresh after reset',
        },
      })
      const afterResetStruct = afterResetCall.structuredContent as Record<string, unknown>
      expect(afterResetStruct.reusedSession).toBe(false)
      expect(afterResetStruct.sessionId).not.toBe(execStruct.sessionId)

      // 6. Hot reload: update config.json on disk and verify next listTools picks up changes
      const updatedRaw = makeMockConfig([workProject])
      updatedRaw.roles.push({
        name: 'claude_exec',
        tool: 'claude-mock',
        sessionSlot: 'claude_exec',
        access: 'write',
        description: '适用：复杂重构。不适用：简单改动。前置：目标清晰。产出：代码变更。',
      })
      await writeFile(cfgPath, JSON.stringify(updatedRaw, null, 2), 'utf8')
      const futureTime = new Date(Date.now() + 5000)
      await utimes(cfgPath, futureTime, futureTime)

      const { config: updatedValidated } = await validateConfig(updatedRaw)
      const relisted = await client.listTools()
      const updatedTool = relisted.tools.find((t) => t.name === 'wrangle_agent')!
      expect(updatedTool.description).toBe(buildWrangleDescription(updatedValidated))
      const updatedRoleProp = (updatedTool.inputSchema.properties as Record<string, { enum?: string[] }>).role
      expect(updatedRoleProp?.enum).toEqual(['execution', 'rework', 'second_opinion', 'claude_exec'])
    } finally {
      await close()
    }
  }, 30_000)

  it('starts cleanly without crashing when config.json is missing and returns actionable guidance', async () => {
    const missingCfgPath = path.join(tmpRoot, 'nonexistent-config.json')
    const { client, close } = await connectMcpClient(missingCfgPath)
    try {
      const listed = await client.listTools()
      expect(listed.tools.map((t) => t.name)).toContain('wrangle_agent')
      const wrangleTool = listed.tools.find((t) => t.name === 'wrangle_agent')!
      expect(wrangleTool.description).toContain('not ready')
      expect(wrangleTool.description).toContain('agent-wrangler init')

      const callRes = await client.callTool({
        name: 'wrangle_agent',
        arguments: {
          role: 'execution',
          workdir: workProject,
          prompt: 'hello',
        },
      })
      expect(callRes.isError).toBe(true)
      const errText = (callRes.content as Array<{ type: string; text: string }>)[0]!.text
      expect(errText).toContain('Config file not found')
      expect(errText).toContain('agent-wrangler init')
    } finally {
      await close()
    }
  }, 15_000)

  it('propagates MCP cancellation signal to terminate a long-running CLI process', async () => {
    const slowCfgPath = path.join(tmpRoot, 'slow-config.json')
    const slowRaw = makeMockConfig([workProject], { sleepMs: 10_000 })
    await writeFile(slowCfgPath, JSON.stringify(slowRaw, null, 2), 'utf8')

    const { client, close } = await connectMcpClient(slowCfgPath)
    try {
      const ac = new AbortController()
      const t0 = Date.now()
      const timer = setTimeout(() => ac.abort(new Error('client-cancelled')), 250)

      await expect(
        client.callTool(
          {
            name: 'wrangle_agent',
            arguments: {
              role: 'second_opinion',
              workdir: workProject,
              prompt: 'Slow operation to cancel',
            },
          },
          undefined,
          { signal: ac.signal },
        ),
      ).rejects.toThrow()

      clearTimeout(timer)
      const elapsed = Date.now() - t0
      expect(elapsed).toBeLessThan(5000)

      // Server remains alive and responsive after cancellation
      const checkAfter = await client.callTool({ name: 'wrangle_check', arguments: {} })
      expect(checkAfter.isError).toBeFalsy()
      expect((checkAfter.structuredContent as { ok: boolean }).ok).toBe(true)
    } finally {
      await close()
    }
  }, 20_000)
})

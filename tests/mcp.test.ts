import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { validateConfig } from '../src/config.js'
import { buildWrangleDescription } from '../src/description.js'
import type { RawWranglerConfig } from '../src/types.js'

const execFileAsync = promisify(execFile)

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(__dirname, '..')
const distMcpJs = path.join(repoRoot, 'dist', 'mcp.js')
const mockCliPath = path.join(__dirname, 'fixtures', 'mock-cli.mjs')

let tmpRoot: string
let workProject: string
let outsideDir: string

function makeMockConfig(
  allowedRoots: string[],
  extra?: { sleepMs?: number; writeFile?: string },
): RawWranglerConfig {
  const sleepArgs = extra?.sleepMs ? ['--sleep-ms', String(extra.sleepMs)] : []
  const writeArgs = extra?.writeFile ? ['--write-file', extra.writeFile] : []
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
          ...writeArgs,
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
          ...writeArgs,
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
  it('exposes exactly 7 tools (INV-06 v0.6.0), matches buildWrangleDescription byte-for-byte, handles execution->rework reuse, list/check/reset, and hot reload', async () => {
    const cfgPath = path.join(tmpRoot, 'config.json')
    const rawCfg = makeMockConfig([workProject])
    await writeFile(cfgPath, JSON.stringify(rawCfg, null, 2), 'utf8')
    const { config: validatedCfg } = await validateConfig(rawCfg)

    const { client, close } = await connectMcpClient(cfgPath)
    try {
      // 1. listTools returns exactly 7 tools (INV-06 / v0.6.0) with exact description, role enum, isolation, and task handoff schema
      const listed = await client.listTools()
      const names = listed.tools.map((t) => t.name)
      expect(names).toEqual([
        'wrangle_agent',
        'wrangle_list_roles',
        'wrangle_check',
        'wrangle_reset_slot',
        'wrangle_worktree',
        'wrangle_job',
        'wrangle_task',
      ])
      expect(listed.tools).toHaveLength(7)

      const wrangleTool = listed.tools.find((t) => t.name === 'wrangle_agent')!
      expect(wrangleTool.description).toBe(buildWrangleDescription(validatedCfg))
      const wrangleProps = wrangleTool.inputSchema.properties as Record<
        string,
        { enum?: string[]; type?: string }
      >
      expect(wrangleProps.role?.enum).toEqual(['execution', 'rework', 'second_opinion'])
      expect(wrangleProps.isolation?.enum).toEqual(['none', 'worktree'])
      expect(wrangleProps.worktreeName?.type).toBe('string')
      expect(wrangleProps.baseRef?.type).toBe('string')
      expect(wrangleProps.keepWorktree?.type).toBe('boolean')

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

  it('supports wrangle_agent isolation="worktree" and wrangle_worktree list/diff/cleanup end-to-end', async () => {
    const gitProj = path.join(tmpRoot, 'mcp-git-proj')
    await mkdir(gitProj, { recursive: true })
    await execFileAsync('git', ['init', '-q'], { cwd: gitProj, windowsHide: true })
    await execFileAsync('git', ['config', 'user.email', 'mcp@test.local'], {
      cwd: gitProj,
      windowsHide: true,
    })
    await execFileAsync('git', ['config', 'user.name', 'MCP Test'], {
      cwd: gitProj,
      windowsHide: true,
    })
    await writeFile(
      path.join(gitProj, '.git', 'info', 'exclude'),
      '.mock-cli-sessions/\n.agent-wrangler/\n',
      { flag: 'a' },
    )
    await writeFile(path.join(gitProj, 'README.md'), '# mcp git\n', 'utf8')
    await execFileAsync('git', ['add', '.'], { cwd: gitProj, windowsHide: true })
    await execFileAsync('git', ['commit', '-q', '-m', 'init'], { cwd: gitProj, windowsHide: true })

    const wtCfgPath = path.join(tmpRoot, 'wt-mcp-config.json')
    const rawCfg = makeMockConfig([gitProj], { writeFile: 'mcp-feature.ts' })
    await writeFile(wtCfgPath, JSON.stringify(rawCfg, null, 2), 'utf8')

    const { client, close } = await connectMcpClient(wtCfgPath)
    try {
      const execCall = await client.callTool({
        name: 'wrangle_agent',
        arguments: {
          role: 'execution',
          workdir: gitProj,
          prompt: 'Implement MCP feature',
          isolation: 'worktree',
          worktreeName: 'mcp-feat',
        },
      })
      expect(execCall.isError).toBeFalsy()
      const execText = (execCall.content as Array<{ type: string; text: string }>)[0]!.text
      expect(execText).toContain('worktree=mcp-feat')
      expect(execText).toContain('branch=wrangler/mcp-feat')
      expect(execText).toContain('changed=1')

      const execStruct = execCall.structuredContent as {
        verification: {
          isGitRepo: boolean
          isolation: string
          worktreeName: string
          branch: string
          changedFilesCount: number
          untrackedFilesCount: number
        }
      }
      expect(execStruct.verification).toMatchObject({
        isGitRepo: true,
        isolation: 'worktree',
        worktreeName: 'mcp-feat',
        branch: 'wrangler/mcp-feat',
        changedFilesCount: 1,
        untrackedFilesCount: 1,
      })

      // list
      const listCall = await client.callTool({
        name: 'wrangle_worktree',
        arguments: { workdir: gitProj, action: 'list' },
      })
      expect(listCall.isError).toBeFalsy()
      const listData = listCall.structuredContent as {
        worktrees: Array<{ name: string; branch: string; dirty: boolean }>
      }
      expect(listData.worktrees).toHaveLength(1)
      expect(listData.worktrees[0]).toMatchObject({
        name: 'mcp-feat',
        branch: 'wrangler/mcp-feat',
        dirty: true,
      })

      // diff
      const diffCall = await client.callTool({
        name: 'wrangle_worktree',
        arguments: { workdir: gitProj, action: 'diff', worktreeName: 'mcp-feat' },
      })
      expect(diffCall.isError).toBeFalsy()
      const diffData = diffCall.structuredContent as {
        name: string
        statusLines: string[]
        changedFilesCount: number
      }
      expect(diffData.name).toBe('mcp-feat')
      expect(diffData.changedFilesCount).toBe(1)
      expect(diffData.statusLines).toContain('?? mcp-feature.ts')

      // cleanup without force -> error
      const dirtyCleanup = await client.callTool({
        name: 'wrangle_worktree',
        arguments: { workdir: gitProj, action: 'cleanup', worktreeName: 'mcp-feat' },
      })
      expect(dirtyCleanup.isError).toBe(true)

      // cleanup with force -> succeeds
      const forceCleanup = await client.callTool({
        name: 'wrangle_worktree',
        arguments: {
          workdir: gitProj,
          action: 'cleanup',
          worktreeName: 'mcp-feat',
          force: true,
        },
      })
      expect(forceCleanup.isError).toBeFalsy()
      expect(forceCleanup.structuredContent).toMatchObject({
        name: 'mcp-feat',
        removedWorktree: true,
        deletedBranch: true,
        clearedSessionSlots: ['execution@wt:mcp-feat'],
      })
    } finally {
      await close()
    }
  }, 30_000)

  it('SPEC-002: wrangle_list_roles surfaces projectConventions and wrangle_agent exposes reportPath & wranglerMdInjected in header and structuredContent', async () => {
    const mdProj = path.join(tmpRoot, 'mcp-md-proj')
    await mkdir(mdProj, { recursive: true })

    const mdCfgPath = path.join(tmpRoot, 'md-mcp-config.json')
    const rawCfg = makeMockConfig([mdProj])
    await writeFile(mdCfgPath, JSON.stringify(rawCfg, null, 2), 'utf8')

    const { client, close } = await connectMcpClient(mdCfgPath)
    try {
      // 1. Without WRANGLER.md -> projectConventions.found === false
      const listBefore = await client.callTool({
        name: 'wrangle_list_roles',
        arguments: { workdir: mdProj },
      })
      expect(listBefore.isError).toBeFalsy()
      const beforeData = listBefore.structuredContent as {
        projectConventions?: { found: boolean }
      }
      expect(beforeData.projectConventions).toEqual({ found: false })

      // 2. Create WRANGLER.md (> 1500 chars to verify preview bound) -> projectConventions.found === true
      const conventionsText = '# Project Rules\nAlways run npm test.\n' + 'Rule detail. '.repeat(200)
      await writeFile(path.join(mdProj, 'WRANGLER.md'), conventionsText, 'utf8')

      const listAfter = await client.callTool({
        name: 'wrangle_list_roles',
        arguments: { workdir: mdProj },
      })
      expect(listAfter.isError).toBeFalsy()
      const afterData = listAfter.structuredContent as {
        projectConventions?: {
          found: boolean
          path?: string
          chars?: number
          truncatedForInjection?: boolean
          preview?: string
        }
      }
      expect(afterData.projectConventions?.found).toBe(true)
      expect(afterData.projectConventions?.chars).toBe(conventionsText.length)
      expect(afterData.projectConventions?.truncatedForInjection).toBe(false)
      expect(afterData.projectConventions?.preview?.length).toBeLessThanOrEqual(1500)
      expect(afterData.projectConventions?.preview).toContain('Always run npm test.')

      // 3. wrangle_agent returns reportPath + wranglerMdInjected in structuredContent & report= in header
      const callRes = await client.callTool({
        name: 'wrangle_agent',
        arguments: {
          role: 'execution',
          workdir: mdProj,
          prompt: 'Implement MCP protocol test',
        },
      })
      expect(callRes.isError).toBeFalsy()
      const callText = (callRes.content as Array<{ type: string; text: string }>)[0]!.text
      const callStruct = callRes.structuredContent as {
        reportPath?: string
        wranglerMdInjected?: boolean
      }
      expect(callStruct.wranglerMdInjected).toBe(true)
      expect(typeof callStruct.reportPath).toBe('string')
      expect(callText).toContain(`report=.agent-wrangler/reports/${path.basename(callStruct.reportPath!)}`)
    } finally {
      await close()
    }
  }, 30_000)

  it('SPEC-003: wrangle_job covers start/status/collect/cancel/list end-to-end with strict action parameter validation', async () => {
    const jobProj = path.join(tmpRoot, 'mcp-job-proj')
    await mkdir(jobProj, { recursive: true })
    await execFileAsync('git', ['init', '-q'], { cwd: jobProj, windowsHide: true })
    await execFileAsync('git', ['config', 'user.email', 'mcp-job@test.local'], {
      cwd: jobProj,
      windowsHide: true,
    })
    await execFileAsync('git', ['config', 'user.name', 'MCP Job Test'], {
      cwd: jobProj,
      windowsHide: true,
    })
    await writeFile(
      path.join(jobProj, '.git', 'info', 'exclude'),
      '.mock-cli-sessions/\n.agent-wrangler/\n',
      { flag: 'a' },
    )
    await writeFile(path.join(jobProj, 'README.md'), '# mcp job\n', 'utf8')
    await execFileAsync('git', ['add', '.'], { cwd: jobProj, windowsHide: true })
    await execFileAsync('git', ['commit', '-q', '-m', 'init'], { cwd: jobProj, windowsHide: true })

    const jobCfgPath = path.join(tmpRoot, 'job-mcp-config.json')
    const rawCfg = makeMockConfig([jobProj], { sleepMs: 700, writeFile: 'async-mcp.ts' })
    await writeFile(jobCfgPath, JSON.stringify(rawCfg, null, 2), 'utf8')

    const { client, close } = await connectMcpClient(jobCfgPath)
    try {
      // 1. Reject mismatched action-specific parameters (REQ-JOB-06)
      const badStartWithJobId = await client.callTool({
        name: 'wrangle_job',
        arguments: {
          action: 'start',
          workdir: jobProj,
          role: 'execution',
          prompt: 'hello',
          jobId: 'job-invalid',
        },
      })
      expect(badStartWithJobId.isError).toBe(true)

      const badStatusWithPrompt = await client.callTool({
        name: 'wrangle_job',
        arguments: {
          action: 'status',
          workdir: jobProj,
          jobId: 'job-20261208-000000-aaaaaa',
          prompt: 'not allowed on status',
        },
      })
      expect(badStatusWithPrompt.isError).toBe(true)

      const badListWithWaitMs = await client.callTool({
        name: 'wrangle_job',
        arguments: {
          action: 'list',
          workdir: jobProj,
          waitMs: 500,
        },
      })
      expect(badListWithWaitMs.isError).toBe(true)

      // 2. Start an isolated worktree job
      const startCall = await client.callTool({
        name: 'wrangle_job',
        arguments: {
          action: 'start',
          workdir: jobProj,
          role: 'execution',
          prompt: 'Async MCP worktree feature',
          isolation: 'worktree',
        },
      })
      expect(startCall.isError).toBeFalsy()
      const startData = startCall.structuredContent as {
        jobId: string
        status: string
        worktreeName: string
        branch: string
        logPath: string
      }
      expect(startData.jobId).toMatch(/^job-/)
      expect(startData.worktreeName).toMatch(/^job-[0-9a-f]{6}$/)
      expect(startData.branch).toBe(`wrangler/${startData.worktreeName}`)

      // 3. Immediate collect while active returns { ready: false, job } (NOT an error)
      const earlyCollect = await client.callTool({
        name: 'wrangle_job',
        arguments: {
          action: 'collect',
          workdir: jobProj,
          jobId: startData.jobId,
          waitMs: 0,
        },
      })
      expect(earlyCollect.isError).toBeFalsy()
      const earlyData = earlyCollect.structuredContent as { ready: boolean; job: { status: string } }
      expect(earlyData.ready).toBe(false)
      expect(['queued', 'running']).toContain(earlyData.job.status)

      // 4. status with waitMs waits until completion
      const statusCall = await client.callTool({
        name: 'wrangle_job',
        arguments: {
          action: 'status',
          workdir: jobProj,
          jobId: startData.jobId,
          waitMs: 15_000,
        },
      })
      expect(statusCall.isError).toBeFalsy()
      const statusData = statusCall.structuredContent as { job: { status: string } }
      expect(statusData.job.status).toBe('succeeded')

      // 5. collect is idempotent and returns header + reportPath + verification
      const collect1 = await client.callTool({
        name: 'wrangle_job',
        arguments: { action: 'collect', workdir: jobProj, jobId: startData.jobId },
      })
      const collect2 = await client.callTool({
        name: 'wrangle_job',
        arguments: { action: 'collect', workdir: jobProj, jobId: startData.jobId },
      })
      expect(collect1.isError).toBeFalsy()
      expect(collect2.isError).toBeFalsy()
      const c1Text = (collect1.content as Array<{ type: string; text: string }>)[0]!.text
      const c2Text = (collect2.content as Array<{ type: string; text: string }>)[0]!.text
      expect(c1Text).toBe(c2Text)
      expect(c1Text).toContain(`jobId=${startData.jobId}`)
      expect(c1Text).toContain(`worktree=${startData.worktreeName}`)
      const c1Struct = collect1.structuredContent as {
        ready: boolean
        reportPath: string
        verification: { changedFilesCount: number; worktreeName: string }
      }
      expect(c1Struct.ready).toBe(true)
      expect(typeof c1Struct.reportPath).toBe('string')
      expect(c1Struct.verification.changedFilesCount).toBe(1)
      expect(c1Struct.verification.worktreeName).toBe(startData.worktreeName)

      // 6. Start a second job and cancel it via wrangle_job(action="cancel")
      const cancelTargetStart = await client.callTool({
        name: 'wrangle_job',
        arguments: {
          action: 'start',
          workdir: jobProj,
          role: 'second_opinion',
          prompt: 'Cancel me from MCP',
        },
      })
      expect(cancelTargetStart.isError).toBeFalsy()
      const cancelJobId = (cancelTargetStart.structuredContent as { jobId: string }).jobId

      const cancelCall = await client.callTool({
        name: 'wrangle_job',
        arguments: { action: 'cancel', workdir: jobProj, jobId: cancelJobId },
      })
      expect(cancelCall.isError).toBeFalsy()
      const cancelData = cancelCall.structuredContent as { job: { status: string } }
      expect(cancelData.job.status).toBe('cancelled')

      // 7. list with statusFilter="terminal" includes both jobs
      const listCall = await client.callTool({
        name: 'wrangle_job',
        arguments: { action: 'list', workdir: jobProj, statusFilter: 'terminal' },
      })
      expect(listCall.isError).toBeFalsy()
      const listData = listCall.structuredContent as { jobs: Array<{ jobId: string; status: string }> }
      const listedIds = listData.jobs.map((j) => j.jobId)
      expect(listedIds).toContain(startData.jobId)
      expect(listedIds).toContain(cancelJobId)

      // 8. Review regressions (P2-4 & P1-3): strict MCP runtime arg validation & monorepo wrangle_reset_slot
      const badAgentResume = await client.callTool({
        name: 'wrangle_agent',
        arguments: {
          role: 'execution',
          workdir: jobProj,
          prompt: 'hello',
          resume: 'false' as unknown as boolean,
        },
      })
      expect(badAgentResume.isError).toBe(true)

      const badAgentUnknown = await client.callTool({
        name: 'wrangle_agent',
        arguments: {
          role: 'execution',
          workdir: jobProj,
          prompt: 'hello',
          bogusFlag: true,
        },
      })
      expect(badAgentUnknown.isError).toBe(true)

      const badWtListForce = await client.callTool({
        name: 'wrangle_worktree',
        arguments: {
          workdir: jobProj,
          action: 'list',
          force: true,
        },
      })
      expect(badWtListForce.isError).toBe(true)

      // Monorepo subdir wrangle_reset_slot clears sub:packages/api#execution without affecting repo root
      const subDir = path.join(jobProj, 'packages', 'api')
      await mkdir(subDir, { recursive: true })
      const rootRun = await client.callTool({
        name: 'wrangle_agent',
        arguments: { role: 'execution', workdir: jobProj, prompt: 'root turn' },
      })
      expect(rootRun.isError).toBeFalsy()
      const rootSid = (rootRun.structuredContent as { sessionId: string }).sessionId

      const subRun = await client.callTool({
        name: 'wrangle_agent',
        arguments: { role: 'execution', workdir: subDir, prompt: 'sub turn' },
      })
      expect(subRun.isError).toBeFalsy()

      const subReset = await client.callTool({
        name: 'wrangle_reset_slot',
        arguments: { workdir: subDir, sessionSlot: 'execution' },
      })
      expect(subReset.isError).toBeFalsy()
      expect(subReset.structuredContent).toMatchObject({
        cleared: true,
        resolvedSlotKey: 'sub:packages/api#execution',
      })

      // Repo root execution slot MUST remain intact
      const rolesAfterSubReset = await client.callTool({
        name: 'wrangle_list_roles',
        arguments: { workdir: jobProj },
      })
      const slotsMap = (
        rolesAfterSubReset.structuredContent as {
          workdirSlots: { slots: Record<string, { sessionId: string }> }
        }
      ).workdirSlots.slots
      expect(slotsMap.execution?.sessionId).toBe(rootSid)
      expect(slotsMap['sub:packages/api#execution']).toBeUndefined()
    } finally {
      await close()
    }
  }, 40_000)

  it('SPEC-006 Scenario HRD-F (REQ-HRD-06 & INV-06): hot-reloads config changes occurring within the exact same mtimeMs tick while keeping strictly 7 tools', async () => {
    const cfgPath = path.join(tmpRoot, 'same-tick-mcp-config.json')
    const baseCfg = makeMockConfig([workProject])
    await writeFile(cfgPath, JSON.stringify(baseCfg, null, 2), 'utf8')
    const fixedTime = new Date(Date.now() - 8_000)
    await utimes(cfgPath, fixedTime, fixedTime)

    const { client, close } = await connectMcpClient(cfgPath)
    try {
      const before = await client.listTools()
      expect(before.tools).toHaveLength(7)
      const beforeRoles =
        (
          before.tools.find((t) => t.name === 'wrangle_agent')?.inputSchema?.properties as Record<
            string,
            { enum?: string[] }
          >
        )?.role?.enum ?? []
      expect(beforeRoles).not.toContain('same_tick_role')

      // Mutate config content (new role -> different file size) and force identical mtimeMs
      const mutated = structuredClone(baseCfg)
      mutated.roles.push({
        name: 'same_tick_role',
        tool: 'claude-mock',
        sessionSlot: 'same_tick_slot',
        access: 'readonly',
        description: 'Use for: same mtime tick reload check. Avoid: writes. Precondition: none. Output: text.',
      })
      await writeFile(cfgPath, JSON.stringify(mutated, null, 2), 'utf8')
      await utimes(cfgPath, fixedTime, fixedTime)

      const after = await client.listTools()
      expect(after.tools).toHaveLength(7)
      const afterRoles =
        (
          after.tools.find((t) => t.name === 'wrangle_agent')?.inputSchema?.properties as Record<
            string,
            { enum?: string[] }
          >
        )?.role?.enum ?? []
      expect(afterRoles).toContain('same_tick_role')
    } finally {
      await close()
    }
  }, 20_000)

  it('SPEC-007: wrangle_task covers create/list/get/update/close and integrates with wrangle_agent and wrangle_list_roles(workdir)', async () => {
    const taskProj = path.join(tmpRoot, 'mcp-task-proj')
    await mkdir(taskProj, { recursive: true })
    const cfgPath = path.join(tmpRoot, 'mcp-task-config.json')
    await writeFile(cfgPath, JSON.stringify(makeMockConfig([taskProj]), null, 2), 'utf8')

    const { client, close } = await connectMcpClient(cfgPath)
    try {
      // 1. Create task via wrangle_task
      const created = await client.callTool({
        name: 'wrangle_task',
        arguments: {
          action: 'create',
          workdir: taskProj,
          taskId: 'mcp-handoff-demo',
          title: 'MCP Handoff Demo',
          brief: 'Deliver feature via multi-agent Markdown handoff.',
        },
      })
      expect(created.isError).toBeFalsy()
      const createdData = created.structuredContent as {
        task: { taskId: string; status: string }
        handoffPath: string
      }
      expect(createdData.task.taskId).toBe('mcp-handoff-demo')
      expect(createdData.task.status).toBe('open')

      // 2. wrangle_list_roles(workdir) surfaces activeTasks
      const rolesRes = await client.callTool({
        name: 'wrangle_list_roles',
        arguments: { workdir: taskProj },
      })
      const rolesData = rolesRes.structuredContent as {
        activeTasks?: Array<{ taskId: string; title: string }>
      }
      expect(rolesData.activeTasks?.some((t) => t.taskId === 'mcp-handoff-demo')).toBe(true)

      // 3. Dispatch two steps under taskId via wrangle_agent
      const step1 = await client.callTool({
        name: 'wrangle_agent',
        arguments: {
          role: 'second_opinion',
          workdir: taskProj,
          taskId: 'mcp-handoff-demo',
          prompt: 'Review initial architecture',
        },
      })
      expect(step1.isError).toBeFalsy()
      expect((step1.content as Array<{ text: string }>)[0]!.text).toContain('task=mcp-handoff-demo#1')

      const step2 = await client.callTool({
        name: 'wrangle_agent',
        arguments: {
          role: 'execution',
          workdir: taskProj,
          taskId: 'mcp-handoff-demo',
          prompt: 'Implement approved changes',
        },
      })
      expect(step2.isError).toBeFalsy()
      expect((step2.content as Array<{ text: string }>)[0]!.text).toContain('task=mcp-handoff-demo#2')

      // 4. Update note & inspect via get (including timeline & step 2)
      const updated = await client.callTool({
        name: 'wrangle_task',
        arguments: {
          action: 'update',
          workdir: taskProj,
          taskId: 'mcp-handoff-demo',
          note: 'QA verified',
        },
      })
      expect(updated.isError).toBeFalsy()

      const got = await client.callTool({
        name: 'wrangle_task',
        arguments: {
          action: 'get',
          workdir: taskProj,
          taskId: 'mcp-handoff-demo',
          includeTimeline: true,
          step: 2,
        },
      })
      expect(got.isError).toBeFalsy()
      const gotData = got.structuredContent as {
        task: { steps: unknown[]; notes: unknown[] }
        timeline: string
        stepContent: string
      }
      expect(gotData.task.steps).toHaveLength(2)
      expect(gotData.task.notes).toHaveLength(1)
      expect(gotData.timeline).toContain('QA verified')
      expect(gotData.stepContent).toContain('taskId: "mcp-handoff-demo"')

      // 5. Close & verify list filter + unknown argument guard
      const closed = await client.callTool({
        name: 'wrangle_task',
        arguments: {
          action: 'close',
          workdir: taskProj,
          taskId: 'mcp-handoff-demo',
          status: 'completed',
        },
      })
      expect(closed.isError).toBeFalsy()

      const listed = await client.callTool({
        name: 'wrangle_task',
        arguments: {
          action: 'list',
          workdir: taskProj,
          statusFilter: 'completed',
        },
      })
      const listedData = listed.structuredContent as { tasks: Array<{ taskId: string }> }
      expect(listedData.tasks.map((t) => t.taskId)).toEqual(['mcp-handoff-demo'])

      const badArg = await client.callTool({
        name: 'wrangle_task',
        arguments: {
          action: 'list',
          workdir: taskProj,
          bogus: true,
        },
      })
      expect(badArg.isError).toBe(true)
    } finally {
      await close()
    }
  }, 30_000)
})

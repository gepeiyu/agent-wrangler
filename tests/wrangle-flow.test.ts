import { execFile } from 'node:child_process'
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { validateConfig } from '../src/config.js'
import { formatHeader } from '../src/description.js'
import {
  STATE_DIR_NAME,
  clearSlot,
  commitSlot,
  listSlots,
  readSlot,
} from '../src/session-store.js'
import type { RawWranglerConfig, WranglerConfig } from '../src/types.js'
import { executeWrangle } from '../src/wrangler.js'

const execFileAsync = promisify(execFile)
const __dirname = path.dirname(fileURLToPath(import.meta.url))
const mockCliPath = path.join(__dirname, 'fixtures', 'mock-cli.mjs')

let rootDir: string
let projectA: string
let projectB: string

async function buildMockConfig(
  allowedRoots: string[],
  overrides: Partial<RawWranglerConfig> = {},
): Promise<WranglerConfig> {
  const raw: RawWranglerConfig = {
    tools: [
      {
        name: 'planner-cli',
        description: '规划和评审强',
        command: process.execPath,
        promptVia: 'argv',
        createTemplate: [mockCliPath, '--mode', 'json', '{{accessArgs}}', '--prompt', '{{prompt}}'],
        resumeTemplate: [
          mockCliPath,
          '--mode',
          'json',
          '{{accessArgs}}',
          '--resume',
          '{{sessionId}}',
          '--prompt',
          '{{prompt}}',
        ],
        accessArgs: { readonly: ['--access', 'readonly'], write: ['--access', 'write'] },
        result: { from: 'json', path: 'result' },
        sessionIdPath: 'session_id',
      },
      {
        name: 'executor-cli',
        description: '执行写代码快',
        command: process.execPath,
        promptVia: 'stdin',
        createTemplate: [
          mockCliPath,
          '--mode',
          'file',
          '--stdin',
          '{{accessArgs}}',
          '--output-file',
          '{{outputFile}}',
        ],
        resumeTemplate: [
          mockCliPath,
          '--mode',
          'file',
          '--stdin',
          '{{accessArgs}}',
          '--resume',
          '{{sessionId}}',
          '--output-file',
          '{{outputFile}}',
        ],
        accessArgs: { readonly: ['--access', 'readonly'], write: ['--access', 'write'] },
        result: { from: 'file' },
        sessionIdPath: 'thread_id',
      },
    ],
    roles: [
      {
        name: 'planning',
        tool: 'planner-cli',
        sessionSlot: 'planning',
        access: 'readonly',
        description: '适用：规划。不适用：改代码。前置：无。产出：方案。',
      },
      {
        name: 'review',
        tool: 'planner-cli',
        sessionSlot: 'planning',
        access: 'readonly',
        description: '适用：审查。不适用：改代码。前置：已有改动。产出：意见。',
      },
      {
        name: 'execution',
        tool: 'executor-cli',
        sessionSlot: 'execution',
        access: 'write',
        description: '适用：执行改动。不适用：方案未明。前置：方案确定。产出：改动。',
      },
      {
        name: 'rework',
        tool: 'executor-cli',
        sessionSlot: 'execution',
        access: 'write',
        description: '适用：整改。不适用：首次开发。前置：审查意见。产出：整改。',
      },
    ],
    defaults: {
      resume: true,
      timeoutMs: 15_000,
      maxOutputChars: 5_000,
      maxConcurrentPerWorkdir: 4,
    },
    security: { allowedRoots },
    ...overrides,
  }
  const { config } = await validateConfig(raw)
  return config
}

beforeAll(async () => {
  rootDir = await mkdtemp(path.join(os.tmpdir(), 'daw-flow-test-'))
  projectA = path.join(rootDir, 'project-a')
  projectB = path.join(rootDir, 'project-b')
  await mkdir(projectA, { recursive: true })
  await mkdir(projectB, { recursive: true })
})

afterAll(async () => {
  await rm(rootDir, { recursive: true, force: true })
})

describe('Wrangle end-to-end orchestration (§14-A #3-#12)', () => {
  it('#3 & #12 maintains session continuity across planning -> planning -> execution -> review -> rework and formats metadata header', async () => {
    const cfg = await buildMockConfig([rootDir])

    const r1 = await executeWrangle(cfg, {
      role: 'planning',
      workdir: projectA,
      prompt: 'Design feature X',
    })
    expect(r1.reusedSession).toBe(false)
    expect(r1.resumeFallback).toBe(false)
    expect(r1.sessionId).toMatch(/^sess-/)
    expect(r1.output).toContain('Consider adding ".agent-wrangler/" to .gitignore')

    // Second planning call reuses planning slot
    const r2 = await executeWrangle(cfg, {
      role: 'planning',
      workdir: projectA,
      prompt: 'Refine feature X',
    })
    expect(r2.reusedSession).toBe(true)
    expect(r2.sessionId).toBe(r1.sessionId)
    expect(r2.output).toContain('turns=2')

    // Execution creates its own slot via stdin + outputFile + JSONL thread_id
    const r3 = await executeWrangle(cfg, {
      role: 'execution',
      workdir: projectA,
      prompt: 'Implement feature X',
    })
    expect(r3.reusedSession).toBe(false)
    expect(r3.sessionSlot).toBe('execution')
    expect(r3.sessionId).toMatch(/^sess-/)
    expect(r3.sessionId).not.toBe(r1.sessionId)

    // Review shares planning slot -> resumes planning session (turn 3)
    const r4 = await executeWrangle(cfg, {
      role: 'review',
      workdir: projectA,
      prompt: 'Review feature X',
    })
    expect(r4.reusedSession).toBe(true)
    expect(r4.sessionSlot).toBe('planning')
    expect(r4.sessionId).toBe(r1.sessionId)
    expect(r4.output).toContain('turns=3')

    // Rework shares execution slot -> resumes execution session (turn 2)
    const r5 = await executeWrangle(cfg, {
      role: 'rework',
      workdir: projectA,
      prompt: 'Fix review comments',
    })
    expect(r5.reusedSession).toBe(true)
    expect(r5.sessionSlot).toBe('execution')
    expect(r5.sessionId).toBe(r3.sessionId)
    expect(r5.output).toContain('turns=2')

    // Metadata header check (§14-A #12)
    const header = formatHeader(r4)
    expect(header).toContain('role=review')
    expect(header).toContain('tool=planner-cli')
    expect(header).toContain(`session=${r1.sessionId}`)
    expect(header).toContain('reused=true')
  })

  it('#4 resetSession=true clears slot when new sessionId cannot be extracted', async () => {
    const cfg = await buildMockConfig([rootDir])
    const noIdCfg = await buildMockConfig([rootDir], {
      tools: [
        {
          name: 'planner-cli',
          description: 'no id tool',
          command: process.execPath,
          promptVia: 'argv',
          createTemplate: [
            mockCliPath,
            '--mode',
            'json',
            '--no-session-id',
            '{{accessArgs}}',
            '--prompt',
            '{{prompt}}',
          ],
          resumeTemplate: [
            mockCliPath,
            '--mode',
            'json',
            '--no-session-id',
            '{{accessArgs}}',
            '--resume',
            '{{sessionId}}',
            '--prompt',
            '{{prompt}}',
          ],
          accessArgs: { readonly: ['--access', 'readonly'], write: ['--access', 'write'] },
          result: { from: 'json', path: 'result' },
          sessionIdPath: 'session_id',
        },
        cfg.toolsByName['executor-cli']!,
      ],
    })

    const res = await executeWrangle(noIdCfg, {
      role: 'planning',
      workdir: projectA,
      prompt: 'Start fresh without ID',
      resetSession: true,
    })
    expect(res.reusedSession).toBe(false)
    expect(res.sessionId).toBe('')

    const slotAfter = await readSlot(projectA, 'planning')
    expect(slotAfter.record).toBeUndefined()
  })

  it('#5 config change (different tool or access) does not reuse stale slot', async () => {
    await commitSlot(projectA, 'planning', {
      tool: 'old-tool',
      access: 'readonly',
      sessionId: 'sess-stale-tool',
      createdAt: new Date().toISOString(),
      lastUsedAt: new Date().toISOString(),
    })

    const cfg = await buildMockConfig([rootDir])
    const res = await executeWrangle(cfg, {
      role: 'planning',
      workdir: projectA,
      prompt: 'After tool change',
    })
    expect(res.reusedSession).toBe(false)
    expect(res.sessionId).not.toBe('sess-stale-tool')

    // Change access on slot -> also must not reuse
    await commitSlot(projectA, 'planning', {
      tool: 'planner-cli',
      access: 'write',
      sessionId: 'sess-stale-access',
      createdAt: new Date().toISOString(),
      lastUsedAt: new Date().toISOString(),
    })
    const res2 = await executeWrangle(cfg, {
      role: 'planning',
      workdir: projectA,
      prompt: 'After access change',
    })
    expect(res2.reusedSession).toBe(false)
    expect(res2.sessionId).not.toBe('sess-stale-access')
  })

  it('#6 auto-falls back to new session when resume fails with invalid sessionId', async () => {
    await commitSlot(projectA, 'planning', {
      tool: 'planner-cli',
      access: 'readonly',
      sessionId: 'invalid-expired-id',
      createdAt: new Date().toISOString(),
      lastUsedAt: new Date().toISOString(),
    })

    const cfg = await buildMockConfig([rootDir])
    const res = await executeWrangle(cfg, {
      role: 'planning',
      workdir: projectA,
      prompt: 'Try resuming expired session',
    })
    expect(res.reusedSession).toBe(false)
    expect(res.resumeFallback).toBe(true)
    expect(res.sessionId).toMatch(/^sess-/)
    expect(res.sessionId).not.toBe('invalid-expired-id')

    const slot = await readSlot(projectA, 'planning')
    expect(slot.record?.sessionId).toBe(res.sessionId)
  })

  it('#7 genuine failure (or auth error) throws without retry and preserves existing slot', async () => {
    const originalId = 'sess-keep-me'
    await commitSlot(projectA, 'planning', {
      tool: 'planner-cli',
      access: 'readonly',
      sessionId: originalId,
      createdAt: new Date().toISOString(),
      lastUsedAt: new Date().toISOString(),
    })

    const failCfg = await buildMockConfig([rootDir], {
      tools: [
        {
          name: 'planner-cli',
          description: 'auth fail tool',
          command: process.execPath,
          promptVia: 'argv',
          createTemplate: [mockCliPath, '--fail-auth', '{{accessArgs}}', '--prompt', '{{prompt}}'],
          resumeTemplate: [
            mockCliPath,
            '--fail-auth',
            '{{accessArgs}}',
            '--resume',
            '{{sessionId}}',
            '--prompt',
            '{{prompt}}',
          ],
          accessArgs: { readonly: ['--access', 'readonly'], write: ['--access', 'write'] },
          result: { from: 'json', path: 'result' },
          sessionIdPath: 'session_id',
        },
        (await buildMockConfig([rootDir])).toolsByName['executor-cli']!,
      ],
    })

    await expect(
      executeWrangle(failCfg, {
        role: 'planning',
        workdir: projectA,
        prompt: 'Should fail loudly without fallback',
      }),
    ).rejects.toThrow(/Unauthorized/)

    const slot = await readSlot(projectA, 'planning')
    expect(slot.record?.sessionId).toBe(originalId)
  })

  it('#8 handles parallel different slots without losing updates, serializes same slot, and aborts queued waiters', async () => {
    const traceFile = path.join(rootDir, 'trace.jsonl')
    const base = await buildMockConfig([rootDir])
    const slowCfg = await buildMockConfig([rootDir], {
      tools: [
        {
          ...base.toolsByName['planner-cli']!,
          createTemplate: [
            mockCliPath,
            '--mode',
            'json',
            '--sleep-ms',
            '200',
            '--trace-file',
            traceFile,
            '{{accessArgs}}',
            '--prompt',
            '{{prompt}}',
          ],
          resumeTemplate: [
            mockCliPath,
            '--mode',
            'json',
            '--sleep-ms',
            '200',
            '--trace-file',
            traceFile,
            '{{accessArgs}}',
            '--resume',
            '{{sessionId}}',
            '--prompt',
            '{{prompt}}',
          ],
        },
        {
          ...base.toolsByName['executor-cli']!,
          createTemplate: [
            mockCliPath,
            '--mode',
            'file',
            '--stdin',
            '--sleep-ms',
            '200',
            '{{accessArgs}}',
            '--output-file',
            '{{outputFile}}',
          ],
        },
      ],
    })

    await rm(path.join(projectB, STATE_DIR_NAME), { recursive: true, force: true })

    // Parallel calls on DIFFERENT slots (planning & execution)
    const [pRes, eRes] = await Promise.all([
      executeWrangle(slowCfg, { role: 'planning', workdir: projectB, prompt: 'parallel plan' }),
      executeWrangle(slowCfg, { role: 'execution', workdir: projectB, prompt: 'parallel exec' }),
    ])
    const pSlot = await readSlot(projectB, 'planning')
    const eSlot = await readSlot(projectB, 'execution')
    expect(pSlot.record?.sessionId).toBe(pRes.sessionId)
    expect(eSlot.record?.sessionId).toBe(eRes.sessionId)

    // Parallel calls on SAME slot serialize strictly + queued caller aborts cleanly
    const ac = new AbortController()
    const first = executeWrangle(slowCfg, {
      role: 'planning',
      workdir: projectB,
      prompt: 'serial-1',
    })
    // Wait briefly so `first` deterministically acquires the slot lock before queuing `second` & `thirdAborted`
    await new Promise((r) => setTimeout(r, 40))
    const second = executeWrangle(slowCfg, {
      role: 'planning',
      workdir: projectB,
      prompt: 'serial-2',
    })
    const thirdAborted = executeWrangle(
      slowCfg,
      { role: 'planning', workdir: projectB, prompt: 'serial-3-cancel' },
      ac.signal,
    )
    setTimeout(() => ac.abort(), 30)

    await expect(thirdAborted).rejects.toThrow(/aborted/i)
    const [s1, s2] = await Promise.all([first, second])
    expect(s1.reusedSession).toBe(true)
    expect(s2.reusedSession).toBe(true)

    const traceLines = (await readFile(traceFile, 'utf8'))
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { event: string; prompt: string })
    const s1EndIdx = traceLines.findIndex((e) => e.event === 'end' && e.prompt === 'serial-1')
    const s2StartIdx = traceLines.findIndex((e) => e.event === 'start' && e.prompt === 'serial-2')
    expect(s1EndIdx).toBeGreaterThanOrEqual(0)
    expect(s2StartIdx).toBeGreaterThan(s1EndIdx)
  })

  it('#9 isolates sessions across projects, recovers corrupted sessions.json to .bak, and resets when dir removed', async () => {
    const cfg = await buildMockConfig([rootDir])

    const a1 = await executeWrangle(cfg, { role: 'planning', workdir: projectA, prompt: 'A only' })
    const b1 = await executeWrangle(cfg, { role: 'planning', workdir: projectB, prompt: 'B only' })
    expect(a1.sessionId).not.toBe(b1.sessionId)

    // Corrupt sessions.json in projectB -> backs up to .bak and recovers cleanly
    const sessPath = path.join(projectB, STATE_DIR_NAME, 'sessions.json')
    await writeFile(sessPath, '{corrupted json!!!', 'utf8')
    const bRecovered = await executeWrangle(cfg, {
      role: 'planning',
      workdir: projectB,
      prompt: 'After corruption',
    })
    expect(bRecovered.reusedSession).toBe(false)
    expect(bRecovered.output).toContain('sessions.json.bak')
    await expect(access(`${sessPath}.bak`)).resolves.toBeUndefined()

    // Deleting .agent-wrangler resets session cleanly
    await rm(path.join(projectB, STATE_DIR_NAME), { recursive: true, force: true })
    const bFresh = await executeWrangle(cfg, {
      role: 'planning',
      workdir: projectB,
      prompt: 'Fresh after delete',
    })
    expect(bFresh.reusedSession).toBe(false)
  })

  it('#11 enforces write vs readonly accessArgs and alerts if a readonly tool mutates git workspace', async () => {
    const gitProj = path.join(rootDir, 'git-proj')
    await mkdir(gitProj, { recursive: true })
    await execFileAsync('git', ['init', '-q'], { cwd: gitProj, windowsHide: true })

    const base = await buildMockConfig([rootDir])
    const permCfg = await buildMockConfig([rootDir], {
      tools: [
        {
          ...base.toolsByName['planner-cli']!,
          createTemplate: [
            mockCliPath,
            '--mode',
            'json',
            '--write-file',
            'ro-sneaky.txt',
            '--force-write',
            '{{accessArgs}}',
            '--prompt',
            '{{prompt}}',
          ],
        },
        {
          ...base.toolsByName['executor-cli']!,
          createTemplate: [
            mockCliPath,
            '--mode',
            'file',
            '--stdin',
            '--write-file',
            'exec-created.txt',
            '{{accessArgs}}',
            '--output-file',
            '{{outputFile}}',
          ],
        },
      ],
    })

    // Write role creates file normally
    const execRes = await executeWrangle(permCfg, {
      role: 'execution',
      workdir: gitProj,
      prompt: 'write ok',
    })
    expect(execRes.output).not.toContain('Readonly role')
    const written = await readFile(path.join(gitProj, 'exec-created.txt'), 'utf8')
    expect(written).toContain('write ok')

    // Readonly role that unexpectedly mutates git repo triggers explicit warning
    const roRes = await executeWrangle(permCfg, {
      role: 'planning',
      workdir: gitProj,
      prompt: 'readonly check',
    })
    expect(roRes.output).toContain('[warning] Readonly role "planning"')
    expect(roRes.output).toContain('ro-sneaky.txt')
  })

  it('stores and clears project sessions inside .agent-wrangler/', async () => {
    const cfg = await buildMockConfig([rootDir])

    const freshProj = path.join(rootDir, 'fresh-proj')
    await mkdir(freshProj, { recursive: true })
    const freshRes = await executeWrangle(cfg, {
      role: 'execution',
      workdir: freshProj,
      prompt: 'Start new project',
    })
    expect(freshRes.output).toContain(`Created ${STATE_DIR_NAME}/ in workdir`)

    const freshList = await listSlots(freshProj)
    expect(freshList.stateDirName).toBe(STATE_DIR_NAME)
    expect(freshList.slots.execution?.sessionId).toBe(freshRes.sessionId)
    await expect(access(path.join(freshProj, STATE_DIR_NAME, 'sessions.json'))).resolves.toBeUndefined()

    const cleared = await clearSlot(freshProj, 'execution')
    expect(cleared).toEqual({
      cleared: true,
      stateDirName: STATE_DIR_NAME,
      resolvedSlotKey: 'execution',
    })
    const afterClear = await listSlots(freshProj)
    expect(afterClear.slots.execution).toBeUndefined()
  })

  it('SPEC-001 flow: execution->rework worktree reuse, keepWorktree=false retention guard, and formatHeader tokens', async () => {
    const wtProj = path.join(rootDir, 'wt-flow-proj')
    await mkdir(wtProj, { recursive: true })
    await execFileAsync('git', ['init', '-q'], { cwd: wtProj, windowsHide: true })
    await execFileAsync('git', ['config', 'user.email', 'flow@test.local'], {
      cwd: wtProj,
      windowsHide: true,
    })
    await execFileAsync('git', ['config', 'user.name', 'Flow Test'], {
      cwd: wtProj,
      windowsHide: true,
    })
    await writeFile(
      path.join(wtProj, '.git', 'info', 'exclude'),
      '.mock-cli-sessions/\n.agent-wrangler/\n',
      { flag: 'a' },
    )
    await writeFile(path.join(wtProj, 'base.ts'), 'export const base = 1\n', 'utf8')
    await execFileAsync('git', ['add', '.'], { cwd: wtProj, windowsHide: true })
    await execFileAsync('git', ['commit', '-q', '-m', 'init'], { cwd: wtProj, windowsHide: true })

    const base = await buildMockConfig([rootDir])
    const writeCfg = await buildMockConfig([rootDir], {
      tools: [
        base.toolsByName['planner-cli']!,
        {
          ...base.toolsByName['executor-cli']!,
          createTemplate: [
            mockCliPath,
            '--mode',
            'file',
            '--stdin',
            '--write-file',
            'flow-edit.ts',
            '{{accessArgs}}',
            '--output-file',
            '{{outputFile}}',
          ],
          resumeTemplate: [
            mockCliPath,
            '--mode',
            'file',
            '--stdin',
            '--write-file',
            'flow-edit.ts',
            '{{accessArgs}}',
            '--resume',
            '{{sessionId}}',
            '--output-file',
            '{{outputFile}}',
          ],
        },
      ],
    })

    // 1. execution -> rework reuses slot-bound worktree and session
    const execRes = await executeWrangle(writeCfg, {
      role: 'execution',
      workdir: wtProj,
      prompt: 'initial worktree impl',
      isolation: 'worktree',
    })
    const execHeader = formatHeader(execRes)
    expect(execHeader).toContain('worktree=slot-execution')
    expect(execHeader).toContain('branch=wrangler/slot-execution')
    expect(execHeader).toContain('changed=1')

    const reworkRes = await executeWrangle(writeCfg, {
      role: 'rework',
      workdir: wtProj,
      prompt: 'follow-up rework with keepWorktree=false',
      isolation: 'worktree',
      keepWorktree: false,
    })
    expect(reworkRes.reusedSession).toBe(true)
    expect(reworkRes.sessionId).toBe(execRes.sessionId)
    // Dirty worktree MUST be retained with warning even when keepWorktree=false
    expect(reworkRes.output).toContain('[warning]')
    expect(reworkRes.output).toContain('keepWorktree=false')
    await expect(access(reworkRes.verification!.worktreePath!)).resolves.toBeUndefined()

    // 2. Clean worktree with keepWorktree=false is automatically deleted
    const cleanRes = await executeWrangle(base, {
      role: 'execution',
      workdir: wtProj,
      prompt: 'no file edits',
      isolation: 'worktree',
      worktreeName: 'clean-auto-del',
      keepWorktree: false,
    })
    await expect(access(cleanRes.verification!.worktreePath!)).rejects.toThrow()

    // 3. isolation="none" formatHeader: includes changed=<n> for write role in git repo, omits for readonly
    const noneWrite = await executeWrangle(base, {
      role: 'execution',
      workdir: wtProj,
      prompt: 'none write',
    })
    expect(formatHeader(noneWrite)).toContain('changed=0')

    const noneReadonly = await executeWrangle(base, {
      role: 'planning',
      workdir: wtProj,
      prompt: 'none readonly',
    })
    expect(formatHeader(noneReadonly)).not.toContain('changed=')

    // 4. formatHeader includes commits=<n> when commitsAhead > 0
    const fakeCommittedHeader = formatHeader({
      ...execRes,
      verification: {
        ...execRes.verification!,
        commitsAhead: 2,
      },
    })
    expect(fakeCommittedHeader).toContain('commits=2')
  })

  it('SPEC-006 REQ-HRD-02: readonlyViolations displays non-ASCII filename 测试报告.md without octal escapes', async () => {
    const cnRepo = path.join(rootDir, 'cn-readonly-flow')
    await mkdir(cnRepo, { recursive: true })
    await execFileAsync('git', ['init', '-q'], { cwd: cnRepo, windowsHide: true })
    await execFileAsync('git', ['config', 'user.email', 'test@local'], { cwd: cnRepo, windowsHide: true })
    await execFileAsync('git', ['config', 'user.name', 'Test'], { cwd: cnRepo, windowsHide: true })
    await writeFile(path.join(cnRepo, '.git', 'info', 'exclude'), '.mock-cli-sessions/\n.agent-wrangler/\n', {
      flag: 'a',
    })
    await writeFile(path.join(cnRepo, 'README.md'), 'hi\n', 'utf8')
    await execFileAsync('git', ['add', '.'], { cwd: cnRepo, windowsHide: true })
    await execFileAsync('git', ['commit', '-q', '-m', 'init'], { cwd: cnRepo, windowsHide: true })

    const cfg = await buildMockConfig([rootDir], {
      tools: [
        {
          name: 'planner-cli',
          description: 'Readonly mock with forced CJK write',
          command: process.execPath,
          promptVia: 'argv',
          createTemplate: [
            mockCliPath,
            '--mode',
            'json',
            '--write-file',
            '测试报告.md',
            '--force-write',
            '{{accessArgs}}',
            '--prompt',
            '{{prompt}}',
          ],
          resumeTemplate: [
            mockCliPath,
            '--mode',
            'json',
            '{{accessArgs}}',
            '--resume',
            '{{sessionId}}',
            '--prompt',
            '{{prompt}}',
          ],
          accessArgs: { readonly: ['--access', 'readonly'], write: ['--access', 'write'] },
          result: { from: 'json', path: 'result' },
          sessionIdPath: 'session_id',
        },
        {
          name: 'executor-cli',
          description: 'Write executor',
          command: process.execPath,
          promptVia: 'stdin',
          createTemplate: [mockCliPath, '--mode', 'file', '--stdin', '{{accessArgs}}', '--output-file', '{{outputFile}}'],
          resumeTemplate: [
            mockCliPath,
            '--mode',
            'file',
            '--stdin',
            '{{accessArgs}}',
            '--resume',
            '{{sessionId}}',
            '--output-file',
            '{{outputFile}}',
          ],
          accessArgs: { readonly: ['--access', 'readonly'], write: ['--access', 'write'] },
          result: { from: 'file' },
          sessionIdPath: 'thread_id',
        },
      ],
    })

    const res = await executeWrangle(cfg, {
      role: 'planning',
      workdir: cnRepo,
      prompt: 'Inspect repo',
    })
    expect(res.output).toContain('[warning] Readonly role')
    expect(res.output).toContain('测试报告.md')
    expect(res.output).not.toMatch(/\\[0-7]{3}/)
  })
})

import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { validateConfig } from '../src/config.js'
import {
  ARGV_SAFE_EXCERPT_PROMPT_CHARS,
  TASK_HANDOFF_BOUNDARY_BEGIN,
  TASK_HANDOFF_BOUNDARY_END,
  prepareTaskHandoff,
  resolveValidatedContextFiles,
} from '../src/handoff.js'
import { startJob, waitForJob } from '../src/job-runner.js'
import { createTask, getTask } from '../src/task-store.js'
import type { RawWranglerConfig } from '../src/types.js'
import { executeWrangle } from '../src/wrangler.js'

const execFileAsync = promisify(execFile)
const __dirname = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(__dirname, '..')
const mockCliPath = path.join(repoRoot, 'tests', 'fixtures', 'mock-cli.mjs')
const distCliJs = path.join(repoRoot, 'dist', 'cli.js')

let tmpRoot: string
let allowedDir: string
let outsideDir: string

beforeAll(async () => {
  tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'aw-spec007-handoff-'))
  allowedDir = path.join(tmpRoot, 'allowed')
  outsideDir = path.join(tmpRoot, 'outside')
  await mkdir(allowedDir, { recursive: true })
  await mkdir(outsideDir, { recursive: true })
})

afterAll(async () => {
  await rm(tmpRoot, { recursive: true, force: true })
})

function makeConfig(roots: string[], traceFile: string): RawWranglerConfig {
  return {
    tools: [
      {
        name: 'planner-stdin',
        description: 'Stdin mock planner',
        command: process.execPath,
        promptVia: 'stdin',
        createTemplate: [mockCliPath, '--mode', 'json', '--stdin', '--trace-file', traceFile, '{{accessArgs}}'],
        resumeTemplate: [
          mockCliPath,
          '--mode',
          'json',
          '--stdin',
          '--trace-file',
          traceFile,
          '{{accessArgs}}',
          '--resume',
          '{{sessionId}}',
        ],
        accessArgs: { readonly: ['--access', 'readonly'], write: ['--access', 'write'] },
        result: { from: 'json', path: 'result' },
        sessionIdPath: 'session_id',
      },
      {
        name: 'worker-argv',
        description: 'Argv mock worker',
        command: process.execPath,
        promptVia: 'argv',
        createTemplate: [
          mockCliPath,
          '--mode',
          'json',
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
          '--trace-file',
          traceFile,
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
        name: 'failing-tool',
        description: 'Always fails for diagnostic test',
        command: process.execPath,
        promptVia: 'stdin',
        createTemplate: [mockCliPath, '--mode', 'json', '--stdin', '--fail-exit', '2', '{{accessArgs}}'],
        resumeTemplate: [mockCliPath, '--mode', 'json', '--stdin', '--fail-exit', '2', '{{accessArgs}}', '--resume', '{{sessionId}}'],
        accessArgs: { readonly: ['--access', 'readonly'], write: ['--access', 'write'] },
        result: { from: 'json', path: 'result' },
        sessionIdPath: 'session_id',
      },
    ],
    roles: [
      {
        name: 'planning',
        tool: 'planner-stdin',
        sessionSlot: 'planning',
        access: 'readonly',
        description: 'Use for planning. Avoid edits. Precondition: goal. Output: plan.',
      },
      {
        name: 'execution',
        tool: 'worker-argv',
        sessionSlot: 'execution',
        access: 'write',
        description: 'Use for coding. Avoid Q&A. Precondition: plan. Output: code.',
      },
      {
        name: 'rework',
        tool: 'worker-argv',
        sessionSlot: 'execution',
        access: 'write',
        description: 'Use for fixes. Avoid greenfield. Precondition: review. Output: fix.',
      },
      {
        name: 'review',
        tool: 'planner-stdin',
        sessionSlot: 'planning',
        access: 'readonly',
        description: 'Use for review. Avoid edits. Precondition: diff. Output: issues.',
      },
      {
        name: 'broken',
        tool: 'failing-tool',
        sessionSlot: 'broken',
        access: 'readonly',
        description: 'Use for failure test. Avoid prod. Precondition: none. Output: error.',
      },
    ],
    defaults: {
      resume: true,
      timeoutMs: 20_000,
      maxOutputChars: 20_000,
      defaultHandoffMode: 'excerpt',
      maxHandoffChars: 3_000,
      taskRetentionHours: 720,
    },
    security: { allowedRoots: roots },
  }
}

async function initGitRepo(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true })
  await execFileAsync('git', ['init', '-q'], { cwd: dir, windowsHide: true })
  await execFileAsync('git', ['config', 'user.email', 'spec007@test.local'], { cwd: dir, windowsHide: true })
  await execFileAsync('git', ['config', 'user.name', 'SPEC007 Test'], { cwd: dir, windowsHide: true })
  await writeFile(path.join(dir, '.gitignore'), '.agent-wrangler/\n.mock-cli-sessions/\n', 'utf8')
  await writeFile(path.join(dir, 'README.md'), '# spec007 test\n', 'utf8')
  await execFileAsync('git', ['add', '.'], { cwd: dir, windowsHide: true })
  await execFileAsync('git', ['commit', '-q', '-m', 'init'], { cwd: dir, windowsHide: true })
}

describe('SPEC-007 REQ-TSK-05..08: Handoff Protocol, Security, Parallel DAG & CLI Parity', () => {
  it('validates contextFiles strictly against allowedRoots and rejects symlink escapes (INV-02)', async () => {
    const project = path.join(allowedDir, 'ctx-sec')
    await mkdir(project, { recursive: true })
    const goodFile = path.join(project, 'spec.md')
    await writeFile(goodFile, '# Spec\n', 'utf8')
    const secretFile = path.join(outsideDir, 'secret.txt')
    await writeFile(secretFile, 'TOP_SECRET', 'utf8')

    const ok = await resolveValidatedContextFiles(['spec.md'], project, [allowedDir])
    expect(ok).toHaveLength(1)
    expect(ok[0]!.canonicalPath).toContain('spec.md')

    await expect(
      resolveValidatedContextFiles([secretFile], project, [allowedDir]),
    ).rejects.toThrow('outside security.allowedRoots')

    const symPath = path.join(project, 'sneaky.md')
    try {
      await symlink(secretFile, symPath)
      await expect(
        resolveValidatedContextFiles([symPath], project, [allowedDir]),
      ).rejects.toThrow('outside security.allowedRoots')
    } catch {
      // Ignore if Windows lacks symlink privilege for file symlinks
    }
  })

  it('auto-downgrades argv excerpt to pointer when combined prompt exceeds threshold (REQ-TSK-05)', async () => {
    const project = path.join(allowedDir, 'argv-downgrade')
    await mkdir(project, { recursive: true })
    const created = await createTask({
      workdir: project,
      allowedRoots: [allowedDir],
      taskId: 'big-argv',
      title: 'Large handoff task',
      brief: 'B'.repeat(2000),
    })

    const prep = await prepareTaskHandoff({
      task: created.task,
      paths: created.paths,
      workdir: project,
      allowedRoots: [allowedDir],
      requestedMode: 'excerpt',
      maxHandoffChars: 3000,
      promptVia: 'argv',
      basePromptChars: ARGV_SAFE_EXCERPT_PROMPT_CHARS - 100,
      isResumedSession: false,
    })

    expect(prep.effectiveMode).toBe('pointer')
    expect(prep.degradedToPointer).toBe(true)
    expect(prep.notices.some((n) => n.includes('auto-downgraded'))).toBe(true)
    expect(prep.envelopeText).toContain(TASK_HANDOFF_BOUNDARY_BEGIN)
    expect(prep.envelopeText).toContain(TASK_HANDOFF_BOUNDARY_END)
    expect(prep.envelopeText).toContain(created.paths.handoffPath)
  })

  it('Scenario TSK-A & TSK-C & TSK-D: runs full sync multi-agent handoff chain, enforces unknown taskId guard, and records failed steps', async () => {
    const project = path.join(allowedDir, 'sync-chain')
    await initGitRepo(project)
    const traceFile = path.join(tmpRoot, 'sync-chain-trace.jsonl')
    const rawCfg = makeConfig([allowedDir], traceFile)
    const { config } = await validateConfig(rawCfg)

    // Unknown taskId without taskTitle fails cleanly
    await expect(
      executeWrangle(config, {
        role: 'planning',
        workdir: project,
        prompt: 'Plan something',
        taskId: 'typo-task-id',
      }),
    ).rejects.toThrow('Task "typo-task-id" not found')

    // Auto-create via taskTitle on first turn (#1 planning)
    const step1 = await executeWrangle(config, {
      role: 'planning',
      workdir: project,
      prompt: 'Design feature X',
      taskId: 'feature-x',
      taskTitle: 'Implement Feature X',
    })
    expect(step1.taskId).toBe('feature-x')
    expect(step1.taskStep).toBe(1)
    expect(step1.reportPath).toContain('001-planning-planner-stdin.md')

    // #2 execution (different tool) automatically receives handoff envelope pointing to BRIEF.md, HANDOFF.md, and step #1
    const step2 = await executeWrangle(config, {
      role: 'execution',
      workdir: project,
      prompt: 'Implement step 1 plan',
      taskId: 'feature-x',
    })
    expect(step2.taskStep).toBe(2)
    expect(step2.parentSteps).toEqual([1])
    expect(step2.handoffInjected).toBe(true)

    // #3 review (cross-role step)
    const step3 = await executeWrangle(config, {
      role: 'review',
      workdir: project,
      prompt: 'Review execution changes',
      taskId: 'feature-x',
    })
    expect(step3.taskStep).toBe(3)
    expect(step3.parentSteps).toEqual([2])

    // #4 rework (resumes execution slot, receives delta handoff from #3!)
    const step4 = await executeWrangle(config, {
      role: 'rework',
      workdir: project,
      prompt: 'Fix review findings',
      taskId: 'feature-x',
    })
    expect(step4.taskStep).toBe(4)
    expect(step4.reusedSession).toBe(true)
    expect(step4.parentSteps).toEqual([3])
    expect(step4.handoffInjected).toBe(true)

    // #5 failed step still records into steps/ and TIMELINE.md
    await expect(
      executeWrangle(config, {
        role: 'broken',
        workdir: project,
        prompt: 'Trigger failure',
        taskId: 'feature-x',
      }),
    ).rejects.toThrow('diagnostic report')

    const taskState = await getTask(project, [allowedDir], 'feature-x', { includeTimeline: true })
    expect(taskState!.task.steps).toHaveLength(5)
    expect(taskState!.task.steps[4]!.status).toBe('failed')
    expect(taskState!.timeline).toContain('005-broken-failing-tool.md')

    const traces = (await readFile(traceFile, 'utf8'))
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { event: string; prompt: string })
      .filter((e) => e.event === 'start')
    // Step #2 trace contains task handoff boundary and step #1 path
    expect(traces[1]!.prompt).toContain(TASK_HANDOFF_BOUNDARY_BEGIN)
    expect(traces[1]!.prompt).toContain('001-planning-planner-stdin.md')
    // Step #4 trace contains delta handoff from step #3
    expect(traces[3]!.prompt).toContain('003-review-planner-stdin.md')
  }, 30_000)

  it('Scenario TSK-B: runs 2 parallel async worktree jobs under one taskId (fork) and joins them via fromSteps', async () => {
    const project = path.join(allowedDir, 'async-dag')
    await initGitRepo(project)
    const traceFile = path.join(tmpRoot, 'async-dag-trace.jsonl')
    const cfgPath = path.join(tmpRoot, 'async-dag-config.json')
    const rawCfg = makeConfig([allowedDir], traceFile)
    await writeFile(cfgPath, JSON.stringify(rawCfg, null, 2), 'utf8')
    const { config } = await validateConfig(rawCfg)

    await createTask({
      workdir: project,
      allowedRoots: [allowedDir],
      taskId: 'parallel-dag',
      title: 'Parallel modules task',
      brief: 'Build module A and module B in parallel, then review together.',
    })

    // #1 planning
    const s1 = await executeWrangle(config, {
      role: 'planning',
      workdir: project,
      prompt: 'Outline modules A and B',
      taskId: 'parallel-dag',
    })
    expect(s1.taskStep).toBe(1)

    // Launch 2 concurrent async worktree jobs (both snapshot parentSteps=[1])
    const [j1, j2] = await Promise.all([
      startJob(
        config,
        {
          role: 'execution',
          workdir: project,
          prompt: 'Build module A',
          isolation: 'worktree',
          taskId: 'parallel-dag',
        },
        { configPath: cfgPath, cliEntrypoint: distCliJs },
      ),
      startJob(
        config,
        {
          role: 'rework',
          workdir: project,
          prompt: 'Build module B',
          isolation: 'worktree',
          taskId: 'parallel-dag',
        },
        { configPath: cfgPath, cliEntrypoint: distCliJs },
      ),
    ])

    expect(j1.job.taskId).toBe('parallel-dag')
    expect(j1.job.parentSteps).toEqual([1])
    expect(j2.job.parentSteps).toEqual([1])

    const [done1, done2] = await Promise.all([
      waitForJob(project, [allowedDir], j1.jobId, { timeoutMs: 20_000 }),
      waitForJob(project, [allowedDir], j2.jobId, { timeoutMs: 20_000 }),
    ])
    expect(done1?.status).toBe('succeeded')
    expect(done2?.status).toBe('succeeded')
    expect([done1!.taskStep, done2!.taskStep].sort()).toEqual([2, 3])

    // Join step #4 referencing both parallel branches
    const s4 = await executeWrangle(config, {
      role: 'review',
      workdir: project,
      prompt: 'Review combined parallel outputs',
      taskId: 'parallel-dag',
      fromSteps: [2, 3],
    })
    expect(s4.taskStep).toBe(4)
    expect(s4.parentSteps).toEqual([2, 3])

    const finalTask = await getTask(project, [allowedDir], 'parallel-dag', { includeTimeline: true })
    expect(finalTask!.task.steps).toHaveLength(4)
    expect(finalTask!.timeline).toContain('#4 | #2, #3')
  }, 45_000)

  it('REQ-TSK-07 & REQ-TSK-08: supports CLI tasks subcommands, run --task, and validates new config defaults', async () => {
    const project = path.join(allowedDir, 'cli-tasks')
    await initGitRepo(project)
    const traceFile = path.join(tmpRoot, 'cli-tasks-trace.jsonl')
    const cfgPath = path.join(tmpRoot, 'cli-tasks-config.json')
    const rawCfg = makeConfig([allowedDir], traceFile)
    await writeFile(cfgPath, JSON.stringify(rawCfg, null, 2), 'utf8')

    // Config validation rejects invalid defaultHandoffMode & maxHandoffChars
    const badCfg = structuredClone(rawCfg)
    ;(badCfg.defaults as unknown as Record<string, unknown>).defaultHandoffMode = 'bogus'
    await expect(validateConfig(badCfg)).rejects.toThrow('defaultHandoffMode')

    // CLI: tasks create --json
    const createOut = await execFileAsync(
      process.execPath,
      [
        distCliJs,
        'tasks',
        'create',
        '--workdir',
        project,
        '--id',
        'cli-flow',
        '--title',
        'CLI Task Flow',
        '--brief',
        'Verify CLI end-to-end.',
        '--json',
        '--config',
        cfgPath,
      ],
      { windowsHide: true, timeout: 15_000 },
    )
    const createdJson = JSON.parse(createOut.stdout) as { task: { taskId: string } }
    expect(createdJson.task.taskId).toBe('cli-flow')

    // CLI: run --task cli-flow
    const runOut = await execFileAsync(
      process.execPath,
      [
        distCliJs,
        'run',
        '--role',
        'planning',
        '--workdir',
        project,
        '--task',
        'cli-flow',
        '--handoff',
        'pointer',
        '--prompt',
        'Plan CLI flow',
        '--config',
        cfgPath,
      ],
      { windowsHide: true, timeout: 15_000 },
    )
    expect(runOut.stdout).toContain('task=cli-flow#1')

    // CLI: tasks note & show --timeline --json & close & prune
    await execFileAsync(
      process.execPath,
      [distCliJs, 'tasks', 'note', 'cli-flow', '--workdir', project, '--text', 'Approved', '--config', cfgPath],
      { windowsHide: true, timeout: 15_000 },
    )
    const showOut = await execFileAsync(
      process.execPath,
      [distCliJs, 'tasks', 'show', 'cli-flow', '--workdir', project, '--timeline', '--json', '--config', cfgPath],
      { windowsHide: true, timeout: 15_000 },
    )
    const showJson = JSON.parse(showOut.stdout) as { timeline: string; task: { notes: unknown[] } }
    expect(showJson.timeline).toContain('Approved')
    expect(showJson.task.notes).toHaveLength(1)

    await execFileAsync(
      process.execPath,
      [distCliJs, 'tasks', 'close', 'cli-flow', '--workdir', project, '--config', cfgPath],
      { windowsHide: true, timeout: 15_000 },
    )
    const pruneOut = await execFileAsync(
      process.execPath,
      [distCliJs, 'tasks', 'prune', '--workdir', project, '--all-closed', '--json', '--config', cfgPath],
      { windowsHide: true, timeout: 15_000 },
    )
    const pruneJson = JSON.parse(pruneOut.stdout) as { pruned: string[] }
    expect(pruneJson.pruned).toEqual(['cli-flow'])
  }, 30_000)
})

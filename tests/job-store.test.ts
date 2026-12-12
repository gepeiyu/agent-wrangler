import { execFile, spawn } from 'node:child_process'
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { validateConfig } from '../src/config.js'
import { isPidAlive } from '../src/file-lock.js'
import { cancelJob, runDetachedJob, startJob, waitForJob } from '../src/job-runner.js'
import {
  generateJobId,
  getJobPromptPath,
  getJobRecord,
  listJobs,
  pruneJobs,
  reconcileJobRecordAtStateDir,
  summarizeJobMetrics,
  updateJobRecord,
  writeJobPromptHandoff,
  writeJobRecordAtomic,
} from '../src/job-store.js'
import { killPidTree } from '../src/process.js'
import { STATE_DIR_NAME, commitSlot, readSlot } from '../src/session-store.js'
import type { JobRecord, RawWranglerConfig } from '../src/types.js'

const execFileAsync = promisify(execFile)
const __dirname = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(__dirname, '..')
const distCliJs = path.join(repoRoot, 'dist', 'cli.js')
const mockCliPath = path.join(__dirname, 'fixtures', 'mock-cli.mjs')

let tmpRoot: string

async function initGitRepo(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true })
  await execFileAsync('git', ['init', '-q'], { cwd: dir, windowsHide: true })
  await execFileAsync('git', ['config', 'user.email', 'job-test@local'], {
    cwd: dir,
    windowsHide: true,
  })
  await execFileAsync('git', ['config', 'user.name', 'Job Test'], {
    cwd: dir,
    windowsHide: true,
  })
  await writeFile(
    path.join(dir, '.git', 'info', 'exclude'),
    '.mock-cli-sessions/\n.agent-wrangler/\n',
    { flag: 'a' },
  )
  await writeFile(path.join(dir, 'README.md'), '# job test repo\n', 'utf8')
  await execFileAsync('git', ['add', '.'], { cwd: dir, windowsHide: true })
  await execFileAsync('git', ['commit', '-q', '-m', 'init'], { cwd: dir, windowsHide: true })
}

async function writeMockConfigFile(
  cfgPath: string,
  allowedRoots: string[],
  opts?: {
    sleepMs?: number
    writeFile?: string
    traceFile?: string
    timeoutMs?: number
    maxConcurrentPerWorkdir?: number
  },
): Promise<{ configPath: string; config: Awaited<ReturnType<typeof validateConfig>>['config'] }> {
  const sleepArgs = opts?.sleepMs ? ['--sleep-ms', String(opts.sleepMs)] : []
  const writeArgs = opts?.writeFile ? ['--write-file', opts.writeFile] : []
  const traceArgs = opts?.traceFile ? ['--trace-file', opts.traceFile] : []

  const raw: RawWranglerConfig = {
    tools: [
      {
        name: 'codex-mock',
        description: 'Fast code execution mock',
        command: process.execPath,
        promptVia: 'stdin',
        createTemplate: [
          mockCliPath,
          '--mode',
          'file',
          '--stdin',
          ...sleepArgs,
          ...writeArgs,
          ...traceArgs,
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
          ...traceArgs,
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
    ],
    roles: [
      {
        name: 'execution',
        tool: 'codex-mock',
        sessionSlot: 'execution',
        access: 'write',
        description: 'Use for implementing changes. Avoid for design-only. Precondition: clear plan. Output: code diff.',
      },
      {
        name: 'planning',
        tool: 'codex-mock',
        sessionSlot: 'planning',
        access: 'readonly',
        description: 'Use for planning. Avoid editing files. Precondition: goal. Output: plan.',
      },
    ],
    defaults: {
      resume: true,
      timeoutMs: opts?.timeoutMs ?? 20_000,
      maxOutputChars: 10_000,
      maxConcurrentPerWorkdir: opts?.maxConcurrentPerWorkdir ?? 4,
    },
    security: {
      allowedRoots,
    },
  }

  await writeFile(cfgPath, JSON.stringify(raw, null, 2), 'utf8')
  const { config } = await validateConfig(raw)
  return { configPath: cfgPath, config }
}

async function waitForCondition(
  predicate: () => Promise<boolean>,
  timeoutMs = 10_000,
  intervalMs = 50,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise((r) => setTimeout(r, intervalMs))
  }
  throw new Error(`Condition not met within ${timeoutMs}ms`)
}

beforeAll(async () => {
  tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'aw-job-test-'))
})

afterAll(async () => {
  await rm(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
})

describe('SPEC-003 Daemonless Async Jobs (REQ-JOB-02 .. REQ-JOB-06 & Scenarios JOB-A..C)', () => {
  it('REQ-JOB-02 generates unique jobIds in same millisecond and keeps terminal states immutable', async () => {
    const fixedDate = new Date('2026-12-08T12:00:00.000Z')
    const ids = new Set(Array.from({ length: 20 }, () => generateJobId(fixedDate)))
    expect(ids.size).toBe(20)
    for (const id of ids) {
      expect(id).toMatch(/^job-20261208-120000-[0-9a-f]{6}$/)
    }

    const stateDir = path.join(tmpRoot, 'immutable-state', STATE_DIR_NAME)
    const jobId = generateJobId(fixedDate)
    const terminalRecord: JobRecord = {
      version: 1,
      jobId,
      status: 'succeeded',
      role: 'execution',
      tool: 'codex-mock',
      access: 'write',
      workdir: path.dirname(stateDir),
      effectiveCwd: path.dirname(stateDir),
      sessionSlot: 'execution',
      isolation: 'none',
      createdAt: fixedDate.toISOString(),
      finishedAt: fixedDate.toISOString(),
      durationMs: 100,
      exitCode: 0,
      logPath: path.join(stateDir, 'jobs', `${jobId}.log`),
      summary: 'original-summary',
    }
    await writeJobRecordAtomic(stateDir, terminalRecord)

    // Attempt to overwrite terminal record -> MUST remain unchanged
    const afterUpdate = await updateJobRecord(stateDir, jobId, (cur) => ({
      ...cur,
      status: 'failed',
      error: 'should-never-overwrite',
    }))
    expect(afterUpdate?.status).toBe('succeeded')
    expect(afterUpdate?.summary).toBe('original-summary')
    expect(afterUpdate?.error).toBeUndefined()
  })

  it('Scenario JOB-A (REQ-JOB-03 & REQ-JOB-05): runs two concurrent isolation="worktree" jobs in parallel with distinct auto-allocated worktrees', async () => {
    const repo = path.join(tmpRoot, 'job-a-parallel')
    await initGitRepo(repo)
    const traceFile = path.join(tmpRoot, 'job-a-trace.jsonl')
    const cfgPath = path.join(tmpRoot, 'job-a-config.json')
    const { config } = await writeMockConfigFile(cfgPath, [repo], {
      sleepMs: 1500,
      writeFile: 'parallel-output.txt',
      traceFile,
    })

    const t0 = Date.now()
    const [start1, start2] = await Promise.all([
      startJob(
        config,
        {
          role: 'execution',
          workdir: repo,
          prompt: 'Parallel task one',
          isolation: 'worktree',
        },
        { configPath: cfgPath, cliEntrypoint: distCliJs },
      ),
      startJob(
        config,
        {
          role: 'execution',
          workdir: repo,
          prompt: 'Parallel task two',
          isolation: 'worktree',
        },
        { configPath: cfgPath, cliEntrypoint: distCliJs },
      ),
    ])

    // Both start calls return quickly with distinct jobIds and job-<shortId> worktrees
    expect(start1.jobId).not.toBe(start2.jobId)
    expect(start1.worktreeName).toMatch(/^job-[0-9a-f]{6}$/)
    expect(start2.worktreeName).toMatch(/^job-[0-9a-f]{6}$/)
    expect(start1.worktreeName).not.toBe(start2.worktreeName)
    expect(start1.branch).toBe(`wrangler/${start1.worktreeName}`)
    expect(start2.branch).toBe(`wrangler/${start2.worktreeName}`)

    const [done1, done2] = await Promise.all([
      waitForJob(repo, config.security.canonicalAllowedRoots, start1.jobId, { timeoutMs: 15_000 }),
      waitForJob(repo, config.security.canonicalAllowedRoots, start2.jobId, { timeoutMs: 15_000 }),
    ])
    const wallMs = Date.now() - t0

    expect(done1?.status).toBe('succeeded')
    expect(done2?.status).toBe('succeeded')
    expect(done1?.reportPath).toBeTruthy()
    expect(done2?.reportPath).toBeTruthy()
    expect(done1?.verification?.changedFilesCount).toBe(1)
    expect(done2?.verification?.changedFilesCount).toBe(1)

    // Verify true parallel execution via trace overlap and parallel worker span (< 2.5s vs >= 3.0s serial)
    const traceLines = (await readFile(traceFile, 'utf8'))
      .trim()
      .split(/\r?\n/)
      .map((l) => JSON.parse(l) as { event: string; ts: number })
    const starts = traceLines.filter((e) => e.event === 'start').map((e) => e.ts)
    const ends = traceLines.filter((e) => e.event === 'end').map((e) => e.ts)
    expect(starts).toHaveLength(2)
    expect(ends).toHaveLength(2)
    // Second worker MUST have started BEFORE first worker ended (true overlap)
    expect(Math.max(...starts)).toBeLessThan(Math.min(...ends))
    // Parallel worker execution span MUST stay < 2.5s (vs >= 3.0s if serialized)
    const parallelWorkerSpanMs = Math.max(...ends) - Math.min(...starts)
    expect(parallelWorkerSpanMs).toBeLessThan(2500)
    expect(wallMs).toBeLessThan(15_000)

    // Prompt handoff files MUST be deleted after wrapper consumes them
    const stateDir = path.join(repo, STATE_DIR_NAME)
    await expect(access(getJobPromptPath(stateDir, start1.jobId))).rejects.toThrow()
    await expect(access(getJobPromptPath(stateDir, start2.jobId))).rejects.toThrow()
  }, 30_000)

  it('REQ-JOB-05 serializes concurrent isolation="none" jobs sharing the same sessionSlot via cross-process slot lock', async () => {
    const proj = path.join(tmpRoot, 'none-serial-proj')
    await mkdir(proj, { recursive: true })
    const traceFile = path.join(tmpRoot, 'none-serial-trace.jsonl')
    const cfgPath = path.join(tmpRoot, 'none-serial-config.json')
    const { config } = await writeMockConfigFile(cfgPath, [proj], {
      sleepMs: 400,
      traceFile,
    })

    const [j1, j2] = await Promise.all([
      startJob(
        config,
        { role: 'execution', workdir: proj, prompt: 'Serial turn 1', isolation: 'none' },
        { configPath: cfgPath, cliEntrypoint: distCliJs },
      ),
      startJob(
        config,
        { role: 'execution', workdir: proj, prompt: 'Serial turn 2', isolation: 'none' },
        { configPath: cfgPath, cliEntrypoint: distCliJs },
      ),
    ])

    const [d1, d2] = await Promise.all([
      waitForJob(proj, config.security.canonicalAllowedRoots, j1.jobId, { timeoutMs: 15_000 }),
      waitForJob(proj, config.security.canonicalAllowedRoots, j2.jobId, { timeoutMs: 15_000 }),
    ])
    expect(d1?.status).toBe('succeeded')
    expect(d2?.status).toBe('succeeded')
    // Exactly one created a fresh session and the other resumed it cleanly
    expect([d1?.reusedSession, d2?.reusedSession].sort()).toEqual([false, true])
    expect(d1?.sessionId).toBe(d2?.sessionId)

    const events = (await readFile(traceFile, 'utf8'))
      .trim()
      .split(/\r?\n/)
      .map((l) => JSON.parse(l) as { event: string; ts: number })
    expect(events.map((e) => e.event)).toEqual(['start', 'end', 'start', 'end'])
  }, 25_000)

  it('REQ-JOB-03 enforces timeoutMs inside detached wrapper and handles resumeFailed fallback', async () => {
    // 1. Timeout enforcement
    const timeoutProj = path.join(tmpRoot, 'timeout-proj')
    await mkdir(timeoutProj, { recursive: true })
    const timeoutCfgPath = path.join(tmpRoot, 'timeout-config.json')
    const { config: timeoutCfg } = await writeMockConfigFile(timeoutCfgPath, [timeoutProj], {
      sleepMs: 8_000,
      timeoutMs: 600,
    })

    const timeoutStartMs = Date.now()
    const startedTimeout = await startJob(
      timeoutCfg,
      { role: 'execution', workdir: timeoutProj, prompt: 'Will time out' },
      { configPath: timeoutCfgPath, cliEntrypoint: distCliJs },
    )
    const timedOutJob = await waitForJob(
      timeoutProj,
      timeoutCfg.security.canonicalAllowedRoots,
      startedTimeout.jobId,
      { timeoutMs: 12_000 },
    )
    expect(timedOutJob?.status).toBe('timed_out')
    expect(timedOutJob?.error).toContain('timed out')
    expect(Date.now() - timeoutStartMs).toBeLessThan(4_500)

    // 2. resumeFailed fallback inside wrapper
    const fallbackProj = path.join(tmpRoot, 'fallback-proj')
    await mkdir(fallbackProj, { recursive: true })
    const fallbackCfgPath = path.join(tmpRoot, 'fallback-config.json')
    const { config: fallbackCfg } = await writeMockConfigFile(fallbackCfgPath, [fallbackProj])

    await commitSlot(
      fallbackProj,
      'execution',
      {
        tool: 'codex-mock',
        access: 'write',
        sessionId: 'invalid-expired-job-session',
        createdAt: new Date().toISOString(),
        lastUsedAt: new Date().toISOString(),
      },
      fallbackCfg.security.canonicalAllowedRoots,
    )

    const startedFallback = await startJob(
      fallbackCfg,
      { role: 'execution', workdir: fallbackProj, prompt: 'Recover from expired session' },
      { configPath: fallbackCfgPath, cliEntrypoint: distCliJs },
    )
    const doneFallback = await waitForJob(
      fallbackProj,
      fallbackCfg.security.canonicalAllowedRoots,
      startedFallback.jobId,
      { timeoutMs: 15_000 },
    )
    expect(doneFallback?.status).toBe('succeeded')
    expect(doneFallback?.resumeFallback).toBe(true)
    expect(doneFallback?.reusedSession).toBe(false)
    expect(doneFallback?.sessionId).toMatch(/^sess-/)
    expect(doneFallback?.reportPath).toBeTruthy()

    const committed = await readSlot(
      fallbackProj,
      'execution',
      fallbackCfg.security.canonicalAllowedRoots,
    )
    expect(committed.record?.sessionId).toBe(doneFallback?.sessionId)
  }, 30_000)

  it('Edge Cases: cleans up .prompt on spawn failure and fails fast when exceeding maxConcurrentPerWorkdir', async () => {
    const proj = path.join(tmpRoot, 'edge-proj')
    await mkdir(proj, { recursive: true })
    const cfgPath = path.join(tmpRoot, 'edge-config.json')
    const { config } = await writeMockConfigFile(cfgPath, [proj], {
      sleepMs: 5_000,
      maxConcurrentPerWorkdir: 1,
    })

    // 1. Spawn failure cleans up .prompt and marks job failed
    await expect(
      startJob(
        config,
        { role: 'execution', workdir: proj, prompt: 'Sensitive prompt must not leak' },
        {
          configPath: cfgPath,
          cliEntrypoint: distCliJs,
          execPath: path.join(tmpRoot, 'nonexistent-node-binary-xyz'),
        },
      ),
    ).rejects.toThrow(/Failed to spawn detached job wrapper/)

    const afterSpawnFail = await listJobs(proj, config.security.canonicalAllowedRoots)
    expect(afterSpawnFail.jobs).toHaveLength(1)
    expect(afterSpawnFail.jobs[0]!.status).toBe('failed')
    await expect(
      access(getJobPromptPath(path.join(proj, STATE_DIR_NAME), afterSpawnFail.jobs[0]!.jobId)),
    ).rejects.toThrow()

    // 2. Concurrency limit fails fast listing active jobId
    const active = await startJob(
      config,
      { role: 'execution', workdir: proj, prompt: 'Hold concurrency slot' },
      { configPath: cfgPath, cliEntrypoint: distCliJs },
    )
    try {
      await expect(
        startJob(
          config,
          { role: 'planning', workdir: proj, prompt: 'Should fail fast' },
          { configPath: cfgPath, cliEntrypoint: distCliJs },
        ),
      ).rejects.toThrow(new RegExp(active.jobId))
    } finally {
      await cancelJob(proj, config.security.canonicalAllowedRoots, active.jobId)
    }
  }, 25_000)

  it('Scenario JOB-B (REQ-JOB-04): reconciles running job whose wrapper is forcibly killed and stale queued job', async () => {
    const proj = path.join(tmpRoot, 'crash-reconcile-proj')
    await mkdir(proj, { recursive: true })
    const cfgPath = path.join(tmpRoot, 'crash-reconcile-config.json')
    const { config } = await writeMockConfigFile(cfgPath, [proj], { sleepMs: 12_000 })
    const allowedRoots = config.security.canonicalAllowedRoots

    const started = await startJob(
      config,
      { role: 'execution', workdir: proj, prompt: 'Crash me externally' },
      { configPath: cfgPath, cliEntrypoint: distCliJs },
    )

    // Wait until wrapper marks the job running and records wrapperPid + workerPid
    let runningJob: JobRecord | null = null
    await waitForCondition(async () => {
      const { job } = await getJobRecord(proj, allowedRoots, started.jobId, { reconcile: false })
      if (job?.status === 'running' && job.wrapperPid && job.workerPid) {
        runningJob = job
        return true
      }
      return false
    }, 10_000)

    expect(runningJob!.wrapperPid).toBeTruthy()
    // Forcibly terminate wrapper tree externally (simulating uncatchable SIGKILL / taskkill /F crash;
    // avoid sending catchable SIGTERM on POSIX because the wrapper treats SIGTERM as graceful cancel).
    if (process.platform === 'win32') {
      await killPidTree(runningJob!.wrapperPid!)
      if (runningJob!.workerPid && isPidAlive(runningJob!.workerPid)) {
        await killPidTree(runningJob!.workerPid)
      }
    } else {
      for (const pid of [runningJob!.wrapperPid!, runningJob!.workerPid]) {
        if (!pid || !isPidAlive(pid)) continue
        try {
          process.kill(-pid, 'SIGKILL')
        } catch {
          try {
            process.kill(pid, 'SIGKILL')
          } catch {
            // Already exited
          }
        }
      }
    }
    await waitForCondition(async () => !isPidAlive(runningJob!.wrapperPid!), 5_000)

    // On-demand status read reconciles automatically to failed
    const reconciled = await getJobRecord(proj, allowedRoots, started.jobId, { reconcile: true })
    expect(reconciled.job?.status).toBe('failed')
    expect(reconciled.job?.error).toContain('terminated unexpectedly')
    expect(reconciled.job?.finishedAt).toBeTruthy()

    // Queued job older than 15s with missing/dead wrapperPid reconciles to failed
    const stateDirPath = path.join(proj, STATE_DIR_NAME)
    const staleQueuedId = generateJobId(new Date(Date.now() - 30_000))
    await writeJobRecordAtomic(stateDirPath, {
      version: 1,
      jobId: staleQueuedId,
      status: 'queued',
      role: 'execution',
      tool: 'codex-mock',
      access: 'write',
      workdir: proj,
      effectiveCwd: proj,
      sessionSlot: 'execution',
      isolation: 'none',
      createdAt: new Date(Date.now() - 30_000).toISOString(),
      logPath: path.join(stateDirPath, 'jobs', `${staleQueuedId}.log`),
    })
    const staleReconciled = await reconcileJobRecordAtStateDir(stateDirPath, staleQueuedId)
    expect(staleReconciled?.status).toBe('failed')
    expect(staleReconciled?.error).toContain('Job wrapper exited before starting worker')
  }, 25_000)

  it('Scenario JOB-C (REQ-JOB-04 & REQ-JOB-06): cancels running job process tree and prunes terminal jobs safely without deleting active ones', async () => {
    const proj = path.join(tmpRoot, 'cancel-prune-proj')
    await mkdir(proj, { recursive: true })
    const cfgPath = path.join(tmpRoot, 'cancel-prune-config.json')
    const { config } = await writeMockConfigFile(cfgPath, [proj], { sleepMs: 15_000 })
    const allowedRoots = config.security.canonicalAllowedRoots

    const victim = await startJob(
      config,
      { role: 'execution', workdir: proj, prompt: 'Long sleep to cancel' },
      { configPath: cfgPath, cliEntrypoint: distCliJs },
    )
    const activeKeeper = await startJob(
      config,
      { role: 'planning', workdir: proj, prompt: 'Active job must survive prune' },
      { configPath: cfgPath, cliEntrypoint: distCliJs },
    )

    let victimRunning: JobRecord | null = null
    await waitForCondition(async () => {
      const { job } = await getJobRecord(proj, allowedRoots, victim.jobId, { reconcile: false })
      if (job?.status === 'running' && job.wrapperPid && job.workerPid) {
        victimRunning = job
        return true
      }
      return false
    }, 10_000)

    try {
      const cancelRes = await cancelJob(proj, allowedRoots, victim.jobId)
      expect(cancelRes.job.status).toBe('cancelled')
      expect(cancelRes.alreadyTerminal).toBe(false)

      await waitForCondition(
        async () =>
          !isPidAlive(victimRunning!.workerPid!) && !isPidAlive(victimRunning!.wrapperPid!),
        5_000,
      )

      // Prune --all-terminal MUST delete cancelled victim while keeping activeKeeper untouched
      const pruned = await pruneJobs(proj, allowedRoots, { allTerminal: true })
      expect(pruned.pruned).toContain(victim.jobId)
      expect(pruned.pruned).not.toContain(activeKeeper.jobId)
      expect(pruned.skippedActive).toBeGreaterThanOrEqual(1)

      const remaining = await listJobs(proj, allowedRoots)
      expect(remaining.jobs.map((j) => j.jobId)).toEqual([activeKeeper.jobId])
    } finally {
      await cancelJob(proj, allowedRoots, activeKeeper.jobId).catch(() => undefined)
    }
  }, 30_000)

  it('REQ-JOB-06 CLI parity: run --async and jobs <list|show|wait|cancel|prune>', async () => {
    const proj = path.join(tmpRoot, 'cli-jobs-proj')
    await mkdir(proj, { recursive: true })
    const cfgPath = path.join(tmpRoot, 'cli-jobs-config.json')
    await writeMockConfigFile(cfgPath, [proj], { sleepMs: 250 })

    // 1. agent-wrangler run --async
    const runOut = await execFileAsync(
      process.execPath,
      [
        distCliJs,
        'run',
        '--role',
        'execution',
        '--workdir',
        proj,
        '--prompt',
        'CLI async execution test',
        '--async',
        '--config',
        cfgPath,
      ],
      { windowsHide: true, timeout: 15_000 },
    )
    const idMatch = /jobId=(job-[^\s]+)/.exec(runOut.stdout)
    expect(idMatch?.[1]).toBeTruthy()
    const jobId = idMatch![1]!
    expect(runOut.stdout).toContain('logPath=')

    // 2. agent-wrangler jobs wait <jobId>
    const waitOut = await execFileAsync(
      process.execPath,
      [
        distCliJs,
        'jobs',
        'wait',
        jobId,
        '--workdir',
        proj,
        '--timeout-ms',
        '15000',
        '--config',
        cfgPath,
      ],
      { windowsHide: true, timeout: 20_000 },
    )
    expect(waitOut.stdout).toContain(`jobId=${jobId}`)
    expect(waitOut.stdout).toContain('CLI async execution test')

    // 3. agent-wrangler jobs show <jobId>
    const showOut = await execFileAsync(
      process.execPath,
      [distCliJs, 'jobs', 'show', jobId, '--workdir', proj, '--config', cfgPath],
      { windowsHide: true, timeout: 10_000 },
    )
    const shown = JSON.parse(showOut.stdout) as JobRecord
    expect(shown.jobId).toBe(jobId)
    expect(shown.status).toBe('succeeded')
    // SPEC-004 REQ-OPS-03: all 9 lightweight local metrics present on JobRecord
    expect(typeof shown.durationMs).toBe('number')
    expect(shown.role).toBe('execution')
    expect(shown.tool).toBe('codex-mock')
    expect(shown.access).toBe('write')
    expect(typeof shown.reusedSession).toBe('boolean')
    expect(typeof shown.resumeFallback).toBe('boolean')
    expect(typeof shown.truncated).toBe('boolean')
    expect(typeof shown.changedFilesCount).toBe('number')

    // 4. agent-wrangler jobs list --terminal
    const listOut = await execFileAsync(
      process.execPath,
      [distCliJs, 'jobs', 'list', '--workdir', proj, '--terminal', '--config', cfgPath],
      { windowsHide: true, timeout: 10_000 },
    )
    expect(listOut.stdout).toContain(jobId)
    expect(listOut.stdout).toContain('Summary:')
    expect(listOut.stdout).toContain('medianDurationMs=')
    expect(listOut.stdout).toContain('totalDurationMs=')

    // 5. agent-wrangler jobs prune --all-terminal
    const pruneOut = await execFileAsync(
      process.execPath,
      [distCliJs, 'jobs', 'prune', '--workdir', proj, '--all-terminal', '--config', cfgPath],
      { windowsHide: true, timeout: 10_000 },
    )
    expect(pruneOut.stdout).toContain('Pruned 1 job(s)')

    const listAfterPrune = await execFileAsync(
      process.execPath,
      [distCliJs, 'jobs', 'list', '--workdir', proj, '--config', cfgPath],
      { windowsHide: true, timeout: 10_000 },
    )
    expect(listAfterPrune.stdout).toContain('No jobs found.')
  }, 30_000)

  it('SPEC-004 REQ-OPS-03: summarizeJobMetrics computes counts, median, and total duration accurately', () => {
    expect(summarizeJobMetrics([])).toEqual({
      total: 0,
      active: 0,
      succeeded: 0,
      failed: 0,
      timedOut: 0,
      cancelled: 0,
      totalDurationMs: 0,
      medianDurationMs: null,
    })

    const baseJob: Omit<JobRecord, 'jobId' | 'status' | 'durationMs'> = {
      version: 1,
      role: 'execution',
      tool: 'mock-tool',
      access: 'write',
      workdir: '/repo',
      effectiveCwd: '/repo',
      sessionSlot: 'execution',
      isolation: 'none',
      createdAt: '2026-12-08T00:00:00.000Z',
      logPath: '/repo/.agent-wrangler/jobs/j.log',
    }

    const oddSummary = summarizeJobMetrics([
      { ...baseJob, jobId: 'j1', status: 'succeeded', durationMs: 100 },
      { ...baseJob, jobId: 'j2', status: 'failed', durationMs: 900 },
      { ...baseJob, jobId: 'j3', status: 'timed_out', durationMs: 300 },
      { ...baseJob, jobId: 'j4', status: 'running' },
    ])
    expect(oddSummary).toEqual({
      total: 4,
      active: 1,
      succeeded: 1,
      failed: 1,
      timedOut: 1,
      cancelled: 0,
      totalDurationMs: 1300,
      medianDurationMs: 300,
    })

    const evenSummary = summarizeJobMetrics([
      { ...baseJob, jobId: 'j1', status: 'succeeded', durationMs: 100 },
      { ...baseJob, jobId: 'j2', status: 'cancelled', durationMs: 200 },
      { ...baseJob, jobId: 'j3', status: 'succeeded', durationMs: 400 },
      { ...baseJob, jobId: 'j4', status: 'succeeded', durationMs: 1000 },
    ])
    expect(evenSummary.medianDurationMs).toBe(300)
    expect(evenSummary.totalDurationMs).toBe(1700)
    expect(evenSummary.cancelled).toBe(1)
  })

  it('Review P2-1 regression: cleans up .prompt and marks job failed immediately when detached runner fails to load config', async () => {
    const brokenProj = path.join(tmpRoot, 'broken-config-runner-proj')
    await mkdir(brokenProj, { recursive: true })
    const stateDir = path.join(brokenProj, STATE_DIR_NAME)
    const jobId = generateJobId()
    await writeJobRecordAtomic(stateDir, {
      version: 1,
      jobId,
      status: 'queued',
      role: 'execution',
      tool: 'codex-mock',
      access: 'write',
      workdir: brokenProj,
      effectiveCwd: brokenProj,
      sessionSlot: 'execution',
      isolation: 'none',
      createdAt: new Date().toISOString(),
      logPath: path.join(stateDir, 'jobs', `${jobId}.log`),
    })
    await writeJobPromptHandoff(stateDir, jobId, { prompt: 'Sensitive prompt must be deleted on error' })

    const failed = await runDetachedJob({
      configPath: path.join(tmpRoot, 'does-not-exist-config.json'),
      workdir: brokenProj,
      jobId,
    })
    expect(failed?.status).toBe('failed')
    expect(failed?.error).toContain('Failed to initialize job runner')
    await expect(access(getJobPromptPath(stateDir, jobId))).rejects.toThrow()
  })

  it('SPEC-006 Scenario HRD-C & REQ-HRD-07: persists diagnostic reports on async fail/cancel and supports jobs prune --include-reports', async () => {
    const repo = path.join(tmpRoot, 'hrd-c-async-repo')
    await initGitRepo(repo)
    const cfgPath = path.join(tmpRoot, 'hrd-c-async-fail.json')
    const rawFail: RawWranglerConfig = {
      tools: [
        {
          name: 'fail-mock',
          description: 'Mock CLI that exits 2',
          command: process.execPath,
          promptVia: 'stdin',
          createTemplate: [mockCliPath, '--mode', 'stdout', '--stdin', '--fail-exit', '2', '{{accessArgs}}'],
          resumeTemplate: [
            mockCliPath,
            '--mode',
            'stdout',
            '--stdin',
            '--fail-exit',
            '2',
            '{{accessArgs}}',
            '--resume',
            '{{sessionId}}',
          ],
          accessArgs: { readonly: ['--access', 'readonly'], write: ['--access', 'write'] },
          result: { from: 'stdout' },
          sessionIdRegex: 'session=([A-Za-z0-9-]+)',
        },
        {
          name: 'slow-mock',
          description: 'Slow mock CLI for cancellation',
          command: process.execPath,
          promptVia: 'stdin',
          createTemplate: [mockCliPath, '--mode', 'stdout', '--stdin', '--sleep-ms', '10000', '{{accessArgs}}'],
          resumeTemplate: [
            mockCliPath,
            '--mode',
            'stdout',
            '--stdin',
            '--sleep-ms',
            '10000',
            '{{accessArgs}}',
            '--resume',
            '{{sessionId}}',
          ],
          accessArgs: { readonly: ['--access', 'readonly'], write: ['--access', 'write'] },
          result: { from: 'stdout' },
          sessionIdRegex: 'session=([A-Za-z0-9-]+)',
        },
      ],
      roles: [
        {
          name: 'fail_role',
          tool: 'fail-mock',
          sessionSlot: 'fail_slot',
          access: 'write',
          description: 'Use for fail test. Avoid other. Precondition: none. Output: error.',
        },
        {
          name: 'slow_role',
          tool: 'slow-mock',
          sessionSlot: 'slow_slot',
          access: 'readonly',
          description: 'Use for cancel test. Avoid other. Precondition: none. Output: cancel.',
        },
      ],
      defaults: { resume: true, timeoutMs: 15_000, maxOutputChars: 10_000 },
      security: { allowedRoots: [tmpRoot] },
    }
    await writeFile(cfgPath, JSON.stringify(rawFail, null, 2), 'utf8')
    const { config } = await validateConfig(rawFail)

    const secretAsyncPrompt = 'SECRET_ASYNC_PROMPT_DO_NOT_LEAK_777'
    // 1. Failing async job persists diagnostic report and records reportPath on JobRecord
    const failStart = await startJob(
      config,
      { role: 'fail_role', workdir: repo, prompt: secretAsyncPrompt },
      { configPath: cfgPath, cliEntrypoint: distCliJs },
    )
    const failedJob = await waitForJob(repo, [tmpRoot], failStart.jobId, { timeoutMs: 12_000 })
    expect(failedJob?.status).toBe('failed')
    expect(failedJob?.reportPath).toBeDefined()
    const failReportText = await readFile(failedJob!.reportPath!, 'utf8')
    expect(failReportText).toContain('status: "failed"')
    expect(failReportText).toContain('exitCode: 2')
    expect(failReportText).not.toContain(secretAsyncPrompt)

    // 2. Cancelled async job persists diagnostic report and records reportPath on JobRecord
    const cancelStart = await startJob(
      config,
      { role: 'slow_role', workdir: repo, prompt: secretAsyncPrompt },
      { configPath: cfgPath, cliEntrypoint: distCliJs },
    )
    await new Promise((r) => setTimeout(r, 400))
    const cancelled = await cancelJob(repo, [tmpRoot], cancelStart.jobId)
    expect(cancelled.job.status).toBe('cancelled')
    expect(cancelled.job.reportPath).toBeDefined()
    const cancelReportText = await readFile(cancelled.job.reportPath!, 'utf8')
    expect(cancelReportText).toContain('status: "cancelled"')
    expect(cancelReportText).not.toContain(secretAsyncPrompt)

    // 3. pruneJobs({ allTerminal: true, includeReports: true }) removes linked reports too
    const pruneRes = await pruneJobs(repo, [tmpRoot], {
      allTerminal: true,
      includeReports: true,
    })
    expect(pruneRes.pruned).toContain(failStart.jobId)
    expect(pruneRes.pruned).toContain(cancelStart.jobId)
    expect(pruneRes.prunedReports).toHaveLength(2)
    await expect(access(failedJob!.reportPath!)).rejects.toThrow()
    await expect(access(cancelled.job.reportPath!)).rejects.toThrow()
  }, 25_000)

  it('SPEC-006 Scenario HRD-D (REQ-HRD-04): unifies cross-process sync + async maxConcurrentPerWorkdir cap and reclaims killed sync process lease', async () => {
    const repo = path.join(tmpRoot, 'hrd-d-concurrency-repo')
    await initGitRepo(repo)
    const cfgPath = path.join(tmpRoot, 'hrd-d-config.json')
    const { config } = await writeMockConfigFile(cfgPath, [tmpRoot], {
      sleepMs: 2_500,
      maxConcurrentPerWorkdir: 1,
    })

    // Process A: launch synchronous `agent-wrangler run` in a separate OS child process
    const syncChild = spawn(
      process.execPath,
      [
        distCliJs,
        'run',
        '--role',
        'planning',
        '--workdir',
        repo,
        '--prompt',
        'Process A sync work',
        '--config',
        cfgPath,
      ],
      {
        stdio: 'ignore',
        windowsHide: true,
      },
    )

    try {
      // Wait briefly so Process A acquires its cross-process sync lease
      await new Promise((r) => setTimeout(r, 700))

      // Process B (this test process): attempting `startJob` on a different slot MUST be rejected (1/1)
      await expect(
        startJob(
          config,
          { role: 'execution', workdir: repo, prompt: 'Process B async blocked' },
          { configPath: cfgPath, cliEntrypoint: distCliJs },
        ),
      ).rejects.toThrow(/Concurrency limit reached.*\(1\/1\)/)

      // Forcibly kill Process A to simulate crash -> stale sync lease MUST be auto-reclaimed
      if (syncChild.pid) {
        await killPidTree(syncChild.pid)
      }
      await new Promise<void>((resolve) => {
        if (syncChild.exitCode !== null || syncChild.killed) {
          resolve()
          return
        }
        syncChild.once('close', () => resolve())
      })
      // Give OS a brief tick to finalize process termination
      for (let i = 0; i < 20; i++) {
        if (!syncChild.pid || !isPidAlive(syncChild.pid)) break
        await new Promise((r) => setTimeout(r, 50))
      }

      // Now Process B's startJob MUST reclaim the dead sync lease and succeed immediately
      const fastCfgPath = path.join(tmpRoot, 'hrd-d-fast.json')
      const { config: fastCfg } = await writeMockConfigFile(fastCfgPath, [tmpRoot], {
        sleepMs: 100,
        maxConcurrentPerWorkdir: 1,
      })
      const started = await startJob(
        fastCfg,
        { role: 'execution', workdir: repo, prompt: 'Process B after reclaim' },
        { configPath: fastCfgPath, cliEntrypoint: distCliJs },
      )
      const finished = await waitForJob(repo, [tmpRoot], started.jobId, { timeoutMs: 10_000 })
      expect(finished?.status).toBe('succeeded')
    } finally {
      if (syncChild.pid && isPidAlive(syncChild.pid)) {
        await killPidTree(syncChild.pid)
      }
    }
  }, 25_000)
})

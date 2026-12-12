import { mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { validateConfig } from '../src/config.js'
import { formatHeader } from '../src/description.js'
import {
  REPORTS_DIR_NAME,
  buildBoundedSummary,
  buildReportId,
  formatReportMarkdown,
  pruneReports,
  sanitizeRoleForFilename,
} from '../src/reports.js'
import { STATE_DIR_NAME } from '../src/session-store.js'
import { ToolRunError, type RawWranglerConfig, type WranglerConfig } from '../src/types.js'
import { executeWrangle } from '../src/wrangler.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const mockCliPath = path.join(__dirname, 'fixtures', 'mock-cli.mjs')

let tmpRoot: string

async function buildReportTestConfig(
  allowedRoots: string[],
  options?: {
    repeatChars?: number
    maxSummaryChars?: number
    maxOutputChars?: number
    roleName?: string
  },
): Promise<WranglerConfig> {
  const repeatArgs =
    options?.repeatChars && options.repeatChars > 0
      ? ['--repeat-chars', String(options.repeatChars)]
      : []
  const roleName = options?.roleName ?? 'execution'

  const raw: RawWranglerConfig = {
    tools: [
      {
        name: 'report-mock',
        description: 'Report test mock CLI',
        command: process.execPath,
        promptVia: 'stdin',
        createTemplate: [
          mockCliPath,
          '--mode',
          'file',
          '--stdin',
          ...repeatArgs,
          '{{accessArgs}}',
          '--output-file',
          '{{outputFile}}',
        ],
        resumeTemplate: [
          mockCliPath,
          '--mode',
          'file',
          '--stdin',
          ...repeatArgs,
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
        name: roleName,
        tool: 'report-mock',
        sessionSlot: 'exec',
        access: 'write',
        description: 'Use for coding. Avoid planning. Precondition: spec. Output: code.',
      },
    ],
    defaults: {
      resume: true,
      timeoutMs: 30_000,
      maxOutputChars: options?.maxOutputChars ?? 20_000,
      ...(options?.maxSummaryChars !== undefined
        ? { maxSummaryChars: options.maxSummaryChars }
        : {}),
    },
    security: {
      allowedRoots,
    },
  }
  const { config } = await validateConfig(raw)
  return config
}

beforeAll(async () => {
  tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'aw-reports-test-'))
})

afterAll(async () => {
  await rm(tmpRoot, { recursive: true, force: true })
})

describe('SPEC-002 Always-persisted worker reports & deterministic bounded summaries', () => {
  it('REQ-MD-04 sanitizes Windows-invalid role names and serializes Windows paths as valid YAML 1.2 JSON strings', () => {
    expect(sanitizeRoleForFilename('exec:win/path*?"<>|name')).toBe('exec_win_path______name')
    expect(sanitizeRoleForFilename('   ')).toBe('___')
    expect(sanitizeRoleForFilename('')).toBe('role')

    const fixedDate = new Date('2026-12-07T12:55:00.000Z')
    const id = buildReportId('exec:bad/role', fixedDate, 'a1b2c3')
    expect(id).toBe('20261207-125500-exec_bad_role-a1b2c3')

    const md = formatReportMarkdown({
      id,
      timestamp: fixedDate.toISOString(),
      status: 'succeeded',
      role: 'exec:bad/role',
      tool: 'codex',
      access: 'write',
      sessionSlot: 'execution',
      sessionId: 'thr-abc123',
      reusedSession: false,
      resumeFallback: false,
      truncated: true,
      durationMs: 12450,
      workdir: 'C:\\Users\\dev\\my:repo',
      verification: {
        isGitRepo: true,
        isolation: 'worktree',
        worktreeName: 'slot-execution',
        worktreePath: 'C:\\Users\\dev\\my:repo\\.agent-wrangler\\worktrees\\slot-execution',
        branch: 'wrangler/slot-execution',
        changedFilesCount: 3,
        untrackedFilesCount: 1,
        diffStat: ' src/app.ts | 10 +++++++---\n 1 file changed, 7 insertions(+), 3 deletions(-)',
      },
      workerOutput: 'Full worker answer body',
    })

    expect(md).toContain('workdir: "C:\\\\Users\\\\dev\\\\my:repo"')
    expect(md).toContain(
      'worktreePath: "C:\\\\Users\\\\dev\\\\my:repo\\\\.agent-wrangler\\\\worktrees\\\\slot-execution"',
    )
    expect(md).toContain('status: "succeeded"')
    expect(md).toContain('durationMs: 12450')
    expect(md).toContain('changedFilesCount: 3')
    expect(md).toContain('untrackedFilesCount: 1')
    expect(md).toContain('# Worker Report: exec:bad/role (codex)')
    expect(md).toContain('## Verification Summary')
    expect(md).toContain('src/app.ts | 10 +++++++---')
    expect(md).toContain('## Worker Output\n\nFull worker answer body')
  })

  it('REQ-MD-05 computes deterministic ~65% head + ~35% tail bounded summary with exact omission count', () => {
    const raw = 'H'.repeat(4000) + 'M'.repeat(4000) + 'T'.repeat(4000)
    const reportPath = '/repo/.agent-wrangler/reports/20261208-120000-execution-a1b2c3.md'

    const short = buildBoundedSummary('short text', 2000, reportPath)
    expect(short).toEqual({ text: 'short text', truncated: false })

    const bounded = buildBoundedSummary(raw, 2000, reportPath)
    expect(bounded.truncated).toBe(true)
    expect(bounded.text.length).toBeLessThanOrEqual(2000)
    expect(bounded.text.startsWith('HHH')).toBe(true)
    expect(bounded.text.endsWith('TTT')).toBe(true)

    const match = bounded.text.match(
      /\n\n\.\.\.\[omitted (\d+) chars; full output saved to ([^\]]+)\]\.\.\.\n\n/,
    )
    expect(match).not.toBeNull()
    const omitted = Number(match![1])
    expect(match![2]).toBe(reportPath)

    const [headPart, tailPart] = bounded.text.split(match![0])
    expect(headPart!.length + tailPart!.length + omitted).toBe(raw.length)
    // ~65% head, ~35% tail ratio
    const ratio = headPart!.length / (headPart!.length + tailPart!.length)
    expect(ratio).toBeGreaterThan(0.62)
    expect(ratio).toBeLessThan(0.68)
  })

  it('Scenario MD-B: persists full 12,000-char output to disk and returns bounded ~2,000-char summary pointing to reportPath without leaking prompt', async () => {
    const proj = path.join(tmpRoot, 'scenario-md-b')
    await mkdir(proj, { recursive: true })
    // Pre-create .agent-wrangler so no first-run notice skews output length check
    await mkdir(path.join(proj, STATE_DIR_NAME), { recursive: true })

    const cfg = await buildReportTestConfig([tmpRoot], {
      repeatChars: 12_000,
      maxSummaryChars: 2_000,
    })

    const secretPrompt = 'DO_NOT_PERSIST_SECRET_PROMPT_TOKEN_987654'
    const res = await executeWrangle(cfg, {
      role: 'execution',
      workdir: proj,
      prompt: secretPrompt,
    })

    expect(res.truncated).toBe(true)
    expect(res.reportPath).toBeDefined()
    expect(path.isAbsolute(res.reportPath!)).toBe(true)
    expect(res.output.length).toBeLessThanOrEqual(2_000)
    expect(res.output).toContain(`full output saved to ${res.reportPath}`)
    expect(res.output).toContain('omitted ')

    const reportText = await readFile(res.reportPath!, 'utf8')
    expect(reportText).toContain('---')
    expect(reportText).toContain('truncated: true')
    expect(reportText).toContain('## Verification Summary')
    expect(reportText).toContain('(no git changes)')
    expect(reportText).toContain('A'.repeat(12_000))
    // Secret hygiene: prompt MUST NOT be written into report
    expect(reportText).not.toContain(secretPrompt)

    const header = formatHeader(res)
    expect(header).toContain(`report=.agent-wrangler/reports/${path.basename(res.reportPath!)}`)
  })

  it('Scenario MD-C: short output (120 chars) still persists report and returns verbatim output with truncated=false', async () => {
    const proj = path.join(tmpRoot, 'scenario-md-c')
    await mkdir(path.join(proj, STATE_DIR_NAME), { recursive: true })

    const cfg = await buildReportTestConfig([tmpRoot], {
      repeatChars: 120,
      maxSummaryChars: 2_000,
    })

    const res = await executeWrangle(cfg, {
      role: 'execution',
      workdir: proj,
      prompt: 'Short task',
    })

    expect(res.truncated).toBe(false)
    expect(res.output).toBe('A'.repeat(120))
    expect(res.reportPath).toBeDefined()

    const reportText = await readFile(res.reportPath!, 'utf8')
    expect(reportText).toContain('truncated: false')
    expect(reportText).toContain('A'.repeat(120))
  })

  it('Edge Case: persists very large worker output (~5 MB) in full while keeping response bounded to maxSummaryChars', async () => {
    const proj = path.join(tmpRoot, 'large-5mb-proj')
    await mkdir(path.join(proj, STATE_DIR_NAME), { recursive: true })

    const cfg = await buildReportTestConfig([tmpRoot], {
      repeatChars: 5_000_000,
      maxSummaryChars: 4_000,
    })

    const res = await executeWrangle(cfg, {
      role: 'execution',
      workdir: proj,
      prompt: 'Generate large output',
    })

    expect(res.truncated).toBe(true)
    expect(res.output.length).toBeLessThanOrEqual(4_000)
    expect(res.reportPath).toBeDefined()

    const reportText = await readFile(res.reportPath!, 'utf8')
    expect(reportText.length).toBeGreaterThan(5_000_000)
    expect(reportText).toContain('A'.repeat(1000))
  }, 20_000)

  it('Edge Case: sanitizes special characters in role name when creating report file', async () => {
    const proj = path.join(tmpRoot, 'special-role-proj')
    await mkdir(path.join(proj, STATE_DIR_NAME), { recursive: true })

    const cfg = await buildReportTestConfig([tmpRoot], {
      repeatChars: 80,
      roleName: 'team/exec:v1*test',
    })

    const res = await executeWrangle(cfg, {
      role: 'team/exec:v1*test',
      workdir: proj,
      prompt: 'Test sanitized role filename',
    })

    expect(res.reportPath).toBeDefined()
    expect(path.basename(res.reportPath!)).toMatch(/^\d{8}-\d{6}-team_exec_v1_test-[0-9a-f]{6}\.md$/)
  })

  it('REQ-MD-04 graceful degradation: unwritable reports dir emits [warning] and still returns worker output', async () => {
    const proj = path.join(tmpRoot, 'unwritable-reports-proj')
    await mkdir(path.join(proj, STATE_DIR_NAME), { recursive: true })
    // Place a regular file where `.agent-wrangler/reports` directory must be created
    await writeFile(path.join(proj, STATE_DIR_NAME, REPORTS_DIR_NAME), 'blocker', 'utf8')

    const cfg = await buildReportTestConfig([tmpRoot], {
      repeatChars: 250,
      maxSummaryChars: 2_000,
    })

    const res = await executeWrangle(cfg, {
      role: 'execution',
      workdir: proj,
      prompt: 'Run despite unwritable reports dir',
    })

    expect(res.reportPath).toBeUndefined()
    expect(res.output).toContain('[warning] Failed to persist worker report:')
    expect(res.output).toContain('A'.repeat(250))
    expect(formatHeader(res)).not.toContain('report=')
  })

  it('SPEC-006 Scenario HRD-C (REQ-HRD-03): persists diagnostic reports on sync failure, timeout, and abort without leaking raw prompt', async () => {
    const proj = path.join(tmpRoot, 'hrd-c-sync-fail')
    await mkdir(path.join(proj, STATE_DIR_NAME), { recursive: true })
    const secretPrompt = 'TOP_SECRET_FAILURE_PROMPT_TOKEN_XYZ999'

    const makeFailCfg = async (extraArgs: string[], timeoutMs = 15_000): Promise<WranglerConfig> => {
      const raw: RawWranglerConfig = {
        tools: [
          {
            name: 'fail-mock',
            description: 'Failure diagnostic mock CLI',
            command: process.execPath,
            promptVia: 'stdin',
            createTemplate: [mockCliPath, '--mode', 'stdout', '--stdin', ...extraArgs, '{{accessArgs}}'],
            resumeTemplate: [
              mockCliPath,
              '--mode',
              'stdout',
              '--stdin',
              ...extraArgs,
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
            name: 'execution',
            tool: 'fail-mock',
            sessionSlot: 'exec',
            access: 'write',
            description: 'Use for coding. Avoid planning. Precondition: spec. Output: code.',
          },
        ],
        defaults: {
          resume: true,
          timeoutMs,
          maxOutputChars: 10_000,
        },
        security: { allowedRoots: [tmpRoot] },
      }
      return (await validateConfig(raw)).config
    }

    // 1. Non-zero exit (code 2)
    const exitCfg = await makeFailCfg(['--fail-exit', '2'])
    let exitErr: ToolRunError | undefined
    try {
      await executeWrangle(exitCfg, { role: 'execution', workdir: proj, prompt: secretPrompt })
      expect.unreachable('should fail with exit code 2')
    } catch (err) {
      expect(err).toBeInstanceOf(ToolRunError)
      exitErr = err as ToolRunError
    }
    expect(exitErr!.kind).toBe('exit')
    expect(exitErr!.exitCode).toBe(2)
    expect(exitErr!.reportPath).toBeDefined()
    expect(exitErr!.message).toContain(`(diagnostic report: ${exitErr!.reportPath})`)
    const exitReport = await readFile(exitErr!.reportPath!, 'utf8')
    expect(exitReport).toContain('status: "failed"')
    expect(exitReport).toContain('exitCode: 2')
    expect(exitReport).toContain('fatal: internal execution error')
    expect(exitReport).toContain('partial progress before crash')
    expect(exitReport).not.toContain(secretPrompt)

    // 2. Timeout
    const timeoutCfg = await makeFailCfg(['--sleep-ms', '4000'], 300)
    let timeoutErr: ToolRunError | undefined
    try {
      await executeWrangle(timeoutCfg, { role: 'execution', workdir: proj, prompt: secretPrompt })
      expect.unreachable('should time out')
    } catch (err) {
      expect(err).toBeInstanceOf(ToolRunError)
      timeoutErr = err as ToolRunError
    }
    expect(timeoutErr!.kind).toBe('timeout')
    expect(timeoutErr!.reportPath).toBeDefined()
    const timeoutReport = await readFile(timeoutErr!.reportPath!, 'utf8')
    expect(timeoutReport).toContain('status: "timed_out"')
    expect(timeoutReport).not.toContain(secretPrompt)

    // 3. AbortSignal cancellation (trigger abort deterministically once worker spawns)
    const abortCfg = await makeFailCfg(['--sleep-ms', '5000'], 15_000)
    const ac = new AbortController()
    let abortErr: ToolRunError | undefined
    try {
      await executeWrangle(
        abortCfg,
        { role: 'execution', workdir: proj, prompt: secretPrompt },
        ac.signal,
        { onSpawn: () => setTimeout(() => ac.abort(new Error('cancel-now')), 100) },
      )
      expect.unreachable('should abort')
    } catch (err) {
      expect(err).toBeInstanceOf(ToolRunError)
      abortErr = err as ToolRunError
    }
    expect(abortErr!.kind).toBe('aborted')
    expect(abortErr!.reportPath).toBeDefined()
    const abortReport = await readFile(abortErr!.reportPath!, 'utf8')
    expect(abortReport).toContain('status: "cancelled"')
    expect(abortReport).not.toContain(secretPrompt)

    // 4. Edge Case: unwritable reports directory MUST NOT mask original ToolRunError
    const blockedProj = path.join(tmpRoot, 'hrd-c-blocked-reports')
    await mkdir(path.join(blockedProj, STATE_DIR_NAME), { recursive: true })
    await writeFile(path.join(blockedProj, STATE_DIR_NAME, REPORTS_DIR_NAME), 'blocker', 'utf8')
    let maskedCheck: ToolRunError | undefined
    try {
      await executeWrangle(exitCfg, { role: 'execution', workdir: blockedProj, prompt: 'fail me' })
      expect.unreachable('should throw original ToolRunError')
    } catch (err) {
      expect(err).toBeInstanceOf(ToolRunError)
      maskedCheck = err as ToolRunError
    }
    expect(maskedCheck!.kind).toBe('exit')
    expect(maskedCheck!.exitCode).toBe(2)
    expect(maskedCheck!.reportPath).toBeUndefined()
    expect(maskedCheck!.message).toContain('exited with code 2')
    expect(maskedCheck!.message).toContain('warning: failed to persist diagnostic report')
  }, 20_000)

  it('SPEC-006 REQ-HRD-07: pruneReports removes aged or all .md reports safely without touching non-report files or missing dirs', async () => {
    // Missing reports dir -> clean empty result
    const emptyProj = path.join(tmpRoot, 'prune-empty-proj')
    await mkdir(emptyProj, { recursive: true })
    expect(await pruneReports(emptyProj, [tmpRoot])).toEqual({ pruned: [], kept: 0 })

    // Populated reports dir with old .md, recent .md, non-.md file, and nested dir
    const popProj = path.join(tmpRoot, 'prune-populated-proj')
    const reportsDir = path.join(popProj, STATE_DIR_NAME, REPORTS_DIR_NAME)
    await mkdir(path.join(reportsDir, 'nested-dir'), { recursive: true })
    const oldMd = path.join(reportsDir, '20260101-000000-execution-aaaaaa.md')
    const newMd = path.join(reportsDir, '20261212-120000-execution-bbbbbb.md')
    const noteTxt = path.join(reportsDir, 'keep-me.txt')
    await writeFile(oldMd, '# old\n', 'utf8')
    await writeFile(newMd, '# new\n', 'utf8')
    await writeFile(noteTxt, 'not a report\n', 'utf8')

    const nowMs = Date.now()
    const oldDate = new Date(nowMs - 200 * 3_600_000) // 200h ago
    const newDate = new Date(nowMs - 2 * 3_600_000) // 2h ago
    await utimes(oldMd, oldDate, oldDate)
    await utimes(newMd, newDate, newDate)

    const aged = await pruneReports(popProj, [tmpRoot], { olderThanHours: 168, nowMs })
    expect(aged.pruned).toEqual(['20260101-000000-execution-aaaaaa.md'])
    expect(aged.kept).toBe(1)

    const remainingAfterAged = await readdir(reportsDir)
    expect(remainingAfterAged).toContain('20261212-120000-execution-bbbbbb.md')
    expect(remainingAfterAged).toContain('keep-me.txt')
    expect(remainingAfterAged).toContain('nested-dir')

    // Prune all .md reports -> removes newMd but keeps non-.md & nested dir
    const allRes = await pruneReports(popProj, [tmpRoot], { all: true })
    expect(allRes.pruned).toEqual(['20261212-120000-execution-bbbbbb.md'])
    expect(allRes.kept).toBe(0)
    const remainingAfterAll = await readdir(reportsDir)
    expect(remainingAfterAll).not.toContain('20261212-120000-execution-bbbbbb.md')
    expect(remainingAfterAll).toContain('keep-me.txt')
    expect(remainingAfterAll).toContain('nested-dir')
  })
})

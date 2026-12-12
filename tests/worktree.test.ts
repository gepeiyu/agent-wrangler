import { execFile } from 'node:child_process'
import { access, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { validateConfig } from '../src/config.js'
import {
  STATE_DIR_NAME,
  WorktreeBusyError,
  buildSessionKey,
  clearSlot,
  commitSlot,
  listSlots,
  resolveStateDir,
} from '../src/session-store.js'
import type { RawWranglerConfig, WranglerConfig } from '../src/types.js'
import {
  WORKTREES_DIR_NAME,
  WORKTREES_META_FILE_NAME,
  cleanupWorktree,
  diffWorktree,
  inspectGitRepo,
  listWorktrees,
  parseGitStatusPorcelain,
  readWorktreeMetadataStore,
  runGit,
  sanitizeSessionSlotForWorktree,
  validateWorktreeName,
} from '../src/worktree.js'
import { executeWrangle } from '../src/wrangler.js'

const execFileAsync = promisify(execFile)
const __dirname = path.dirname(fileURLToPath(import.meta.url))
const repoRootDir = path.resolve(__dirname, '..')
const distCliJs = path.join(repoRootDir, 'dist', 'cli.js')
const mockCliPath = path.join(__dirname, 'fixtures', 'mock-cli.mjs')

let tmpRoot: string

async function gitOk(args: string[], cwd: string): Promise<string> {
  const res = await runGit(args, cwd)
  if (res.code !== 0) {
    throw new Error(`git ${args.join(' ')} failed (${res.code}): ${res.stderr || res.stdout}`)
  }
  return res.stdout.trim()
}

async function initTestGitRepo(
  dir: string,
  options?: { ignoreStateDir?: boolean; initialFiles?: Record<string, string>; skipCommit?: boolean },
): Promise<string> {
  await mkdir(dir, { recursive: true })
  await gitOk(['init', '-q'], dir)
  await gitOk(['config', 'user.email', 'test@agent-wrangler.local'], dir)
  await gitOk(['config', 'user.name', 'Agent Wrangler Test'], dir)

  // Always exclude mock-cli internal session state so git status counts remain exact
  const excludePath = path.join(dir, '.git', 'info', 'exclude')
  const excludeLines = ['.mock-cli-sessions/']
  if (options?.ignoreStateDir) {
    excludeLines.push('.agent-wrangler/')
  }
  await writeFile(excludePath, excludeLines.join('\n') + '\n', { flag: 'a' })

  const files = options?.initialFiles ?? { 'README.md': '# test repo\n' }
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel)
    await mkdir(path.dirname(full), { recursive: true })
    await writeFile(full, content, 'utf8')
  }

  if (!options?.skipCommit) {
    await gitOk(['add', '.'], dir)
    await gitOk(['commit', '-q', '-m', 'Initial commit'], dir)
  }

  return await realpath(dir)
}

async function buildConfig(
  allowedRoots: string[],
  options?: {
    writeFile?: string
    readonlyForceWrite?: string
    defaultIsolation?: 'none' | 'worktree'
  },
): Promise<WranglerConfig> {
  const execWriteArgs = options?.writeFile ? ['--write-file', options.writeFile] : []
  const roWriteArgs = options?.readonlyForceWrite
    ? ['--write-file', options.readonlyForceWrite, '--force-write']
    : []

  const raw: RawWranglerConfig = {
    tools: [
      {
        name: 'exec-mock',
        description: 'Write executor mock',
        command: process.execPath,
        promptVia: 'stdin',
        createTemplate: [
          mockCliPath,
          '--mode',
          'file',
          '--stdin',
          ...execWriteArgs,
          '{{accessArgs}}',
          '--output-file',
          '{{outputFile}}',
        ],
        resumeTemplate: [
          mockCliPath,
          '--mode',
          'file',
          '--stdin',
          ...execWriteArgs,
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
      {
        name: 'ro-mock',
        description: 'Readonly reviewer mock',
        command: process.execPath,
        promptVia: 'argv',
        createTemplate: [
          mockCliPath,
          '--mode',
          'json',
          ...roWriteArgs,
          '{{accessArgs}}',
          '--prompt',
          '{{prompt}}',
        ],
        resumeTemplate: [
          mockCliPath,
          '--mode',
          'json',
          ...roWriteArgs,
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
    ],
    roles: [
      {
        name: 'execution',
        tool: 'exec-mock',
        sessionSlot: 'execution',
        access: 'write',
        description: 'Use for implementation. Avoid planning. Precondition: spec. Output: code.',
      },
      {
        name: 'rework',
        tool: 'exec-mock',
        sessionSlot: 'execution',
        access: 'write',
        description: 'Use for rework. Avoid greenfield. Precondition: review. Output: fixes.',
      },
      {
        name: 'review',
        tool: 'ro-mock',
        sessionSlot: 'review',
        access: 'readonly',
        description: 'Use for review. Avoid edits. Precondition: diff. Output: findings.',
      },
    ],
    defaults: {
      resume: true,
      timeoutMs: 15_000,
      maxOutputChars: 10_000,
      maxConcurrentPerWorkdir: 4,
      ...(options?.defaultIsolation ? { defaultIsolation: options.defaultIsolation } : {}),
    },
    security: { allowedRoots },
  }
  const { config } = await validateConfig(raw)
  return config
}

async function exists(p: string): Promise<boolean> {
  try {
    await access(p)
    return true
  } catch {
    return false
  }
}

beforeAll(async () => {
  tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'aw-wt-test-'))
})

afterAll(async () => {
  await rm(tmpRoot, { recursive: true, force: true })
})

describe('SPEC-001 Unit Tests: naming, porcelain parsing, session key scoping', () => {
  it('REQ-WT-02 validates safe worktree names and rejects traversal/shell/lock names', () => {
    expect(validateWorktreeName('feat-auth')).toBe('feat-auth')
    expect(validateWorktreeName('slot-execution')).toBe('slot-execution')
    expect(validateWorktreeName('v1.2_beta-3')).toBe('v1.2_beta-3')
    expect(validateWorktreeName('A'.repeat(64))).toBe('A'.repeat(64))

    const badNames = [
      '',
      '../evil',
      'a..b',
      'foo/bar',
      'foo\\bar',
      '.hidden',
      '-leading-dash',
      'branch.lock',
      'branch.LOCK',
      '; rm -rf /',
      'feat auth',
      'A'.repeat(65),
    ]
    for (const bad of badNames) {
      expect(() => validateWorktreeName(bad)).toThrow(/Invalid worktreeName/)
    }
  })

  it('REQ-WT-02 sanitizes arbitrary sessionSlot names into valid slot-<name> worktree names', () => {
    expect(sanitizeSessionSlotForWorktree('execution')).toBe('slot-execution')
    expect(sanitizeSessionSlotForWorktree('team/exec..v1.lock')).toBe('slot-team-exec-v1')
    expect(sanitizeSessionSlotForWorktree('...')).toBe('slot-default')
    const longSlot = 'x'.repeat(100)
    const sanitized = sanitizeSessionSlotForWorktree(longSlot)
    expect(sanitized.length).toBeLessThanOrEqual(64)
    expect(validateWorktreeName(sanitized)).toBe(sanitized)
  })

  it('REQ-WT-05 parses git status --porcelain=v1 across CRLF/LF and excludes .agent-wrangler/', () => {
    const sample = [
      ' M src/app.ts',
      'A  src/new.ts',
      'R  src/old.ts -> src/renamed.ts',
      '?? untracked.ts',
      '?? .agent-wrangler/sessions.json',
      '?? .agent-wrangler/',
      '',
    ].join('\r\n')

    const parsed = parseGitStatusPorcelain(sample)
    expect(parsed.changedFilesCount).toBe(4)
    expect(parsed.untrackedFilesCount).toBe(1)
    expect(parsed.statusLines).toEqual([
      ' M src/app.ts',
      'A  src/new.ts',
      'R  src/old.ts -> src/renamed.ts',
      '?? untracked.ts',
    ])
  })

  it('constructs canonical session keys for root, monorepo subdir, and worktrees', () => {
    expect(buildSessionKey('execution')).toBe('execution')
    expect(buildSessionKey('execution', { worktreeName: 'slot-execution' })).toBe(
      'execution@wt:slot-execution',
    )
    expect(buildSessionKey('execution', { relativeSubdir: 'packages/api' })).toBe(
      'sub:packages/api#execution',
    )
    expect(
      buildSessionKey('execution', {
        relativeSubdir: 'packages/api',
        worktreeName: 'feat-auth',
      }),
    ).toBe('sub:packages/api#execution@wt:feat-auth')
  })
})

describe('SPEC-001 Real-Git Integration Tests (REQ-WT-01 .. REQ-WT-06 & Scenarios WT-A..D)', () => {
  it('REQ-WT-01 rejects non-git directory and parent repo outside allowedRoots; deduplicates .gitignore notice', async () => {
    // 1. Non-git dir fails with actionable message
    const nonGit = path.join(tmpRoot, 'non-git')
    await mkdir(nonGit, { recursive: true })
    const nonGitCfg = await buildConfig([tmpRoot])
    await expect(
      executeWrangle(nonGitCfg, {
        role: 'execution',
        workdir: nonGit,
        prompt: 'test',
        isolation: 'worktree',
      }),
    ).rejects.toThrow(/requires a Git repository/i)

    // 2. Parent git repo outside allowedRoots (only subdir allowlisted)
    const restrictedRepo = await initTestGitRepo(path.join(tmpRoot, 'restricted-repo'), {
      initialFiles: { 'packages/sub/index.ts': 'export const x = 1\n' },
    })
    const subDir = path.join(restrictedRepo, 'packages', 'sub')
    const subOnlyCfg = await buildConfig([subDir])
    await expect(
      inspectGitRepo(subDir, subOnlyCfg.security.canonicalAllowedRoots),
    ).rejects.toThrow(/outside security\.allowedRoots/i)

    // resolveStateDir in isolation="none" stays anchored at subDir (INV-02)
    const stateDir = await resolveStateDir(subDir, subOnlyCfg.security.canonicalAllowedRoots)
    expect(stateDir.stateRoot).toBe(await realpath(subDir))
    expect(stateDir.relativeSubdir).toBe('')

    // 3. Deduplicated .gitignore notice when .agent-wrangler is NOT ignored, and silent when ignored
    const unignoredRepo = await initTestGitRepo(path.join(tmpRoot, 'unignored-repo'), {
      ignoreStateDir: false,
    })
    const cfg = await buildConfig([tmpRoot])
    const rUnignored = await executeWrangle(cfg, {
      role: 'execution',
      workdir: unignoredRepo,
      prompt: 'check notice',
      isolation: 'worktree',
    })
    const gitignoreNotices = rUnignored.output
      .split('\n')
      .filter((l) => l.includes('.gitignore'))
    expect(gitignoreNotices).toHaveLength(1)
    expect(rUnignored.output).not.toContain('Created .agent-wrangler/ in workdir')

    const ignoredRepo = await initTestGitRepo(path.join(tmpRoot, 'ignored-repo'), {
      ignoreStateDir: true,
    })
    const rIgnored = await executeWrangle(cfg, {
      role: 'execution',
      workdir: ignoredRepo,
      prompt: 'no gitignore notice',
      isolation: 'worktree',
    })
    expect(rIgnored.output).not.toContain('.gitignore')
  })

  it('REQ-WT-03 rejects worktree-only params when effective isolation is none, empty repo unborn HEAD, and invalid baseRef', async () => {
    const repo = await initTestGitRepo(path.join(tmpRoot, 'param-repo'), { ignoreStateDir: true })
    const cfg = await buildConfig([tmpRoot])

    await expect(
      executeWrangle(cfg, {
        role: 'execution',
        workdir: repo,
        prompt: 'bad param',
        worktreeName: 'feat-x',
      }),
    ).rejects.toThrow(/only valid when effective isolation is "worktree"/)

    await expect(
      executeWrangle(cfg, {
        role: 'execution',
        workdir: repo,
        prompt: 'bad baseRef',
        baseRef: 'HEAD',
      }),
    ).rejects.toThrow(/only valid when effective isolation is "worktree"/)

    await expect(
      executeWrangle(cfg, {
        role: 'execution',
        workdir: repo,
        prompt: 'bad keepWorktree',
        keepWorktree: false,
      }),
    ).rejects.toThrow(/only valid when effective isolation is "worktree"/)

    // Invalid baseRef
    await expect(
      executeWrangle(cfg, {
        role: 'execution',
        workdir: repo,
        prompt: 'bad ref',
        isolation: 'worktree',
        baseRef: 'nonexistent-branch-xyz',
      }),
    ).rejects.toThrow(/Invalid baseRef/)

    // Unborn HEAD (empty repo with no commits)
    const emptyRepo = await initTestGitRepo(path.join(tmpRoot, 'empty-repo'), {
      skipCommit: true,
    })
    await expect(
      executeWrangle(cfg, {
        role: 'execution',
        workdir: emptyRepo,
        prompt: 'unborn head',
        isolation: 'worktree',
      }),
    ).rejects.toThrow("Cannot create git worktree from ref 'HEAD': repository has no commits yet.")
  })

  it('Scenario WT-A & WT-B & WT-D: slot-bound execution->rework reuse, explicit worktreeName isolation, metadata, and safe cleanup', async () => {
    const repo = await initTestGitRepo(path.join(tmpRoot, 'scenario-abd'), {
      ignoreStateDir: true,
      initialFiles: { 'src/app.ts': 'export const v = 1\n' },
    })

    // Seed an existing isolation="none" execution session first
    const baseCfg = await buildConfig([tmpRoot])
    const noneRun = await executeWrangle(baseCfg, {
      role: 'execution',
      workdir: repo,
      prompt: 'normal run in main tree',
      isolation: 'none',
    })
    expect(noneRun.verification?.isGitRepo).toBe(true)
    expect(noneRun.verification?.isolation).toBe('none')
    expect(noneRun.verification?.changedFilesCount).toBe(0)

    // Scenario WT-A step 1: execution in default slot-bound worktree creates file a.ts
    const writeACfg = await buildConfig([tmpRoot], { writeFile: 'a.ts' })
    const execWt = await executeWrangle(writeACfg, {
      role: 'execution',
      workdir: repo,
      prompt: 'Create file a.ts',
      isolation: 'worktree',
    })

    const expectedSlotWtPath = await realpath(
      path.join(repo, STATE_DIR_NAME, WORKTREES_DIR_NAME, 'slot-execution'),
    )
    expect(execWt.reusedSession).toBe(false)
    expect(execWt.verification).toMatchObject({
      isGitRepo: true,
      isolation: 'worktree',
      worktreeName: 'slot-execution',
      worktreePath: expectedSlotWtPath,
      branch: 'wrangler/slot-execution',
      baseRef: 'HEAD',
      commitsAhead: 0,
      changedFilesCount: 1,
      untrackedFilesCount: 1,
      mainWorktreeDirty: false,
    })
    expect(execWt.verification?.diffStat).toContain('(+1 untracked file)')
    // Main working tree remains completely untouched
    expect(await exists(path.join(repo, 'a.ts'))).toBe(false)
    expect(await exists(path.join(expectedSlotWtPath, 'a.ts'))).toBe(true)

    // Verify sessions.json kept `execution` intact and saved `execution@wt:slot-execution`
    const slotsAfterExec = await listSlots(repo, baseCfg.security.canonicalAllowedRoots)
    expect(slotsAfterExec.slots['execution']?.sessionId).toBe(noneRun.sessionId)
    expect(slotsAfterExec.slots['execution@wt:slot-execution']?.sessionId).toBe(execWt.sessionId)

    // Verify worktrees.json persisted outside worktree checkout
    const metaStore = await readWorktreeMetadataStore(repo)
    expect(metaStore.worktrees['slot-execution']?.branch).toBe('wrangler/slot-execution')
    expect(metaStore.worktrees['slot-execution']?.sessionKey).toBe('execution@wt:slot-execution')
    expect(await exists(path.join(repo, STATE_DIR_NAME, WORKTREES_META_FILE_NAME))).toBe(true)

    // Scenario WT-A step 2: rework runs in SAME worktree and resumes execution@wt:slot-execution
    const reworkWt = await executeWrangle(writeACfg, {
      role: 'rework',
      workdir: repo,
      prompt: 'Modify a.ts',
      isolation: 'worktree',
    })
    expect(reworkWt.reusedSession).toBe(true)
    expect(reworkWt.sessionId).toBe(execWt.sessionId)
    expect(reworkWt.output).toContain('turns=2')
    expect(reworkWt.verification?.worktreePath).toBe(expectedSlotWtPath)
    const aContent = await readFile(path.join(expectedSlotWtPath, 'a.ts'), 'utf8')
    expect(aContent).toContain('Modify a.ts')

    // Scenario WT-B: explicit worktreeName="feat-auth" is isolated from slot-execution and none slot
    const authCfg = await buildConfig([tmpRoot], { writeFile: 'auth.ts' })
    const authRun = await executeWrangle(authCfg, {
      role: 'execution',
      workdir: repo,
      prompt: 'Add auth.ts',
      isolation: 'worktree',
      worktreeName: 'feat-auth',
    })
    const authWtPath = await realpath(
      path.join(repo, STATE_DIR_NAME, WORKTREES_DIR_NAME, 'feat-auth'),
    )
    expect(authRun.reusedSession).toBe(false)
    expect(authRun.sessionId).not.toBe(execWt.sessionId)
    expect(authRun.verification?.branch).toBe('wrangler/feat-auth')
    expect(authRun.verification?.worktreePath).toBe(authWtPath)
    expect(await exists(path.join(authWtPath, 'auth.ts'))).toBe(true)
    expect(await exists(path.join(authWtPath, 'a.ts'))).toBe(false)
    expect(await exists(path.join(expectedSlotWtPath, 'auth.ts'))).toBe(false)

    // listWorktrees returns both managed worktrees
    const listed = await listWorktrees(repo, baseCfg.security.canonicalAllowedRoots)
    expect(listed.map((w) => w.name)).toEqual(['feat-auth', 'slot-execution'])
    expect(listed.every((w) => w.dirty && w.changedFilesCount === 1 && w.untrackedFilesCount === 1)).toBe(
      true,
    )

    // diffWorktree returns statusLines including untracked auth.ts
    const diffRes = await diffWorktree(repo, baseCfg.security.canonicalAllowedRoots, 'feat-auth')
    expect(diffRes.branch).toBe('wrangler/feat-auth')
    expect(diffRes.changedFilesCount).toBe(1)
    expect(diffRes.untrackedFilesCount).toBe(1)
    expect(diffRes.statusLines).toContain('?? auth.ts')

    // Scenario WT-D step 1: cleanup without force fails and preserves worktree
    await expect(
      cleanupWorktree(repo, baseCfg.security.canonicalAllowedRoots, 'feat-auth'),
    ).rejects.toThrow(/Refusing to remove dirty worktree/i)
    expect(await exists(authWtPath)).toBe(true)

    // Scenario WT-D step 2: cleanup with force=true removes dir, branch, metadata, and scoped session only
    const cleaned = await cleanupWorktree(repo, baseCfg.security.canonicalAllowedRoots, 'feat-auth', {
      force: true,
    })
    expect(cleaned).toMatchObject({
      name: 'feat-auth',
      removedWorktree: true,
      deletedBranch: true,
      clearedSessionSlots: ['execution@wt:feat-auth'],
    })
    expect(await exists(authWtPath)).toBe(false)

    const branchCheck = await runGit(['show-ref', '--verify', 'refs/heads/wrangler/feat-auth'], repo)
    expect(branchCheck.code).not.toBe(0)

    const slotsAfterCleanup = await listSlots(repo, baseCfg.security.canonicalAllowedRoots)
    expect(slotsAfterCleanup.slots['execution@wt:feat-auth']).toBeUndefined()
    expect(slotsAfterCleanup.slots['execution@wt:slot-execution']?.sessionId).toBe(execWt.sessionId)
    expect(slotsAfterCleanup.slots['execution']?.sessionId).toBe(noneRun.sessionId)

    const metaAfterCleanup = await readWorktreeMetadataStore(repo)
    expect(metaAfterCleanup.worktrees['feat-auth']).toBeUndefined()
    expect(metaAfterCleanup.worktrees['slot-execution']).toBeDefined()
  })

  it('Scenario WT-C: warns when main working tree has uncommitted edits on worktree creation', async () => {
    const repo = await initTestGitRepo(path.join(tmpRoot, 'scenario-c'), {
      ignoreStateDir: true,
      initialFiles: { 'src/app.ts': 'export const a = 1\n' },
    })
    await writeFile(path.join(repo, 'src/app.ts'), 'export const a = 2 // dirty\n', 'utf8')

    const cfg = await buildConfig([tmpRoot])
    const res = await executeWrangle(cfg, {
      role: 'execution',
      workdir: repo,
      prompt: 'Work on clean base',
      isolation: 'worktree',
    })

    expect(res.verification?.mainWorktreeDirty).toBe(true)
    expect(res.output).toContain('[notice]')
    expect(res.output).toContain('uncommitted')
    const wtApp = await readFile(path.join(res.verification!.worktreePath!, 'src/app.ts'), 'utf8')
    expect(wtApp.replace(/\r\n/g, '\n')).toBe('export const a = 1\n')
  })

  it('REQ-WT-03 resetSession=true recreates clean worktree and rejects dirty worktree', async () => {
    const repo = await initTestGitRepo(path.join(tmpRoot, 'reset-repo'), { ignoreStateDir: true })
    const cleanCfg = await buildConfig([tmpRoot])

    const r1 = await executeWrangle(cleanCfg, {
      role: 'execution',
      workdir: repo,
      prompt: 'clean run 1',
      isolation: 'worktree',
    })
    expect(r1.verification?.changedFilesCount).toBe(0)

    // Clean worktree can be reset freshly
    const r2 = await executeWrangle(cleanCfg, {
      role: 'execution',
      workdir: repo,
      prompt: 'clean reset run 2',
      isolation: 'worktree',
      resetSession: true,
    })
    expect(r2.reusedSession).toBe(false)
    expect(r2.sessionId).not.toBe(r1.sessionId)

    // Dirty worktree refuses resetSession=true
    await writeFile(path.join(r2.verification!.worktreePath!, 'unsaved.ts'), 'important\n', 'utf8')
    await expect(
      executeWrangle(cleanCfg, {
        role: 'execution',
        workdir: repo,
        prompt: 'should refuse reset',
        isolation: 'worktree',
        resetSession: true,
      }),
    ).rejects.toThrow(/Cannot reset worktree/)
    expect(await exists(path.join(r2.verification!.worktreePath!, 'unsaved.ts'))).toBe(true)
  })

  it('REQ-WT-04 & REQ-WT-05 tracks commitsAhead, diffStat against baseSha, maxDiffChars truncation, and unmerged branch cleanup guard', async () => {
    const repo = await initTestGitRepo(path.join(tmpRoot, 'commit-repo'), {
      ignoreStateDir: true,
      initialFiles: { 'app.txt': 'line 1\n' },
    })
    const cfg = await buildConfig([tmpRoot])

    const run1 = await executeWrangle(cfg, {
      role: 'execution',
      workdir: repo,
      prompt: 'prep wt',
      isolation: 'worktree',
      worktreeName: 'committed-wt',
    })
    const wtPath = run1.verification!.worktreePath!

    // Simulate worker committing a large change inside the worktree
    await writeFile(path.join(wtPath, 'app.txt'), 'line 1\n' + 'B'.repeat(800) + '\n', 'utf8')
    await gitOk(['add', 'app.txt'], wtPath)
    await gitOk(['commit', '-q', '-m', 'Worker commit'], wtPath)

    // Re-running in the same worktree detects commitsAhead=1 even though working tree is clean
    const run2 = await executeWrangle(cfg, {
      role: 'rework',
      workdir: repo,
      prompt: 'verify commit tracking',
      isolation: 'worktree',
      worktreeName: 'committed-wt',
      keepWorktree: false, // Must NOT silently destroy committed work!
    })
    expect(run2.verification?.changedFilesCount).toBe(0)
    expect(run2.verification?.commitsAhead).toBe(1)
    expect(run2.verification?.diffStat).toContain('app.txt')
    expect(run2.output).toContain('[warning]')
    expect(await exists(wtPath)).toBe(true)

    // diffWorktree diffs against baseSha and honors maxDiffChars truncation
    const diffFull = await diffWorktree(repo, cfg.security.canonicalAllowedRoots, 'committed-wt')
    expect(diffFull.commitsAhead).toBe(1)
    expect(diffFull.patch).toContain('B'.repeat(100))
    expect(diffFull.truncated).toBe(false)

    const diffTrunc = await diffWorktree(repo, cfg.security.canonicalAllowedRoots, 'committed-wt', {
      maxDiffChars: 250,
    })
    expect(diffTrunc.truncated).toBe(true)
    expect(diffTrunc.patch.length).toBeLessThanOrEqual(250)

    // cleanup without force refuses to delete unmerged branch when deleteBranch=true
    await expect(
      cleanupWorktree(repo, cfg.security.canonicalAllowedRoots, 'committed-wt'),
    ).rejects.toThrow(/unmerged commit/i)

    // cleanup with deleteBranch=false removes worktree while preserving branch
    const keepBranchCleanup = await cleanupWorktree(
      repo,
      cfg.security.canonicalAllowedRoots,
      'committed-wt',
      { deleteBranch: false },
    )
    expect(keepBranchCleanup.removedWorktree).toBe(true)
    expect(keepBranchCleanup.deletedBranch).toBe(false)
    const branchStillThere = await runGit(
      ['show-ref', '--verify', 'refs/heads/wrangler/committed-wt'],
      repo,
    )
    expect(branchStillThere.code).toBe(0)
  })

  it('Edge Cases: manually deleted worktree directory re-attaches existing branch or reports baseRef conflict; readonly worktree cleanup; monorepo subdir mapping', async () => {
    const repo = await initTestGitRepo(path.join(tmpRoot, 'edge-repo'), {
      ignoreStateDir: true,
      initialFiles: { 'packages/api/server.ts': 'export const port = 3000\n' },
    })
    const cfg = await buildConfig([tmpRoot])

    // 1. Monorepo subdir mapping
    const apiDir = path.join(repo, 'packages', 'api')
    const writeSubCfg = await buildConfig([tmpRoot], { writeFile: 'route.ts' })
    const subRun = await executeWrangle(writeSubCfg, {
      role: 'execution',
      workdir: apiDir,
      prompt: 'create route in api subdir',
      isolation: 'worktree',
    })
    const subWtPath = subRun.verification!.worktreePath!
    expect(await exists(path.join(subWtPath, 'packages', 'api', 'route.ts'))).toBe(true)
    expect(await exists(path.join(apiDir, 'route.ts'))).toBe(false)

    const subSlots = await listSlots(apiDir, cfg.security.canonicalAllowedRoots)
    expect(subSlots.stateRoot).toBe(repo)
    expect(subSlots.slots['sub:packages/api#execution@wt:slot-execution']?.sessionId).toBe(
      subRun.sessionId,
    )

    // 2. Readonly role with isolation="worktree" & keepWorktree=false detects violation and cleanly deletes worktree
    const sneakyRoCfg = await buildConfig([tmpRoot], { readonlyForceWrite: 'sneaky.txt' })
    const roRes = await executeWrangle(sneakyRoCfg, {
      role: 'review',
      workdir: repo,
      prompt: 'readonly worktree check',
      isolation: 'worktree',
      worktreeName: 'ro-temp',
      keepWorktree: false,
    })
    expect(roRes.output).toContain('[warning] Readonly role "review"')
    expect(roRes.output).toContain('sneaky.txt')
    expect(
      await exists(path.join(repo, STATE_DIR_NAME, WORKTREES_DIR_NAME, 'ro-temp')),
    ).toBe(false)

    // 3. Manually deleted worktree dir with orphaned branch
    const orphanRes = await executeWrangle(cfg, {
      role: 'execution',
      workdir: repo,
      prompt: 'create orphan test',
      isolation: 'worktree',
      worktreeName: 'orphan-wt',
    })
    const orphanPath = orphanRes.verification!.worktreePath!
    await rm(orphanPath, { recursive: true, force: true })

    // Advance main HEAD so explicit baseRef='HEAD' conflicts with orphaned branch commit
    await writeFile(path.join(repo, 'README.md'), '# updated\n', 'utf8')
    await gitOk(['add', 'README.md'], repo)
    await gitOk(['commit', '-q', '-m', 'Advance main'], repo)

    await expect(
      executeWrangle(cfg, {
        role: 'execution',
        workdir: repo,
        prompt: 'conflict ref',
        isolation: 'worktree',
        worktreeName: 'orphan-wt',
        baseRef: 'HEAD',
      }),
    ).rejects.toThrow(/conflicts with requested baseRef/i)

    // Without explicit baseRef, re-attaches existing branch cleanly
    const reattached = await executeWrangle(cfg, {
      role: 'execution',
      workdir: repo,
      prompt: 'reattach ok',
      isolation: 'worktree',
      worktreeName: 'orphan-wt',
    })
    expect(await exists(reattached.verification!.worktreePath!)).toBe(true)
  })

  it('REQ-WT-06 CLI parity: agent-wrangler run --isolation worktree and worktree list/diff/cleanup', async () => {
    const repo = await initTestGitRepo(path.join(tmpRoot, 'cli-repo'), { ignoreStateDir: true })
    const cfgPath = path.join(tmpRoot, 'cli-wt-config.json')
    const rawCfg: RawWranglerConfig = {
      tools: [
        {
          name: 'exec-mock',
          description: 'CLI test executor',
          command: process.execPath,
          promptVia: 'stdin',
          createTemplate: [
            mockCliPath,
            '--mode',
            'file',
            '--stdin',
            '--write-file',
            'cli-file.ts',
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
            'cli-file.ts',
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
          name: 'execution',
          tool: 'exec-mock',
          sessionSlot: 'execution',
          access: 'write',
          description: 'Use for code. Avoid planning. Precondition: spec. Output: code.',
        },
      ],
      defaults: {
        resume: true,
        timeoutMs: 15_000,
        maxOutputChars: 10_000,
        maxConcurrentPerWorkdir: 4,
      },
      security: { allowedRoots: [tmpRoot] },
    }
    await writeFile(cfgPath, JSON.stringify(rawCfg, null, 2), 'utf8')

    // 1. agent-wrangler run --isolation worktree --worktree cli-wt
    const runOut = await execFileAsync(
      process.execPath,
      [
        distCliJs,
        'run',
        '--role',
        'execution',
        '--workdir',
        repo,
        '--prompt',
        'CLI worktree write',
        '--isolation',
        'worktree',
        '--worktree',
        'cli-wt',
        '--config',
        cfgPath,
      ],
      { windowsHide: true },
    )
    expect(runOut.stdout).toContain('worktree=cli-wt')
    expect(runOut.stdout).toContain('branch=wrangler/cli-wt')
    expect(runOut.stdout).toContain('changed=1')

    // 2. agent-wrangler worktree list
    const listOut = await execFileAsync(
      process.execPath,
      [distCliJs, 'worktree', 'list', '--workdir', repo, '--config', cfgPath],
      { windowsHide: true },
    )
    expect(listOut.stdout).toContain('cli-wt')
    expect(listOut.stdout).toContain('branch=wrangler/cli-wt')
    expect(listOut.stdout).toContain('status=dirty')

    // 3. agent-wrangler worktree diff cli-wt
    const diffOut = await execFileAsync(
      process.execPath,
      [distCliJs, 'worktree', 'diff', 'cli-wt', '--workdir', repo, '--config', cfgPath],
      { windowsHide: true },
    )
    expect(diffOut.stdout).toContain('?? cli-file.ts')

    // 4. agent-wrangler worktree cleanup cli-wt --force
    const cleanupOut = await execFileAsync(
      process.execPath,
      [distCliJs, 'worktree', 'cleanup', 'cli-wt', '--workdir', repo, '--force', '--config', cfgPath],
      { windowsHide: true },
    )
    expect(cleanupOut.stdout).toContain('removedWorktree=true')
    expect(cleanupOut.stdout).toContain('deletedBranch=true')

    const listAfter = await execFileAsync(
      process.execPath,
      [distCliJs, 'worktree', 'list', '--workdir', repo, '--config', cfgPath],
      { windowsHide: true },
    )
    expect(listAfter.stdout).toContain('No managed worktrees found.')
  }, 30_000)

  it('Review regressions: serializes different roles on same worktreeName, blocks active cleanup, handles unmerged baseRef cleanup, rolls back invalid subdir, and scopes monorepo clearSlot', async () => {
    const repo = await initTestGitRepo(path.join(tmpRoot, 'review-regressions-repo'), {
      ignoreStateDir: true,
      initialFiles: {
        'README.md': '# main\n',
        'packages/api/index.ts': 'export const api = 1\n',
      },
    })

    // 1. P1-4: Unmerged baseRef + keepWorktree=false cleanly removes worktree AND branch when 0 changes
    await gitOk(['checkout', '-q', '-b', 'unmerged-feature'], repo)
    await writeFile(path.join(repo, 'feature.txt'), 'unmerged commit\n', 'utf8')
    await gitOk(['add', '.'], repo)
    await gitOk(['commit', '-q', '-m', 'Feature commit'], repo)
    await gitOk(['checkout', '-q', '-'], repo)

    const cleanCfg = await buildConfig([tmpRoot])
    const baseRefRes = await executeWrangle(cleanCfg, {
      role: 'execution',
      workdir: repo,
      prompt: 'Inspect unmerged branch without editing',
      isolation: 'worktree',
      worktreeName: 'unmerged-base-wt',
      baseRef: 'unmerged-feature',
      keepWorktree: false,
    })
    expect(baseRefRes.verification?.changedFilesCount).toBe(0)
    expect(await listWorktrees(repo, [tmpRoot])).toEqual([])
    const branchCheck = await runGit(
      ['show-ref', '--verify', '--quiet', 'refs/heads/wrangler/unmerged-base-wt'],
      repo,
    )
    expect(branchCheck.code).not.toBe(0)

    // 2. P2-2: Uncommitted monorepo subdir fails without leaving orphan worktree/branch/metadata
    const uncommittedSub = path.join(repo, 'packages', 'uncommitted-sub')
    await mkdir(uncommittedSub, { recursive: true })
    await expect(
      executeWrangle(cleanCfg, {
        role: 'execution',
        workdir: uncommittedSub,
        prompt: 'Should fail cleanly',
        isolation: 'worktree',
        worktreeName: 'orphan-subdir-wt',
      }),
    ).rejects.toThrow(/does not exist/i)
    expect(await exists(path.join(repo, STATE_DIR_NAME, WORKTREES_DIR_NAME, 'orphan-subdir-wt'))).toBe(
      false,
    )
    const orphanBranch = await runGit(
      ['show-ref', '--verify', '--quiet', 'refs/heads/wrangler/orphan-subdir-wt'],
      repo,
    )
    expect(orphanBranch.code).not.toBe(0)
    const metaAfterFail = await readWorktreeMetadataStore(repo)
    expect(metaAfterFail.worktrees['orphan-subdir-wt']).toBeUndefined()

    // 3. P1-3: Monorepo subdir clearSlot targets sub:packages/api#execution without touching root execution
    const apiDir = path.join(repo, 'packages', 'api')
    const now = new Date().toISOString()
    await commitSlot(
      repo,
      'execution',
      { tool: 'exec-mock', access: 'write', sessionId: 'root-sess', createdAt: now, lastUsedAt: now },
      [tmpRoot],
    )
    await commitSlot(
      apiDir,
      buildSessionKey('execution', { relativeSubdir: 'packages/api' }),
      { tool: 'exec-mock', access: 'write', sessionId: 'api-sess', createdAt: now, lastUsedAt: now },
      [tmpRoot],
    )
    const clearedSub = await clearSlot(apiDir, 'execution', undefined, [tmpRoot])
    expect(clearedSub.cleared).toBe(true)
    expect(clearedSub.resolvedSlotKey).toBe('sub:packages/api#execution')
    const slotsAfterClear = await listSlots(repo, [tmpRoot])
    expect(slotsAfterClear.slots['execution']?.sessionId).toBe('root-sess')
    expect(slotsAfterClear.slots['sub:packages/api#execution']).toBeUndefined()

    // 4. P1-2: Different roles targeting the same explicit worktreeName serialize cleanly AND cleanup refuses while active
    const traceFile = path.join(tmpRoot, 'shared-wt-trace.jsonl')
    const slowRaw: RawWranglerConfig = {
      tools: [
        {
          name: 'slow-mock',
          description: 'Slow mock for lock tests',
          command: process.execPath,
          promptVia: 'stdin',
          createTemplate: [
            mockCliPath,
            '--mode',
            'file',
            '--stdin',
            '--sleep-ms',
            '450',
            '--trace-file',
            traceFile,
            '{{accessArgs}}',
            '--output-file',
            '{{outputFile}}',
          ],
          resumeTemplate: [
            mockCliPath,
            '--mode',
            'file',
            '--stdin',
            '--sleep-ms',
            '450',
            '--trace-file',
            traceFile,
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
          name: 'role_a',
          tool: 'slow-mock',
          sessionSlot: 'slot_a',
          access: 'write',
          description: 'Use for A. Avoid B. Precondition: none. Output: A.',
        },
        {
          name: 'role_b',
          tool: 'slow-mock',
          sessionSlot: 'slot_b',
          access: 'readonly',
          description: 'Use for B. Avoid A. Precondition: none. Output: B.',
        },
      ],
      defaults: {
        resume: true,
        timeoutMs: 15_000,
        maxOutputChars: 10_000,
        maxConcurrentPerWorkdir: 4,
      },
      security: { allowedRoots: [tmpRoot] },
    }
    const { config: slowCfg } = await validateConfig(slowRaw)

    let workerSpawned!: () => void
    const workerStarted = new Promise<void>((resolve) => {
      workerSpawned = resolve
    })

    const p1 = executeWrangle(
      slowCfg,
      {
        role: 'role_a',
        workdir: repo,
        prompt: 'First on shared worktree',
        isolation: 'worktree',
        worktreeName: 'shared-explicit-wt',
      },
      undefined,
      { onSpawn: () => workerSpawned() },
    )
    const p2 = executeWrangle(slowCfg, {
      role: 'role_b',
      workdir: repo,
      prompt: 'Second on shared worktree',
      isolation: 'worktree',
      worktreeName: 'shared-explicit-wt',
    })

    try {
      // Wait until the first worker has actually spawned inside the worktree, then verify cleanup refuses
      await workerStarted
      await expect(
        cleanupWorktree(repo, [tmpRoot], 'shared-explicit-wt', { force: true }),
      ).rejects.toThrow(WorktreeBusyError)

      const [r1, r2] = await Promise.all([p1, p2])
      expect(r1.verification?.worktreeName).toBe('shared-explicit-wt')
      expect(r2.verification?.worktreeName).toBe('shared-explicit-wt')
    } finally {
      await Promise.allSettled([p1, p2])
    }

    const traceEvents = (await readFile(traceFile, 'utf8'))
      .trim()
      .split(/\r?\n/)
      .map((l) => JSON.parse(l) as { event: string })
    expect(traceEvents.map((e) => e.event)).toEqual(['start', 'end', 'start', 'end'])

    // Once finished, cleanup succeeds cleanly
    const cleaned = await cleanupWorktree(repo, [tmpRoot], 'shared-explicit-wt', { force: true })
    expect(cleaned.removedWorktree).toBe(true)
    expect(cleaned.deletedBranch).toBe(true)
  }, 30_000)

  it('SPEC-006 Scenario HRD-B (REQ-HRD-02): preserves Unicode/CJK filenames with spaces verbatim in diffStat, statusLines, patch, and readonlyViolations', async () => {
    const unicodeRepo = await initTestGitRepo(path.join(tmpRoot, 'unicode-paths-repo'), {
      ignoreStateDir: true,
    })

    // 1. Tracked + modified Chinese file and untracked nested Chinese file with spaces
    const trackedCn = '测试报告.md'
    const nestedCn = '文档/测试 报告.md'
    await writeFile(path.join(unicodeRepo, trackedCn), 'line 1\n', 'utf8')
    await gitOk(['add', trackedCn], unicodeRepo)
    await gitOk(['commit', '-q', '-m', 'add unicode file'], unicodeRepo)

    const cfg = await buildConfig([tmpRoot], {
      writeFile: nestedCn,
      readonlyForceWrite: nestedCn,
    })

    // Readonly role forces write of nested Unicode file with spaces -> readonlyViolations shows literal UTF-8
    const roRes = await executeWrangle(cfg, {
      role: 'review',
      workdir: unicodeRepo,
      prompt: 'Readonly unicode test',
    })
    expect(roRes.output).toContain('[warning] Readonly role')
    expect(roRes.output).toContain(nestedCn)
    expect(roRes.output).not.toMatch(/\\[0-7]{3}/)
    // Clean up forced file from main working tree before worktree test
    await rm(path.join(unicodeRepo, '文档'), { recursive: true, force: true })

    // Isolated worktree run creates nested Unicode file + modifies tracked Chinese file
    const wtRes = await executeWrangle(cfg, {
      role: 'execution',
      workdir: unicodeRepo,
      prompt: 'Worktree unicode test',
      isolation: 'worktree',
      worktreeName: 'unicode-wt',
    })
    await writeFile(path.join(wtRes.verification!.worktreePath!, trackedCn), 'line 1\nline 2\n', 'utf8')

    const diff = await diffWorktree(unicodeRepo, [tmpRoot], 'unicode-wt')
    expect(diff.statusLines.some((l) => l.includes(trackedCn))).toBe(true)
    expect(diff.statusLines.some((l) => l.includes(nestedCn))).toBe(true)
    expect(diff.diffStat).toContain(trackedCn)
    expect(diff.patch).toContain(trackedCn)
    expect(diff.statusLines.join('\n')).not.toMatch(/\\[0-7]{3}/)
    expect(diff.diffStat).not.toMatch(/\\[0-7]{3}/)
    expect(diff.patch).not.toMatch(/\\[0-7]{3}/)
  }, 20_000)
})

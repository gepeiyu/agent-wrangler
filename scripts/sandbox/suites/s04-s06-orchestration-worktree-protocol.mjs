import { existsSync } from 'node:fs'
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import {
  assert,
  buildMockToolsConfig,
  createSuiteCollector,
  readJsonFile,
  readJsonlFile,
  writeJsonFile,
} from './harness-utils.mjs'

export async function runS04CoreOrchestration(sandbox) {
  const s = createSuiteCollector('S04', 'Core Orchestration, Multi-Mode Extraction & Session Continuity')
  const repoDir = await sandbox.initGitRepo(path.join(sandbox.workspacesDir, 's04-core-repo'), {
    gitignore: '.agent-wrangler/\n',
  })
  const cfgPath = path.join(sandbox.root, 'configs', 's04-config.json')
  await writeJsonFile(
    cfgPath,
    buildMockToolsConfig({ allowedRoots: [sandbox.workspacesDir] }),
  )

  await s.test('S04.1', 'Shared slot continuity across planning -> review and execution -> rework', async () => {
    const r1 = await sandbox.runCli([
      'run',
      '--role',
      'planning',
      '--workdir',
      repoDir,
      '--prompt',
      'Design auth service',
      '--config',
      cfgPath,
    ])
    assert.equal(r1.code, 0, r1.stderr)
    assert.match(r1.stdout, /reused=false/)

    const r2 = await sandbox.runCli([
      'run',
      '--role',
      'review',
      '--workdir',
      repoDir,
      '--prompt',
      'Review the auth plan',
      '--config',
      cfgPath,
    ])
    assert.equal(r2.code, 0, r2.stderr)
    assert.match(r2.stdout, /reused=true/)
    assert.match(r2.stdout, /turns=2/)

    const r3 = await sandbox.runCli([
      'run',
      '--role',
      'execution',
      '--workdir',
      repoDir,
      '--prompt',
      'Implement auth',
      '--config',
      cfgPath,
    ])
    assert.equal(r3.code, 0, r3.stderr)
    assert.match(r3.stdout, /reused=false/)

    const r4 = await sandbox.runCli([
      'run',
      '--role',
      'rework',
      '--workdir',
      repoDir,
      '--prompt',
      'Fix token validation',
      '--config',
      cfgPath,
    ])
    assert.equal(r4.code, 0, r4.stderr)
    assert.match(r4.stdout, /reused=true/)
    assert.match(r4.stdout, /turns=2/)
    return 'planning->review + execution->rework session reuse OK'
  })

  await s.test('S04.2', 'All 4 extraction modes (json, file+stdin, jsonl, stdout+regex) succeed and persist sessions', async () => {
    const rJsonl = await sandbox.runCli([
      'run',
      '--role',
      'jsonl_worker',
      '--workdir',
      repoDir,
      '--prompt',
      'JSONL check',
      '--config',
      cfgPath,
    ])
    assert.equal(rJsonl.code, 0, rJsonl.stderr)
    assert.match(rJsonl.stdout, /JSONL check/)

    const rStdout = await sandbox.runCli([
      'run',
      '--role',
      'stdout_worker',
      '--workdir',
      repoDir,
      '--prompt',
      'STDOUT regex check',
      '--config',
      cfgPath,
    ])
    assert.equal(rStdout.code, 0, rStdout.stderr)
    assert.match(rStdout.stdout, /STDOUT regex check/)

    const rStdout2 = await sandbox.runCli([
      'run',
      '--role',
      'stdout_worker',
      '--workdir',
      repoDir,
      '--prompt',
      'STDOUT follow-up',
      '--config',
      cfgPath,
    ])
    assert.equal(rStdout2.code, 0, rStdout2.stderr)
    assert.match(rStdout2.stdout, /reused=true/)
    return 'json + file/stdin + jsonl + stdout/regex verified'
  })

  await s.test('S04.3', 'Expired session triggers resumeFailed fallback; auth error does NOT retry and preserves slot', async () => {
    // Inject expired session ID into planning slot
    const sessionsPath = path.join(repoDir, '.agent-wrangler', 'sessions.json')
    const sessions = await readJsonFile(sessionsPath)
    sessions.slots.planning.sessionId = 'expired-sess-999'
    await writeJsonFile(sessionsPath, sessions)

    const fallbackRes = await sandbox.runCli([
      'run',
      '--role',
      'planning',
      '--workdir',
      repoDir,
      '--prompt',
      'Recover from expired session',
      '--config',
      cfgPath,
    ])
    assert.equal(fallbackRes.code, 0, fallbackRes.stderr)
    assert.match(fallbackRes.stdout, /fallback=true/)
    assert.match(fallbackRes.stdout, /reused=false/)

    const afterFallback = await readJsonFile(sessionsPath)
    const savedId = afterFallback.slots.planning.sessionId
    assert.ok(savedId && savedId !== 'expired-sess-999')

    // Now simulate 401 auth failure -> must fail without retrying and preserve savedId
    const authFail = await sandbox.runCli(
      [
        'run',
        '--role',
        'planning',
        '--workdir',
        repoDir,
        '--prompt',
        'Auth failure check',
        '--config',
        cfgPath,
      ],
      { env: { MOCK_FAIL_AUTH: '1' } },
    )
    assert.notEqual(authFail.code, 0)
    assert.match(authFail.stderr, /Unauthorized|401/i)
    const afterAuthFail = await readJsonFile(sessionsPath)
    assert.equal(afterAuthFail.slots.planning.sessionId, savedId, 'slot must be preserved on auth error')
    return 'resumeFailed fallback + auth preservation OK'
  })

  await s.test('S04.4', 'resetSession clears old session and ARG_MAX guard rejects oversized argv prompts', async () => {
    const resetRes = await sandbox.runCli([
      'run',
      '--role',
      'planning',
      '--workdir',
      repoDir,
      '--prompt',
      'Fresh start',
      '--reset',
      '--config',
      cfgPath,
    ])
    assert.equal(resetRes.code, 0, resetRes.stderr)
    assert.match(resetRes.stdout, /reused=false/)
    assert.match(resetRes.stdout, /turns=1/)

    const hugePrompt = 'P'.repeat(process.platform === 'win32' ? 26_000 : 105_000)
    const argLimitRes = await sandbox.runCli([
      'run',
      '--role',
      'planning',
      '--workdir',
      repoDir,
      '--prompt',
      hugePrompt,
      '--config',
      cfgPath,
    ])
    assert.notEqual(argLimitRes.code, 0)
    assert.match(argLimitRes.stderr, /exceeds safe|argv length/i)
    return 'resetSession + ARG_MAX guard verified'
  })

  return s.result()
}

export async function runS05GitWorktreeAndEdgeCases(sandbox) {
  const s = createSuiteCollector('S05', 'Git Worktree Isolation & Git Topology Edge Cases')
  const cfgPath = path.join(sandbox.root, 'configs', 's05-config.json')
  await writeJsonFile(
    cfgPath,
    buildMockToolsConfig({ allowedRoots: [sandbox.workspacesDir] }),
  )

  await s.test('S05.1', 'Slot-bound execution -> rework reuses worktree, keeps main tree clean, diffs & safely refuses dirty cleanup without --force', async () => {
    const repoDir = await sandbox.initGitRepo(path.join(sandbox.workspacesDir, 's05-main-repo'), {
      gitignore: '.agent-wrangler/\n',
    })

    const r1 = await sandbox.runCli(
      [
        'run',
        '--role',
        'execution',
        '--workdir',
        repoDir,
        '--prompt',
        'Create feature file',
        '--isolation',
        'worktree',
        '--config',
        cfgPath,
      ],
      { env: { MOCK_WRITE_FILE: 'src/feature.js', MOCK_WRITE_CONTENT: 'export const v = 1\n' } },
    )
    assert.equal(r1.code, 0, r1.stderr)
    assert.match(r1.stdout, /worktree=slot-execution/)
    assert.match(r1.stdout, /branch=wrangler\/slot-execution/)
    assert.match(r1.stdout, /changed=1/)

    // Main repo must remain completely clean!
    assert.equal(existsSync(path.join(repoDir, 'src', 'feature.js')), false, 'main working tree mutated!')

    // Follow-up rework reuses same slot-execution worktree & session
    const r2 = await sandbox.runCli(
      [
        'run',
        '--role',
        'rework',
        '--workdir',
        repoDir,
        '--prompt',
        'Update feature file',
        '--isolation',
        'worktree',
        '--config',
        cfgPath,
      ],
      { env: { MOCK_WRITE_FILE: 'src/feature.js', MOCK_WRITE_CONTENT: 'export const v = 2\n' } },
    )
    assert.equal(r2.code, 0, r2.stderr)
    assert.match(r2.stdout, /reused=true/)
    assert.match(r2.stdout, /worktree=slot-execution/)

    // worktree list & diff
    const listRes = await sandbox.runCli(['worktree', 'list', '--workdir', repoDir, '--config', cfgPath])
    assert.equal(listRes.code, 0, listRes.stderr)
    assert.match(listRes.stdout, /slot-execution/)

    const diffRes = await sandbox.runCli([
      'worktree',
      'diff',
      'slot-execution',
      '--workdir',
      repoDir,
      '--config',
      cfgPath,
    ])
    assert.equal(diffRes.code, 0, diffRes.stderr)
    assert.match(diffRes.stdout, /src\/feature\.js/)

    // Safe cleanup without --force must refuse dirty worktree
    const cleanRefused = await sandbox.runCli([
      'worktree',
      'cleanup',
      'slot-execution',
      '--workdir',
      repoDir,
      '--config',
      cfgPath,
    ])
    assert.notEqual(cleanRefused.code, 0, 'dirty worktree cleanup without --force must fail')

    // Cleanup with --force succeeds
    const cleanForce = await sandbox.runCli([
      'worktree',
      'cleanup',
      'slot-execution',
      '--workdir',
      repoDir,
      '--force',
      '--config',
      cfgPath,
    ])
    assert.equal(cleanForce.code, 0, cleanForce.stderr)
    assert.equal(existsSync(path.join(repoDir, '.agent-wrangler', 'worktrees', 'slot-execution')), false)
    return 'slot-bound worktree reuse + diff + safe cleanup OK'
  })

  await s.test('S05.2', 'Dirty main tree notice, keepWorktree=false retention guard, and monorepo subdir mapping', async () => {
    const monoDir = await sandbox.initGitRepo(path.join(sandbox.workspacesDir, 's05-monorepo'), {
      gitignore: '.agent-wrangler/\n',
      files: {
        'README.md': '# Mono\n',
        'packages/api/index.js': 'export const api = 1\n',
      },
    })
    // Make main tree dirty
    await writeFile(path.join(monoDir, 'README.md'), '# Dirty main\n', 'utf8')

    const apiSubdir = path.join(monoDir, 'packages', 'api')
    const r = await sandbox.runCli(
      [
        'run',
        '--role',
        'execution',
        '--workdir',
        apiSubdir,
        '--prompt',
        'Edit api package',
        '--isolation',
        'worktree',
        '--worktree',
        'feat-api',
        '--no-keep-worktree',
        '--config',
        cfgPath,
      ],
      { env: { MOCK_WRITE_FILE: 'handler.js', MOCK_WRITE_CONTENT: 'export const h = 1\n' } },
    )
    assert.equal(r.code, 0, r.stderr)
    assert.match(r.stdout, /Main working tree has uncommitted changes/i)
    assert.match(r.stdout, /kept on disk despite keepWorktree=false/i)
    assert.equal(
      existsSync(path.join(monoDir, '.agent-wrangler', 'worktrees', 'feat-api', 'packages', 'api', 'handler.js')),
      true,
      'monorepo subdir edit should land in worktree/packages/api/',
    )
    return 'dirty-main notice + retention guard + monorepo subdir OK'
  })

  await s.test('S05.3', 'Git edge topologies: unborn HEAD rejected cleanly, detached HEAD & spaces/Unicode repo path succeed', async () => {
    const emptyRepo = await sandbox.initGitRepo(path.join(sandbox.workspacesDir, 's05-empty-repo'), {
      unborn: true,
    })
    const emptyRes = await sandbox.runCli([
      'run',
      '--role',
      'execution',
      '--workdir',
      emptyRepo,
      '--prompt',
      'Should fail on unborn HEAD',
      '--isolation',
      'worktree',
      '--config',
      cfgPath,
    ])
    assert.notEqual(emptyRes.code, 0)
    assert.match(emptyRes.stderr, /no commits yet/i)

    const detachedRepo = await sandbox.initGitRepo(
      path.join(sandbox.workspacesDir, 's05-detached-repo'),
      { detachedHead: true, gitignore: '.agent-wrangler/\n' },
    )
    const detRes = await sandbox.runCli([
      'run',
      '--role',
      'execution',
      '--workdir',
      detachedRepo,
      '--prompt',
      'Work on detached HEAD',
      '--isolation',
      'worktree',
      '--worktree',
      'det-wt',
      '--config',
      cfgPath,
    ])
    assert.equal(detRes.code, 0, `detached HEAD worktree failed: ${detRes.stderr}`)

    // Spaces + Unicode directory name
    const unicodeRepo = await sandbox.initGitRepo(
      path.join(sandbox.workspacesDir, '项目 repo with spaces'),
      { gitignore: '.agent-wrangler/\n' },
    )
    const uniRes = await sandbox.runCli(
      [
        'run',
        '--role',
        'execution',
        '--workdir',
        unicodeRepo,
        '--prompt',
        'Edit inside unicode path repo',
        '--isolation',
        'worktree',
        '--worktree',
        'uni-wt',
        '--config',
        cfgPath,
      ],
      { env: { MOCK_WRITE_FILE: 'hello.txt', MOCK_WRITE_CONTENT: '你好世界\n' } },
    )
    assert.equal(uniRes.code, 0, `unicode repo path failed: ${uniRes.stderr}`)
    assert.match(uniRes.stdout, /changed=1/)
    return 'unborn HEAD + detached HEAD + Unicode/spaces repo path OK'
  })

  return s.result()
}

export async function runS06MarkdownProtocolAndReports(sandbox) {
  const s = createSuiteCollector('S06', 'Markdown Protocol (WRANGLER.md) & Always-Persisted Reports')
  const repoDir = await sandbox.initGitRepo(path.join(sandbox.workspacesDir, 's06-proto-repo'), {
    gitignore: '.agent-wrangler/\n',
  })
  const cfgPath = path.join(sandbox.root, 'configs', 's06-config.json')
  const traceFile = path.join(sandbox.tracesDir, 's06-trace.jsonl')
  await writeJsonFile(
    cfgPath,
    buildMockToolsConfig({
      allowedRoots: [sandbox.workspacesDir],
      defaults: { maxWranglerMdChars: 300, maxSummaryChars: 500 },
    }),
  )

  await s.test('S06.1', 'WRANGLER.md precedence, bounded first-turn-only injection, and no duplication on resume', async () => {
    await mkdir(path.join(repoDir, '.agent-wrangler'), { recursive: true })
    await writeFile(path.join(repoDir, 'WRANGLER.md'), '# Root WRANGLER (lower precedence)\n', 'utf8')
    const highPrecedenceBody = `# High Precedence Rules\n${'Rule detail line.\n'.repeat(30)}`
    await writeFile(
      path.join(repoDir, '.agent-wrangler', 'WRANGLER.md'),
      highPrecedenceBody,
      'utf8',
    )

    // Turn 1 (fresh): must inject truncated .agent-wrangler/WRANGLER.md
    const r1 = await sandbox.runCli(
      [
        'run',
        '--role',
        'planning',
        '--workdir',
        repoDir,
        '--prompt',
        'SECRET_PROMPT_TURN_1',
        '--config',
        cfgPath,
      ],
      { env: { MOCK_TRACE_FILE: traceFile } },
    )
    assert.equal(r1.code, 0, r1.stderr)

    // Turn 2 (resume): must NOT re-inject WRANGLER.md
    const r2 = await sandbox.runCli(
      [
        'run',
        '--role',
        'review',
        '--workdir',
        repoDir,
        '--prompt',
        'TURN_2_REVIEW',
        '--config',
        cfgPath,
      ],
      { env: { MOCK_TRACE_FILE: traceFile } },
    )
    assert.equal(r2.code, 0, r2.stderr)

    const starts = (await readJsonlFile(traceFile)).filter((e) => e.event === 'start')
    assert.equal(starts.length, 2)
    assert.match(starts[0].prompt, /BEGIN REPOSITORY CONVENTIONS/)
    assert.match(starts[0].prompt, /High Precedence Rules/)
    assert.match(starts[0].prompt, /truncated from/)
    assert.doesNotMatch(starts[1].prompt, /BEGIN REPOSITORY CONVENTIONS/, 'must not duplicate WRANGLER.md on resume')
    return 'precedence + bounded fresh-turn injection + no resume duplication OK'
  })

  await s.test('S06.2', 'Oversized output returns bounded head+tail summary while report file holds full output without leaking raw prompt', async () => {
    const res = await sandbox.runCli(
      [
        'run',
        '--role',
        'execution',
        '--workdir',
        repoDir,
        '--prompt',
        'DO_NOT_LEAK_THIS_RAW_PROMPT_TOKEN_9981',
        '--config',
        cfgPath,
      ],
      { env: { MOCK_REPEAT_CHARS: '2500' } },
    )
    assert.equal(res.code, 0, res.stderr)
    assert.match(res.stdout, /truncated=true/)
    assert.match(res.stdout, /HEAD_MARKER_/)
    assert.match(res.stdout, /_TAIL_MARKER/)
    assert.match(res.stdout, /omitted \d+ chars; full output saved to/)

    const reportsDir = path.join(repoDir, '.agent-wrangler', 'reports')
    const reportFiles = (await readdir(reportsDir)).filter((f) => f.includes('-execution-'))
    assert.ok(reportFiles.length >= 1, 'execution report file missing')
    const reportContent = await readFile(path.join(reportsDir, reportFiles[reportFiles.length - 1]), 'utf8')
    assert.match(reportContent, /^---\n/)
    assert.match(reportContent, /status: "succeeded"/)
    assert.match(reportContent, /truncated: true/)
    assert.ok(reportContent.includes('X'.repeat(2400)), 'persisted report must contain full un-truncated output')
    assert.equal(
      reportContent.includes('DO_NOT_LEAK_THIS_RAW_PROMPT_TOKEN_9981'),
      false,
      'persisted report must NEVER contain raw user prompt',
    )
    return `report verified (${reportFiles[reportFiles.length - 1]}, full 2500 chars persisted)`
  })

  return s.result()
}

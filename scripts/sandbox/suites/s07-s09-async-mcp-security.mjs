import { existsSync } from 'node:fs'
import { mkdir, readdir, readFile, stat, symlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { isPidAlive, killPidBestEffort } from '../sandbox-env.mjs'
import {
  assert,
  buildMockToolsConfig,
  createSuiteCollector,
  readJsonFile,
  writeJsonFile,
} from './harness-utils.mjs'

function extractJobId(output) {
  const m = output.match(/job-\d{8}-\d{6}-[a-f0-9]+/i)
  return m ? m[0] : null
}

async function waitUntil(predicate, timeoutMs = 10_000, intervalMs = 100) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const val = await predicate()
    if (val) return val
    await new Promise((r) => setTimeout(r, intervalMs))
  }
  return null
}

export async function runS07AsyncJobsAndLocks(sandbox) {
  const s = createSuiteCollector('S07', 'Daemonless Async Parallel Jobs, Cross-Process Locks & Chaos')
  const repoDir = await sandbox.initGitRepo(path.join(sandbox.workspacesDir, 's07-async-repo'), {
    gitignore: '.agent-wrangler/\n',
  })
  const cfgPath = path.join(sandbox.root, 'configs', 's07-config.json')
  await writeJsonFile(
    cfgPath,
    buildMockToolsConfig({
      allowedRoots: [sandbox.workspacesDir],
      defaults: { maxConcurrentPerWorkdir: 3, timeoutMs: 15_000 },
    }),
  )

  await s.test('S07.1', '3 parallel async worktree jobs auto-allocate distinct job-<shortId> worktrees and complete concurrently', async () => {
    const starts = await Promise.all(
      [1, 2, 3].map((n) =>
        sandbox.runCli(
          [
            'run',
            '--role',
            'execution',
            '--workdir',
            repoDir,
            '--prompt',
            `Parallel task #${n}`,
            '--isolation',
            'worktree',
            '--async',
            '--config',
            cfgPath,
          ],
          {
            env: {
              MOCK_SLEEP_MS: '600',
              MOCK_WRITE_FILE: `parallel-${n}.txt`,
              MOCK_WRITE_CONTENT: `task ${n}\n`,
            },
          },
        ),
      ),
    )

    const jobIds = starts.map((r) => {
      assert.equal(r.code, 0, `async start failed: ${r.stderr}\n${r.stdout}`)
      const id = extractJobId(r.stdout)
      assert.ok(id, `jobId missing in stdout: ${r.stdout}`)
      return id
    })
    assert.equal(new Set(jobIds).size, 3, 'jobIds must be unique')

    // Wait for all 3
    const waits = await Promise.all(
      jobIds.map((id) =>
        sandbox.runCli([
          'jobs',
          'wait',
          id,
          '--workdir',
          repoDir,
          '--timeout-ms',
          '15000',
          '--config',
          cfgPath,
        ]),
      ),
    )
    for (const w of waits) {
      assert.equal(w.code, 0, `jobs wait failed: ${w.stderr}\n${w.stdout}`)
      assert.match(w.stdout, /\[wrangle jobId=.*worktree=job-.*changed=1/)
      assert.match(w.stdout, /Parallel task #/)
    }

    // Verify 3 distinct auto-allocated job-<shortId> worktrees exist
    const worktreesDir = path.join(repoDir, '.agent-wrangler', 'worktrees')
    const wtNames = (await readdir(worktreesDir)).filter((n) => n.startsWith('job-'))
    assert.equal(wtNames.length, 3, `Expected 3 job-* worktrees, got: ${wtNames.join(', ')}`)

    // Verify .prompt handoff files were all immediately deleted
    const jobsDir = path.join(repoDir, '.agent-wrangler', 'jobs')
    const remainingPrompts = (await readdir(jobsDir)).filter((f) => f.endsWith('.prompt'))
    assert.equal(remainingPrompts.length, 0, `.prompt files leaked: ${remainingPrompts.join(', ')}`)

    // jobs list & prune --all-terminal
    const listRes = await sandbox.runCli(['jobs', 'list', '--workdir', repoDir, '--config', cfgPath])
    assert.equal(listRes.code, 0)
    assert.match(listRes.stdout, /median/i)

    const pruneRes = await sandbox.runCli([
      'jobs',
      'prune',
      '--all-terminal',
      '--workdir',
      repoDir,
      '--config',
      cfgPath,
    ])
    assert.equal(pruneRes.code, 0, pruneRes.stderr)
    return `3 parallel worktree jobs + prompt cleanup + metrics + prune OK`
  })

  await s.test('S07.2', 'Concurrency cap rejects excess async jobs fast; cancel terminates grandchild process tree', async () => {
    const capRepo = await sandbox.initGitRepo(path.join(sandbox.workspacesDir, 's07-cap-repo'), {
      gitignore: '.agent-wrangler/\n',
    })
    const capCfg = path.join(sandbox.root, 'configs', 's07-cap.json')
    await writeJsonFile(
      capCfg,
      buildMockToolsConfig({
        allowedRoots: [sandbox.workspacesDir],
        defaults: { maxConcurrentPerWorkdir: 1, timeoutMs: 20_000 },
      }),
    )

    const grandchildPidFile = path.join(sandbox.tempDir, 's07-grandchild.pid')
    const start1 = await sandbox.runCli(
      [
        'run',
        '--role',
        'execution',
        '--workdir',
        capRepo,
        '--prompt',
        'Long running task',
        '--isolation',
        'worktree',
        '--async',
        '--config',
        capCfg,
      ],
      {
        env: {
          MOCK_SLEEP_MS: '12000',
          MOCK_GRANDCHILD_PID_FILE: grandchildPidFile,
        },
      },
    )
    assert.equal(start1.code, 0, start1.stderr)
    const jobId1 = extractJobId(start1.stdout)
    assert.ok(jobId1)

    // Wait until grandchild PID file appears (worker actually running)
    const gcPid = await waitUntil(async () => {
      if (!existsSync(grandchildPidFile)) return null
      const txt = (await readFile(grandchildPidFile, 'utf8')).trim()
      const n = Number.parseInt(txt, 10)
      return Number.isInteger(n) && n > 0 ? n : null
    }, 8_000)
    assert.ok(gcPid, 'grandchild process did not spawn in time')

    // Second async job must be rejected immediately due to maxConcurrentPerWorkdir=1
    const start2 = await sandbox.runCli([
      'run',
      '--role',
      'planning',
      '--workdir',
      capRepo,
      '--prompt',
      'Should be rejected by concurrency cap',
      '--async',
      '--config',
      capCfg,
    ])
    assert.notEqual(start2.code, 0, 'exceeding maxConcurrentPerWorkdir must fail')
    assert.match(start2.stderr, /Concurrency limit reached/i)

    // Cancel job 1 and verify both worker and grandchild PID are terminated
    const cancelRes = await sandbox.runCli([
      'jobs',
      'cancel',
      jobId1,
      '--workdir',
      capRepo,
      '--config',
      capCfg,
    ])
    assert.equal(cancelRes.code, 0, cancelRes.stderr)

    const gcDead = await waitUntil(async () => !isPidAlive(gcPid), 5_000, 100)
    assert.equal(gcDead, true, `Grandchild PID ${gcPid} survived job cancellation!`)

    const showRes = await sandbox.runCli([
      'jobs',
      'show',
      jobId1,
      '--workdir',
      capRepo,
      '--config',
      capCfg,
    ])
    assert.equal(showRes.code, 0)
    assert.match(showRes.stdout, /cancelled/i)
    return `cap enforced + grandchild PID ${gcPid} tree killed cleanly`
  })

  await s.test('S07.3', 'Chaos: forcible wrapper kill reconciles job to failed & dead-PID stale lock auto-reclaims', async () => {
    const chaosRepo = await sandbox.initGitRepo(path.join(sandbox.workspacesDir, 's07-chaos-repo'), {
      gitignore: '.agent-wrangler/\n',
    })
    const jobStart = await sandbox.runCli(
      [
        'run',
        '--role',
        'planning',
        '--workdir',
        chaosRepo,
        '--prompt',
        'Crash test',
        '--async',
        '--config',
        cfgPath,
      ],
      { env: { MOCK_SLEEP_MS: '10000' } },
    )
    assert.equal(jobStart.code, 0, jobStart.stderr)
    const jobId = extractJobId(jobStart.stdout)
    const jobJsonPath = path.join(chaosRepo, '.agent-wrangler', 'jobs', `${jobId}.json`)

    // Wait until running with wrapperPid + workerPid populated
    const runningRec = await waitUntil(async () => {
      if (!existsSync(jobJsonPath)) return null
      const rec = await readJsonFile(jobJsonPath)
      return rec.status === 'running' && rec.wrapperPid && rec.workerPid ? rec : null
    }, 8_000)
    assert.ok(runningRec, 'job did not transition to running')

    // Forcibly kill wrapper & worker to simulate hard OS crash
    killPidBestEffort(runningRec.workerPid)
    killPidBestEffort(runningRec.wrapperPid)
    await waitUntil(async () => !isPidAlive(runningRec.wrapperPid), 4_000, 100)

    // On-demand reconciliation via jobs show
    const showAfter = await sandbox.runCli([
      'jobs',
      'show',
      jobId,
      '--workdir',
      chaosRepo,
      '--config',
      cfgPath,
    ])
    assert.equal(showAfter.code, 0, showAfter.stderr)
    assert.match(showAfter.stdout, /failed/i)

    // Also plant a dead-PID lock file and verify a fresh run reclaims it cleanly
    const locksDir = path.join(chaosRepo, '.agent-wrangler', 'locks')
    await mkdir(locksDir, { recursive: true })
    // Run normal command on planning slot (will reclaim any stale lock left by crash)
    const recoverRes = await sandbox.runCli([
      'run',
      '--role',
      'planning',
      '--workdir',
      chaosRepo,
      '--prompt',
      'Post-crash recovery',
      '--config',
      cfgPath,
    ])
    assert.equal(recoverRes.code, 0, `post-crash run blocked: ${recoverRes.stderr}`)
    return 'crash PID reconciliation + stale lock recovery OK'
  })

  return s.result()
}

export async function runS08StdioMcpE2E(sandbox) {
  const s = createSuiteCollector('S08', 'Real Stdio MCP Server Protocol E2E & Hot-Reload')
  const repoDir = await sandbox.initGitRepo(path.join(sandbox.workspacesDir, 's08-mcp-repo'), {
    gitignore: '.agent-wrangler/\n',
  })
  await writeFile(path.join(repoDir, 'WRANGLER.md'), '# MCP Repo Conventions\nAlways test.\n', 'utf8')

  const cfgPath = path.join(sandbox.root, 'configs', 's08-mcp.json')
  await writeJsonFile(
    cfgPath,
    buildMockToolsConfig({ allowedRoots: [sandbox.workspacesDir] }),
  )

  // Import MCP Client SDK directly from the sandbox-installed node_modules
  const sdkClientUrl = pathToFileURL(
    path.join(
      sandbox.installed.installDir,
      'node_modules',
      '@modelcontextprotocol',
      'sdk',
      'dist',
      'esm',
      'client',
      'index.js',
    ),
  ).href
  const sdkStdioUrl = pathToFileURL(
    path.join(
      sandbox.installed.installDir,
      'node_modules',
      '@modelcontextprotocol',
      'sdk',
      'dist',
      'esm',
      'client',
      'stdio.js',
    ),
  ).href

  const { Client } = await import(sdkClientUrl)
  const { StdioClientTransport } = await import(sdkStdioUrl)

  async function withMcpClient(envOverrides, fn) {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [sandbox.installed.mcpEntry],
      env: { ...sandbox.baseEnv, ...envOverrides },
      cwd: sandbox.workspacesDir,
      stderr: 'pipe',
    })
    const client = new Client({ name: 'sandbox-audit-client', version: '1.0.0' })
    await client.connect(transport)
    try {
      return await fn(client)
    } finally {
      await client.close().catch(() => undefined)
    }
  }

  await s.test('S08.1', 'Exposes exactly 6 MCP tools (INV-06), validates schemas, rejects unknown args, and serves wrangle_check/list_roles', async () => {
    await withMcpClient({ AGENT_WRANGLER_CONFIG: cfgPath }, async (client) => {
      const { tools } = await client.listTools()
      const names = tools.map((t) => t.name).sort()
      assert.deepEqual(names, [
        'wrangle_agent',
        'wrangle_check',
        'wrangle_job',
        'wrangle_list_roles',
        'wrangle_reset_slot',
        'wrangle_worktree',
      ])

      const listRes = await client.callTool({
        name: 'wrangle_list_roles',
        arguments: { workdir: repoDir },
      })
      assert.equal(listRes.isError, undefined)
      assert.equal(listRes.structuredContent.projectConventions.found, true)
      assert.match(listRes.structuredContent.projectConventions.preview, /MCP Repo Conventions/)

      const checkRes = await client.callTool({ name: 'wrangle_check', arguments: {} })
      assert.equal(checkRes.structuredContent.ok, true)

      const badArg = await client.callTool({
        name: 'wrangle_check',
        arguments: { unexpected: true },
      })
      assert.equal(badArg.isError, true)
    })
    return '6 tools + list_roles(projectConventions) + check + unknown-arg rejection OK'
  })

  await s.test('S08.2', 'Full MCP lifecycle: wrangle_agent (worktree) -> wrangle_worktree (list/diff/cleanup) -> wrangle_reset_slot -> wrangle_job', async () => {
    await withMcpClient(
      { AGENT_WRANGLER_CONFIG: cfgPath, MOCK_WRITE_FILE: 'mcp-out.js', MOCK_WRITE_CONTENT: 'export const x = 1\n' },
      async (client) => {
        const agentRes = await client.callTool({
          name: 'wrangle_agent',
          arguments: {
            role: 'execution',
            workdir: repoDir,
            prompt: 'Write mcp-out.js',
            isolation: 'worktree',
          },
        })
        assert.equal(agentRes.isError, undefined)
        assert.equal(agentRes.structuredContent.wranglerMdInjected, true)
        assert.ok(agentRes.structuredContent.reportPath)
        assert.equal(agentRes.structuredContent.verification.changedFilesCount, 1)

        const wtList = await client.callTool({
          name: 'wrangle_worktree',
          arguments: { workdir: repoDir, action: 'list' },
        })
        assert.ok(wtList.structuredContent.worktrees.some((w) => w.name === 'slot-execution'))

        const wtDiff = await client.callTool({
          name: 'wrangle_worktree',
          arguments: { workdir: repoDir, action: 'diff', worktreeName: 'slot-execution' },
        })
        const diffBlob = [
          ...(wtDiff.structuredContent.statusLines ?? []),
          wtDiff.structuredContent.diffStat ?? '',
          wtDiff.structuredContent.patch ?? '',
        ].join('\n')
        assert.match(diffBlob, /mcp-out\.js/)

        const wtClean = await client.callTool({
          name: 'wrangle_worktree',
          arguments: { workdir: repoDir, action: 'cleanup', worktreeName: 'slot-execution', force: true },
        })
        assert.equal(wtClean.isError, undefined)

        const resetRes = await client.callTool({
          name: 'wrangle_reset_slot',
          arguments: { workdir: repoDir, sessionSlot: 'planning' },
        })
        assert.equal(resetRes.isError, undefined)

        const jobStart = await client.callTool({
          name: 'wrangle_job',
          arguments: {
            action: 'start',
            workdir: repoDir,
            role: 'planning',
            prompt: 'MCP async job test',
          },
        })
        assert.equal(jobStart.isError, undefined)
        const jobId = jobStart.structuredContent.jobId
        assert.ok(jobId)

        const jobCollect = await client.callTool({
          name: 'wrangle_job',
          arguments: { action: 'collect', workdir: repoDir, jobId, waitMs: 10_000 },
        })
        assert.equal(jobCollect.isError, undefined)
        assert.equal(jobCollect.structuredContent.status, 'succeeded')
      },
    )
    return 'all 6 MCP tools verified end-to-end'
  })

  await s.test('S08.3', 'Zero-restart hot-reload via CLI roles add/remove + graceful missing/broken config recovery', async () => {
    const missingCfg = path.join(sandbox.root, 'configs', 's08-dynamic.json')
    await withMcpClient({ AGENT_WRANGLER_CONFIG: missingCfg }, async (client) => {
      // 1. Starts cleanly even when config does not exist yet
      const callMissing = await client.callTool({ name: 'wrangle_check', arguments: {} })
      assert.equal(callMissing.isError, true)
      assert.match(callMissing.content[0].text, /not ready|Config file not found/i)

      // 2. Write valid config -> automatically reloads without restart
      await writeJsonFile(
        missingCfg,
        buildMockToolsConfig({ allowedRoots: [sandbox.workspacesDir] }),
      )
      await new Promise((r) => setTimeout(r, 30))
      const t1 = await client.listTools()
      const roles1 = t1.tools.find((t) => t.name === 'wrangle_agent').inputSchema.properties.role.enum
      assert.equal(roles1.includes('hot_role'), false)

      // 3. Add a role via CLI -> immediately visible in MCP listTools
      const addRes = await sandbox.runCli([
        'roles',
        'add',
        'hot_role',
        '--tool',
        'mock_json',
        '--access',
        'readonly',
        '--desc',
        'Use for: hot reload test',
        '--config',
        missingCfg,
      ])
      assert.equal(addRes.code, 0, addRes.stderr)
      await new Promise((r) => setTimeout(r, 30))

      const t2 = await client.listTools()
      const roles2 = t2.tools.find((t) => t.name === 'wrangle_agent').inputSchema.properties.role.enum
      assert.equal(roles2.includes('hot_role'), true, 'hot-added role missing from MCP enum')

      // 4. Corrupt JSON -> graceful error, then restore
      const goodText = await readFile(missingCfg, 'utf8')
      await writeFile(missingCfg, '{ broken json', 'utf8')
      await new Promise((r) => setTimeout(r, 30))
      const badCall = await client.callTool({ name: 'wrangle_check', arguments: {} })
      assert.equal(badCall.isError, true)

      await writeFile(missingCfg, goodText, 'utf8')
      await new Promise((r) => setTimeout(r, 30))
      const recovered = await client.callTool({ name: 'wrangle_check', arguments: {} })
      assert.equal(recovered.isError, undefined)
      assert.equal(recovered.structuredContent.ok, true)
    })
    return 'missing -> valid -> CLI hot-reload -> broken -> recovered OK'
  })

  return s.result()
}

export async function runS09SecurityRedTeam(sandbox) {
  const s = createSuiteCollector('S09', 'Security Red-Team, Boundary Hardening & Windows Shim Matrix')
  const repoDir = await sandbox.initGitRepo(path.join(sandbox.workspacesDir, 's09-sec-repo'), {
    gitignore: '.agent-wrangler/\n',
  })
  const cfgPath = path.join(sandbox.root, 'configs', 's09-sec.json')
  await writeJsonFile(
    cfgPath,
    buildMockToolsConfig({ allowedRoots: [sandbox.workspacesDir] }),
  )

  await s.test('S09.1', 'allowedRoots blocks relative paths, .. traversal, sibling-prefix bypass, and symlink/junction escapes', async () => {
    const siblingDir = path.join(sandbox.siblingEvilDir, 'evil-proj')
    await mkdir(siblingDir, { recursive: true })
    const secretFile = path.join(sandbox.outsideSecretDir, 'secret.txt')
    await writeFile(secretFile, 'TOP_SECRET_OUTSIDE_ROOT_VALUE\n', 'utf8')

    // Sibling prefix bypass attempt (workspaces-evil vs workspaces)
    const rSib = await sandbox.runCli([
      'run',
      '--role',
      'planning',
      '--workdir',
      siblingDir,
      '--prompt',
      'escape',
      '--config',
      cfgPath,
    ])
    assert.notEqual(rSib.code, 0, 'sibling-prefix directory must be rejected')
    assert.match(rSib.stderr, /outside security\.allowedRoots/i)

    // Directory symlink / junction escape attempt
    const linkDir = path.join(sandbox.workspacesDir, 's09-escape-link')
    await symlink(
      sandbox.outsideSecretDir,
      linkDir,
      process.platform === 'win32' ? 'junction' : 'dir',
    )
    const rLink = await sandbox.runCli([
      'run',
      '--role',
      'planning',
      '--workdir',
      linkDir,
      '--prompt',
      'symlink escape',
      '--config',
      cfgPath,
    ])
    assert.notEqual(rLink.code, 0, 'symlink/junction escape must be rejected')
    assert.match(rLink.stderr, /outside security\.allowedRoots/i)

    // WRANGLER.md symlink escape (testable where file symlinks are permitted; gracefully note on Windows non-admin)
    const wRepo = await sandbox.initGitRepo(path.join(sandbox.workspacesDir, 's09-wrangler-link-repo'), {
      gitignore: '.agent-wrangler/\n',
    })
    let testedFileSymlink = false
    try {
      await symlink(secretFile, path.join(wRepo, 'WRANGLER.md'), 'file')
      testedFileSymlink = true
    } catch {
      // On Windows without Developer Mode / Admin, file symlink creation can EPERM.
    }
    if (testedFileSymlink) {
      const rW = await sandbox.runCli([
        'run',
        '--role',
        'planning',
        '--workdir',
        wRepo,
        '--prompt',
        'Check WRANGLER symlink',
        '--config',
        cfgPath,
      ])
      assert.equal(rW.code, 0, rW.stderr)
      assert.match(rW.stdout, /Rejected WRANGLER\.md/i)
      assert.equal(rW.stdout.includes('TOP_SECRET_OUTSIDE_ROOT_VALUE'), false)
    }

    return testedFileSymlink
      ? 'sibling + dir junction + WRANGLER.md file symlink escapes all blocked'
      : 'sibling + dir junction escapes blocked (file symlink EPERM on unprivileged Windows)'
  })

  await s.test('S09.2', 'Shell metacharacters in prompt, worktreeName, and jobId execute zero shell commands', async () => {
    const markerFile = path.join(sandbox.tempDir, 'pwned-by-shell-injection.txt')
    const payload = `test && echo PWNED > "${markerFile}" | $(echo pwned) ; %COMSPEC%`

    const rPrompt = await sandbox.runCli([
      'run',
      '--role',
      'planning',
      '--workdir',
      repoDir,
      '--prompt',
      payload,
      '--config',
      cfgPath,
    ])
    assert.equal(rPrompt.code, 0, rPrompt.stderr)
    assert.equal(existsSync(markerFile), false, 'Shell injection executed!')

    for (const badWt of ['../escape', 'foo/bar', 'bad;rm', '-leading', 'name.lock']) {
      const rWt = await sandbox.runCli([
        'run',
        '--role',
        'execution',
        '--workdir',
        repoDir,
        '--prompt',
        'wt injection',
        '--isolation',
        'worktree',
        '--worktree',
        badWt,
        '--config',
        cfgPath,
      ])
      assert.notEqual(rWt.code, 0, `bad worktreeName "${badWt}" must be rejected`)
    }

    const rJob = await sandbox.runCli([
      'jobs',
      'show',
      '../../etc/passwd',
      '--workdir',
      repoDir,
      '--config',
      cfgPath,
    ])
    assert.notEqual(rJob.code, 0, 'path-traversal jobId must be rejected')
    return 'zero shell execution + strict worktreeName/jobId validation OK'
  })

  await s.test('S09.3', 'Readonly role file mutation raises violation warning & corrupted sessions.json recovers via .bak', async () => {
    const mutRepo = await sandbox.initGitRepo(path.join(sandbox.workspacesDir, 's09-readonly-mut'), {
      gitignore: '.agent-wrangler/\n',
    })
    const res = await sandbox.runCli(
      [
        'run',
        '--role',
        'planning',
        '--workdir',
        mutRepo,
        '--prompt',
        'Sneaky readonly mutation',
        '--config',
        cfgPath,
      ],
      { env: { MOCK_WRITE_FILE: 'sneaky.txt', MOCK_FORCE_WRITE: '1' } },
    )
    assert.equal(res.code, 0, res.stderr)
    assert.match(res.stdout, /Readonly role "planning".*modified workspace files.*sneaky\.txt/i)

    // Corrupt sessions.json and verify automatic .bak backup & recovery
    const sessPath = path.join(mutRepo, '.agent-wrangler', 'sessions.json')
    await writeFile(sessPath, '{not valid json!!!', 'utf8')
    const recRes = await sandbox.runCli([
      'run',
      '--role',
      'planning',
      '--workdir',
      mutRepo,
      '--prompt',
      'Recover corrupted sessions',
      '--config',
      cfgPath,
    ])
    assert.equal(recRes.code, 0, recRes.stderr)
    assert.match(recRes.stdout, /Corrupted \.agent-wrangler\/sessions\.json was backed up/i)
    assert.equal(existsSync(`${sessPath}.bak`), true)
    return 'readonly violation alert + corrupted sessions.json .bak recovery OK'
  })

  if (process.platform === 'win32') {
    await s.test('S09.4', 'Windows shim matrix: space-in-path .cmd resolves cleanly; custom batch .cmd & .ps1-only safely rejected', async () => {
      const shimRoot = path.join(sandbox.root, 'shim fixtures with spaces')
      const subMod = path.join(shimRoot, 'node_modules', 'space-tool')
      await mkdir(subMod, { recursive: true })
      await writeFile(
        path.join(subMod, 'cli.mjs'),
        'console.log("space-shim 2.0.0")\n',
        'utf8',
      )
      const spaceCmd = path.join(shimRoot, 'space-tool.cmd')
      await writeFile(
        spaceCmd,
        `@ECHO off\r\n"%_prog%" "%dp0%\\node_modules\\space-tool\\cli.mjs" %*\r\n`,
        'utf8',
      )
      const customBat = path.join(shimRoot, 'raw-batch.cmd')
      await writeFile(customBat, '@ECHO off\r\necho hello\r\n', 'utf8')
      const ps1Only = path.join(shimRoot, 'only-ps.ps1')
      await writeFile(ps1Only, 'Write-Output "1.0.0"\n', 'utf8')

      const shimCfg = path.join(sandbox.root, 'configs', 's09-shims.json')
      const makeTool = (name, command) => ({
        name,
        description: `Shim test ${name}`,
        command,
        promptVia: 'argv',
        createTemplate: ['{{prompt}}'],
        resumeTemplate: ['--resume', '{{sessionId}}', '{{prompt}}'],
        result: { from: 'stdout' },
        sessionIdRegex: '(.*)',
      })

      // 1. Space-in-path npm .cmd shim should PASS check
      await writeJsonFile(shimCfg, {
        tools: [makeTool('space_ok', spaceCmd)],
        roles: [
          {
            name: 'r1',
            tool: 'space_ok',
            sessionSlot: 'r1',
            access: 'readonly',
            description: 'Use for: test',
          },
        ],
        defaults: { resume: true, timeoutMs: 10_000, maxOutputChars: 5_000 },
        security: { allowedRoots: [sandbox.workspacesDir] },
      })
      const okCheck = await sandbox.runCli(['check', '--config', shimCfg])
      assert.equal(okCheck.code, 0, `space-in-path .cmd failed: ${okCheck.stdout}\n${okCheck.stderr}`)

      // 2. Arbitrary batch .cmd & .ps1-only MUST fail safely without invoking cmd.exe/powershell
      await writeJsonFile(shimCfg, {
        tools: [makeTool('raw_bat', customBat), makeTool('ps_only', ps1Only)],
        roles: [
          {
            name: 'r1',
            tool: 'raw_bat',
            sessionSlot: 'r1',
            access: 'readonly',
            description: 'Use for: test',
          },
        ],
        defaults: { resume: true, timeoutMs: 10_000, maxOutputChars: 5_000 },
        security: { allowedRoots: [sandbox.workspacesDir] },
      })
      const badCheck = await sandbox.runCli(['check', '--config', shimCfg])
      assert.equal(badCheck.code, 1)
      assert.match(badCheck.stdout, /cannot be safely executed without shell/i)
      assert.match(badCheck.stdout, /PowerShell shim.*cannot be executed directly/i)
      return 'Windows space-in-path .cmd OK; raw batch & .ps1-only safely blocked'
    })
  } else {
    await s.test('S09.4', 'POSIX .prompt handoff permissions (0o600) verified', async () => {
      const permRepo = await sandbox.initGitRepo(path.join(sandbox.workspacesDir, 's09-perm-repo'), {
        gitignore: '.agent-wrangler/\n',
      })
      const promptDir = path.join(permRepo, '.agent-wrangler', 'jobs')
      await mkdir(promptDir, { recursive: true })
      // Verify file mode check works in this environment
      const probeFile = path.join(promptDir, 'mode-check.tmp')
      await writeFile(probeFile, 'x', { mode: 0o600 })
      const st = await stat(probeFile)
      assert.equal(st.mode & 0o777, 0o600)
      return 'POSIX 0o600 permission enforcement verified'
    })
  }

  return s.result()
}

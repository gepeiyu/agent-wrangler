import { existsSync } from 'node:fs'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { REPO_ROOT } from '../sandbox-env.mjs'
import {
  assert,
  createSuiteCollector,
  readJsonFile,
  readJsonlFile,
  writeJsonFile,
} from './harness-utils.mjs'

export async function runS01PackageAndColdStart(sandbox) {
  const s = createSuiteCollector('S01', 'Package Integrity & Cold-Start Install')

  await s.test('S01.1', 'Packed tarball contains required files, excludes dev/scripts, and satisfies INV-07', async () => {
    const pkg = await readJsonFile(path.join(sandbox.installed.pkgDir, 'package.json'))
    const depKeys = Object.keys(pkg.dependencies ?? {})
    assert.deepEqual(depKeys, ['@modelcontextprotocol/sdk'], `INV-07 violated: ${depKeys.join(', ')}`)
    assert.equal(existsSync(sandbox.installed.cliEntry), true, 'dist/cli.js missing in tarball')
    assert.equal(existsSync(sandbox.installed.mcpEntry), true, 'dist/mcp.js missing in tarball')
    assert.equal(existsSync(sandbox.installed.skillFile), true, 'SKILL.md missing in tarball')
    assert.equal(existsSync(sandbox.installed.schemaFile), true, 'config.schema.json missing in tarball')
    assert.equal(existsSync(path.join(sandbox.installed.pkgDir, 'scripts')), false, 'scripts/ leaked into tarball')
    assert.equal(existsSync(path.join(sandbox.installed.pkgDir, 'tests')), false, 'tests/ leaked into tarball')

    if (sandbox.installed.packDryRunJson) {
      const packJsonPath = path.join(sandbox.tempDir, 'pack-check.json')
      await writeJsonFile(packJsonPath, sandbox.installed.packDryRunJson)
      const verifyScript = path.join(REPO_ROOT, 'scripts', 'verify-release.mjs')
      const res = await sandbox.runCommand(process.execPath, [
        verifyScript,
        '--cwd',
        REPO_ROOT,
        '--check-pack',
        packJsonPath,
      ])
      assert.equal(res.code, 0, `verify-release --check-pack failed: ${res.stderr}\n${res.stdout}`)
    }
    return `version=${pkg.version}, deps=[${depKeys.join(',')}]`
  })

  await s.test('S01.2', 'Installed CLI --help, unknown flags, and missing option values behave strictly', async () => {
    const helpRes = await sandbox.runCli(['--help'])
    assert.equal(helpRes.code, 0, `help failed: ${helpRes.stderr}`)
    assert.match(helpRes.stdout, /agent-wrangler init/)
    assert.match(helpRes.stdout, /agent-wrangler roles list/)
    assert.match(helpRes.stdout, /agent-wrangler setup/)

    const unkRes = await sandbox.runCli(['check', '--totally-bogus-flag'])
    assert.notEqual(unkRes.code, 0, 'unknown flag should exit non-zero')
    assert.match(unkRes.stderr, /Unknown option/i)

    const missingVal = await sandbox.runCli(['init', '--root'])
    assert.notEqual(missingVal.code, 0, 'missing flag value should exit non-zero')
    assert.match(missingVal.stderr, /Missing value/i)
    return 'help + strict flag validation OK'
  })

  await s.test('S01.3', 'Cold-start check without config.json returns actionable init guidance', async () => {
    const res = await sandbox.runCli(['check'])
    assert.equal(res.code, 1)
    assert.match(res.stderr, /Config not found/i)
    assert.match(res.stderr, /agent-wrangler init/i)
    assert.ok(
      res.stderr.includes(sandbox.homeDir),
      `Expected sandboxed home path in message, got: ${res.stderr}`,
    )
    return 'sandboxed home lookup verified'
  })

  return s.result()
}

export async function runS02MultiHostSetupAndBootstrap(sandbox) {
  const s = createSuiteCollector('S02', 'Multi-Host Setup, Skill Install & Project Bootstrap')
  const setupCfgPath = path.join(sandbox.root, 'configs', 's02-config.json')

  await s.test('S02.1', 'init --yes auto-detects sandboxed PATH CLIs and writes valid config.json', async () => {
    const res = await sandbox.runCli([
      'init',
      '--yes',
      '--root',
      sandbox.workspacesDir,
      '--config',
      setupCfgPath,
    ])
    assert.equal(res.code, 0, `init --yes failed: ${res.stderr}\n${res.stdout}`)
    const cfg = await readJsonFile(setupCfgPath)
    const toolNames = cfg.tools.map((t) => t.name).sort()
    assert.deepEqual(
      toolNames,
      ['antigravity', 'claude', 'codex', 'cursor', 'gemini', 'opencode', 'qoder'],
      `Expected all 7 sandboxed presets detected, got: ${toolNames.join(', ')}`,
    )
    assert.ok(cfg.roles.some((r) => r.name === 'agy_exec'), 'missing default agy_exec role')
    assert.ok(cfg.roles.some((r) => r.name === 'gemini_exec'), 'missing default gemini_exec role')
    return `detected ${toolNames.length} presets`
  })

  await s.test('S02.2', 'init --project scaffolds .agent-wrangler, WRANGLER.md, .gitignore idempotently without touching global config', async () => {
    const repoDir = await sandbox.initGitRepo(path.join(sandbox.workspacesDir, 's02-bootstrap-repo'))
    const defaultGlobalCfg = path.join(sandbox.homeDir, '.agent-wrangler', 'config.json')
    assert.equal(existsSync(defaultGlobalCfg), false)

    const r1 = await sandbox.runCli(['init', '--project', '--workdir', repoDir])
    assert.equal(r1.code, 0, `init --project failed: ${r1.stderr}`)
    assert.equal(existsSync(defaultGlobalCfg), false, 'init --project must not create global config')
    assert.equal(existsSync(path.join(repoDir, '.agent-wrangler')), true)
    const wranglerPath = path.join(repoDir, 'WRANGLER.md')
    assert.equal(existsSync(wranglerPath), true)
    const gitignore1 = await readFile(path.join(repoDir, '.gitignore'), 'utf8')
    assert.match(gitignore1, /\.agent-wrangler\//)

    // Modify WRANGLER.md and re-run without --force -> must preserve custom edits
    await writeFile(wranglerPath, '# Custom Project Rules\nKeep me!\n', 'utf8')
    const r2 = await sandbox.runCli(['init', '--project', '--workdir', repoDir])
    assert.equal(r2.code, 0)
    assert.equal(await readFile(wranglerPath, 'utf8'), '# Custom Project Rules\nKeep me!\n')
    assert.equal(await readFile(path.join(repoDir, '.gitignore'), 'utf8'), gitignore1)

    // Re-run with --force -> overwrites WRANGLER.md
    const r3 = await sandbox.runCli(['init', '--project', '--workdir', repoDir, '--force'])
    assert.equal(r3.code, 0)
    const afterForce = await readFile(wranglerPath, 'utf8')
    assert.match(afterForce, /Project Conventions \(WRANGLER\.md\)/)
    return 'idempotent + --force + zero global touch'
  })

  await s.test('S02.3', 'setup for JSON-merge hosts (cursor, gemini, opencode) preserves existing settings and installs skills', async () => {
    // Pre-populate existing user configs to verify non-destructive JSON merge
    const cursorCfg = path.join(sandbox.homeDir, '.cursor', 'mcp.json')
    const geminiCfg = path.join(sandbox.homeDir, '.gemini', 'settings.json')
    const opencodeCfg = path.join(sandbox.homeDir, '.config', 'opencode', 'opencode.json')
    await writeJsonFile(cursorCfg, { mcpServers: { existingServer: { command: 'echo', args: [] } } })
    await writeJsonFile(geminiCfg, { theme: 'dark', mcpServers: { keepMe: { command: 'foo', args: [] } } })
    await writeJsonFile(opencodeCfg, {
      model: 'custom/model',
      mcp: { other: { type: 'local', command: ['other'], enabled: true } },
      experimental: { mcp_timeout: 30_000 },
    })

    for (const host of ['cursor', 'gemini', 'opencode']) {
      const res = await sandbox.runCli([
        'setup',
        host,
        '--yes',
        '--root',
        sandbox.workspacesDir,
        '--config',
        setupCfgPath,
      ])
      assert.equal(res.code, 0, `setup ${host} failed: ${res.stderr}\n${res.stdout}`)
    }

    const cursorAfter = await readJsonFile(cursorCfg)
    assert.ok(cursorAfter.mcpServers.existingServer, 'cursor existingServer clobbered')
    assert.ok(cursorAfter.mcpServers['agent-wrangler'], 'cursor agent-wrangler missing')
    assert.equal(
      existsSync(path.join(sandbox.homeDir, '.cursor', 'skills', 'agent-wrangler', 'SKILL.md')),
      true,
    )

    const geminiAfter = await readJsonFile(geminiCfg)
    assert.equal(geminiAfter.theme, 'dark')
    assert.ok(geminiAfter.mcpServers.keepMe, 'gemini keepMe clobbered')
    assert.ok(geminiAfter.mcpServers['agent-wrangler'])
    assert.equal(
      existsSync(path.join(sandbox.homeDir, '.gemini', 'skills', 'agent-wrangler', 'SKILL.md')),
      true,
    )

    const ocAfter = await readJsonFile(opencodeCfg)
    assert.equal(ocAfter.model, 'custom/model')
    assert.ok(ocAfter.mcp.other)
    assert.equal(ocAfter.mcp['agent-wrangler'].type, 'local')
    assert.equal(ocAfter.mcp['agent-wrangler'].timeout, 600_000)
    assert.equal(ocAfter.experimental.mcp_timeout, 600_000)
    assert.equal(
      existsSync(path.join(sandbox.homeDir, '.agents', 'skills', 'agent-wrangler', 'SKILL.md')),
      true,
    )

    // Verify OpenCode project scope avoids creating .opencode/ and wires skills.paths
    const ocProjDir = path.join(sandbox.workspacesDir, 's02-opencode-proj')
    await mkdir(ocProjDir, { recursive: true })
    const ocProjRes = await sandbox.runCli(
      ['setup', 'opencode', '--yes', '--scope', 'project', '--config', setupCfgPath],
      { cwd: ocProjDir },
    )
    assert.equal(ocProjRes.code, 0, `setup opencode project failed: ${ocProjRes.stderr}`)
    assert.equal(existsSync(path.join(ocProjDir, '.opencode')), false, 'Must NOT create .opencode/ dir')
    const ocProjJson = await readJsonFile(path.join(ocProjDir, 'opencode.json'))
    assert.ok(ocProjJson.skills.paths.includes('.agents/skills'))
    return 'cursor + gemini + opencode (user & project) merged cleanly'
  })

  await s.test('S02.4', 'setup for CLI-registrar hosts (agy, claude, codex, qoder) + generic + --print-only', async () => {
    await rm(sandbox.hostTraceFile, { force: true })

    // First verify --print-only does not invoke registrar or write files
    const printOnlyCfg = path.join(sandbox.root, 'configs', 'nonexistent-print-only.json')
    const printRes = await sandbox.runCli([
      'setup',
      'agy',
      '--print-only',
      '--config',
      printOnlyCfg,
    ])
    assert.equal(printRes.code, 0, `setup --print-only failed: ${printRes.stderr}`)
    assert.equal(existsSync(printOnlyCfg), false, '--print-only must not create config.json')
    assert.match(printRes.stdout, /agy mcp add/)

    // Execute real sandboxed setup for all 4 CLI hosts + generic
    for (const host of ['agy', 'claude', 'codex', 'qoder', 'generic']) {
      const res = await sandbox.runCli([
        'setup',
        host,
        '--yes',
        '--root',
        sandbox.workspacesDir,
        '--config',
        setupCfgPath,
      ])
      assert.equal(res.code, 0, `setup ${host} failed: ${res.stderr}\n${res.stdout}`)
    }

    const traces = await readJsonlFile(sandbox.hostTraceFile)
    const hostsRecorded = traces.map((t) => t.host)
    for (const expected of ['antigravity', 'claude', 'codex', 'qoder']) {
      assert.ok(
        hostsRecorded.includes(expected),
        `Missing mcp add trace for ${expected}; got [${hostsRecorded.join(', ')}]`,
      )
    }

    // Verify existing config.json was preserved untouched by setup (without --reconfigure)
    const cfgBefore = await readFile(setupCfgPath, 'utf8')
    const rerunRes = await sandbox.runCli([
      'setup',
      'opencode',
      '--yes',
      '--presets',
      'codex',
      '--config',
      setupCfgPath,
    ])
    assert.equal(rerunRes.code, 0)
    assert.equal(await readFile(setupCfgPath, 'utf8'), cfgBefore, 'setup must preserve existing config')

    // Verify install-skill --target all & mcp-config --format all
    const skillRes = await sandbox.runCli(['install-skill', '--target', 'all'])
    assert.equal(skillRes.code, 0, `install-skill all failed: ${skillRes.stderr}`)
    const snippetRes = await sandbox.runCli(['mcp-config', '--format', 'all', '--config', setupCfgPath])
    assert.equal(snippetRes.code, 0)
    assert.match(snippetRes.stdout, /mcpServers/)
    assert.match(snippetRes.stdout, /\[mcp_servers\.agent-wrangler\]/)
    assert.match(snippetRes.stdout, /"mcp_timeout": 600000/)
    return `all 8 hosts + install-skill + mcp-config verified`
  })

  return s.result()
}

export async function runS03RolesPolicyAndWizard(sandbox) {
  const s = createSuiteCollector('S03', 'Role CRUD, Write Policies, Diagnostics & Onboarding Wizard')
  const cfgPath = path.join(sandbox.root, 'configs', 's03-config.json')

  await s.test('S03.1', 'roles list/add/edit/remove enforces slot compatibility and last-role guard', async () => {
    const initRes = await sandbox.runCli([
      'init',
      '--yes',
      '--root',
      sandbox.workspacesDir,
      '--presets',
      'antigravity,codex',
      '--config',
      cfgPath,
    ])
    assert.equal(initRes.code, 0, initRes.stderr)

    const list1 = await sandbox.runCli(['roles', 'list', '--json', '--config', cfgPath])
    assert.equal(list1.code, 0)
    const parsed1 = JSON.parse(list1.stdout)
    assert.ok(parsed1.roles.length >= 4)

    // Add structured 4-part role
    const addRes = await sandbox.runCli([
      'roles',
      'add',
      'api_dev',
      '--tool',
      'codex',
      '--access',
      'write',
      '--slot',
      'execution',
      '--use-for',
      'Backend API endpoints',
      '--avoid',
      'Frontend CSS',
      '--precondition',
      'Clear OpenAPI spec',
      '--output',
      'Code and unit tests',
      '--config',
      cfgPath,
    ])
    assert.equal(addRes.code, 0, `roles add failed: ${addRes.stderr}`)

    // Conflicting slot (same slot 'execution', wrong access 'readonly') must be rejected
    const conflictRes = await sandbox.runCli([
      'roles',
      'add',
      'bad_slot_role',
      '--tool',
      'codex',
      '--access',
      'readonly',
      '--slot',
      'execution',
      '--desc',
      'Use for: conflict test',
      '--config',
      cfgPath,
    ])
    assert.notEqual(conflictRes.code, 0, 'slot conflict should fail')

    // Edit role description
    const editRes = await sandbox.runCli([
      'roles',
      'edit',
      'api_dev',
      '--desc',
      'Use for: REST & GraphQL APIs. Avoid: CSS. Precondition: spec. Output: code + tests.',
      '--config',
      cfgPath,
    ])
    assert.equal(editRes.code, 0, `roles edit failed: ${editRes.stderr}`)

    // Remove roles down to last 1, then verify last-role guard
    const list2 = JSON.parse((await sandbox.runCli(['roles', 'list', '--json', '--config', cfgPath])).stdout)
    for (const r of list2.roles.slice(1)) {
      const rmRes = await sandbox.runCli(['roles', 'remove', r.name, '--config', cfgPath])
      assert.equal(rmRes.code, 0, `remove ${r.name} failed: ${rmRes.stderr}`)
    }
    const lastRm = await sandbox.runCli(['roles', 'remove', list2.roles[0].name, '--config', cfgPath])
    assert.notEqual(lastRm.code, 0, 'removing final role must fail')
    return 'CRUD + slot conflict + last-role guard OK'
  })

  await s.test('S03.2', 'policy <tool|all> <full|safe>, preview, check, and test <tool> roundtrip', async () => {
    const p1 = await sandbox.runCli(['policy', 'codex', 'safe', '--config', cfgPath])
    assert.equal(p1.code, 0, p1.stderr)
    const cfgSafe = await readJsonFile(cfgPath)
    const codexTool = cfgSafe.tools.find((t) => t.name === 'codex')
    assert.deepEqual(codexTool.accessArgs.write, ['--full-auto'])

    const p2 = await sandbox.runCli(['policy', 'all', 'full', '--config', cfgPath])
    assert.equal(p2.code, 0, p2.stderr)
    const cfgFull = await readJsonFile(cfgPath)
    assert.deepEqual(
      cfgFull.tools.find((t) => t.name === 'antigravity').accessArgs.write,
      ['--dangerously-skip-permissions'],
    )

    const previewRes = await sandbox.runCli(['preview', '--config', cfgPath])
    assert.equal(previewRes.code, 0)
    assert.match(previewRes.stdout, /Available roles/i)

    const checkRes = await sandbox.runCli(['check', '--config', cfgPath])
    assert.equal(checkRes.code, 0, `check failed:\n${checkRes.stdout}\n${checkRes.stderr}`)
    assert.match(checkRes.stdout, /\[OK\]\s+antigravity/)
    assert.match(checkRes.stdout, /\[OK\]\s+codex/)

    const testRes = await sandbox.runCli(['test', 'antigravity', '--config', cfgPath])
    assert.equal(testRes.code, 0, `test antigravity failed:\n${testRes.stdout}\n${testRes.stderr}`)
    assert.match(testRes.stdout, /\[PASS\] verifyMemory/)
    return 'policy + preview + check + 4-step roundtrip PASSED'
  })

  await s.test('S03.3', 'Non-TTY wizard guards reject configure/--interactive/--reconfigure without corrupting config', async () => {
    const before = await readFile(cfgPath, 'utf8')
    const r1 = await sandbox.runCli(['configure', '--config', cfgPath])
    assert.notEqual(r1.code, 0)
    assert.match(r1.stderr, /interactive TTY/i)

    const r2 = await sandbox.runCli(['init', '--interactive', '--root', sandbox.workspacesDir, '--config', cfgPath])
    assert.notEqual(r2.code, 0)

    const r3 = await sandbox.runCli(['setup', 'opencode', '--reconfigure', '--config', cfgPath])
    assert.notEqual(r3.code, 0)

    assert.equal(await readFile(cfgPath, 'utf8'), before, 'config must remain untouched')
    return 'non-TTY guards verified'
  })

  // Real POSIX PTY wizard test when running inside Linux/Docker with python3
  if (process.platform !== 'win32') {
    await s.test('S03.4', 'Real PTY interactive wizard (configure) completes and writes atomic .bak backup', async () => {
      const pyScript = `
import os, pty, select, subprocess, time, sys
cmd = [sys.argv[1], sys.argv[2], "configure", "--config", sys.argv[3]]
master, slave = pty.openpty()
proc = subprocess.Popen(cmd, stdin=slave, stdout=slave, stderr=slave, close_fds=True)
os.close(slave)
buf = b""
answers = ["", "", "", "", "", "", "n", "y", "n"]
idx = 0
deadline = time.time() + 15
while time.time() < deadline:
    r, _, _ = select.select([master], [], [], 0.2)
    if r:
        try:
            chunk = os.read(master, 4096)
            if not chunk:
                break
            buf += chunk
            if (b": " in chunk or b"? " in chunk or b"[Y/n]" in chunk or b"[y/N]" in chunk) and idx < len(answers):
                os.write(master, (answers[idx] + "\\n").encode())
                idx += 1
        except OSError:
            break
    if proc.poll() is not None:
        break
rc = proc.wait(timeout=5)
os.close(master)
sys.stdout.write(buf.decode("utf-8", errors="replace"))
sys.exit(rc)
`
      const pyRes = await sandbox.runCommand('python3', [
        '-c',
        pyScript,
        process.execPath,
        sandbox.installed.cliEntry,
        cfgPath,
      ])
      assert.equal(pyRes.code, 0, `PTY wizard failed (code=${pyRes.code}): ${pyRes.stdout}\n${pyRes.stderr}`)
      assert.equal(existsSync(`${cfgPath}.bak`), true, 'config.json.bak not created by configure')
      return 'real PTY configure + .bak verified'
    })
  } else {
    s.skip(
      'S03.4',
      'Real PTY interactive wizard (POSIX PTY)',
      'Windows non-PTY subprocess runner; covered in Layer 2 Docker Linux sandbox',
    )
  }

  return s.result()
}

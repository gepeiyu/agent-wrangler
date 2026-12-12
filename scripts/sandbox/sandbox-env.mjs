#!/usr/bin/env node
/**
 * Isolated Sandbox Environment & Host Integrity Guard for agent-wrangler.
 *
 * Guarantees:
 * - All state, fake home dirs, git configs, mock CLIs, packed tarball install, and
 *   test workspaces live exclusively under an ephemeral OS temp directory.
 * - Captures a SHA-256 pre-run snapshot of real host config paths & repo git status,
 *   and verifies 100% zero mutation after cleanup.
 * - Audits tracked PIDs to prove zero orphan processes remain on exit.
 */
import { execFile, spawn, spawnSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { chmod, cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const __dirname = path.dirname(fileURLToPath(import.meta.url))
export const REPO_ROOT = path.resolve(__dirname, '..', '..')
export const MOCK_CLI_SOURCE = path.join(__dirname, 'sandbox-mock-cli.mjs')

const IS_WIN = process.platform === 'win32'

export function isPidAlive(pid) {
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return err?.code === 'EPERM'
  }
}

export function killPidBestEffort(pid) {
  if (!isPidAlive(pid)) return
  if (IS_WIN) {
    spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
      stdio: 'ignore',
      windowsHide: true,
      shell: false,
    })
  } else {
    try {
      process.kill(-pid, 'SIGKILL')
    } catch {
      try {
        process.kill(pid, 'SIGKILL')
      } catch {
        // ignore
      }
    }
  }
}

function hashFileOrDir(targetPath, depth = 0) {
  if (!existsSync(targetPath)) {
    return { exists: false, digest: null, count: 0 }
  }
  const st = statSync(targetPath)
  if (st.isFile()) {
    const h = createHash('sha256').update(readFileSync(targetPath)).digest('hex')
    return { exists: true, digest: h, count: 1 }
  }
  if (!st.isDirectory() || depth > 4) {
    return { exists: true, digest: 'other', count: 1 }
  }
  const entries = readdirSync(targetPath).sort()
  const hash = createHash('sha256')
  let count = 0
  for (const name of entries) {
    const full = path.join(targetPath, name)
    const sub = hashFileOrDir(full, depth + 1)
    hash.update(`${name}:${sub.exists}:${sub.digest}\n`)
    count += sub.count
  }
  return { exists: true, digest: hash.digest('hex'), count }
}

/**
 * Capture read-only SHA-256 snapshot of sensitive host paths & repo git status.
 */
export async function captureHostSnapshot(repoRoot = REPO_ROOT) {
  const realHome = os.homedir()
  const watchedPaths = [
    path.join(realHome, '.agent-wrangler'),
    path.join(realHome, '.cursor', 'mcp.json'),
    path.join(realHome, '.cursor', 'skills', 'agent-wrangler'),
    path.join(realHome, '.gemini', 'settings.json'),
    path.join(realHome, '.gemini', 'skills', 'agent-wrangler'),
    path.join(realHome, '.gemini', 'config', 'skills', 'agent-wrangler'),
    path.join(realHome, '.config', 'opencode', 'opencode.json'),
    path.join(realHome, '.agents', 'skills', 'agent-wrangler'),
    path.join(realHome, '.claude', 'skills', 'agent-wrangler'),
    path.join(realHome, '.codex', 'skills', 'agent-wrangler'),
    path.join(realHome, '.qoder', 'skills', 'agent-wrangler'),
  ]

  const files = {}
  for (const p of watchedPaths) {
    files[p] = hashFileOrDir(p)
  }

  let repoGitStatus = ''
  try {
    const res = await execFileAsync('git', ['status', '--porcelain=v1'], {
      cwd: repoRoot,
      windowsHide: true,
      shell: false,
      timeout: 10_000,
    })
    repoGitStatus = res.stdout
  } catch {
    repoGitStatus = '(git unavailable)'
  }

  return {
    capturedAt: new Date().toISOString(),
    realHome,
    files,
    repoGitStatus,
  }
}

/**
 * Compare post-run host snapshot against pre-run snapshot.
 */
export function verifyHostUnchanged(before, after) {
  const diffs = []
  for (const [p, prev] of Object.entries(before.files)) {
    const next = after.files[p]
    if (
      !next ||
      prev.exists !== next.exists ||
      prev.digest !== next.digest ||
      prev.count !== next.count
    ) {
      diffs.push({
        path: p,
        before: prev,
        after: next,
      })
    }
  }
  const gitChanged = before.repoGitStatus !== after.repoGitStatus
  return {
    ok: diffs.length === 0 && !gitChanged,
    fileDiffs: diffs,
    repoGitStatusChanged: gitChanged,
    repoGitStatusBefore: before.repoGitStatus,
    repoGitStatusAfter: after.repoGitStatus,
  }
}

function findDirOfCommand(cmdName) {
  const pathEnv = process.env.PATH ?? process.env.Path ?? ''
  const dirs = pathEnv.split(path.delimiter).filter(Boolean)
  const exts = IS_WIN ? ['.exe', '.cmd', '.bat', ''] : ['']
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, cmdName + ext)
      if (existsSync(candidate)) {
        return dir
      }
    }
  }
  return null
}

function buildSandboxedPath(sandboxBinDir) {
  const dirs = [sandboxBinDir, path.dirname(process.execPath)]
  const gitDir = findDirOfCommand('git')
  if (gitDir) dirs.push(gitDir)

  if (IS_WIN) {
    const sysRoot = process.env.SystemRoot || 'C:\\Windows'
    dirs.push(path.join(sysRoot, 'System32'))
    dirs.push(sysRoot)
    // Include Git usr/bin if available for tar/common utils without exposing user npm global shims
    if (gitDir) {
      const gitUsrBin = path.resolve(gitDir, '..', 'usr', 'bin')
      if (existsSync(gitUsrBin)) dirs.push(gitUsrBin)
    }
  } else {
    dirs.push('/usr/local/bin', '/usr/bin', '/bin')
  }

  const seen = new Set()
  const unique = []
  for (const d of dirs) {
    const key = IS_WIN ? d.toLowerCase() : d
    if (!seen.has(key)) {
      seen.add(key)
      unique.push(d)
    }
  }
  return unique.join(path.delimiter)
}

async function writeMockShim(binDir, name, scriptPath, presetName) {
  if (IS_WIN) {
    // Standard npm-style .cmd shim pointing to a per-preset .mjs trampoline
    // so parseWindowsCmdShim resolves directly to `node <trampoline>` with `shell: false`.
    const trampDir = path.join(binDir, 'node_modules', `mock-${name}`)
    await mkdir(trampDir, { recursive: true })
    const trampPath = path.join(trampDir, `${name}.mjs`)
    const escapedTarget = JSON.stringify(pathToFileURL(scriptPath).href)
    const presetAssign = presetName
      ? `process.env.AW_MOCK_PRESET = process.env.AW_MOCK_PRESET || ${JSON.stringify(presetName)};\n`
      : ''
    await writeFile(
      trampPath,
      `${presetAssign}import(${escapedTarget});\n`,
      'utf8',
    )
    const cmdPath = path.join(binDir, `${name}.cmd`)
    const cmdBody = [
      '@ECHO off',
      'GOTO start',
      ':find_dp0',
      'SET dp0=%~dp0',
      'EXIT /b',
      ':start',
      'SETLOCAL',
      'CALL :find_dp0',
      `endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "${process.execPath}" "%dp0%\\node_modules\\mock-${name}\\${name}.mjs" %*`,
      '',
    ].join('\r\n')
    await writeFile(cmdPath, cmdBody, 'utf8')
    return { binPath: cmdPath, scriptPath: trampPath }
  }

  const binPath = path.join(binDir, name)
  const presetLine = presetName
    ? `export AW_MOCK_PRESET="\${AW_MOCK_PRESET:-${presetName}}"\n`
    : ''
  const shBody = `#!/bin/sh\n${presetLine}exec "${process.execPath}" "${scriptPath}" "$@"\n`
  await writeFile(binPath, shBody, { encoding: 'utf8', mode: 0o755 })
  await chmod(binPath, 0o755)
  return { binPath, scriptPath }
}

/**
 * Pack agent-wrangler (or reuse pre-packed tarball) and extract into an isolated install directory
 * with its production runtime dependency (@modelcontextprotocol/sdk) wired offline.
 */
async function installPackedTarballIntoSandbox(sandboxRoot, repoRoot, prebuiltTarball) {
  const packDir = path.join(sandboxRoot, 'pack')
  const installDir = path.join(sandboxRoot, 'install')
  const pkgTargetDir = path.join(installDir, 'node_modules', 'agent-wrangler')
  await mkdir(packDir, { recursive: true })
  await mkdir(pkgTargetDir, { recursive: true })

  let tarballPath = prebuiltTarball
  let packDryRunJson = null

  if (!tarballPath) {
    const npmCliJs = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js')
    const packRes = existsSync(npmCliJs)
      ? await execFileAsync(
          process.execPath,
          [npmCliJs, 'pack', '--pack-destination', packDir, '--json'],
          {
            cwd: repoRoot,
            windowsHide: true,
            shell: false,
            timeout: 60_000,
          },
        )
      : await execFileAsync(
          IS_WIN ? 'npm.cmd' : 'npm',
          ['pack', '--pack-destination', packDir, '--json'],
          {
            cwd: repoRoot,
            windowsHide: true,
            shell: IS_WIN,
            timeout: 60_000,
          },
        )
    const parsed = JSON.parse(packRes.stdout)
    const entry = Array.isArray(parsed) ? parsed[0] : parsed
    packDryRunJson = parsed
    tarballPath = path.join(packDir, entry.filename)
  }

  // Extract tarball using OS tar (available on Windows 10/11 System32 and Linux)
  await execFileAsync(
    'tar',
    ['-xzf', tarballPath, '-C', pkgTargetDir, '--strip-components=1'],
    {
      cwd: installDir,
      windowsHide: true,
      shell: false,
      timeout: 30_000,
    },
  )

  // Wire production runtime dependency tree offline from repo node_modules (zero network calls)
  const repoNodeModules = path.join(repoRoot, 'node_modules')
  const runtimeDeps = [
    '@modelcontextprotocol',
    'ajv',
    'content-type',
    'cors',
    'cross-spawn',
    'eventsource',
    'eventsource-parser',
    'express',
    'express-rate-limit',
    'pkce-challenge',
    'raw-body',
    'zod',
    'zod-to-json-schema',
  ]

  // Copy full node_modules or compute exact prod closure via package-lock / existing dirs
  const targetNodeModules = path.join(installDir, 'node_modules')
  if (existsSync(repoNodeModules)) {
    // Copy @modelcontextprotocol/sdk and all transitive runtime deps cleanly from package-lock if present
    const lockPath = path.join(repoRoot, 'package-lock.json')
    let copied = false
    if (existsSync(lockPath)) {
      try {
        const lock = JSON.parse(await readFile(lockPath, 'utf8'))
        const packages = lock.packages ?? {}
        const prodTopLevels = new Set()
        for (const [pkgKey, meta] of Object.entries(packages)) {
          if (!pkgKey.startsWith('node_modules/')) continue
          if (meta && meta.dev === true) continue
          const rel = pkgKey.slice('node_modules/'.length)
          const top = rel.startsWith('@') ? rel.split('/').slice(0, 2).join('/') : rel.split('/')[0]
          prodTopLevels.add(top)
        }
        for (const dep of prodTopLevels) {
          const src = path.join(repoNodeModules, ...dep.split('/'))
          const dst = path.join(targetNodeModules, ...dep.split('/'))
          if (existsSync(src) && !existsSync(dst)) {
            await mkdir(path.dirname(dst), { recursive: true })
            await cp(src, dst, { recursive: true })
          }
        }
        copied = true
      } catch {
        copied = false
      }
    }
    if (!copied) {
      for (const dep of runtimeDeps) {
        const src = path.join(repoNodeModules, dep)
        const dst = path.join(targetNodeModules, dep)
        if (existsSync(src) && !existsSync(dst)) {
          await cp(src, dst, { recursive: true })
        }
      }
    }
  }

  return {
    tarballPath,
    packDryRunJson,
    installDir,
    pkgDir: pkgTargetDir,
    cliEntry: path.join(pkgTargetDir, 'dist', 'cli.js'),
    mcpEntry: path.join(pkgTargetDir, 'dist', 'mcp.js'),
    skillFile: path.join(pkgTargetDir, 'skills', 'agent-wrangler', 'SKILL.md'),
    schemaFile: path.join(pkgTargetDir, 'config.schema.json'),
  }
}

export async function createSandboxEnv(options = {}) {
  const repoRoot = options.repoRoot ?? REPO_ROOT
  const runId = `${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`
  const rawRoot = await mkdtemp(path.join(os.tmpdir(), `agent-wrangler-sandbox-${runId}-`))
  const root = await realpath(rawRoot)

  const homeDir = path.join(root, 'home')
  const appDataDir = path.join(homeDir, 'AppData', 'Roaming')
  const localAppDataDir = path.join(homeDir, 'AppData', 'Local')
  const xdgConfigDir = path.join(homeDir, '.config')
  const binDir = path.join(root, 'bin')
  const workspacesDir = path.join(root, 'workspaces')
  const siblingEvilDir = path.join(root, 'workspaces-evil')
  const outsideSecretDir = path.join(root, 'outside-secret')
  const mockStateDir = path.join(root, 'mock-state')
  const tracesDir = path.join(root, 'traces')
  const tempDir = path.join(root, 'tmp')
  const gitConfigFile = path.join(root, 'gitconfig')
  const hostTraceFile = path.join(tracesDir, 'host-mcp-add.jsonl')

  for (const d of [
    homeDir,
    appDataDir,
    localAppDataDir,
    xdgConfigDir,
    binDir,
    workspacesDir,
    siblingEvilDir,
    outsideSecretDir,
    mockStateDir,
    tracesDir,
    tempDir,
  ]) {
    await mkdir(d, { recursive: true })
  }

  // Isolated git global config (never touches host ~/.gitconfig)
  await writeFile(
    gitConfigFile,
    [
      '[user]',
      '  name = Sandbox Tester',
      '  email = sandbox@example.local',
      '[init]',
      '  defaultBranch = main',
      '[core]',
      '  autocrlf = false',
      '',
    ].join('\n'),
    'utf8',
  )

  // Copy mock CLI into sandbox so installed binaries stay self-contained
  const sandboxMockScript = path.join(binDir, 'sandbox-mock-cli.mjs')
  await cp(MOCK_CLI_SOURCE, sandboxMockScript)
  if (!IS_WIN) {
    await chmod(sandboxMockScript, 0o755)
  }

  const shims = {}
  const presetBins = [
    ['agy', 'antigravity'],
    ['codex', 'codex'],
    ['claude', 'claude'],
    ['agent', 'cursor'],
    ['qodercli', 'qoder'],
    ['gemini', 'gemini'],
    ['opencode', 'opencode'],
    ['mockcli', ''],
  ]
  for (const [cmdName, presetName] of presetBins) {
    shims[cmdName] = await writeMockShim(binDir, cmdName, sandboxMockScript, presetName)
  }

  const installed = await installPackedTarballIntoSandbox(
    root,
    repoRoot,
    options.tarballPath ?? process.env.AW_SANDBOX_TARBALL,
  )

  const sandboxPath = buildSandboxedPath(binDir)
  const baseEnv = {
    ...(IS_WIN
      ? {
          SystemRoot: process.env.SystemRoot || 'C:\\Windows',
          COMSPEC: process.env.COMSPEC || 'C:\\Windows\\System32\\cmd.exe',
          PATHEXT: process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD;.VBS;.JS;.WS;.MSC',
          HOMEDRIVE: path.parse(homeDir).root.slice(0, 2),
          HOMEPATH: homeDir.slice(2),
        }
      : {}),
    PATH: sandboxPath,
    ...(IS_WIN ? { Path: sandboxPath } : {}),
    HOME: homeDir,
    USERPROFILE: homeDir,
    APPDATA: appDataDir,
    LOCALAPPDATA: localAppDataDir,
    XDG_CONFIG_HOME: xdgConfigDir,
    TEMP: tempDir,
    TMP: tempDir,
    TMPDIR: tempDir,
    GIT_CONFIG_GLOBAL: gitConfigFile,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    AW_SANDBOX_RUN_ID: runId,
    AW_SANDBOX_MOCK_STATE_DIR: mockStateDir,
    AW_SANDBOX_HOST_TRACE: hostTraceFile,
    NO_COLOR: '1',
  }

  const trackedPids = new Set()

  async function runCommand(file, args, opts = {}) {
    const timeoutMs = opts.timeoutMs ?? 30_000
    const mergedEnv = { ...baseEnv, ...(opts.env ?? {}) }
    if (opts.unsetEnv) {
      for (const k of opts.unsetEnv) {
        delete mergedEnv[k]
      }
    }

    return new Promise((resolve, reject) => {
      const child = spawn(file, args, {
        cwd: opts.cwd ?? workspacesDir,
        env: mergedEnv,
        shell: false,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      })

      if (typeof child.pid === 'number') {
        trackedPids.add(child.pid)
      }

      const out = []
      const err = []
      let timedOut = false
      const timer = setTimeout(() => {
        timedOut = true
        if (typeof child.pid === 'number') killPidBestEffort(child.pid)
      }, timeoutMs)

      child.stdout.on('data', (c) => out.push(c))
      child.stderr.on('data', (c) => err.push(c))
      child.stdin.on('error', () => undefined)
      if (opts.stdin !== undefined) {
        child.stdin.end(opts.stdin, 'utf8')
      } else {
        child.stdin.end()
      }

      child.once('error', (e) => {
        clearTimeout(timer)
        reject(e)
      })
      child.once('close', (code, signal) => {
        clearTimeout(timer)
        if (typeof child.pid === 'number') {
          trackedPids.delete(child.pid)
        }
        resolve({
          code,
          signal,
          timedOut,
          stdout: Buffer.concat(out).toString('utf8'),
          stderr: Buffer.concat(err).toString('utf8'),
        })
      })
    })
  }

  async function runCli(cliArgs, opts = {}) {
    return runCommand(process.execPath, [installed.cliEntry, ...cliArgs], opts)
  }

  async function runGit(gitArgs, cwd, opts = {}) {
    return runCommand('git', gitArgs, { cwd, ...opts })
  }

  async function initGitRepo(dir, opts = {}) {
    await mkdir(dir, { recursive: true })
    const initRes = await runGit(['init', '-q'], dir)
    if (initRes.code !== 0) {
      throw new Error(`git init failed in ${dir}: ${initRes.stderr}`)
    }
    if (opts.unborn) {
      return dir
    }
    const files = opts.files ?? { 'README.md': '# Sandbox Repo\n', 'src/app.js': 'export const ok = true\n' }
    for (const [rel, content] of Object.entries(files)) {
      const full = path.join(dir, ...rel.split('/'))
      await mkdir(path.dirname(full), { recursive: true })
      await writeFile(full, content, 'utf8')
    }
    if (opts.gitignore !== undefined) {
      await writeFile(path.join(dir, '.gitignore'), opts.gitignore, 'utf8')
    }
    await runGit(['add', '-A'], dir)
    const commitRes = await runGit(['commit', '-q', '-m', 'Initial commit'], dir)
    if (commitRes.code !== 0) {
      throw new Error(`git commit failed in ${dir}: ${commitRes.stderr}`)
    }
    if (opts.detachedHead) {
      await runGit(['checkout', '-q', '--detach', 'HEAD'], dir)
    }
    return dir
  }

  function auditTrackedProcesses() {
    const alive = []
    for (const pid of trackedPids) {
      if (isPidAlive(pid)) alive.push(pid)
    }
    return alive
  }

  async function cleanup({ keepSandbox = false } = {}) {
    const leakedBeforeKill = auditTrackedProcesses()
    for (const pid of leakedBeforeKill) {
      killPidBestEffort(pid)
    }
    if (!keepSandbox) {
      await rm(root, { recursive: true, force: true }).catch(() => undefined)
    }
    const stillAlive = auditTrackedProcesses()
    return {
      leakedBeforeKill,
      stillAlive,
      removed: !keepSandbox && !existsSync(root),
    }
  }

  return {
    runId,
    root,
    homeDir,
    binDir,
    workspacesDir,
    siblingEvilDir,
    outsideSecretDir,
    mockStateDir,
    tracesDir,
    tempDir,
    hostTraceFile,
    sandboxMockScript,
    shims,
    installed,
    baseEnv,
    trackedPids,
    runCommand,
    runCli,
    runGit,
    initGitRepo,
    auditTrackedProcesses,
    cleanup,
  }
}

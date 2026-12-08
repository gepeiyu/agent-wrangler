import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { access, readFile } from 'node:fs/promises'
import { constants as fsConstants } from 'node:fs'
import path from 'node:path'
import { isPidAlive } from './file-lock.js'
import { ToolRunError } from './types.js'

export const MAX_STDOUT_BYTES = 10 * 1024 * 1024 // 10 MB
export const MAX_STDERR_BYTES = 2 * 1024 * 1024 // 2 MB
const POSIX_KILL_GRACE_MS = 5000

const WINDOWS_ARG_MAX_CHARS = 24_000
const POSIX_ARG_MAX_CHARS = 100_000

export interface ResolvedExecutable {
  file: string
  prefixArgs: string[]
  originalPath: string
  viaNodeScript?: string
}

async function isFileAccessible(filePath: string): Promise<boolean> {
  try {
    await access(filePath, process.platform === 'win32' ? fsConstants.F_OK : fsConstants.X_OK)
    return true
  } catch {
    return false
  }
}

async function isFilePresent(filePath: string): Promise<boolean> {
  try {
    await access(filePath, fsConstants.F_OK)
    return true
  } catch {
    return false
  }
}

/**
 * Safely parse standard npm/pnpm/yarn Windows `.cmd` shim wrappers into either:
 * - a direct native `.exe` (`{ file: exePath, prefixArgs: [] }`), or
 * - a Node entry script (`{ file: nodeExe, prefixArgs: [scriptPath], viaNodeScript: scriptPath }`)
 * so we can execute them with `shell: false` and zero command-injection surface.
 */
export async function parseWindowsCmdShim(
  cmdPath: string,
): Promise<{ file: string; prefixArgs: string[]; viaNodeScript?: string } | undefined> {
  let content: string
  try {
    content = await readFile(cmdPath, 'utf8')
  } catch {
    return undefined
  }

  const cmdDir = path.dirname(cmdPath)
  const resolveShimTarget = (rawRelative: string): string =>
    path.resolve(cmdDir, ...rawRelative.split(/[\\/]+/).filter(Boolean))

  // 1. Direct native .exe wrapper, e.g. `"%dp0%\node_modules\@anthropic-ai\claude-code\bin\claude.exe" %*`
  const exePatterns = [
    /"%dp0%[\\/]([^"\r\n]+\.exe)"/i,
    /"%~dp0[\\/]([^"\r\n]+\.exe)"/i,
  ]
  for (const re of exePatterns) {
    const match = re.exec(content)
    if (match?.[1]) {
      const candidate = resolveShimTarget(match[1])
      if (await isFilePresent(candidate)) {
        return { file: candidate, prefixArgs: [] }
      }
    }
  }

  // 2. Node script wrapper, e.g. `"%_prog%" "%dp0%\node_modules\@openai\codex\bin\codex.js" %*`
  const jsPatterns = [
    /"%dp0%[\\/]([^"\r\n]+\.(?:m?js|cjs))"/i,
    /"%~dp0[\\/]([^"\r\n]+\.(?:m?js|cjs))"/i,
  ]

  for (const re of jsPatterns) {
    const match = re.exec(content)
    if (match?.[1]) {
      const candidate = resolveShimTarget(match[1])
      if (await isFilePresent(candidate)) {
        const localNode = path.join(cmdDir, 'node.exe')
        const nodeExe = (await isFilePresent(localNode)) ? localNode : process.execPath
        return { file: nodeExe, prefixArgs: [candidate], viaNodeScript: candidate }
      }
    }
  }

  return undefined
}

async function findOnPath(
  command: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): Promise<string | undefined> {
  const hasSep = command.includes('/') || command.includes('\\')
  if (hasSep || path.isAbsolute(command)) {
    if (await isFileAccessible(command)) return path.resolve(command)
    if (platform === 'win32' && !path.extname(command)) {
      for (const ext of ['.exe', '.cmd', '.bat', '.com']) {
        const withExt = command + ext
        if (await isFileAccessible(withExt)) return path.resolve(withExt)
      }
    }
    return undefined
  }

  const pathEnv = env.PATH ?? env.Path ?? ''
  const dirs = pathEnv.split(path.delimiter).filter((d) => d.length > 0)
  const exts =
    platform === 'win32'
      ? path.extname(command)
        ? ['']
        : ['.exe', '.cmd', '.bat', '.com']
      : ['']

  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, command + ext)
      if (await isFileAccessible(candidate)) {
        return path.resolve(candidate)
      }
    }
  }
  return undefined
}

export async function resolveExecutable(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): Promise<ResolvedExecutable> {
  const found = await findOnPath(command, env, platform)
  if (!found) {
    throw new ToolRunError('spawn', `Executable not found: "${command}"`)
  }

  if (platform === 'win32') {
    const lower = found.toLowerCase()
    if (lower.endsWith('.cmd') || lower.endsWith('.bat')) {
      // Prefer sibling .exe if present
      const exeCandidate = found.slice(0, -4) + '.exe'
      if (await isFileAccessible(exeCandidate)) {
        return { file: exeCandidate, prefixArgs: [], originalPath: found }
      }
      const shim = await parseWindowsCmdShim(found)
      if (shim) {
        return {
          file: shim.file,
          prefixArgs: shim.prefixArgs,
          originalPath: found,
          ...(shim.viaNodeScript ? { viaNodeScript: shim.viaNodeScript } : {}),
        }
      }
      throw new ToolRunError(
        'spawn',
        `Windows batch shim "${found}" cannot be safely executed without shell; point command to the underlying .exe or node entry script`,
      )
    }
    if (lower.endsWith('.ps1')) {
      const exeCandidate = found.slice(0, -4) + '.exe'
      if (await isFileAccessible(exeCandidate)) {
        return { file: exeCandidate, prefixArgs: [], originalPath: found }
      }
      const cmdCandidate = found.slice(0, -4) + '.cmd'
      if (await isFileAccessible(cmdCandidate)) {
        const shim = await parseWindowsCmdShim(cmdCandidate)
        if (shim) {
          return {
            file: shim.file,
            prefixArgs: shim.prefixArgs,
            originalPath: found,
            ...(shim.viaNodeScript ? { viaNodeScript: shim.viaNodeScript } : {}),
          }
        }
      }
      throw new ToolRunError(
        'spawn',
        `PowerShell shim "${found}" cannot be executed directly without shell; configure the .exe or node script path`,
      )
    }
  }

  return { file: found, prefixArgs: [], originalPath: found }
}

export function assertArgLengthWithinLimit(
  args: readonly string[],
  toolName: string,
  platform: NodeJS.Platform = process.platform,
): void {
  const limit = platform === 'win32' ? WINDOWS_ARG_MAX_CHARS : POSIX_ARG_MAX_CHARS
  const total = args.reduce((sum, a) => sum + a.length + 1, 0)
  if (total > limit) {
    throw new ToolRunError(
      'arg_limit',
      `[${toolName}] CLI argv length (${total} chars) exceeds safe ${platform} limit (${limit} chars). Configure promptVia: "stdin" for this tool or shorten the prompt.`,
    )
  }
}

export async function killProcessTree(child: ChildProcess): Promise<void> {
  const pid = child.pid
  if (!pid || child.exitCode !== null || child.killed) return

  if (process.platform === 'win32') {
    let taskkillOk = false
    try {
      const res = spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
        shell: false,
      })
      taskkillOk = !res.error && res.status === 0
    } catch {
      taskkillOk = false
    }
    if (!taskkillOk || isPidAlive(pid)) {
      try {
        child.kill('SIGKILL')
      } catch {
        // Fallback to direct PID termination below.
      }
      if (isPidAlive(pid)) {
        try {
          process.kill(pid, 'SIGKILL')
        } catch {
          // Already exited or inaccessible.
        }
      }
    }
    return
  }

  try {
    process.kill(-pid, 'SIGTERM')
  } catch {
    try {
      child.kill('SIGTERM')
    } catch {
      return
    }
  }

  await new Promise<void>((resolve) => {
    let settled = false
    const done = () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      child.off('exit', done)
      child.off('close', done)
      resolve()
    }
    child.once('exit', done)
    child.once('close', done)
    const timer = setTimeout(() => {
      try {
        process.kill(-pid, 'SIGKILL')
      } catch {
        try {
          child.kill('SIGKILL')
        } catch {
          // ignore
        }
      }
      done()
    }, POSIX_KILL_GRACE_MS)
    timer.unref?.()
  })
}

/**
 * Terminate a process tree purely from its numeric PID (REQ-JOB-04).
 * - Windows: `taskkill /PID <pid> /T /F` (with `shell: false`, fallback to `process.kill(pid, 'SIGKILL')`)
 * - POSIX: `process.kill(-pid, 'SIGTERM')` (fallback `process.kill(pid, 'SIGTERM')`) -> grace -> `SIGKILL`
 */
export async function killPidTree(
  pid: number,
  graceMs: number = POSIX_KILL_GRACE_MS,
): Promise<void> {
  if (!Number.isInteger(pid) || pid <= 0) return
  if (!isPidAlive(pid)) return

  if (process.platform === 'win32') {
    try {
      spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
        shell: false,
      })
    } catch {
      // Fall through to direct kill fallback below.
    }
    if (isPidAlive(pid)) {
      try {
        process.kill(pid, 'SIGKILL')
      } catch {
        // Already exited or inaccessible.
      }
    }
    return
  }

  let signaledGroup = false
  try {
    process.kill(-pid, 'SIGTERM')
    signaledGroup = true
  } catch {
    try {
      process.kill(pid, 'SIGTERM')
    } catch {
      return
    }
  }

  const deadline = Date.now() + Math.max(0, graceMs)
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return
    await new Promise((r) => setTimeout(r, 50))
  }

  if (!isPidAlive(pid)) return
  if (signaledGroup) {
    try {
      process.kill(-pid, 'SIGKILL')
      return
    } catch {
      // Fallback to direct PID SIGKILL.
    }
  }
  try {
    process.kill(pid, 'SIGKILL')
  } catch {
    // Already exited.
  }
}

export interface SpawnCliOptions {
  toolName: string
  command: string
  args: string[]
  cwd: string
  env?: NodeJS.ProcessEnv
  stdin?: string
  timeoutMs: number
  signal?: AbortSignal
  onSpawn?: (pid: number) => void
}

export interface SpawnCliOutcome {
  code: number | null
  signal: NodeJS.Signals | null
  stdout: string
  stderr: string
  stdoutOverflow: boolean
  timedOut: boolean
  aborted: boolean
}

export async function spawnCli(options: SpawnCliOptions): Promise<SpawnCliOutcome> {
  if (options.signal?.aborted) {
    return {
      code: null,
      signal: null,
      stdout: '',
      stderr: '',
      stdoutOverflow: false,
      timedOut: false,
      aborted: true,
    }
  }

  const env = options.env ?? process.env
  const resolved = await resolveExecutable(options.command, env)
  const finalArgs = [...resolved.prefixArgs, ...options.args]
  assertArgLengthWithinLimit(finalArgs, options.toolName)

  return new Promise<SpawnCliOutcome>((resolve, reject) => {
    const child = spawn(resolved.file, finalArgs, {
      cwd: options.cwd,
      env,
      shell: false,
      detached: process.platform !== 'win32',
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    })

    if (typeof child.pid === 'number' && options.onSpawn) {
      try {
        options.onSpawn(child.pid)
      } catch {
        // Never allow observer errors to break subprocess tracking.
      }
    }

    const stdoutChunks: Buffer[] = []
    let stdoutBytes = 0
    let stdoutOverflow = false

    const stderrChunks: Buffer[] = []
    let stderrBytes = 0

    let timedOut = false
    let aborted = false
    let terminating = false
    let settled = false

    const triggerTerminate = () => {
      if (terminating) return
      terminating = true
      void killProcessTree(child)
    }

    const timer = setTimeout(() => {
      timedOut = true
      triggerTerminate()
    }, options.timeoutMs)
    timer.unref?.()

    const onAbort = () => {
      aborted = true
      triggerTerminate()
    }
    options.signal?.addEventListener('abort', onAbort, { once: true })

    const cleanup = () => {
      clearTimeout(timer)
      options.signal?.removeEventListener('abort', onAbort)
    }

    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdoutBytes < MAX_STDOUT_BYTES) {
        const remaining = MAX_STDOUT_BYTES - stdoutBytes
        if (chunk.length <= remaining) {
          stdoutChunks.push(chunk)
          stdoutBytes += chunk.length
        } else {
          stdoutChunks.push(chunk.subarray(0, remaining))
          stdoutBytes = MAX_STDOUT_BYTES
          stdoutOverflow = true
        }
      } else {
        stdoutOverflow = true
      }
    })

    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderrBytes < MAX_STDERR_BYTES) {
        const remaining = MAX_STDERR_BYTES - stderrBytes
        if (chunk.length <= remaining) {
          stderrChunks.push(chunk)
          stderrBytes += chunk.length
        } else {
          stderrChunks.push(chunk.subarray(0, remaining))
          stderrBytes = MAX_STDERR_BYTES
        }
      }
    })

    child.stdin?.on('error', () => {
      // Ignore EPIPE when child exits before consuming stdin.
    })

    if (options.stdin !== undefined) {
      child.stdin?.end(options.stdin, 'utf8')
    } else {
      child.stdin?.end()
    }

    child.once('error', (err) => {
      if (settled) return
      settled = true
      cleanup()
      reject(
        new ToolRunError(
          'spawn',
          `[${options.toolName}] failed to start "${resolved.file}": ${err.message}`,
          { cause: err },
        ),
      )
    })

    child.once('close', (code, sig) => {
      if (settled) return
      settled = true
      cleanup()
      resolve({
        code,
        signal: sig,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
        stdoutOverflow,
        timedOut,
        aborted,
      })
    })
  })
}

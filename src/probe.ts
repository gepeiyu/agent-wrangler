import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import type {
  Logger,
  ProbeResult,
  ResolvedDefaultsConfig,
  RoundtripStep,
  RoundtripTestResult,
  ToolConfig,
  WranglerConfig,
} from './types.js'
import { resolveExecutable, spawnCli } from './process.js'
import { runTool } from './run-tool.js'

const execFileAsync = promisify(execFile)
export const PROBE_TIMEOUT_MS = 10_000
export const MIN_PROBE_TIMEOUT_MS = 1_000
export const MAX_PROBE_TIMEOUT_MS = 120_000
const MIN_EXPLICIT_PROBE_TIMEOUT_MS = 100

export interface ProbeToolOptions {
  timeoutMs?: number
}

export function resolveProbeTimeoutMs(
  overrideMs?: number,
  env: NodeJS.ProcessEnv = process.env,
): number {
  if (typeof overrideMs === 'number' && Number.isFinite(overrideMs) && overrideMs > 0) {
    return Math.min(
      MAX_PROBE_TIMEOUT_MS,
      Math.max(MIN_EXPLICIT_PROBE_TIMEOUT_MS, Math.trunc(overrideMs)),
    )
  }
  const rawEnv = env.AGENT_WRANGLER_PROBE_TIMEOUT_MS?.trim()
  if (rawEnv && /^\d+$/.test(rawEnv)) {
    const parsed = Number.parseInt(rawEnv, 10)
    if (Number.isSafeInteger(parsed) && parsed > 0) {
      return Math.min(MAX_PROBE_TIMEOUT_MS, Math.max(MIN_PROBE_TIMEOUT_MS, parsed))
    }
  }
  return PROBE_TIMEOUT_MS
}

export async function probeToolBinary(
  tool: Pick<ToolConfig, 'name' | 'command' | 'env'>,
  signal?: AbortSignal,
  options?: ProbeToolOptions,
): Promise<ProbeResult> {
  const t0 = Date.now()
  const env = tool.env ? { ...process.env, ...tool.env } : process.env
  const timeoutMs = resolveProbeTimeoutMs(options?.timeoutMs, env)
  try {
    const resolved = await resolveExecutable(tool.command, env)
    const outcome = await spawnCli({
      toolName: tool.name,
      command: tool.command,
      args: ['--version'],
      cwd: process.cwd(),
      env,
      timeoutMs,
      signal,
    })

    const combined = `${outcome.stdout}\n${outcome.stderr}`.trim()
    const firstLine = combined.split(/\r?\n/).find((l) => l.trim().length > 0)?.trim()

    if (outcome.aborted) {
      return {
        ok: false,
        command: tool.command,
        resolvedPath: resolved.originalPath,
        viaNodeScript: resolved.viaNodeScript,
        error: 'Probe aborted',
        durationMs: Date.now() - t0,
      }
    }

    if (outcome.timedOut) {
      return {
        ok: false,
        command: tool.command,
        resolvedPath: resolved.originalPath,
        viaNodeScript: resolved.viaNodeScript,
        error: `--version timed out after ${timeoutMs}ms`,
        durationMs: Date.now() - t0,
      }
    }

    if (outcome.code !== 0) {
      return {
        ok: false,
        command: tool.command,
        resolvedPath: resolved.originalPath,
        viaNodeScript: resolved.viaNodeScript,
        version: firstLine,
        error: `Exited with code ${outcome.code}: ${firstLine || '(no output)'}`,
        durationMs: Date.now() - t0,
      }
    }

    return {
      ok: true,
      command: tool.command,
      resolvedPath: resolved.originalPath,
      viaNodeScript: resolved.viaNodeScript,
      version: firstLine || '(no version string)',
      durationMs: Date.now() - t0,
    }
  } catch (err) {
    return {
      ok: false,
      command: tool.command,
      error: err instanceof Error ? err.message : String(err),
      durationMs: Date.now() - t0,
    }
  }
}

export async function probeAllBinaries(
  config: WranglerConfig,
  logger: Logger,
  signal?: AbortSignal,
): Promise<Record<string, ProbeResult>> {
  const results: Record<string, ProbeResult> = {}
  await Promise.all(
    config.tools.map(async (tool) => {
      const res = await probeToolBinary(tool, signal)
      results[tool.name] = res
      if (res.ok) {
        logger.info(
          `[agent-wrangler] tool "${tool.name}" ready (${res.version} @ ${res.resolvedPath})`,
        )
      } else {
        logger.warn(
          `[agent-wrangler] tool "${tool.name}" probe warning: ${res.error ?? 'unavailable'}`,
        )
      }
    }),
  )
  return results
}

async function initTempGitRepo(dir: string): Promise<void> {
  try {
    await execFileAsync('git', ['init', '-q'], {
      cwd: dir,
      timeout: 3000,
      windowsHide: true,
      shell: false,
    })
  } catch {
    // Non-fatal if git is unavailable.
  }
}

/**
 * End-to-end roundtrip verification inside an isolated temporary directory:
 * 1. Create a new session and ask the agent to remember a random token.
 * 2. Verify a non-empty sessionId was extracted.
 * 3. Resume the session and ask the agent to repeat the token.
 * 4. Verify the resumed output contains the exact token.
 */
export async function testToolRoundtrip(
  tool: ToolConfig,
  defaults: ResolvedDefaultsConfig,
  signal?: AbortSignal,
): Promise<RoundtripTestResult> {
  const totalStart = Date.now()
  const steps: RoundtripStep[] = []
  const accessUsed = 'readonly' as const
  const token = `WRANGLER-${randomBytes(3).toString('hex').toUpperCase()}`
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'agent-wrangler-test-'))

  // Cap roundtrip test timeout to avoid hanging indefinitely (at most 180s per step)
  const testDefaults: ResolvedDefaultsConfig = {
    ...defaults,
    timeoutMs: Math.min(tool.timeoutMs ?? defaults.timeoutMs, 180_000),
  }

  try {
    await initTempGitRepo(tempDir)

    // Step 1: Create session
    const s1Start = Date.now()
    let sessionId: string | undefined
    try {
      const createRes = await runTool(tool, testDefaults, {
        prompt: `Remember this exact verification token for the next message: ${token}. Do not modify any files. Reply with ONLY "ACK".`,
        cwd: tempDir,
        access: accessUsed,
        signal,
      })
      steps.push({
        name: 'create',
        ok: true,
        detail: `Created session cleanly (${createRes.text.slice(0, 120) || 'empty reply'})`,
        durationMs: Date.now() - s1Start,
      })
      sessionId = createRes.sessionId
    } catch (err) {
      steps.push({
        name: 'create',
        ok: false,
        detail: err instanceof Error ? err.message : String(err),
        durationMs: Date.now() - s1Start,
      })
      return {
        ok: false,
        toolName: tool.name,
        accessUsed,
        steps,
        totalDurationMs: Date.now() - totalStart,
      }
    }

    // Step 2: Check sessionId extraction
    const s2Start = Date.now()
    if (!sessionId) {
      steps.push({
        name: 'extractSessionId',
        ok: false,
        detail: 'Failed to extract sessionId from CLI output; check sessionIdPath / sessionIdRegex',
        durationMs: Date.now() - s2Start,
      })
      return {
        ok: false,
        toolName: tool.name,
        accessUsed,
        steps,
        totalDurationMs: Date.now() - totalStart,
      }
    }
    steps.push({
      name: 'extractSessionId',
      ok: true,
      detail: `Extracted sessionId: ${sessionId}`,
      durationMs: Date.now() - s2Start,
    })

    // Step 3: Resume session
    const s3Start = Date.now()
    let resumeText = ''
    try {
      const resumeRes = await runTool(tool, testDefaults, {
        prompt:
          'What exact verification token did I ask you to remember in the previous message? Reply with ONLY the token.',
        cwd: tempDir,
        access: accessUsed,
        sessionId,
        signal,
      })
      if (resumeRes.resumeFailed) {
        steps.push({
          name: 'resume',
          ok: false,
          detail: 'CLI reported session resume failure',
          durationMs: Date.now() - s3Start,
        })
        return {
          ok: false,
          toolName: tool.name,
          accessUsed,
          sessionId,
          steps,
          totalDurationMs: Date.now() - totalStart,
        }
      }
      resumeText = resumeRes.text
      steps.push({
        name: 'resume',
        ok: true,
        detail: `Resumed session cleanly (${resumeText.slice(0, 120) || 'empty reply'})`,
        durationMs: Date.now() - s3Start,
      })
    } catch (err) {
      steps.push({
        name: 'resume',
        ok: false,
        detail: err instanceof Error ? err.message : String(err),
        durationMs: Date.now() - s3Start,
      })
      return {
        ok: false,
        toolName: tool.name,
        accessUsed,
        sessionId,
        steps,
        totalDurationMs: Date.now() - totalStart,
      }
    }

    // Step 4: Verify memory continuity
    const s4Start = Date.now()
    const matched = resumeText.includes(token)
    steps.push({
      name: 'verifyMemory',
      ok: matched,
      detail: matched
        ? `Context preserved: response contained ${token}`
        : `Expected response to contain "${token}", got: "${resumeText.slice(0, 200)}"`,
      durationMs: Date.now() - s4Start,
    })

    return {
      ok: matched,
      toolName: tool.name,
      accessUsed,
      sessionId,
      steps,
      totalDurationMs: Date.now() - totalStart,
    }
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined)
  }
}

import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  MAX_PROBE_TIMEOUT_MS,
  MIN_PROBE_TIMEOUT_MS,
  PROBE_TIMEOUT_MS,
  probeToolBinary,
  resolveProbeTimeoutMs,
} from '../src/probe.js'
import {
  assertArgLengthWithinLimit,
  parseWindowsCmdShim,
  spawnCli,
} from '../src/process.js'
import type { ToolConfig } from '../src/types.js'
import {
  extractResult,
  extractSessionId,
  looksLikeResumeFailure,
  renderTemplate,
  truncate,
} from '../src/utils.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const mockCliPath = path.join(__dirname, 'fixtures', 'mock-cli.mjs')
let tmpDir: string

beforeAll(async () => {
  tmpDir = await mkdtemp(path.join(os.tmpdir(), 'daw-proc-test-'))
})

afterAll(async () => {
  await rm(tmpDir, { recursive: true, force: true })
})

describe('Template rendering, JSON/JSONL extraction, truncation, resume failure classification', () => {
  it('renders templates cleanly without shell interpolation', () => {
    const args = renderTemplate(
      ['{{accessArgs}}', '--conversation', '{{sessionId}}', '-p', '{{prompt}}'],
      {
        accessArgs: ['--mode', 'plan'],
        sessionId: 'abc-123',
        prompt: 'hello "world" $(rm -rf /) --leading-dash',
      },
    )
    expect(args).toEqual([
      '--mode',
      'plan',
      '--conversation',
      'abc-123',
      '-p',
      'hello "world" $(rm -rf /) --leading-dash',
    ])
  })

  it('extracts thread_id from first line of Codex-style JSONL and result from last JSON object', async () => {
    const jsonl = [
      JSON.stringify({ type: 'thread.started', thread_id: 'thr-first-001' }),
      JSON.stringify({ type: 'item.delta', text: 'working' }),
      JSON.stringify({ type: 'turn.completed', result: 'final answer here' }),
    ].join('\n')

    const cfg: ToolConfig = {
      name: 'codex',
      description: 'test',
      command: 'codex',
      createTemplate: ['{{prompt}}'],
      resumeTemplate: ['{{sessionId}}', '{{prompt}}'],
      result: { from: 'json', path: 'result' },
      sessionIdPath: 'thread_id',
    }

    expect(extractSessionId(cfg, jsonl)).toBe('thr-first-001')
    expect(await extractResult(cfg, jsonl)).toBe('final answer here')
  })

  it('strictly bounds truncated output to <= maxOutputChars', () => {
    const raw = 'H'.repeat(500) + 'M'.repeat(500) + 'T'.repeat(500)
    const { text, truncated } = truncate(raw, 200)
    expect(truncated).toBe(true)
    expect(text.length).toBeLessThanOrEqual(200)
    expect(text.startsWith('HHH')).toBe(true)
    expect(text.endsWith('TTT')).toBe(true)
    expect(text).toContain('truncated')

    const small = truncate(raw, 20)
    expect(small.truncated).toBe(true)
    expect(small.text.length).toBe(20)
  })

  it('classifies resume failure accurately without false-positives on auth/network errors', () => {
    const baseCfg: ToolConfig = {
      name: 'test',
      description: 'test',
      command: 'node',
      createTemplate: ['{{prompt}}'],
      resumeTemplate: ['{{sessionId}}', '{{prompt}}'],
      result: { from: 'stdout' },
      sessionIdPath: 'id',
    }

    // Genuine invalid session error with empty stdout -> true
    expect(
      looksLikeResumeFailure(baseCfg, {
        stdout: '',
        stderr: 'Error: session "abc" not found',
        code: 1,
      }),
    ).toBe(true)

    // Auth / network error with empty stdout -> false (must NOT retry)
    expect(
      looksLikeResumeFailure(baseCfg, {
        stdout: '',
        stderr: 'Error: Unauthorized - invalid API key (401)',
        code: 1,
      }),
    ).toBe(false)

    // Non-empty stdout with exit code -> false (agent already did work)
    expect(
      looksLikeResumeFailure(baseCfg, {
        stdout: 'partial work done',
        stderr: 'Error: session not found',
        code: 1,
      }),
    ).toBe(false)

    // Explicit resumeFailurePattern wins
    const withPattern = { ...baseCfg, resumeFailurePattern: 'CUSTOM_EXPIRED_CODE' }
    expect(
      looksLikeResumeFailure(withPattern, {
        stdout: '',
        stderr: 'CUSTOM_EXPIRED_CODE',
        code: 2,
      }),
    ).toBe(true)
    expect(
      looksLikeResumeFailure(withPattern, {
        stdout: '',
        stderr: 'session not found',
        code: 1,
      }),
    ).toBe(false)
  })

  it('parses Windows npm .cmd shims safely for both node scripts and native .exe binaries', async () => {
    const fakeScript = path.join(tmpDir, 'fake-cli.js')
    const fakeCmd = path.join(tmpDir, 'fake-cli.cmd')
    await writeFile(fakeScript, 'console.log("hi")\n', 'utf8')
    await writeFile(
      fakeCmd,
      `@ECHO off\r\nSETLOCAL\r\n"%_prog%"  "%dp0%\\fake-cli.js" %*\r\n`,
      'utf8',
    )

    const parsed = await parseWindowsCmdShim(fakeCmd)
    expect(parsed).toBeDefined()
    expect(parsed!.viaNodeScript).toBe(fakeScript)
    expect(parsed!.prefixArgs).toEqual([fakeScript])

    const fakeExe = path.join(tmpDir, 'fake-native.exe')
    const fakeExeCmd = path.join(tmpDir, 'fake-native.cmd')
    await writeFile(fakeExe, 'MZ', 'utf8')
    await writeFile(
      fakeExeCmd,
      `@ECHO off\r\n"%dp0%\\fake-native.exe"   %*\r\n`,
      'utf8',
    )

    const parsedExe = await parseWindowsCmdShim(fakeExeCmd)
    expect(parsedExe).toBeDefined()
    expect(parsedExe!.file).toBe(fakeExe)
    expect(parsedExe!.prefixArgs).toEqual([])
    expect(parsedExe!.viaNodeScript).toBeUndefined()
  })

  it('enforces ARG_MAX limit before spawn', () => {
    expect(() =>
      assertArgLengthWithinLimit(['x'.repeat(25_000)], 'codex', 'win32'),
    ).toThrow(/promptVia: "stdin"/)
  })

  it('terminates timed-out process tree cleanly (§14-A #10)', async () => {
    const t0 = Date.now()
    const outcome = await spawnCli({
      toolName: 'slow-mock',
      command: process.execPath,
      args: [mockCliPath, '--sleep-ms', '8000', '--prompt', 'hang'],
      cwd: tmpDir,
      timeoutMs: 300,
    })
    expect(outcome.timedOut).toBe(true)
    expect(Date.now() - t0).toBeLessThan(4000)
  })

  it('SPEC-006 REQ-HRD-01: defaults PROBE_TIMEOUT_MS to 10000ms and supports configurable timeoutMs & env override', async () => {
    expect(PROBE_TIMEOUT_MS).toBe(10_000)
    expect(resolveProbeTimeoutMs(undefined, {})).toBe(10_000)
    expect(resolveProbeTimeoutMs(undefined, { AGENT_WRANGLER_PROBE_TIMEOUT_MS: '15000' })).toBe(
      15_000,
    )
    expect(resolveProbeTimeoutMs(undefined, { AGENT_WRANGLER_PROBE_TIMEOUT_MS: '50' })).toBe(
      MIN_PROBE_TIMEOUT_MS,
    )
    expect(resolveProbeTimeoutMs(undefined, { AGENT_WRANGLER_PROBE_TIMEOUT_MS: '9999999' })).toBe(
      MAX_PROBE_TIMEOUT_MS,
    )
    expect(resolveProbeTimeoutMs(2500, { AGENT_WRANGLER_PROBE_TIMEOUT_MS: '15000' })).toBe(2500)
    expect(resolveProbeTimeoutMs(undefined, { AGENT_WRANGLER_PROBE_TIMEOUT_MS: 'invalid' })).toBe(
      10_000,
    )

    const okProbe = await probeToolBinary(
      { name: 'node-fast', command: process.execPath },
      undefined,
      { timeoutMs: 5_000 },
    )
    expect(okProbe.ok).toBe(true)
    expect(okProbe.version).toMatch(/^v\d+\./)

    const slowScript = path.join(tmpDir, 'slow-version-probe.js')
    await writeFile(slowScript, 'setTimeout(() => console.log("1.0.0"), 5000)\n', 'utf8')
    let slowCmd = slowScript
    if (process.platform === 'win32') {
      slowCmd = path.join(tmpDir, 'slow-version-probe.cmd')
      await writeFile(
        slowCmd,
        `@ECHO off\r\n"%_prog%" "%dp0%\\slow-version-probe.js" %*\r\n`,
        'utf8',
      )
    } else {
      await writeFile(
        slowScript,
        '#!/usr/bin/env node\nsetTimeout(() => console.log("1.0.0"), 5000)\n',
        'utf8',
      )
      const { chmod } = await import('node:fs/promises')
      await chmod(slowScript, 0o755)
    }
    const timedOut = await probeToolBinary(
      { name: 'slow-cli', command: slowCmd },
      undefined,
      { timeoutMs: 250 },
    )
    expect(timedOut.ok).toBe(false)
    expect(timedOut.error).toContain('250ms')
  })
})

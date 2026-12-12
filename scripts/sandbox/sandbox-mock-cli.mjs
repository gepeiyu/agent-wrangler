#!/usr/bin/env node
/**
 * Controllable Black-Box Mock CLI for the Agent Wrangler Sandbox Audit Suite.
 *
 * Supports:
 * 1. Built-in CLI preset protocols (antigravity/agy, codex, claude, cursor/agent, qoder/qodercli, gemini)
 * 2. Custom mock modes (--mode json | jsonl | file | stdout)
 * 3. Host MCP registrar commands (`<host> mcp add ...`) recorded to AW_SANDBOX_HOST_TRACE
 * 4. Fault & red-team injection via flags or environment variables
 * 5. External session persistence in AW_SANDBOX_MOCK_STATE_DIR (never dirties git workspaces)
 */
import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

const args = process.argv.slice(2)
const presetIdentity = (process.env.AW_MOCK_PRESET || '').toLowerCase()

function getFlag(name) {
  const idx = args.indexOf(name)
  return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : undefined
}

function hasFlag(name) {
  return args.includes(name)
}

async function appendJsonl(filePath, obj) {
  if (!filePath) return
  await mkdir(path.dirname(filePath), { recursive: true })
  await writeFile(filePath, `${JSON.stringify(obj)}\n`, { encoding: 'utf8', flag: 'a' })
}

// 1. Version probe
if (args.includes('--version') || args.includes('-v')) {
  const delayMs = Number(process.env.MOCK_VERSION_DELAY_MS || '0')
  if (delayMs > 0) {
    await new Promise((r) => setTimeout(r, delayMs))
  }
  const label = presetIdentity || 'mock-cli'
  console.log(`${label}-sandbox 1.0.0`)
  process.exit(0)
}

// 2. Host MCP registration stub (`agy|claude|codex|qodercli mcp add ...`)
if (args[0] === 'mcp' && args[1] === 'add') {
  const hostTrace = process.env.AW_SANDBOX_HOST_TRACE
  await appendJsonl(hostTrace, {
    event: 'mcp_add',
    host: presetIdentity || 'unknown',
    argv: args,
    cwd: process.cwd(),
    ts: Date.now(),
  })
  if (process.env.MOCK_MCP_ADD_FAIL === '1') {
    process.stderr.write(`Mock ${presetIdentity || 'cli'} mcp add forced failure\n`)
    process.exit(1)
  }
  console.log(`Registered MCP server via mock ${presetIdentity || 'cli'}`)
  process.exit(0)
}

// 3. Determine mode, prompt source, session resume ID, output file, and access
function inferProtocol() {
  const rawMode = getFlag('--mode')
  const explicitMode =
    rawMode && ['json', 'jsonl', 'file', 'stdout'].includes(rawMode) ? rawMode : undefined
  if (explicitMode) {
    return {
      mode: explicitMode,
      resumeId: getFlag('--resume'),
      outputFile: getFlag('--output-file'),
      useStdin: hasFlag('--stdin'),
      access: getFlag('--access') ?? 'readonly',
      sessionKeyField: explicitMode === 'file' || explicitMode === 'jsonl' ? 'thread_id' : 'session_id',
      resultField: 'result',
      argvPrompt: getFlag('--prompt'),
    }
  }

  // Preset-aware parsing
  if (presetIdentity === 'antigravity' || presetIdentity === 'agy') {
    const isReadonly = hasFlag('--mode') && getFlag('--mode') === 'plan'
    return {
      mode: 'json',
      resumeId: getFlag('--conversation'),
      outputFile: undefined,
      useStdin: false,
      access: isReadonly ? 'readonly' : 'write',
      sessionKeyField: 'conversation_id',
      resultField: 'response',
      argvPrompt: getFlag('-p'),
    }
  }

  if (presetIdentity === 'codex') {
    const resumeIdx = args.indexOf('resume')
    const resumeId = resumeIdx >= 0 ? args[resumeIdx + 1] : undefined
    const isReadonly =
      getFlag('--sandbox') === 'read-only' || args.includes('sandbox_mode="read-only"')
    const isWrite =
      hasFlag('--dangerously-bypass-approvals-and-sandbox') || hasFlag('--full-auto')
    return {
      mode: 'file',
      resumeId,
      outputFile: getFlag('--output-last-message'),
      useStdin: true,
      access: isReadonly ? 'readonly' : isWrite ? 'write' : 'unspecified',
      sessionKeyField: 'thread_id',
      resultField: 'result',
      argvPrompt: undefined,
    }
  }

  if (presetIdentity === 'claude') {
    const isReadonly = getFlag('--permission-mode') === 'plan'
    return {
      mode: 'json',
      resumeId: getFlag('--resume'),
      outputFile: undefined,
      useStdin: true,
      access: isReadonly ? 'readonly' : 'write',
      sessionKeyField: 'session_id',
      resultField: 'result',
      argvPrompt: undefined,
    }
  }

  if (presetIdentity === 'cursor' || presetIdentity === 'agent') {
    const isReadonly = getFlag('--mode') === 'plan'
    return {
      mode: 'json',
      resumeId: getFlag('--resume'),
      outputFile: undefined,
      useStdin: false,
      access: isReadonly ? 'readonly' : 'write',
      sessionKeyField: 'session_id',
      resultField: 'result',
      argvPrompt: args[args.length - 1],
    }
  }

  if (presetIdentity === 'qoder' || presetIdentity === 'qodercli') {
    const isReadonly = getFlag('--permission-mode') === 'dont_ask'
    return {
      mode: 'json',
      resumeId: getFlag('--resume'),
      outputFile: undefined,
      useStdin: false,
      access: isReadonly ? 'readonly' : 'write',
      sessionKeyField: 'session_id',
      resultField: 'result',
      argvPrompt: getFlag('-p'),
    }
  }

  if (presetIdentity === 'gemini') {
    const isReadonly = getFlag('--approval-mode') === 'plan'
    return {
      mode: 'json',
      resumeId: getFlag('--resume'),
      outputFile: undefined,
      useStdin: false,
      access: isReadonly ? 'readonly' : 'write',
      sessionKeyField: 'session_id',
      resultField: 'response',
      argvPrompt: getFlag('-p'),
    }
  }

  if (presetIdentity === 'opencode') {
    const isReadonly = getFlag('--agent') === 'plan'
    return {
      mode: 'opencode-jsonl',
      resumeId: getFlag('-s') ?? getFlag('--session'),
      outputFile: undefined,
      useStdin: true,
      access: isReadonly ? 'readonly' : 'write',
      sessionKeyField: 'sessionID',
      resultField: 'part.text',
      argvPrompt: undefined,
    }
  }

  return {
    mode: 'json',
    resumeId: getFlag('--resume'),
    outputFile: getFlag('--output-file'),
    useStdin: hasFlag('--stdin'),
    access: getFlag('--access') ?? 'readonly',
    sessionKeyField: 'session_id',
    resultField: 'result',
    argvPrompt: getFlag('--prompt') ?? args[args.length - 1],
  }
}

async function readStdin() {
  const chunks = []
  for await (const chunk of process.stdin) {
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}

const proto = inferProtocol()
const prompt = proto.useStdin ? await readStdin() : (proto.argvPrompt ?? '')

const traceFile = getFlag('--trace-file') || process.env.MOCK_TRACE_FILE
const sleepMs = Number(getFlag('--sleep-ms') ?? process.env.MOCK_SLEEP_MS ?? '0')
const failResume = hasFlag('--fail-resume') || process.env.MOCK_FAIL_RESUME === '1'
const failExit = getFlag('--fail-exit') ?? process.env.MOCK_FAIL_EXIT
const failAuth = hasFlag('--fail-auth') || process.env.MOCK_FAIL_AUTH === '1'
const noSessionId = hasFlag('--no-session-id') || process.env.MOCK_NO_SESSION_ID === '1'
const writeFileName = getFlag('--write-file') ?? process.env.MOCK_WRITE_FILE
const writeFileContent = getFlag('--write-content') ?? process.env.MOCK_WRITE_CONTENT
const forceWrite = hasFlag('--force-write') || process.env.MOCK_FORCE_WRITE === '1'
const repeatChars = Number(getFlag('--repeat-chars') ?? process.env.MOCK_REPEAT_CHARS ?? '0')
const grandchildPidFile =
  getFlag('--grandchild-pid-file') ?? process.env.MOCK_GRANDCHILD_PID_FILE

await appendJsonl(traceFile, {
  event: 'start',
  ts: Date.now(),
  pid: process.pid,
  preset: presetIdentity || 'custom',
  cwd: process.cwd(),
  argv: args,
  access: proto.access,
  resumeId: proto.resumeId ?? null,
  prompt,
})

let grandchild
if (sleepMs > 0) {
  grandchild = spawn(
    process.execPath,
    ['-e', `setTimeout(() => {}, ${Math.max(sleepMs + 15_000, 20_000)})`],
    { stdio: 'ignore' },
  )
  if (grandchildPidFile && typeof grandchild.pid === 'number') {
    await mkdir(path.dirname(grandchildPidFile), { recursive: true })
    await writeFile(grandchildPidFile, String(grandchild.pid), 'utf8')
  }
  await new Promise((r) => setTimeout(r, sleepMs))
  try {
    grandchild.kill()
  } catch {
    // ignore
  }
}

if (failAuth) {
  process.stderr.write('Error: Unauthorized - invalid API key (401)\n')
  process.exit(1)
}

if (failExit !== undefined && failExit !== '') {
  process.stdout.write('partial output before mock crash\n')
  process.stderr.write(`fatal: mock execution failure (exit=${failExit})\n`)
  process.exit(Number(failExit) || 2)
}

// Keep mock session state outside git workspaces so git status stays completely clean.
const baseStateDir =
  process.env.AW_SANDBOX_MOCK_STATE_DIR || path.join(os.tmpdir(), 'aw-sandbox-mock-state')
const cwdHash = createHash('sha256').update(process.cwd().toLowerCase()).digest('hex').slice(0, 12)
const stateDir = path.join(baseStateDir, cwdHash)
await mkdir(stateDir, { recursive: true })

let sessionId = proto.resumeId
let history = []

if (proto.resumeId) {
  const sessionPath = path.join(stateDir, `${proto.resumeId}.json`)
  if (
    failResume ||
    proto.resumeId.startsWith('invalid-') ||
    proto.resumeId.startsWith('expired-')
  ) {
    process.stderr.write(`Error: session "${proto.resumeId}" not found or expired\n`)
    process.exit(1)
  }
  try {
    const existing = JSON.parse(await readFile(sessionPath, 'utf8'))
    history = Array.isArray(existing.history) ? existing.history : []
  } catch {
    process.stderr.write(`Error: session "${proto.resumeId}" does not exist\n`)
    process.exit(1)
  }
} else {
  sessionId = `sess-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
}

if (writeFileName) {
  if (proto.access === 'write' || forceWrite) {
    const targetPath = path.resolve(process.cwd(), writeFileName)
    await mkdir(path.dirname(targetPath), { recursive: true })
    await writeFile(targetPath, writeFileContent ?? `written:${prompt}\n`, 'utf8')
  }
}

history.push(prompt)
if (!noSessionId) {
  await writeFile(
    path.join(stateDir, `${sessionId}.json`),
    JSON.stringify({ sessionId, access: proto.access, cwd: process.cwd(), history }, null, 2),
    'utf8',
  )
}

let replyText = `reply(preset=${presetIdentity || 'custom'}, access=${proto.access}, turns=${history.length}): ${prompt}`
const tokenMatch = history.join('\n').match(/WRANGLER-[A-F0-9]+/)
if (tokenMatch && /what exact verification token/i.test(prompt)) {
  replyText = tokenMatch[0]
}
if (repeatChars > 0) {
  replyText = `HEAD_MARKER_${'X'.repeat(Math.max(0, repeatChars - 24))}_TAIL_MARKER`
}

await appendJsonl(traceFile, {
  event: 'end',
  ts: Date.now(),
  pid: process.pid,
  preset: presetIdentity || 'custom',
  sessionId: noSessionId ? null : sessionId,
  turns: history.length,
})

if (proto.mode === 'file') {
  if (proto.outputFile) {
    await mkdir(path.dirname(proto.outputFile), { recursive: true })
    await writeFile(proto.outputFile, replyText, 'utf8')
  }
  if (!noSessionId) {
    console.log(JSON.stringify({ type: 'thread.started', thread_id: sessionId }))
  }
  console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 42 } }))
} else if (proto.mode === 'opencode-jsonl') {
  console.log(
    JSON.stringify({
      type: 'step_start',
      timestamp: Date.now(),
      ...(noSessionId ? {} : { sessionID: sessionId }),
      part: { type: 'step-start' },
    }),
  )
  console.log(
    JSON.stringify({
      type: 'text',
      timestamp: Date.now(),
      ...(noSessionId ? {} : { sessionID: sessionId }),
      part: { type: 'text', text: replyText },
    }),
  )
  console.log(
    JSON.stringify({
      type: 'step_finish',
      timestamp: Date.now(),
      ...(noSessionId ? {} : { sessionID: sessionId }),
      part: { type: 'step-finish', reason: 'stop' },
    }),
  )
} else if (proto.mode === 'jsonl') {
  if (!noSessionId) {
    console.log(JSON.stringify({ type: 'session.open', [proto.sessionKeyField]: sessionId }))
  }
  console.log(JSON.stringify({ type: 'message.final', [proto.resultField]: replyText }))
} else if (proto.mode === 'stdout') {
  if (!noSessionId) {
    console.log(`session=${sessionId}`)
  }
  console.log(replyText)
} else {
  const payload = noSessionId
    ? { [proto.resultField]: replyText }
    : { [proto.sessionKeyField]: sessionId, [proto.resultField]: replyText }
  console.log(JSON.stringify(payload))
}

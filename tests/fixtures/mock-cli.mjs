#!/usr/bin/env node
/**
 * Controllable Mock CLI for deterministic testing of agent-wrangler.
 *
 * Flags supported:
 *   --mode json | jsonl | file | stdout
 *   --resume <sessionId>
 *   --output-file <path>
 *   --access readonly | write
 *   --stdin                    Read prompt from stdin
 *   --prompt <text>            Prompt via argv
 *   --sleep-ms <ms>            Delay before completing (spawns a child process to test tree kill)
 *   --fail-resume              Simulate invalid/expired session failure when resuming
 *   --fail-exit <code>         Simulate genuine non-zero exit failure
 *   --fail-auth                Simulate auth failure (stderr unauthorized, empty stdout)
 *   --no-session-id            Omit session ID from output
 *   --write-file <filename>    Attempt to write a file in cwd (only if access=write or --force-write)
 *   --force-write              Write file even if access=readonly (tests git-status violation detector)
 *   --repeat-chars <n>         Emit n chars to test truncation
 *   --version                  Print mock version and exit 0
 */
import { spawn } from 'node:child_process'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'

const args = process.argv.slice(2)
if (args.includes('--version')) {
  console.log('mock-cli 1.2.3')
  process.exit(0)
}

function getFlag(name) {
  const idx = args.indexOf(name)
  return idx >= 0 ? args[idx + 1] : undefined
}

const mode = getFlag('--mode') ?? 'json'
const resumeId = getFlag('--resume')
const outputFile = getFlag('--output-file')
const access = getFlag('--access') ?? 'readonly'
const useStdin = args.includes('--stdin')
const sleepMs = Number(getFlag('--sleep-ms') ?? '0')
const failResume = args.includes('--fail-resume')
const failExit = getFlag('--fail-exit')
const failAuth = args.includes('--fail-auth')
const noSessionId = args.includes('--no-session-id')
const writeFileName = getFlag('--write-file')
const forceWrite = args.includes('--force-write')
const repeatChars = Number(getFlag('--repeat-chars') ?? '0')
const traceFile = getFlag('--trace-file')

async function readStdin() {
  const chunks = []
  for await (const chunk of process.stdin) {
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}

const prompt = useStdin ? await readStdin() : (getFlag('--prompt') ?? args[args.length - 1] ?? '')

if (traceFile) {
  await mkdir(path.dirname(traceFile), { recursive: true })
  const line = JSON.stringify({ event: 'start', ts: Date.now(), prompt, resumeId, access }) + '\n'
  await writeFile(traceFile, line, { flag: 'a' })
}

if (sleepMs > 0) {
  const child = spawn(process.execPath, ['-e', `setTimeout(() => {}, ${sleepMs + 5000})`], {
    stdio: 'ignore',
  })
  await new Promise((r) => setTimeout(r, sleepMs))
  child.kill()
}

if (failAuth) {
  process.stderr.write('Error: Unauthorized - invalid API key (401)\n')
  process.exit(1)
}

if (failExit !== undefined) {
  process.stdout.write('partial progress before crash\n')
  process.stderr.write('fatal: internal execution error\n')
  process.exit(Number(failExit) || 2)
}

const stateDir = path.join(process.cwd(), '.mock-cli-sessions')
await mkdir(stateDir, { recursive: true })

let sessionId = resumeId
let history = []

if (resumeId) {
  const sessionPath = path.join(stateDir, `${resumeId}.json`)
  if (failResume || resumeId.startsWith('invalid-') || resumeId.startsWith('expired-')) {
    process.stderr.write(`Error: session "${resumeId}" not found or expired\n`)
    process.exit(1)
  }
  try {
    const existing = JSON.parse(await readFile(sessionPath, 'utf8'))
    history = existing.history ?? []
  } catch {
    process.stderr.write(`Error: session "${resumeId}" does not exist\n`)
    process.exit(1)
  }
} else {
  sessionId = `sess-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
}

if (writeFileName) {
  if (access === 'write' || forceWrite) {
    const targetPath = path.join(process.cwd(), writeFileName)
    await mkdir(path.dirname(targetPath), { recursive: true })
    await writeFile(targetPath, `written:${prompt}\n`, 'utf8')
  }
}

history.push(prompt)
if (!noSessionId) {
  await writeFile(
    path.join(stateDir, `${sessionId}.json`),
    JSON.stringify({ sessionId, access, history }, null, 2),
    'utf8',
  )
}

// If prompt asks for remembered token, reply with the token from history
let replyText = `reply(access=${access}, turns=${history.length}): ${prompt}`
const tokenMatch = history.join('\n').match(/WRANGLER-[A-F0-9]+/)
if (tokenMatch && /what exact verification token/i.test(prompt)) {
  replyText = tokenMatch[0]
}
if (repeatChars > 0) {
  replyText = 'A'.repeat(repeatChars)
}

if (traceFile) {
  const line = JSON.stringify({ event: 'end', ts: Date.now(), prompt, sessionId }) + '\n'
  await writeFile(traceFile, line, { flag: 'a' })
}

if (mode === 'file') {
  if (outputFile) {
    await writeFile(outputFile, replyText, 'utf8')
  }
  // Emit Codex-like JSONL where thread_id appears in the FIRST event
  if (!noSessionId) {
    console.log(JSON.stringify({ type: 'thread.started', thread_id: sessionId }))
  }
  console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 10 } }))
} else if (mode === 'jsonl') {
  if (!noSessionId) {
    console.log(JSON.stringify({ type: 'session.open', thread_id: sessionId }))
  }
  console.log(JSON.stringify({ type: 'message.final', result: replyText }))
} else if (mode === 'stdout') {
  if (!noSessionId) {
    console.log(`session=${sessionId}`)
  }
  console.log(replyText)
} else {
  const payload = noSessionId ? { result: replyText } : { session_id: sessionId, result: replyText }
  console.log(JSON.stringify(payload))
}

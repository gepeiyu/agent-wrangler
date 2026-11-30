import { execFile } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import type { ResolvedDefaultsConfig, ToolConfig, ToolRunRequest, ToolRunResult } from './types.js'
import { ToolRunError } from './types.js'
import { spawnCli } from './process.js'
import {
  extractResult,
  extractSessionId,
  looksLikeResumeFailure,
  renderTemplate,
  truncate,
} from './utils.js'

const execFileAsync = promisify(execFile)

function isIgnoredStatePath(file: string): boolean {
  return (
    file === '.agent-wrangler' ||
    file.startsWith('.agent-wrangler/') ||
    file === '.dsh-agent-wrangler' ||
    file.startsWith('.dsh-agent-wrangler/')
  )
}

async function captureGitStatusMap(cwd: string): Promise<Map<string, string> | null> {
  try {
    const { stdout } = await execFileAsync('git', ['status', '--porcelain=v1'], {
      cwd,
      timeout: 3000,
      windowsHide: true,
    })
    const map = new Map<string, string>()
    for (const line of stdout.split(/\r?\n/)) {
      if (line.length < 4) continue
      const status = line.slice(0, 2)
      const file = line.slice(3).trim()
      if (file) map.set(file, status)
    }
    return map
  } catch {
    return null
  }
}

export function diffGitStatus(
  before: Map<string, string> | null,
  after: Map<string, string> | null,
): string[] {
  if (!before || !after) return []
  const changed: string[] = []
  for (const [file, status] of after.entries()) {
    if (isIgnoredStatePath(file)) continue
    if (before.get(file) !== status) {
      changed.push(`${status} ${file}`)
    }
  }
  for (const file of before.keys()) {
    if (isIgnoredStatePath(file)) continue
    if (!after.has(file)) {
      changed.push(`(cleared) ${file}`)
    }
  }
  return changed
}

export async function runTool(
  cfg: ToolConfig,
  defaults: ResolvedDefaultsConfig,
  req: ToolRunRequest,
): Promise<ToolRunResult> {
  const resuming = !!req.sessionId
  let tempDir: string | undefined
  let outputFile: string | undefined

  if (cfg.result.from === 'file') {
    tempDir = await mkdtemp(path.join(os.tmpdir(), 'agent-wrangler-out-'))
    outputFile = path.join(tempDir, 'last-message.txt')
  }

  const template = resuming ? cfg.resumeTemplate : cfg.createTemplate
  const promptVia = cfg.promptVia ?? 'argv'
  const args = renderTemplate(template, {
    prompt: promptVia === 'stdin' ? undefined : req.prompt,
    sessionId: req.sessionId,
    outputFile,
    accessArgs: cfg.accessArgs?.[req.access] ?? [],
  })

  const gitBefore = req.access === 'readonly' ? await captureGitStatusMap(req.cwd) : null

  try {
    const outcome = await spawnCli({
      toolName: cfg.name,
      command: cfg.command,
      args,
      cwd: req.cwd,
      env: cfg.env ? { ...process.env, ...cfg.env } : process.env,
      stdin: promptVia === 'stdin' ? req.prompt : undefined,
      timeoutMs: cfg.timeoutMs ?? defaults.timeoutMs,
      signal: req.signal,
    })

    if (outcome.aborted) {
      throw new ToolRunError('aborted', `[${cfg.name}] aborted by caller`)
    }
    if (outcome.timedOut) {
      const limit = cfg.timeoutMs ?? defaults.timeoutMs
      throw new ToolRunError('timeout', `[${cfg.name}] timed out after ${limit}ms`)
    }
    if (outcome.code !== 0) {
      if (resuming && looksLikeResumeFailure(cfg, outcome)) {
        return { text: '', truncated: false, resumeFailed: true }
      }
      const stderrSnippet = outcome.stderr.trim().slice(0, 2000)
      const detail = stderrSnippet || outcome.stdout.trim().slice(0, 500) || '(no stderr output)'
      throw new ToolRunError(
        'exit',
        `[${cfg.name}] exited with code ${outcome.code ?? 'null'}: ${detail}`,
      )
    }

    const raw = await extractResult(cfg, outcome.stdout, outputFile)
    const { text, truncated } = truncate(raw, defaults.maxOutputChars)
    const sessionId = extractSessionId(cfg, outcome.stdout)

    let readonlyViolations: string[] | undefined
    if (req.access === 'readonly' && gitBefore !== null) {
      const gitAfter = await captureGitStatusMap(req.cwd)
      const diffs = diffGitStatus(gitBefore, gitAfter)
      if (diffs.length > 0) {
        readonlyViolations = diffs
      }
    }

    return {
      text,
      sessionId,
      truncated,
      resumeFailed: false,
      ...(readonlyViolations ? { readonlyViolations } : {}),
    }
  } finally {
    if (tempDir) {
      await rm(tempDir, { recursive: true, force: true }).catch(() => undefined)
    }
  }
}

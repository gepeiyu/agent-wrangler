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
} from './utils.js'
import { isIgnoredStatePath, parseGitStatusPorcelain } from './worktree.js'

const execFileAsync = promisify(execFile)
const MAX_DIAGNOSTIC_EXCERPT_CHARS = 8_000

function boundDiagnosticExcerpt(raw: string): string | undefined {
  const trimmed = raw.trim()
  if (trimmed.length === 0) return undefined
  if (trimmed.length <= MAX_DIAGNOSTIC_EXCERPT_CHARS) return trimmed
  const suffix = '\n...(truncated)'
  return trimmed.slice(0, MAX_DIAGNOSTIC_EXCERPT_CHARS - suffix.length) + suffix
}

async function captureGitStatusMap(cwd: string): Promise<Map<string, string> | null> {
  try {
    const { stdout } = await execFileAsync(
      'git',
      ['-c', 'core.quotepath=false', 'status', '--porcelain=v1', '-uall'],
      {
        cwd,
        timeout: 3000,
        windowsHide: true,
        shell: false,
      },
    )
    const parsed = parseGitStatusPorcelain(stdout)
    const map = new Map<string, string>()
    for (const entry of parsed.entries) {
      map.set(entry.filePath, entry.status)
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
      onSpawn: req.onSpawn,
    })

    if (outcome.aborted) {
      throw new ToolRunError('aborted', `[${cfg.name}] aborted by caller`, {
        exitCode: outcome.code,
        stdoutExcerpt: boundDiagnosticExcerpt(outcome.stdout),
        stderrExcerpt: boundDiagnosticExcerpt(outcome.stderr),
      })
    }
    if (outcome.timedOut) {
      const limit = cfg.timeoutMs ?? defaults.timeoutMs
      throw new ToolRunError('timeout', `[${cfg.name}] timed out after ${limit}ms`, {
        exitCode: outcome.code,
        stdoutExcerpt: boundDiagnosticExcerpt(outcome.stdout),
        stderrExcerpt: boundDiagnosticExcerpt(outcome.stderr),
      })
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
        {
          exitCode: outcome.code,
          stdoutExcerpt: boundDiagnosticExcerpt(outcome.stdout),
          stderrExcerpt: boundDiagnosticExcerpt(outcome.stderr),
        },
      )
    }

    const raw = await extractResult(cfg, outcome.stdout, outputFile)
    const truncated = cfg.result.from === 'file' ? false : outcome.stdoutOverflow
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
      text: raw,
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

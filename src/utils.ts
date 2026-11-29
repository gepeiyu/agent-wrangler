import { readFile } from 'node:fs/promises'
import type { ToolConfig } from './types.js'

export const ALLOWED_PLACEHOLDERS = new Set(['prompt', 'sessionId', 'outputFile', 'accessArgs'])

const PLACEHOLDER_RE = /\{\{([A-Za-z0-9_.-]+)\}\}/g

export function findPlaceholders(template: readonly string[]): string[] {
  const found: string[] = []
  for (const item of template) {
    PLACEHOLDER_RE.lastIndex = 0
    let match: RegExpExecArray | null
    while ((match = PLACEHOLDER_RE.exec(item)) !== null) {
      found.push(match[1]!)
    }
  }
  return found
}

export interface TemplateVars {
  prompt?: string
  sessionId?: string
  outputFile?: string
  accessArgs?: readonly string[]
}

export function renderTemplate(template: readonly string[], vars: TemplateVars): string[] {
  const args: string[] = []
  for (const token of template) {
    if (token === '{{accessArgs}}') {
      if (vars.accessArgs && vars.accessArgs.length > 0) {
        args.push(...vars.accessArgs)
      }
      continue
    }

    if (token.includes('{{accessArgs}}')) {
      throw new Error('Placeholder {{accessArgs}} must occupy its own template element')
    }

    if (token === '{{prompt}}') {
      if (vars.prompt === undefined) {
        throw new Error('Template requires {{prompt}} but no prompt value was supplied')
      }
      args.push(vars.prompt)
      continue
    }

    if (token === '{{sessionId}}') {
      if (!vars.sessionId) {
        throw new Error('Template requires {{sessionId}} but no sessionId was supplied')
      }
      args.push(vars.sessionId)
      continue
    }

    if (token === '{{outputFile}}') {
      if (!vars.outputFile) {
        throw new Error('Template requires {{outputFile}} but no outputFile was supplied')
      }
      args.push(vars.outputFile)
      continue
    }

    const replaced = token.replace(PLACEHOLDER_RE, (_full, name: string) => {
      if (!ALLOWED_PLACEHOLDERS.has(name)) {
        throw new Error(`Unknown template placeholder: {{${name}}}`)
      }
      if (name === 'prompt') {
        if (vars.prompt === undefined) {
          throw new Error('Template requires {{prompt}} but no prompt value was supplied')
        }
        return vars.prompt
      }
      if (name === 'sessionId') {
        if (!vars.sessionId) {
          throw new Error('Template requires {{sessionId}} but no sessionId was supplied')
        }
        return vars.sessionId
      }
      if (name === 'outputFile') {
        if (!vars.outputFile) {
          throw new Error('Template requires {{outputFile}} but no outputFile was supplied')
        }
        return vars.outputFile
      }
      throw new Error(`Unsupported inline placeholder: {{${name}}}`)
    })

    args.push(replaced)
  }

  return args
}

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

export function getByPath(obj: unknown, dotPath: string): unknown {
  if (obj === null || typeof obj !== 'object') return undefined
  const parts = dotPath.split('.').filter((p) => p.length > 0)
  if (parts.length === 0) return undefined

  let current: unknown = obj
  for (const part of parts) {
    if (FORBIDDEN_KEYS.has(part)) return undefined
    if (current === null || typeof current !== 'object') return undefined
    if (!Object.prototype.hasOwnProperty.call(current, part)) return undefined
    current = (current as Record<string, unknown>)[part]
  }
  return current
}

export function parseJsonObjects(stdout: string): Record<string, unknown>[] {
  const trimmed = stdout.trim()
  if (trimmed.length === 0) return []

  // Fast path: whole stdout is a single JSON object (or array of objects)
  try {
    const parsed: unknown = JSON.parse(trimmed)
    if (parsed !== null && typeof parsed === 'object') {
      if (Array.isArray(parsed)) {
        return parsed.filter(
          (item): item is Record<string, unknown> =>
            item !== null && typeof item === 'object' && !Array.isArray(item),
        )
      }
      return [parsed as Record<string, unknown>]
    }
  } catch {
    // Fall through to line-by-line JSONL / embedded object parsing.
  }

  const objects: Record<string, unknown>[] = []
  const lines = trimmed.split(/\r?\n/)
  for (const line of lines) {
    const candidate = line.trim()
    if (!candidate.startsWith('{') || !candidate.endsWith('}')) continue
    try {
      const parsed: unknown = JSON.parse(candidate)
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        objects.push(parsed as Record<string, unknown>)
      }
    } catch {
      // Ignore non-JSON lines.
    }
  }

  return objects
}

export async function extractResult(
  cfg: ToolConfig,
  stdout: string,
  outputFile?: string,
): Promise<string> {
  if (cfg.result.from === 'file') {
    if (outputFile) {
      try {
        const content = await readFile(outputFile, 'utf8')
        if (content.trim().length > 0) {
          return content.trim()
        }
      } catch {
        // Fallback to stdout if CLI did not write the file.
      }
    }
    return stdout.trim()
  }

  if (cfg.result.from === 'json') {
    const objects = parseJsonObjects(stdout)
    for (let i = objects.length - 1; i >= 0; i--) {
      const value = getByPath(objects[i], cfg.result.path)
      if (typeof value === 'string') {
        return value
      }
      if (value !== undefined && value !== null) {
        return typeof value === 'object' ? JSON.stringify(value, null, 2) : String(value)
      }
    }
    return stdout.trim()
  }

  return stdout.trim()
}

export function extractSessionId(cfg: ToolConfig, stdout: string): string | undefined {
  if (cfg.sessionIdPath) {
    const objects = parseJsonObjects(stdout)
    for (let i = objects.length - 1; i >= 0; i--) {
      const value = getByPath(objects[i], cfg.sessionIdPath)
      if (typeof value === 'string' && value.trim().length > 0) {
        return value.trim()
      }
    }
  }

  if (cfg.sessionIdRegex) {
    try {
      const re = new RegExp(cfg.sessionIdRegex, 'g')
      let lastMatch: string | undefined
      let match: RegExpExecArray | null
      while ((match = re.exec(stdout)) !== null) {
        if (match[1] && match[1].trim().length > 0) {
          lastMatch = match[1].trim()
        }
        if (match[0].length === 0) {
          re.lastIndex++
        }
      }
      if (lastMatch) return lastMatch
    } catch {
      // Invalid regex should already be rejected at config validation time.
    }
  }

  return undefined
}

export function truncate(
  raw: string,
  maxOutputChars: number,
): { text: string; truncated: boolean } {
  if (raw.length <= maxOutputChars) {
    return { text: raw, truncated: false }
  }

  if (maxOutputChars <= 0) {
    return { text: '', truncated: true }
  }

  const omittedApprox = raw.length - maxOutputChars
  const marker = `\n\n...[truncated ~${omittedApprox} chars]...\n\n`

  if (maxOutputChars <= marker.length + 10) {
    return {
      text: raw.slice(0, maxOutputChars),
      truncated: true,
    }
  }

  const budget = maxOutputChars - marker.length
  const headLen = Math.floor(budget * 0.6)
  const tailLen = budget - headLen
  const exactOmitted = raw.length - headLen - tailLen
  const exactMarker = `\n\n...[truncated ${exactOmitted} chars]...\n\n`

  const finalBudget = maxOutputChars - exactMarker.length
  if (finalBudget <= 0) {
    return { text: raw.slice(0, maxOutputChars), truncated: true }
  }

  const finalHead = Math.floor(finalBudget * 0.6)
  const finalTail = finalBudget - finalHead
  const text = raw.slice(0, finalHead) + exactMarker + raw.slice(raw.length - finalTail)
  return { text: text.slice(0, maxOutputChars), truncated: true }
}

const GENERIC_RESUME_FAILURE_RE =
  /(?:session|conversation|thread|chat)[\s\S]{0,80}(?:not\s+found|invalid|expired|unknown|does\s+not\s+exist|cannot\s+resume|no\s+such|missing)|(?:not\s+found|invalid|expired|no\s+such)[\s\S]{0,80}(?:session|conversation|thread|chat)/i

const NON_RESUME_ERROR_RE =
  /(?:unauthorized|authentication|not\s+logged\s+in|login\s+required|invalid\s+api\s+key|rate\s+limit|429|econnrefused|enotfound|etimedout|network\s+error|quota\s+exceeded)/i

export function looksLikeResumeFailure(
  cfg: ToolConfig,
  outcome: { stdout: string; stderr: string; code: number | null },
): boolean {
  if (outcome.code === 0) return false
  const combined = `${outcome.stderr}\n${outcome.stdout}`

  if (cfg.resumeFailurePattern) {
    try {
      const re = new RegExp(cfg.resumeFailurePattern, 'i')
      return re.test(outcome.stderr) || re.test(combined)
    } catch {
      return false
    }
  }

  if (NON_RESUME_ERROR_RE.test(outcome.stderr)) {
    return false
  }

  if (outcome.stdout.trim().length > 0) {
    return false
  }

  return GENERIC_RESUME_FAILURE_RE.test(outcome.stderr)
}

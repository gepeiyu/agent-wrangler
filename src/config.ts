import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { atomicRenameWithRetry } from './session-store.js'
import type {
  Access,
  HandoffMode,
  IsolationMode,
  RawWranglerConfig,
  RoleConfig,
  ToolConfig,
  ValidationIssue,
  ValidationResult,
  WranglerConfig,
} from './types.js'
import { ALLOWED_PLACEHOLDERS, findPlaceholders } from './utils.js'
import { canonicalizeExistingDir } from './workdir.js'

const DANGEROUS_FLAG_RE =
  /^(--dangerously-skip-permissions|--dangerously-bypass-approvals-and-sandbox|--force|--yolo|--auto|--no-sandbox|--approval-mode=yolo)$/i

const ROOT_ALLOWED_KEYS = new Set(['$schema', 'tools', 'roles', 'defaults', 'security'])
const TOOL_ALLOWED_KEYS = new Set([
  'name',
  'description',
  'command',
  'createTemplate',
  'resumeTemplate',
  'accessArgs',
  'promptVia',
  'result',
  'sessionIdPath',
  'sessionIdRegex',
  'resumeFailurePattern',
  'env',
  'timeoutMs',
])
const ACCESS_ARGS_ALLOWED_KEYS = new Set(['readonly', 'write'])
const RESULT_ALLOWED_KEYS = new Set(['from', 'path'])
const ROLE_ALLOWED_KEYS = new Set(['name', 'tool', 'sessionSlot', 'access', 'description'])
const DEFAULTS_ALLOWED_KEYS = new Set([
  'resume',
  'timeoutMs',
  'maxOutputChars',
  'maxConcurrentPerWorkdir',
  'defaultIsolation',
  'injectWranglerMd',
  'maxWranglerMdChars',
  'maxSummaryChars',
  'jobRetentionHours',
  'reportRetentionHours',
  'defaultHandoffMode',
  'maxHandoffChars',
  'taskRetentionHours',
])
const SECURITY_ALLOWED_KEYS = new Set(['allowedRoots'])

function checkUnknownKeys(
  obj: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  prefix: string,
  issues: ValidationIssue[],
): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      issues.push({
        path: prefix ? `${prefix}.${key}` : key,
        message: `Unknown configuration property "${key}" (not allowed by config.schema.json)`,
      })
    }
  }
}

function findDangerousFlags(args: readonly string[]): Array<{ index: number; flag: string }> {
  const hits: Array<{ index: number; flag: string }> = []
  for (let i = 0; i < args.length; i++) {
    const el = args[i]!
    if (DANGEROUS_FLAG_RE.test(el)) {
      hits.push({ index: i, flag: el })
    } else if (
      el.toLowerCase() === '--approval-mode' &&
      args[i + 1]?.toLowerCase() === 'yolo'
    ) {
      hits.push({ index: i, flag: `${el} ${args[i + 1]!}` })
    }
  }
  return hits
}

const DESCRIPTION_WARN_LENGTH = 200
const DEFAULT_MAX_CONCURRENT_PER_WORKDIR = 4
const DEFAULT_INJECT_WRANGLER_MD = true
const DEFAULT_MAX_WRANGLER_MD_CHARS = 4_000
const MIN_WRANGLER_MD_CHARS = 200
const DEFAULT_MAX_SUMMARY_CHARS = 4_000
const MIN_SUMMARY_CHARS = 200
const DEFAULT_JOB_RETENTION_HOURS = 168
const DEFAULT_REPORT_RETENTION_HOURS = 168
const DEFAULT_HANDOFF_MODE: HandoffMode = 'excerpt'
const DEFAULT_MAX_HANDOFF_CHARS = 3_000
const MIN_HANDOFF_CHARS = 200
const DEFAULT_TASK_RETENTION_HOURS = 720

export class ConfigValidationError extends Error {
  constructor(
    public readonly issues: ValidationIssue[],
    message?: string,
  ) {
    const formatted =
      message ??
      `Invalid agent-wrangler config:\n${issues.map((i) => `- ${i.path}: ${i.message}`).join('\n')}`
    super(formatted)
    this.name = 'ConfigValidationError'
  }
}

export class ConfigNotFoundError extends Error {
  constructor(public readonly configPath: string) {
    super(`Config file not found: ${configPath}`)
    this.name = 'ConfigNotFoundError'
  }
}

export function getPrimaryConfigPath(): string {
  return path.join(os.homedir(), '.agent-wrangler', 'config.json')
}

export async function resolveConfigPath(explicitPath?: string): Promise<string> {
  if (explicitPath && explicitPath.trim().length > 0) {
    return path.resolve(explicitPath)
  }
  const envPath = process.env.AGENT_WRANGLER_CONFIG?.trim()
  if (envPath && envPath.length > 0) {
    return path.resolve(envPath)
  }
  return getPrimaryConfigPath()
}

export async function getConfigMtimeMs(configPath: string): Promise<number | null> {
  try {
    const info = await stat(configPath)
    return info.mtimeMs
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return null
    }
    throw err
  }
}

export async function getConfigFingerprint(configPath: string): Promise<string | null> {
  try {
    const info = await stat(configPath)
    return `${info.mtimeMs}:${info.size}:${info.ino}:${info.ctimeMs}`
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return null
    }
    throw err
  }
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function isPositiveInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v > 0
}

function isStringArray(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((item) => typeof item === 'string')
}

function countCaptureGroups(pattern: string): number {
  let count = 0
  let escaped = false
  let inClass = false
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!
    if (escaped) {
      escaped = false
      continue
    }
    if (ch === '\\') {
      escaped = true
      continue
    }
    if (inClass) {
      if (ch === ']') inClass = false
      continue
    }
    if (ch === '[') {
      inClass = true
      continue
    }
    if (ch === '(') {
      const next = pattern[i + 1]
      if (next !== '?') {
        count++
      } else {
        const next2 = pattern[i + 2]
        // Named capture group (?<name>...) counts as a capture group
        if (next2 === '<' && pattern[i + 3] !== '=' && pattern[i + 3] !== '!') {
          count++
        }
      }
    }
  }
  return count
}

export interface ValidateConfigOptions {
  /** Skip checking whether allowedRoots exist on disk (useful for pure draft validation). */
  skipFilesystemCheck?: boolean
}

export async function validateConfig(
  raw: unknown,
  options: ValidateConfigOptions = {},
): Promise<ValidationResult> {
  const issues: ValidationIssue[] = []
  const warnings: string[] = []

  if (!isPlainObject(raw)) {
    throw new ConfigValidationError([{ path: '$', message: 'Config root must be a JSON object' }])
  }
  checkUnknownKeys(raw, ROOT_ALLOWED_KEYS, '', issues)

  // ── tools ──
  const toolsRaw = raw.tools
  const tools: ToolConfig[] = []
  const toolsByName: Record<string, ToolConfig> = {}

  if (!Array.isArray(toolsRaw) || toolsRaw.length === 0) {
    issues.push({ path: 'tools', message: 'Must be a non-empty array of tool definitions' })
  } else {
    const seenToolNames = new Set<string>()
    for (let idx = 0; idx < toolsRaw.length; idx++) {
      const prefix = `tools[${idx}]`
      const item = toolsRaw[idx]
      if (!isPlainObject(item)) {
        issues.push({ path: prefix, message: 'Tool entry must be an object' })
        continue
      }
      checkUnknownKeys(item, TOOL_ALLOWED_KEYS, prefix, issues)

      const name = typeof item.name === 'string' ? item.name.trim() : ''
      if (!name) {
        issues.push({ path: `${prefix}.name`, message: 'Must be a non-empty string' })
      } else if (seenToolNames.has(name)) {
        issues.push({ path: `${prefix}.name`, message: `Duplicate tool name "${name}"` })
      } else {
        seenToolNames.add(name)
      }

      const description = typeof item.description === 'string' ? item.description.trim() : ''
      if (!description) {
        issues.push({
          path: `${prefix}.description`,
          message: 'Must be a non-empty string',
        })
      } else if (description.length > DESCRIPTION_WARN_LENGTH) {
        warnings.push(
          `${prefix}.description is ${description.length} chars (> ${DESCRIPTION_WARN_LENGTH}); concise descriptions improve dispatch accuracy`,
        )
      }

      const command = typeof item.command === 'string' ? item.command.trim() : ''
      if (!command) {
        issues.push({ path: `${prefix}.command`, message: 'Must be a non-empty string' })
      }

      const promptViaRaw = item.promptVia ?? 'argv'
      const promptVia =
        promptViaRaw === 'argv' || promptViaRaw === 'stdin' ? promptViaRaw : undefined
      if (!promptVia) {
        issues.push({ path: `${prefix}.promptVia`, message: 'Must be "argv" or "stdin"' })
      }

      // result extractor
      let resultCfg: ToolConfig['result'] | undefined
      if (!isPlainObject(item.result)) {
        issues.push({ path: `${prefix}.result`, message: 'Must be an object with "from"' })
      } else {
        checkUnknownKeys(item.result, RESULT_ALLOWED_KEYS, `${prefix}.result`, issues)
        const from = item.result.from
        if (from === 'stdout') {
          resultCfg = { from: 'stdout' }
        } else if (from === 'file') {
          resultCfg = { from: 'file' }
        } else if (from === 'json') {
          const jsonPath = typeof item.result.path === 'string' ? item.result.path.trim() : ''
          if (!jsonPath) {
            issues.push({
              path: `${prefix}.result.path`,
              message: 'Required non-empty string when result.from is "json"',
            })
          } else {
            resultCfg = { from: 'json', path: jsonPath }
          }
        } else {
          issues.push({
            path: `${prefix}.result.from`,
            message: 'Must be "stdout", "json", or "file"',
          })
        }
      }

      // createTemplate & resumeTemplate
      const createTemplate = isStringArray(item.createTemplate) ? item.createTemplate : undefined
      if (!createTemplate) {
        issues.push({
          path: `${prefix}.createTemplate`,
          message: 'Must be an array of strings',
        })
      }

      const resumeTemplate = isStringArray(item.resumeTemplate) ? item.resumeTemplate : undefined
      if (!resumeTemplate) {
        issues.push({
          path: `${prefix}.resumeTemplate`,
          message: 'Must be an array of strings',
        })
      }

      let usesAccessArgs = false
      const validateTemplate = (
        tpl: string[],
        kind: 'createTemplate' | 'resumeTemplate',
      ) => {
        const tplPath = `${prefix}.${kind}`
        const placeholders = findPlaceholders(tpl)
        for (const ph of placeholders) {
          if (!ALLOWED_PLACEHOLDERS.has(ph)) {
            issues.push({
              path: tplPath,
              message: `Unknown placeholder "{{${ph}}}"`,
            })
          }
        }

        for (let tIdx = 0; tIdx < tpl.length; tIdx++) {
          const el = tpl[tIdx]!
          if (el.includes('{{accessArgs}}') && el !== '{{accessArgs}}') {
            issues.push({
              path: `${tplPath}[${tIdx}]`,
              message: '{{accessArgs}} must occupy its own template element',
            })
          }
        }
        for (const hit of findDangerousFlags(tpl)) {
          warnings.push(
            `${tplPath}[${hit.index}] contains permission-bypass flag "${hit.flag}" outside accessArgs.write`,
          )
        }

        if (placeholders.includes('accessArgs')) {
          usesAccessArgs = true
        }

        const promptCount = placeholders.filter((p) => p === 'prompt').length
        if (promptVia === 'stdin') {
          if (promptCount > 0) {
            issues.push({
              path: tplPath,
              message: 'Must not contain {{prompt}} when promptVia is "stdin"',
            })
          }
        } else if (promptVia === 'argv') {
          if (promptCount === 0) {
            issues.push({
              path: tplPath,
              message: 'Must contain {{prompt}} when promptVia is "argv"',
            })
          } else if (promptCount > 1) {
            issues.push({
              path: tplPath,
              message: 'Must not contain {{prompt}} more than once',
            })
          }
        }

        const hasSessionId = placeholders.includes('sessionId')
        if (kind === 'createTemplate' && hasSessionId) {
          issues.push({
            path: tplPath,
            message: '{{sessionId}} is not allowed in createTemplate',
          })
        }
        if (kind === 'resumeTemplate' && !hasSessionId) {
          issues.push({
            path: tplPath,
            message: 'resumeTemplate must contain {{sessionId}}',
          })
        }

        const hasOutputFile = placeholders.includes('outputFile')
        if (resultCfg?.from === 'file') {
          if (!hasOutputFile) {
            issues.push({
              path: tplPath,
              message: '{{outputFile}} is required when result.from is "file"',
            })
          }
        } else if (resultCfg && hasOutputFile) {
          issues.push({
            path: tplPath,
            message: '{{outputFile}} is only allowed when result.from is "file"',
          })
        }
      }

      if (createTemplate) validateTemplate(createTemplate, 'createTemplate')
      if (resumeTemplate) validateTemplate(resumeTemplate, 'resumeTemplate')

      // accessArgs
      let accessArgs: ToolConfig['accessArgs']
      if (item.accessArgs !== undefined) {
        if (!isPlainObject(item.accessArgs)) {
          issues.push({ path: `${prefix}.accessArgs`, message: 'Must be an object' })
        } else {
          checkUnknownKeys(item.accessArgs, ACCESS_ARGS_ALLOWED_KEYS, `${prefix}.accessArgs`, issues)
          const ro = item.accessArgs.readonly
          const wr = item.accessArgs.write
          if (!isStringArray(ro)) {
            issues.push({
              path: `${prefix}.accessArgs.readonly`,
              message: 'Must be an array of strings',
            })
          }
          if (!isStringArray(wr)) {
            issues.push({
              path: `${prefix}.accessArgs.write`,
              message: 'Must be an array of strings',
            })
          }
          if (isStringArray(ro) && isStringArray(wr)) {
            accessArgs = { readonly: ro, write: wr }
            for (const hit of findDangerousFlags(ro)) {
              warnings.push(
                `${prefix}.accessArgs.readonly contains permission-bypass flag "${hit.flag}"`,
              )
            }
            for (const hit of findDangerousFlags(wr)) {
              warnings.push(
                `${prefix}.accessArgs.write enables permission-bypass flag "${hit.flag}" — ensure allowedRoots and role access are properly scoped`,
              )
            }
          }
        }
      } else if (usesAccessArgs) {
        issues.push({
          path: `${prefix}.accessArgs`,
          message: 'Required with both "readonly" and "write" keys when template uses {{accessArgs}}',
        })
      }

      // sessionIdPath / sessionIdRegex
      const sessionIdPath =
        typeof item.sessionIdPath === 'string' && item.sessionIdPath.trim().length > 0
          ? item.sessionIdPath.trim()
          : undefined
      const sessionIdRegex =
        typeof item.sessionIdRegex === 'string' && item.sessionIdRegex.trim().length > 0
          ? item.sessionIdRegex.trim()
          : undefined

      if (item.sessionIdPath !== undefined && !sessionIdPath) {
        issues.push({
          path: `${prefix}.sessionIdPath`,
          message: 'Must be a non-empty string if provided',
        })
      }
      if (item.sessionIdRegex !== undefined && !sessionIdRegex) {
        issues.push({
          path: `${prefix}.sessionIdRegex`,
          message: 'Must be a non-empty string if provided',
        })
      }
      if (!sessionIdPath && !sessionIdRegex) {
        issues.push({
          path: `${prefix}.sessionIdPath`,
          message: 'At least one of sessionIdPath or sessionIdRegex must be provided',
        })
      }
      if (sessionIdRegex) {
        try {
          new RegExp(sessionIdRegex)
          if (countCaptureGroups(sessionIdRegex) < 1) {
            issues.push({
              path: `${prefix}.sessionIdRegex`,
              message: 'Regex must contain at least one capture group',
            })
          }
        } catch (err) {
          issues.push({
            path: `${prefix}.sessionIdRegex`,
            message: `Invalid regular expression: ${err instanceof Error ? err.message : String(err)}`,
          })
        }
      }

      // resumeFailurePattern
      let resumeFailurePattern: string | undefined
      if (item.resumeFailurePattern !== undefined) {
        if (typeof item.resumeFailurePattern !== 'string' || item.resumeFailurePattern.trim().length === 0) {
          issues.push({
            path: `${prefix}.resumeFailurePattern`,
            message: 'Must be a non-empty regex string if provided',
          })
        } else {
          try {
            new RegExp(item.resumeFailurePattern)
            resumeFailurePattern = item.resumeFailurePattern
          } catch (err) {
            issues.push({
              path: `${prefix}.resumeFailurePattern`,
              message: `Invalid regular expression: ${err instanceof Error ? err.message : String(err)}`,
            })
          }
        }
      }

      // env
      let env: Record<string, string> | undefined
      if (item.env !== undefined) {
        if (!isPlainObject(item.env)) {
          issues.push({ path: `${prefix}.env`, message: 'Must be a string-to-string map' })
        } else {
          env = {}
          for (const [k, v] of Object.entries(item.env)) {
            if (typeof v !== 'string') {
              issues.push({ path: `${prefix}.env.${k}`, message: 'Environment value must be a string' })
            } else {
              env[k] = v
            }
          }
        }
      }

      // timeoutMs
      let timeoutMs: number | undefined
      if (item.timeoutMs !== undefined) {
        if (!isPositiveInt(item.timeoutMs)) {
          issues.push({ path: `${prefix}.timeoutMs`, message: 'Must be a positive integer' })
        } else {
          timeoutMs = item.timeoutMs
        }
      }

      if (name && description && command && createTemplate && resumeTemplate && resultCfg && promptVia) {
        const toolObj: ToolConfig = {
          name,
          description,
          command,
          createTemplate,
          resumeTemplate,
          promptVia,
          result: resultCfg,
          ...(accessArgs ? { accessArgs } : {}),
          ...(sessionIdPath ? { sessionIdPath } : {}),
          ...(sessionIdRegex ? { sessionIdRegex } : {}),
          ...(resumeFailurePattern ? { resumeFailurePattern } : {}),
          ...(env ? { env } : {}),
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        }
        tools.push(toolObj)
        toolsByName[name] = toolObj
      }
    }
  }

  // ── roles ──
  const rolesRaw = raw.roles
  const roles: RoleConfig[] = []
  const rolesByName: Record<string, RoleConfig> = {}
  const slotBindings = new Map<string, { tool: string; access: Access; firstRole: string }>()

  if (!Array.isArray(rolesRaw) || rolesRaw.length === 0) {
    issues.push({ path: 'roles', message: 'Must be a non-empty array of role definitions' })
  } else {
    const seenRoleNames = new Set<string>()
    for (let idx = 0; idx < rolesRaw.length; idx++) {
      const prefix = `roles[${idx}]`
      const item = rolesRaw[idx]
      if (!isPlainObject(item)) {
        issues.push({ path: prefix, message: 'Role entry must be an object' })
        continue
      }
      checkUnknownKeys(item, ROLE_ALLOWED_KEYS, prefix, issues)

      const name = typeof item.name === 'string' ? item.name.trim() : ''
      if (!name) {
        issues.push({ path: `${prefix}.name`, message: 'Must be a non-empty string' })
      } else if (seenRoleNames.has(name)) {
        issues.push({ path: `${prefix}.name`, message: `Duplicate role name "${name}"` })
      } else {
        seenRoleNames.add(name)
      }

      const tool = typeof item.tool === 'string' ? item.tool.trim() : ''
      if (!tool) {
        issues.push({ path: `${prefix}.tool`, message: 'Must be a non-empty string' })
      } else if (!toolsByName[tool]) {
        issues.push({ path: `${prefix}.tool`, message: `References unknown tool "${tool}"` })
      }

      const sessionSlot = typeof item.sessionSlot === 'string' ? item.sessionSlot.trim() : ''
      if (!sessionSlot) {
        issues.push({ path: `${prefix}.sessionSlot`, message: 'Must be a non-empty string' })
      }

      const access = item.access === 'readonly' || item.access === 'write' ? item.access : undefined
      if (!access) {
        issues.push({ path: `${prefix}.access`, message: 'Must be "readonly" or "write"' })
      }

      const description = typeof item.description === 'string' ? item.description.trim() : ''
      if (!description) {
        issues.push({
          path: `${prefix}.description`,
          message: 'Must be a non-empty string',
        })
      } else if (description.length > DESCRIPTION_WARN_LENGTH) {
        warnings.push(
          `${prefix}.description is ${description.length} chars (> ${DESCRIPTION_WARN_LENGTH}); keep role descriptions concise`,
        )
      }

      if (sessionSlot && tool && access) {
        const existing = slotBindings.get(sessionSlot)
        if (existing) {
          if (existing.tool !== tool || existing.access !== access) {
            issues.push({
              path: `${prefix}.sessionSlot`,
              message: `Slot "${sessionSlot}" is already bound by role "${existing.firstRole}" to (${existing.tool}, ${existing.access}); cannot bind to (${tool}, ${access})`,
            })
          }
        } else {
          slotBindings.set(sessionSlot, { tool, access, firstRole: name || prefix })
        }
      }

      if (name && tool && sessionSlot && access && description) {
        const roleObj: RoleConfig = { name, tool, sessionSlot, access, description }
        roles.push(roleObj)
        rolesByName[name] = roleObj
      }
    }
  }

  // ── defaults ──
  let resume = true
  let timeoutMs = 1_800_000
  let maxOutputChars = 20_000
  let maxConcurrentPerWorkdir = DEFAULT_MAX_CONCURRENT_PER_WORKDIR
  let defaultIsolation: IsolationMode = 'none'
  let injectWranglerMd = DEFAULT_INJECT_WRANGLER_MD
  let maxWranglerMdChars = DEFAULT_MAX_WRANGLER_MD_CHARS
  let maxSummaryChars = DEFAULT_MAX_SUMMARY_CHARS
  let jobRetentionHours = DEFAULT_JOB_RETENTION_HOURS
  let reportRetentionHours = DEFAULT_REPORT_RETENTION_HOURS
  let defaultHandoffMode: HandoffMode = DEFAULT_HANDOFF_MODE
  let maxHandoffChars = DEFAULT_MAX_HANDOFF_CHARS
  let taskRetentionHours = DEFAULT_TASK_RETENTION_HOURS
  let hasValidMaxOutputChars = false

  if (!isPlainObject(raw.defaults)) {
    issues.push({ path: 'defaults', message: 'Must be an object' })
  } else {
    checkUnknownKeys(raw.defaults, DEFAULTS_ALLOWED_KEYS, 'defaults', issues)
    if (typeof raw.defaults.resume !== 'boolean') {
      issues.push({ path: 'defaults.resume', message: 'Must be a boolean' })
    } else {
      resume = raw.defaults.resume
    }

    if (!isPositiveInt(raw.defaults.timeoutMs)) {
      issues.push({ path: 'defaults.timeoutMs', message: 'Must be a positive integer' })
    } else {
      timeoutMs = raw.defaults.timeoutMs
    }

    if (!isPositiveInt(raw.defaults.maxOutputChars)) {
      issues.push({ path: 'defaults.maxOutputChars', message: 'Must be a positive integer' })
    } else {
      maxOutputChars = raw.defaults.maxOutputChars
      hasValidMaxOutputChars = true
    }

    if (raw.defaults.maxConcurrentPerWorkdir !== undefined) {
      if (!isPositiveInt(raw.defaults.maxConcurrentPerWorkdir)) {
        issues.push({
          path: 'defaults.maxConcurrentPerWorkdir',
          message: 'Must be a positive integer if provided',
        })
      } else {
        maxConcurrentPerWorkdir = raw.defaults.maxConcurrentPerWorkdir
      }
    }

    if (raw.defaults.defaultIsolation !== undefined) {
      if (raw.defaults.defaultIsolation !== 'none' && raw.defaults.defaultIsolation !== 'worktree') {
        issues.push({
          path: 'defaults.defaultIsolation',
          message: 'Must be "none" or "worktree" if provided',
        })
      } else {
        defaultIsolation = raw.defaults.defaultIsolation
      }
    }

    if (raw.defaults.injectWranglerMd !== undefined) {
      if (typeof raw.defaults.injectWranglerMd !== 'boolean') {
        issues.push({
          path: 'defaults.injectWranglerMd',
          message: 'Must be a boolean if provided',
        })
      } else {
        injectWranglerMd = raw.defaults.injectWranglerMd
      }
    }

    if (raw.defaults.maxWranglerMdChars !== undefined) {
      if (
        !isPositiveInt(raw.defaults.maxWranglerMdChars) ||
        raw.defaults.maxWranglerMdChars < MIN_WRANGLER_MD_CHARS
      ) {
        issues.push({
          path: 'defaults.maxWranglerMdChars',
          message: `Must be an integer >= ${MIN_WRANGLER_MD_CHARS} if provided`,
        })
      } else {
        maxWranglerMdChars = raw.defaults.maxWranglerMdChars
      }
    }

    if (raw.defaults.maxSummaryChars !== undefined) {
      if (
        !isPositiveInt(raw.defaults.maxSummaryChars) ||
        raw.defaults.maxSummaryChars < MIN_SUMMARY_CHARS
      ) {
        issues.push({
          path: 'defaults.maxSummaryChars',
          message: `Must be an integer >= ${MIN_SUMMARY_CHARS} if provided`,
        })
      } else if (hasValidMaxOutputChars && raw.defaults.maxSummaryChars > maxOutputChars) {
        issues.push({
          path: 'defaults.maxSummaryChars',
          message: `Must be <= defaults.maxOutputChars (${maxOutputChars})`,
        })
      } else {
        maxSummaryChars = raw.defaults.maxSummaryChars
      }
    } else if (hasValidMaxOutputChars) {
      maxSummaryChars = Math.min(DEFAULT_MAX_SUMMARY_CHARS, maxOutputChars)
    }

    if (raw.defaults.jobRetentionHours !== undefined) {
      if (!isPositiveInt(raw.defaults.jobRetentionHours)) {
        issues.push({
          path: 'defaults.jobRetentionHours',
          message: 'Must be an integer >= 1 if provided',
        })
      } else {
        jobRetentionHours = raw.defaults.jobRetentionHours
      }
    }

    if (raw.defaults.reportRetentionHours !== undefined) {
      if (!isPositiveInt(raw.defaults.reportRetentionHours)) {
        issues.push({
          path: 'defaults.reportRetentionHours',
          message: 'Must be an integer >= 1 if provided',
        })
      } else {
        reportRetentionHours = raw.defaults.reportRetentionHours
      }
    }

    if (raw.defaults.defaultHandoffMode !== undefined) {
      if (
        raw.defaults.defaultHandoffMode !== 'excerpt' &&
        raw.defaults.defaultHandoffMode !== 'pointer' &&
        raw.defaults.defaultHandoffMode !== 'none'
      ) {
        issues.push({
          path: 'defaults.defaultHandoffMode',
          message: 'Must be "excerpt", "pointer", or "none" if provided',
        })
      } else {
        defaultHandoffMode = raw.defaults.defaultHandoffMode
      }
    }

    if (raw.defaults.maxHandoffChars !== undefined) {
      if (
        !isPositiveInt(raw.defaults.maxHandoffChars) ||
        raw.defaults.maxHandoffChars < MIN_HANDOFF_CHARS
      ) {
        issues.push({
          path: 'defaults.maxHandoffChars',
          message: `Must be an integer >= ${MIN_HANDOFF_CHARS} if provided`,
        })
      } else if (hasValidMaxOutputChars && raw.defaults.maxHandoffChars > maxOutputChars) {
        issues.push({
          path: 'defaults.maxHandoffChars',
          message: `Must be <= defaults.maxOutputChars (${maxOutputChars})`,
        })
      } else {
        maxHandoffChars = raw.defaults.maxHandoffChars
      }
    } else if (hasValidMaxOutputChars) {
      maxHandoffChars = Math.min(DEFAULT_MAX_HANDOFF_CHARS, maxOutputChars)
    }

    if (raw.defaults.taskRetentionHours !== undefined) {
      if (!isPositiveInt(raw.defaults.taskRetentionHours)) {
        issues.push({
          path: 'defaults.taskRetentionHours',
          message: 'Must be an integer >= 1 if provided',
        })
      } else {
        taskRetentionHours = raw.defaults.taskRetentionHours
      }
    }
  }

  // ── security ──
  const allowedRoots: string[] = []
  const canonicalAllowedRoots: string[] = []
  if (!isPlainObject(raw.security)) {
    issues.push({ path: 'security', message: 'Must be an object' })
  } else {
    checkUnknownKeys(raw.security, SECURITY_ALLOWED_KEYS, 'security', issues)
    if (!Array.isArray(raw.security.allowedRoots) || raw.security.allowedRoots.length === 0) {
      issues.push({
        path: 'security.allowedRoots',
        message: 'Must be a non-empty array of existing absolute directory paths',
      })
    } else {
      for (let idx = 0; idx < raw.security.allowedRoots.length; idx++) {
        const rootPath = raw.security.allowedRoots[idx]
        const rootField = `security.allowedRoots[${idx}]`
        if (typeof rootPath !== 'string' || rootPath.trim().length === 0) {
          issues.push({ path: rootField, message: 'Must be a non-empty absolute path string' })
          continue
        }
        if (!path.isAbsolute(rootPath)) {
          issues.push({ path: rootField, message: `Must be an absolute path: ${rootPath}` })
          continue
        }
        allowedRoots.push(rootPath)
        if (options.skipFilesystemCheck) {
          canonicalAllowedRoots.push(path.resolve(rootPath))
        } else {
          try {
            const canonical = await canonicalizeExistingDir(rootPath, rootField)
            canonicalAllowedRoots.push(canonical)
          } catch (err) {
            issues.push({
              path: rootField,
              message: err instanceof Error ? err.message : String(err),
            })
          }
        }
      }
    }
  }

  if (issues.length > 0) {
    throw new ConfigValidationError(issues)
  }

  return {
    config: {
      tools,
      roles,
      defaults: {
        resume,
        timeoutMs,
        maxOutputChars,
        maxConcurrentPerWorkdir,
        defaultIsolation,
        injectWranglerMd,
        maxWranglerMdChars,
        maxSummaryChars,
        jobRetentionHours,
        reportRetentionHours,
        defaultHandoffMode,
        maxHandoffChars,
        taskRetentionHours,
      },
      security: {
        allowedRoots,
        canonicalAllowedRoots,
      },
      toolsByName,
      rolesByName,
    },
    warnings,
  }
}

export async function loadConfig(explicitPath?: string): Promise<{
  configPath: string
  raw: RawWranglerConfig
  config: WranglerConfig
  warnings: string[]
}> {
  const configPath = await resolveConfigPath(explicitPath)
  let text: string
  try {
    text = await readFile(configPath, 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      throw new ConfigNotFoundError(configPath)
    }
    throw err
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (err) {
    throw new ConfigValidationError([
      {
        path: '$',
        message: `Invalid JSON in ${configPath}: ${err instanceof Error ? err.message : String(err)}`,
      },
    ])
  }

  const { config, warnings } = await validateConfig(parsed)
  return {
    configPath,
    raw: parsed as RawWranglerConfig,
    config,
    warnings,
  }
}

export interface SaveConfigOptions {
  /** When true and configPath already exists, atomically copy the existing file to `${configPath}.bak` before replacing it. */
  backup?: boolean
}

export async function saveConfig(
  raw: RawWranglerConfig,
  explicitPath?: string,
  options: SaveConfigOptions = {},
): Promise<{
  configPath: string
  config: WranglerConfig
  warnings: string[]
  backupPath?: string
}> {
  const { config, warnings } = await validateConfig(raw)
  const configPath = await resolveConfigPath(explicitPath)
  const dir = path.dirname(configPath)
  await mkdir(dir, { recursive: true })

  let backupPath: string | undefined
  if (options.backup) {
    let existingBytes: Buffer | undefined
    try {
      existingBytes = await readFile(configPath)
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        throw err
      }
    }
    if (existingBytes !== undefined) {
      const targetBackupPath = `${configPath}.bak`
      const tmpBackupPath = path.join(dir, `.config.bak.${randomBytes(6).toString('hex')}.tmp`)
      try {
        await writeFile(tmpBackupPath, existingBytes)
        await atomicRenameWithRetry(tmpBackupPath, targetBackupPath)
        backupPath = targetBackupPath
      } catch (err) {
        await rm(tmpBackupPath, { force: true }).catch(() => undefined)
        throw err
      }
    }
  }

  const payload = JSON.stringify(raw, null, 2) + '\n'
  const tmpPath = path.join(dir, `.config.${randomBytes(6).toString('hex')}.tmp`)
  try {
    await writeFile(tmpPath, payload, 'utf8')
    await atomicRenameWithRetry(tmpPath, configPath)
  } catch (err) {
    await rm(tmpPath, { force: true }).catch(() => undefined)
    throw err
  }

  return { configPath, config, warnings, ...(backupPath ? { backupPath } : {}) }
}

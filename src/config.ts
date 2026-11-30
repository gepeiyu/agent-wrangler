import { access, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import type {
  Access,
  PluginConfig,
  RawPluginConfig,
  RoleConfig,
  ToolConfig,
  ValidationIssue,
  ValidationResult,
} from './types.js'
import { ALLOWED_PLACEHOLDERS, findPlaceholders } from './utils.js'
import { canonicalizeExistingDir } from './workdir.js'

const DANGEROUS_FLAG_RE =
  /^(--dangerously-skip-permissions|--dangerously-bypass-approvals-and-sandbox|--force|--yolo|--no-sandbox)$/i

const DESCRIPTION_WARN_LENGTH = 200
const DEFAULT_MAX_CONCURRENT_PER_WORKDIR = 4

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

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath)
    return true
  } catch {
    return false
  }
}

export function getPrimaryConfigPath(): string {
  return path.join(os.homedir(), '.agent-wrangler', 'config.json')
}

export function getLegacyConfigPath(): string {
  const envHome = process.env.DSH_HOME?.trim()
  const dshHome = envHome && envHome.length > 0 ? path.resolve(envHome) : path.join(os.homedir(), '.dsh')
  return path.join(dshHome, 'plugins', 'dsh-agent-wrangler', 'config.json')
}

export interface ResolveConfigPathOptions {
  /** When true, always resolve default path to ~/.agent-wrangler/config.json instead of falling back to legacy DSH path. */
  forWrite?: boolean
}

export async function resolveConfigPath(
  explicitPath?: string,
  options: ResolveConfigPathOptions = {},
): Promise<string> {
  if (explicitPath && explicitPath.trim().length > 0) {
    return path.resolve(explicitPath)
  }
  const primaryEnv = process.env.AGENT_WRANGLER_CONFIG?.trim()
  if (primaryEnv && primaryEnv.length > 0) {
    return path.resolve(primaryEnv)
  }
  const legacyEnv = process.env.DSH_AGENT_WRANGLER_CONFIG?.trim()
  if (legacyEnv && legacyEnv.length > 0) {
    return path.resolve(legacyEnv)
  }

  const primaryPath = getPrimaryConfigPath()
  if (options.forWrite) {
    return primaryPath
  }

  if (await fileExists(primaryPath)) {
    return primaryPath
  }

  const legacyPath = getLegacyConfigPath()
  if (await fileExists(legacyPath)) {
    return legacyPath
  }

  return primaryPath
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
          message: 'Must be a non-empty string (§6.5)',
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
          if (DANGEROUS_FLAG_RE.test(el)) {
            warnings.push(
              `${tplPath}[${tIdx}] contains permission-bypass flag "${el}" outside accessArgs.write`,
            )
          }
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
            for (const flag of ro) {
              if (DANGEROUS_FLAG_RE.test(flag)) {
                warnings.push(
                  `${prefix}.accessArgs.readonly contains permission-bypass flag "${flag}"`,
                )
              }
            }
            for (const flag of wr) {
              if (DANGEROUS_FLAG_RE.test(flag)) {
                warnings.push(
                  `${prefix}.accessArgs.write enables permission-bypass flag "${flag}" — ensure allowedRoots and role access are properly scoped`,
                )
              }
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
          message: 'Must be a non-empty string (§6.5)',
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

  if (!isPlainObject(raw.defaults)) {
    issues.push({ path: 'defaults', message: 'Must be an object' })
  } else {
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
  }

  // ── security ──
  const allowedRoots: string[] = []
  const canonicalAllowedRoots: string[] = []
  if (!isPlainObject(raw.security)) {
    issues.push({ path: 'security', message: 'Must be an object' })
  } else if (!Array.isArray(raw.security.allowedRoots) || raw.security.allowedRoots.length === 0) {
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
  raw: RawPluginConfig
  config: PluginConfig
  warnings: string[]
}> {
  const configPath = await resolveConfigPath(explicitPath, { forWrite: false })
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
    raw: parsed as RawPluginConfig,
    config,
    warnings,
  }
}

export async function saveConfig(
  raw: RawPluginConfig,
  explicitPath?: string,
): Promise<{
  configPath: string
  config: PluginConfig
  warnings: string[]
}> {
  const { config, warnings } = await validateConfig(raw)
  const configPath = await resolveConfigPath(explicitPath, { forWrite: true })
  const dir = path.dirname(configPath)
  await mkdir(dir, { recursive: true })

  const payload = JSON.stringify(raw, null, 2) + '\n'
  const tmpPath = path.join(dir, `.config.${randomBytes(6).toString('hex')}.tmp`)
  try {
    await writeFile(tmpPath, payload, 'utf8')
    await rename(tmpPath, configPath)
  } catch (err) {
    await rm(tmpPath, { force: true }).catch(() => undefined)
    throw err
  }

  return { configPath, config, warnings }
}

import { randomBytes } from 'node:crypto'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { HostTarget } from './presets.js'
import { atomicRenameWithRetry } from './session-store.js'

export type SkillTarget =
  | 'agents'
  | 'agy'
  | 'claude'
  | 'codex'
  | 'cursor'
  | 'qoder'
  | 'gemini'
  | 'all'
export type InstallScope = 'user' | 'project'
export type McpRegisterScope = 'user' | 'project' | 'local'
export type CliMcpHost = 'agy' | 'claude' | 'codex' | 'qoder'

export const SKILL_NAME = 'agent-wrangler'
export const MCP_SERVER_NAME = 'agent-wrangler'
export const OPENCODE_SCHEMA_URL = 'https://opencode.ai/config.json'
export const DEFAULT_OPENCODE_MCP_TIMEOUT_MS = 600_000

export interface McpServerEntry {
  command: string
  args: string[]
  env?: Record<string, string>
}

export interface OpenCodeMcpServerEntry {
  type: 'local'
  command: string[]
  enabled: true
  timeout: number
  environment?: Record<string, string>
}

export interface UpsertOpenCodeConfigOptions {
  serverName?: string
  skillPath?: string
  minExperimentalMcpTimeoutMs?: number
}

export interface McpSnippetOptions {
  configPath: string
  mcpEntryPath: string
  nodeExecPath?: string
  useGlobalBin?: boolean
  scope?: McpRegisterScope
}

export interface McpRegisterCommandSpec {
  host: CliMcpHost
  command: string
  args: string[]
  display: string
}

export interface McpConfigSnippets {
  entry: McpServerEntry
  opencodeEntry: OpenCodeMcpServerEntry
  json: string
  opencodeJson: string
  toml: string
  cli: Record<CliMcpHost, McpRegisterCommandSpec>
}

export interface SkillInstallPathOptions {
  homeDir?: string
  cwd?: string
  customDir?: string
}

export interface SkillInstallResult {
  sourceFile: string
  installedFiles: string[]
}

export interface UpsertMcpJsonResult {
  filePath: string
  existed: boolean
  replaced: boolean
}

export function normalizeHostTarget(input: string): HostTarget | undefined {
  switch (input.trim().toLowerCase()) {
    case 'agy':
    case 'antigravity':
      return 'agy'
    case 'claude':
    case 'claude-code':
    case 'claudecode':
      return 'claude'
    case 'codex':
      return 'codex'
    case 'cursor':
      return 'cursor'
    case 'qoder':
    case 'qodercli':
      return 'qoder'
    case 'gemini':
    case 'gemini-cli':
    case 'geminicli':
      return 'gemini'
    case 'opencode':
    case 'open-code':
      return 'opencode'
    case 'generic':
    case 'other':
    case 'mcp':
      return 'generic'
    default:
      return undefined
  }
}

export function normalizeSkillTarget(input: string): SkillTarget | undefined {
  switch (input.trim().toLowerCase()) {
    case 'agents':
    case 'generic':
    case 'standard':
    case 'opencode':
    case 'open-code':
      return 'agents'
    case 'agy':
    case 'antigravity':
      return 'agy'
    case 'claude':
    case 'claude-code':
    case 'claudecode':
      return 'claude'
    case 'codex':
      return 'codex'
    case 'cursor':
      return 'cursor'
    case 'qoder':
    case 'qodercli':
      return 'qoder'
    case 'gemini':
    case 'gemini-cli':
    case 'geminicli':
      return 'gemini'
    case 'all':
      return 'all'
    default:
      return undefined
  }
}

export function hostToSkillTarget(host: HostTarget): SkillTarget {
  return host === 'generic' || host === 'opencode' ? 'agents' : host
}

export function getBundledSkillFilePath(): string {
  return path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '..',
    'skills',
    SKILL_NAME,
    'SKILL.md',
  )
}

function dedupePaths(paths: readonly string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const p of paths) {
    const resolved = path.resolve(p)
    const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved
    if (!seen.has(key)) {
      seen.add(key)
      out.push(resolved)
    }
  }
  return out
}

export function resolveSkillInstallDirs(
  target: SkillTarget,
  scope: InstallScope = 'user',
  options: SkillInstallPathOptions = {},
): string[] {
  if (options.customDir && options.customDir.trim().length > 0) {
    const resolvedCustom = path.resolve(options.customDir)
    const base = path.basename(resolvedCustom).toLowerCase()
    return [base === SKILL_NAME ? resolvedCustom : path.join(resolvedCustom, SKILL_NAME)]
  }

  const home = path.resolve(options.homeDir ?? os.homedir())
  const cwd = path.resolve(options.cwd ?? process.cwd())

  const singleTargetDir = (t: Exclude<SkillTarget, 'all'>): string => {
    if (scope === 'project') {
      switch (t) {
        case 'agents':
        case 'agy':
          return path.join(cwd, '.agents', 'skills', SKILL_NAME)
        case 'claude':
          return path.join(cwd, '.claude', 'skills', SKILL_NAME)
        case 'codex':
          return path.join(cwd, '.codex', 'skills', SKILL_NAME)
        case 'cursor':
          return path.join(cwd, '.cursor', 'skills', SKILL_NAME)
        case 'qoder':
          return path.join(cwd, '.qoder', 'skills', SKILL_NAME)
        case 'gemini':
          return path.join(cwd, '.gemini', 'skills', SKILL_NAME)
      }
    }

    switch (t) {
      case 'agents':
        return path.join(home, '.agents', 'skills', SKILL_NAME)
      case 'agy':
        return path.join(home, '.gemini', 'config', 'skills', SKILL_NAME)
      case 'claude':
        return path.join(home, '.claude', 'skills', SKILL_NAME)
      case 'codex':
        return path.join(home, '.codex', 'skills', SKILL_NAME)
      case 'cursor':
        return path.join(home, '.cursor', 'skills', SKILL_NAME)
      case 'qoder':
        return path.join(home, '.qoder', 'skills', SKILL_NAME)
      case 'gemini':
        return path.join(home, '.gemini', 'skills', SKILL_NAME)
    }
  }

  if (target === 'all') {
    const targets: Array<Exclude<SkillTarget, 'all'>> = [
      'agents',
      'agy',
      'claude',
      'codex',
      'cursor',
      'qoder',
      'gemini',
    ]
    return dedupePaths(targets.map((t) => singleTargetDir(t)))
  }

  return [singleTargetDir(target)]
}

async function atomicWriteUtf8(filePath: string, content: string): Promise<void> {
  const dir = path.dirname(filePath)
  await mkdir(dir, { recursive: true })
  const tmpPath = `${filePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  try {
    await writeFile(tmpPath, content, 'utf8')
    await atomicRenameWithRetry(tmpPath, filePath)
  } catch (err) {
    await rm(tmpPath, { force: true }).catch(() => undefined)
    throw err
  }
}

export async function installSkillFiles(options: {
  target: SkillTarget
  scope?: InstallScope
  homeDir?: string
  cwd?: string
  customDir?: string
  sourceFile?: string
}): Promise<SkillInstallResult> {
  const sourceFile = path.resolve(options.sourceFile ?? getBundledSkillFilePath())
  const content = await readFile(sourceFile, 'utf8')
  const dirs = resolveSkillInstallDirs(options.target, options.scope ?? 'user', {
    homeDir: options.homeDir,
    cwd: options.cwd,
    customDir: options.customDir,
  })

  const installedFiles: string[] = []
  for (const dir of dirs) {
    const dest = path.join(dir, 'SKILL.md')
    await atomicWriteUtf8(dest, content)
    installedFiles.push(dest)
  }

  return { sourceFile, installedFiles }
}

export function buildMcpServerEntry(options: McpSnippetOptions): McpServerEntry {
  const configPath = path.resolve(options.configPath)
  if (options.useGlobalBin) {
    return {
      command: 'agent-wrangler-mcp',
      args: [],
      env: {
        AGENT_WRANGLER_CONFIG: configPath,
      },
    }
  }

  return {
    command: options.nodeExecPath ?? process.execPath,
    args: [path.resolve(options.mcpEntryPath)],
    env: {
      AGENT_WRANGLER_CONFIG: configPath,
    },
  }
}

export function buildOpenCodeMcpEntry(
  options: McpSnippetOptions & { timeoutMs?: number },
): OpenCodeMcpServerEntry {
  const base = buildMcpServerEntry(options)
  const timeout =
    typeof options.timeoutMs === 'number' && Number.isInteger(options.timeoutMs) && options.timeoutMs > 0
      ? options.timeoutMs
      : DEFAULT_OPENCODE_MCP_TIMEOUT_MS
  return {
    type: 'local',
    command: [base.command, ...base.args],
    enabled: true,
    timeout,
    ...(base.env && Object.keys(base.env).length > 0 ? { environment: { ...base.env } } : {}),
  }
}

export function renderOpenCodeConfigJson(
  entry: OpenCodeMcpServerEntry,
  options: { serverName?: string; skillPath?: string } = {},
): string {
  const serverName = options.serverName ?? MCP_SERVER_NAME
  const doc: Record<string, unknown> = {
    $schema: OPENCODE_SCHEMA_URL,
  }
  if (options.skillPath) {
    doc.skills = { paths: [options.skillPath] }
  }
  doc.mcp = { [serverName]: entry }
  doc.experimental = { mcp_timeout: entry.timeout }
  return JSON.stringify(doc, null, 2)
}

export function formatShellArg(arg: string): string {
  if (/^[A-Za-z0-9_./:=+\\-]+$/.test(arg)) {
    return arg
  }
  return `"${arg.replace(/"/g, '\\"')}"`
}

export function formatShellCommand(command: string, args: readonly string[]): string {
  return [command, ...args].map(formatShellArg).join(' ')
}

export function buildMcpRegisterCommand(
  host: CliMcpHost,
  options: McpSnippetOptions,
): McpRegisterCommandSpec {
  const configPath = path.resolve(options.configPath)
  const envPair = `AGENT_WRANGLER_CONFIG=${configPath}`
  const scope: McpRegisterScope = options.scope ?? 'user'
  const cmdParts = options.useGlobalBin
    ? ['agent-wrangler-mcp']
    : [options.nodeExecPath ?? process.execPath, path.resolve(options.mcpEntryPath)]

  switch (host) {
    case 'agy': {
      const args = ['mcp', 'add', '--env', envPair, MCP_SERVER_NAME, ...cmdParts]
      return { host, command: 'agy', args, display: formatShellCommand('agy', args) }
    }
    case 'claude': {
      const args = ['mcp', 'add', '--scope', scope, '-e', envPair, MCP_SERVER_NAME, '--', ...cmdParts]
      return { host, command: 'claude', args, display: formatShellCommand('claude', args) }
    }
    case 'codex': {
      const args = ['mcp', 'add', MCP_SERVER_NAME, '--env', envPair, '--', ...cmdParts]
      return { host, command: 'codex', args, display: formatShellCommand('codex', args) }
    }
    case 'qoder': {
      const args = [
        'mcp',
        'add',
        '--scope',
        scope,
        '--env',
        envPair,
        MCP_SERVER_NAME,
        '--',
        ...cmdParts,
      ]
      return { host, command: 'qodercli', args, display: formatShellCommand('qodercli', args) }
    }
  }
}

function renderCodexToml(entry: McpServerEntry): string {
  const argsToml = `[${entry.args.map((a) => JSON.stringify(a)).join(', ')}]`
  const lines = [
    `[mcp_servers.${MCP_SERVER_NAME}]`,
    `command = ${JSON.stringify(entry.command)}`,
    `args = ${argsToml}`,
  ]
  if (entry.env && Object.keys(entry.env).length > 0) {
    lines.push('')
    lines.push(`[mcp_servers.${MCP_SERVER_NAME}.env]`)
    for (const [k, v] of Object.entries(entry.env)) {
      lines.push(`${k} = ${JSON.stringify(v)}`)
    }
  }
  return lines.join('\n')
}

export function renderMcpConfigSnippets(options: McpSnippetOptions): McpConfigSnippets {
  const entry = buildMcpServerEntry(options)
  const opencodeEntry = buildOpenCodeMcpEntry(options)
  const json = JSON.stringify({ mcpServers: { [MCP_SERVER_NAME]: entry } }, null, 2)
  const opencodeJson = renderOpenCodeConfigJson(opencodeEntry)
  const toml = renderCodexToml(entry)
  const cli: Record<CliMcpHost, McpRegisterCommandSpec> = {
    agy: buildMcpRegisterCommand('agy', options),
    claude: buildMcpRegisterCommand('claude', options),
    codex: buildMcpRegisterCommand('codex', options),
    qoder: buildMcpRegisterCommand('qoder', options),
  }
  return { entry, opencodeEntry, json, opencodeJson, toml, cli }
}

export function resolveCursorMcpConfigPath(
  scope: InstallScope = 'user',
  options: { homeDir?: string; cwd?: string } = {},
): string {
  if (scope === 'project') {
    return path.join(path.resolve(options.cwd ?? process.cwd()), '.cursor', 'mcp.json')
  }
  return path.join(path.resolve(options.homeDir ?? os.homedir()), '.cursor', 'mcp.json')
}

export function resolveGeminiMcpConfigPath(
  scope: InstallScope = 'user',
  options: { homeDir?: string; cwd?: string } = {},
): string {
  if (scope === 'project') {
    return path.join(path.resolve(options.cwd ?? process.cwd()), '.gemini', 'settings.json')
  }
  return path.join(path.resolve(options.homeDir ?? os.homedir()), '.gemini', 'settings.json')
}

export function resolveOpenCodeMcpConfigPath(
  scope: InstallScope = 'user',
  options: { homeDir?: string; cwd?: string } = {},
): string {
  if (scope === 'project') {
    return path.join(path.resolve(options.cwd ?? process.cwd()), 'opencode.json')
  }
  return path.join(path.resolve(options.homeDir ?? os.homedir()), '.config', 'opencode', 'opencode.json')
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

export async function upsertMcpJsonFile(
  filePath: string,
  entry: McpServerEntry,
  serverName: string = MCP_SERVER_NAME,
): Promise<UpsertMcpJsonResult> {
  const absPath = path.resolve(filePath)
  let existed = false
  let root: Record<string, unknown> = {}

  try {
    const rawText = await readFile(absPath, 'utf8')
    existed = true
    const trimmed = rawText.trim()
    if (trimmed.length > 0) {
      let parsed: unknown
      try {
        parsed = JSON.parse(trimmed)
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err)
        throw new Error(
          `Existing MCP config at ${absPath} is not valid JSON (${reason}). Fix it manually before running setup.`,
        )
      }
      if (!isPlainObject(parsed)) {
        throw new Error(`Existing MCP config at ${absPath} must have a JSON object at root.`)
      }
      root = parsed
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      throw err
    }
  }

  let mcpServers: Record<string, unknown>
  if (root.mcpServers === undefined) {
    mcpServers = {}
    root.mcpServers = mcpServers
  } else if (isPlainObject(root.mcpServers)) {
    mcpServers = root.mcpServers
  } else {
    throw new Error(`Existing MCP config at ${absPath} has a non-object "mcpServers" field.`)
  }

  const replaced = Object.prototype.hasOwnProperty.call(mcpServers, serverName)
  mcpServers[serverName] = entry

  await atomicWriteUtf8(absPath, `${JSON.stringify(root, null, 2)}\n`)
  return { filePath: absPath, existed, replaced }
}

export async function upsertOpenCodeConfigFile(
  filePath: string,
  entry: OpenCodeMcpServerEntry,
  options: UpsertOpenCodeConfigOptions = {},
): Promise<UpsertMcpJsonResult> {
  const absPath = path.resolve(filePath)
  const serverName = options.serverName ?? MCP_SERVER_NAME
  const minTimeout = options.minExperimentalMcpTimeoutMs ?? entry.timeout
  let existed = false
  let root: Record<string, unknown> = {}

  try {
    const rawText = await readFile(absPath, 'utf8')
    existed = true
    const trimmed = rawText.trim()
    if (trimmed.length > 0) {
      let parsed: unknown
      try {
        parsed = JSON.parse(trimmed)
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err)
        throw new Error(
          `Existing OpenCode config at ${absPath} is not valid JSON (${reason}). Fix it manually before running setup.`,
        )
      }
      if (!isPlainObject(parsed)) {
        throw new Error(`Existing OpenCode config at ${absPath} must have a JSON object at root.`)
      }
      root = parsed
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      throw err
    }
  }

  if (root.$schema === undefined) {
    root.$schema = OPENCODE_SCHEMA_URL
  }

  if (options.skillPath) {
    let skills: Record<string, unknown>
    if (root.skills === undefined) {
      skills = {}
      root.skills = skills
    } else if (isPlainObject(root.skills)) {
      skills = root.skills
    } else {
      throw new Error(`Existing OpenCode config at ${absPath} has a non-object "skills" field.`)
    }

    let pathsList: unknown[]
    if (skills.paths === undefined) {
      pathsList = []
      skills.paths = pathsList
    } else if (Array.isArray(skills.paths)) {
      pathsList = skills.paths
    } else {
      throw new Error(`Existing OpenCode config at ${absPath} has a non-array "skills.paths" field.`)
    }

    if (!pathsList.includes(options.skillPath)) {
      pathsList.push(options.skillPath)
    }
  }

  let mcp: Record<string, unknown>
  if (root.mcp === undefined) {
    mcp = {}
    root.mcp = mcp
  } else if (isPlainObject(root.mcp)) {
    mcp = root.mcp
  } else {
    throw new Error(`Existing OpenCode config at ${absPath} has a non-object "mcp" field.`)
  }

  const replaced = Object.prototype.hasOwnProperty.call(mcp, serverName)
  mcp[serverName] = entry

  let experimental: Record<string, unknown>
  if (root.experimental === undefined) {
    experimental = {}
    root.experimental = experimental
  } else if (isPlainObject(root.experimental)) {
    experimental = root.experimental
  } else {
    throw new Error(`Existing OpenCode config at ${absPath} has a non-object "experimental" field.`)
  }

  const currentTimeout = experimental.mcp_timeout
  if (typeof currentTimeout !== 'number' || !Number.isFinite(currentTimeout) || currentTimeout < minTimeout) {
    experimental.mcp_timeout = minTimeout
  }

  await atomicWriteUtf8(absPath, `${JSON.stringify(root, null, 2)}\n`)
  return { filePath: absPath, existed, replaced }
}

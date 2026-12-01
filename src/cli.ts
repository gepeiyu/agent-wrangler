#!/usr/bin/env node
import { access } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  ConfigNotFoundError,
  ConfigValidationError,
  loadConfig,
  resolveConfigPath,
  saveConfig,
} from './config.js'
import { buildWrangleDescription, formatHeader, lintDescriptions } from './description.js'
import {
  buildMcpRegisterCommand,
  buildMcpServerEntry,
  hostToSkillTarget,
  installSkillFiles,
  normalizeHostTarget,
  normalizeSkillTarget,
  renderMcpConfigSnippets,
  resolveCursorMcpConfigPath,
  upsertMcpJsonFile,
  type CliMcpHost,
  type InstallScope,
  type McpRegisterScope,
  type SkillTarget,
} from './integrations.js'
import {
  ALL_PRESET_NAMES,
  TOOL_PRESETS,
  applyWritePolicy,
  createStarterConfig,
  detectInstalledPresets,
  expandPresetNames,
  getDefaultPresetsForHost,
  normalizePresetName,
  parseWritePolicySpec,
  type HostTarget,
  type WritePolicy,
  type WritePolicyMap,
} from './presets.js'
import { probeToolBinary, testToolRoundtrip } from './probe.js'
import { spawnCli } from './process.js'
import { executeWrangle } from './wrangler.js'

function printHelp(): void {
  console.log(`agent-wrangler CLI

Usage:
  agent-wrangler init [--root <dir>]... [--presets <list|all>] [--host <host>] [--write-policy <spec>] [--config <path>]
  agent-wrangler policy <tool|all> <full|safe> [--config <path>]
  agent-wrangler check [--config <path>]
  agent-wrangler test <toolName> [--config <path>]
  agent-wrangler preview [--config <path>]
  agent-wrangler run --role <role> --workdir <dir> --prompt <text> [--no-resume] [--reset] [--config <path>]
  agent-wrangler mcp-config [--format json|toml|cli|all] [--use-global-bin] [--scope user|project|local] [--config <path>]
  agent-wrangler install-skill [--target agents|agy|claude|codex|cursor|qoder|all] [--dir <path>] [--scope user|project]
  agent-wrangler setup <agy|claude|codex|cursor|qoder|generic> [--root <dir>]... [--presets <list|all>] [--write-policy <spec>] [--scope user|project|local] [--no-skill] [--print-only] [--use-global-bin] [--config <path>]

Commands:
  init           Auto-detect installed CLIs on PATH (or use --presets) and create config.json
  policy         Switch a built-in tool (or all built-in tools) between "full" and "safe" write policy
  check          Validate config.json and probe configured CLI binaries (--version)
  test           Run isolated create + resume memory roundtrip test for one tool
  preview        Print the exact wrangle_agent description visible to the host agent
  run            Execute a single wrangle_agent call directly from the CLI
  mcp-config     Print ready-to-use MCP config snippets (JSON, Codex TOML, CLI commands) for any host/harness
  install-skill  Install the universal agent-wrangler SKILL.md into standard or host-specific skill directories
  setup          One-step setup for a host: init config (if missing), register/print MCP, and install Skill

Write Policy (--write-policy):
  full (default)  Autonomous headless write flags (prevents non-interactive approval stalls)
  safe            Sandboxed / accept-edits write flags
  Per-tool spec   e.g. --write-policy safe,claude=full or --write-policy codex=safe,agy=full
`)
}

interface ParsedCliFlags {
  command?: string
  positional: string[]
  configPath?: string
  roots: string[]
  presets: string[]
  writePolicy?: string
  host?: string
  target?: string
  dir?: string
  format?: string
  scope?: string
  role?: string
  workdir?: string
  prompt?: string
  noResume: boolean
  reset: boolean
  noSkill: boolean
  printOnly: boolean
  useGlobalBin: boolean
}

function parseFlags(argv: string[]): ParsedCliFlags {
  const positional: string[] = []
  const roots: string[] = []
  const presets: string[] = []
  let configPath: string | undefined
  let writePolicy: string | undefined
  let host: string | undefined
  let target: string | undefined
  let dir: string | undefined
  let format: string | undefined
  let scope: string | undefined
  let role: string | undefined
  let workdir: string | undefined
  let prompt: string | undefined
  let noResume = false
  let reset = false
  let noSkill = false
  let printOnly = false
  let useGlobalBin = false

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === '--config' && argv[i + 1]) {
      configPath = argv[++i]
    } else if (arg === '--root' && argv[i + 1]) {
      roots.push(path.resolve(argv[++i]!))
    } else if (arg === '--presets' && argv[i + 1]) {
      const items = argv[++i]!
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
      for (const item of items) {
        presets.push(item)
      }
    } else if (arg === '--write-policy' && argv[i + 1]) {
      writePolicy = argv[++i]
    } else if (arg === '--host' && argv[i + 1]) {
      host = argv[++i]
    } else if (arg === '--target' && argv[i + 1]) {
      target = argv[++i]
    } else if (arg === '--dir' && argv[i + 1]) {
      dir = argv[++i]
    } else if (arg === '--format' && argv[i + 1]) {
      format = argv[++i]
    } else if (arg === '--scope' && argv[i + 1]) {
      scope = argv[++i]
    } else if (arg === '--role' && argv[i + 1]) {
      role = argv[++i]
    } else if (arg === '--workdir' && argv[i + 1]) {
      workdir = path.resolve(argv[++i]!)
    } else if (arg === '--prompt' && argv[i + 1]) {
      prompt = argv[++i]
    } else if (arg === '--no-resume') {
      noResume = true
    } else if (arg === '--reset') {
      reset = true
    } else if (arg === '--no-skill') {
      noSkill = true
    } else if (arg === '--print-only') {
      printOnly = true
    } else if (arg === '--use-global-bin') {
      useGlobalBin = true
    } else if (arg === '-h' || arg === '--help') {
      return {
        command: 'help',
        positional: [],
        roots: [],
        presets: [],
        noResume: false,
        reset: false,
        noSkill: false,
        printOnly: false,
        useGlobalBin: false,
      }
    } else {
      positional.push(arg)
    }
  }

  const [command, ...rest] = positional
  return {
    command,
    positional: rest,
    configPath,
    roots,
    presets,
    writePolicy,
    host,
    target,
    dir,
    format,
    scope,
    role,
    workdir,
    prompt,
    noResume,
    reset,
    noSkill,
    printOnly,
    useGlobalBin,
  }
}

function parseMcpScope(raw?: string): McpRegisterScope | null {
  if (!raw) return 'user'
  const lower = raw.trim().toLowerCase()
  if (lower === 'user' || lower === 'project' || lower === 'local') {
    return lower
  }
  return null
}

function toInstallScope(scope: McpRegisterScope): InstallScope {
  return scope === 'user' ? 'user' : 'project'
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath)
    return true
  } catch {
    return false
  }
}

function getDistMcpEntryPath(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'mcp.js')
}

async function resolvePresetsForInit(
  explicitPresets: readonly string[],
  hostTarget?: HostTarget,
): Promise<{
  ok: true
  presetNames: string[]
  source: 'explicit' | 'detected' | 'fallback'
} | { ok: false; error: string }> {
  if (explicitPresets.length > 0) {
    const presetNames = expandPresetNames(explicitPresets)
    const unknown = presetNames.filter((p) => !(p in TOOL_PRESETS))
    if (unknown.length > 0) {
      return {
        ok: false,
        error: `Unknown preset(s): ${unknown.join(', ')}. Available: ${ALL_PRESET_NAMES.join(', ')}, all`,
      }
    }
    return { ok: true, presetNames, source: 'explicit' }
  }

  const detected = await detectInstalledPresets({ excludeHost: hostTarget })
  if (detected.length > 0) {
    return { ok: true, presetNames: detected, source: 'detected' }
  }

  return {
    ok: true,
    presetNames: getDefaultPresetsForHost(hostTarget),
    source: 'fallback',
  }
}

async function cmdInit(opts: {
  configPath?: string
  roots: string[]
  presets: string[]
  host?: string
  writePolicy?: string
}): Promise<number> {
  let hostTarget: HostTarget | undefined
  if (opts.host) {
    hostTarget = normalizeHostTarget(opts.host)
    if (!hostTarget) {
      console.error(
        `Unknown host "${opts.host}". Supported: agy, claude, codex, cursor, qoder, generic`,
      )
      return 1
    }
  }

  let defaultPolicy: WritePolicy = 'full'
  let writePolicies: WritePolicyMap = {}
  if (opts.writePolicy) {
    try {
      const parsed = parseWritePolicySpec(opts.writePolicy)
      defaultPolicy = parsed.defaultPolicy ?? 'full'
      writePolicies = parsed.perTool
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err))
      return 1
    }
  }

  const presetRes = await resolvePresetsForInit(opts.presets, hostTarget)
  if (!presetRes.ok) {
    console.error(presetRes.error)
    return 1
  }

  if (presetRes.source === 'detected') {
    console.log(`Auto-detected installed CLI preset(s): ${presetRes.presetNames.join(', ')}`)
  } else if (presetRes.source === 'fallback') {
    console.log(
      `No built-in CLIs detected on PATH; falling back to default presets: ${presetRes.presetNames.join(', ')}`,
    )
  }

  const roots = opts.roots.length > 0 ? opts.roots : [process.cwd()]
  const raw = createStarterConfig({
    allowedRoots: roots,
    presetNames: presetRes.presetNames,
    host: hostTarget,
    writePolicy: defaultPolicy,
    writePolicies,
  })
  const { configPath, warnings } = await saveConfig(raw, opts.configPath)
  console.log(`Initialized config at: ${configPath}`)
  console.log(
    `Tools: ${raw.tools
      .map((t) => `${t.name}(${writePolicies[t.name] ?? defaultPolicy})`)
      .join(', ')}`,
  )
  console.log(`Roles: ${raw.roles.map((r) => `${r.name}(${r.tool}/${r.access})`).join(', ')}`)
  console.log(`Allowed roots: ${raw.security.allowedRoots.join(', ')}`)
  for (const w of warnings) {
    console.warn(`Warning: ${w}`)
  }
  return 0
}

async function cmdPolicy(
  rawTool: string | undefined,
  rawPolicy: string | undefined,
  configPath?: string,
): Promise<number> {
  if (!rawTool || !rawPolicy) {
    console.error('Usage: agent-wrangler policy <tool|all> <full|safe> [--config <path>]')
    return 1
  }

  const policy = rawPolicy.trim().toLowerCase()
  if (policy !== 'full' && policy !== 'safe') {
    console.error(`Invalid policy "${rawPolicy}". Expected "full" or "safe".`)
    return 1
  }

  const loaded = await loadConfig(configPath)
  const target = rawTool.trim().toLowerCase() === 'all' ? 'all' : normalizePresetName(rawTool)
  const nextRaw = structuredClone(loaded.raw)

  const matchedTools =
    target === 'all'
      ? nextRaw.tools
      : nextRaw.tools.filter((t) => normalizePresetName(t.name) === target)

  if (matchedTools.length === 0) {
    console.error(
      `Tool "${rawTool}" not found in ${loaded.configPath}. Configured: ${nextRaw.tools.map((t) => t.name).join(', ')}`,
    )
    return 1
  }

  const updated: Array<{ name: string; before: string[]; after: string[] }> = []
  const skippedCustom: string[] = []

  for (const tool of matchedTools) {
    const before = [...(tool.accessArgs?.write ?? [])]
    if (applyWritePolicy(tool, policy)) {
      updated.push({ name: tool.name, before, after: [...(tool.accessArgs?.write ?? [])] })
    } else {
      skippedCustom.push(tool.name)
    }
  }

  if (updated.length === 0) {
    console.error(
      `No built-in preset matched (${skippedCustom.join(', ')}). Edit accessArgs.write directly in ${loaded.configPath}.`,
    )
    return 1
  }

  const saved = await saveConfig(nextRaw, loaded.configPath)
  console.log(`Updated write policy to "${policy}" in ${saved.configPath}:`)
  for (const u of updated) {
    const prevStr = u.before.length > 0 ? u.before.join(' ') : '(none)'
    const nextStr = u.after.length > 0 ? u.after.join(' ') : '(none)'
    console.log(`  - ${u.name}: [${prevStr}] -> [${nextStr}]`)
  }
  if (skippedCustom.length > 0) {
    console.log(`  (skipped custom tool(s) without built-in policy: ${skippedCustom.join(', ')})`)
  }
  for (const w of saved.warnings) {
    console.warn(`Warning: ${w}`)
  }
  return 0
}

async function cmdCheck(configPath?: string): Promise<number> {
  try {
    const loaded = await loadConfig(configPath)
    console.log(`Config OK: ${loaded.configPath}`)
    for (const w of loaded.warnings) {
      console.warn(`Warning: ${w}`)
    }
    let allProbesOk = true
    for (const tool of loaded.config.tools) {
      const res = await probeToolBinary(tool)
      if (res.ok) {
        const via = res.viaNodeScript ? ` -> node ${res.viaNodeScript}` : ''
        console.log(`  [OK]   ${tool.name} (${tool.command}): ${res.version} [${res.resolvedPath}${via}]`)
      } else {
        allProbesOk = false
        console.log(`  [FAIL] ${tool.name} (${tool.command}): ${res.error}`)
      }
    }
    return allProbesOk ? 0 : 1
  } catch (err) {
    if (err instanceof ConfigNotFoundError) {
      console.error(`Config not found at ${err.configPath}. Run "agent-wrangler init" first.`)
      return 1
    }
    if (err instanceof ConfigValidationError) {
      console.error(err.message)
      return 1
    }
    console.error(err instanceof Error ? err.message : String(err))
    return 1
  }
}

async function cmdTest(toolName: string | undefined, configPath?: string): Promise<number> {
  if (!toolName) {
    console.error('Usage: agent-wrangler test <toolName> [--config <path>]')
    return 1
  }
  const loaded = await loadConfig(configPath)
  const tool = loaded.config.toolsByName[toolName] ?? loaded.config.toolsByName[normalizePresetName(toolName)]
  if (!tool) {
    console.error(
      `Unknown tool "${toolName}". Configured: ${loaded.config.tools.map((t) => t.name).join(', ')}`,
    )
    return 1
  }

  console.log(`Running isolated create + resume roundtrip test for "${tool.name}"...`)
  const result = await testToolRoundtrip(tool, loaded.config.defaults)
  for (const step of result.steps) {
    const icon = step.ok ? 'PASS' : 'FAIL'
    console.log(`  [${icon}] ${step.name} (${step.durationMs}ms): ${step.detail}`)
  }
  console.log(`Result: ${result.ok ? 'PASSED' : 'FAILED'} (${result.totalDurationMs}ms)`)
  return result.ok ? 0 : 1
}

async function cmdPreview(configPath?: string): Promise<number> {
  const loaded = await loadConfig(configPath)
  console.log(buildWrangleDescription(loaded.config))
  const hints = lintDescriptions(loaded.raw)
  if (hints.length > 0) {
    console.log('\n--- Description Lint Hints ---')
    for (const h of hints) {
      console.log(`[${h.level.toUpperCase()}] ${h.path}: ${h.message}`)
    }
  }
  return 0
}

async function cmdRun(opts: ParsedCliFlags): Promise<number> {
  if (!opts.role || !opts.workdir || !opts.prompt) {
    console.error(
      'Usage: agent-wrangler run --role <role> --workdir <dir> --prompt <text> [--no-resume] [--reset] [--config <path>]',
    )
    return 1
  }
  const loaded = await loadConfig(opts.configPath)
  const res = await executeWrangle(loaded.config, {
    role: opts.role,
    workdir: opts.workdir,
    prompt: opts.prompt,
    resume: opts.noResume ? false : undefined,
    resetSession: opts.reset ? true : undefined,
  })
  console.log(`${formatHeader(res)}\n\n${res.output}`)
  return 0
}

async function cmdMcpConfig(opts: ParsedCliFlags): Promise<number> {
  const scope = parseMcpScope(opts.scope)
  if (!scope) {
    console.error(`Invalid --scope "${opts.scope}". Expected: user, project, or local.`)
    return 1
  }

  const format = (opts.format ?? 'json').trim().toLowerCase()
  if (!['json', 'toml', 'cli', 'all'].includes(format)) {
    console.error(`Invalid --format "${opts.format}". Expected: json, toml, cli, or all.`)
    return 1
  }

  const configPath = await resolveConfigPath(opts.configPath)
  const mcpEntryPath = getDistMcpEntryPath()
  const snippets = renderMcpConfigSnippets({
    configPath,
    mcpEntryPath,
    useGlobalBin: opts.useGlobalBin,
    scope,
  })

  if (format === 'json') {
    console.log(snippets.json)
    return 0
  }
  if (format === 'toml') {
    console.log(snippets.toml)
    return 0
  }
  if (format === 'cli') {
    console.log(`# Antigravity (agy)\n${snippets.cli.agy.display}\n`)
    console.log(`# Claude Code\n${snippets.cli.claude.display}\n`)
    console.log(`# Codex CLI\n${snippets.cli.codex.display}\n`)
    console.log(`# Qoder CLI\n${snippets.cli.qoder.display}`)
    return 0
  }

  console.log('# Universal MCP JSON (Cursor / Qoder IDE / Claude Desktop / .mcp.json / OpenCode / other)')
  console.log(snippets.json)
  console.log('\n# Codex TOML (~/.codex/config.toml)')
  console.log(snippets.toml)
  console.log('\n# Native CLI registration commands')
  console.log(`# Antigravity: ${snippets.cli.agy.display}`)
  console.log(`# Claude Code: ${snippets.cli.claude.display}`)
  console.log(`# Codex CLI:   ${snippets.cli.codex.display}`)
  console.log(`# Qoder CLI:   ${snippets.cli.qoder.display}`)
  return 0
}

async function cmdInstallSkill(opts: ParsedCliFlags): Promise<number> {
  const rawScope = (opts.scope ?? 'user').trim().toLowerCase()
  if (rawScope !== 'user' && rawScope !== 'project') {
    console.error(`Invalid --scope "${opts.scope}". Expected: user or project.`)
    return 1
  }

  const rawTarget = opts.target ?? opts.positional[0] ?? 'agents'
  const target: SkillTarget | undefined = opts.dir ? 'agents' : normalizeSkillTarget(rawTarget)
  if (!target) {
    console.error(
      `Unknown skill target "${rawTarget}". Supported: agents, agy, claude, codex, cursor, qoder, all`,
    )
    return 1
  }

  const res = await installSkillFiles({
    target,
    scope: rawScope,
    customDir: opts.dir,
  })
  console.log(`Installed universal skill from: ${res.sourceFile}`)
  for (const file of res.installedFiles) {
    console.log(`  -> ${file}`)
  }
  return 0
}

async function ensureConfigForSetup(
  opts: ParsedCliFlags,
  host: HostTarget,
): Promise<{ ok: true; configPath: string } | { ok: false; code: number }> {
  let configPath = await resolveConfigPath(opts.configPath)
  if (!(await fileExists(configPath))) {
    if (opts.printOnly) {
      const presetRes = await resolvePresetsForInit(opts.presets, host)
      if (!presetRes.ok) {
        console.error(presetRes.error)
        return { ok: false, code: 1 }
      }
      console.log(
        `Config not found yet (would initialize at ${configPath} with presets [${presetRes.source}]: ${presetRes.presetNames.join(', ')})`,
      )
      return { ok: true, configPath }
    }
    const initCode = await cmdInit({
      configPath: opts.configPath,
      roots: opts.roots,
      presets: opts.presets,
      host,
      writePolicy: opts.writePolicy,
    })
    if (initCode !== 0) return { ok: false, code: initCode }
    configPath = await resolveConfigPath(opts.configPath)
    return { ok: true, configPath }
  }

  const loaded = await loadConfig(configPath)
  console.log(`Using existing config: ${loaded.configPath}`)
  return { ok: true, configPath: loaded.configPath }
}

async function maybeInstallSkillForSetup(
  host: HostTarget,
  scope: McpRegisterScope,
  opts: ParsedCliFlags,
): Promise<void> {
  if (opts.noSkill) return
  const skillTarget = hostToSkillTarget(host)
  const installScope = toInstallScope(scope)
  if (opts.printOnly) {
    console.log(
      `\nSkill install preview (--print-only): agent-wrangler install-skill --target ${skillTarget} --scope ${installScope}`,
    )
    return
  }

  const res = await installSkillFiles({
    target: skillTarget,
    scope: installScope,
  })
  console.log('\nInstalled universal agent-wrangler Skill:')
  for (const file of res.installedFiles) {
    console.log(`  -> ${file}`)
  }
}

async function registerCliHostMcp(
  host: CliMcpHost,
  configPath: string,
  mcpEntryPath: string,
  scope: McpRegisterScope,
  opts: ParsedCliFlags,
): Promise<number> {
  const spec = buildMcpRegisterCommand(host, {
    configPath,
    mcpEntryPath,
    useGlobalBin: opts.useGlobalBin,
    scope,
  })

  if (opts.printOnly) {
    console.log(`MCP registration command (--print-only):\n  ${spec.display}`)
    return 0
  }

  console.log(`Registering MCP server via: ${spec.display}`)
  try {
    const outcome = await spawnCli({
      toolName: spec.command,
      command: spec.command,
      args: spec.args,
      cwd: process.cwd(),
      timeoutMs: 15_000,
    })

    if (outcome.stdout.trim()) {
      console.log(outcome.stdout.trim())
    }
    if (outcome.stderr.trim()) {
      console.error(outcome.stderr.trim())
    }
    if (outcome.code !== 0) {
      console.error(
        `Failed to register MCP server with ${spec.command} (exit code ${outcome.code ?? 'null'}).`,
      )
      return 1
    }
    return 0
  } catch (err) {
    if (host === 'qoder') {
      const snippets = renderMcpConfigSnippets({
        configPath,
        mcpEntryPath,
        useGlobalBin: opts.useGlobalBin,
        scope,
      })
      console.warn(
        `Note: "${spec.command}" was not found on PATH (${err instanceof Error ? err.message : String(err)}).`,
      )
      console.log(
        'If you use Qoder IDE without qodercli, add this to Qoder MCP settings or .mcp.json:\n',
      )
      console.log(snippets.json)
      return 0
    }
    console.error(
      `Failed to invoke "${spec.command}": ${err instanceof Error ? err.message : String(err)}`,
    )
    return 1
  }
}

async function cmdSetup(rawHost: string | undefined, opts: ParsedCliFlags): Promise<number> {
  if (!rawHost) {
    console.error(
      'Usage: agent-wrangler setup <agy|claude|codex|cursor|qoder|generic> [--root <dir>]... [--presets <list|all>] [--write-policy <spec>] [--scope user|project|local] [--no-skill] [--print-only]',
    )
    return 1
  }

  const host = normalizeHostTarget(rawHost)
  if (!host) {
    console.error(
      `Unknown setup target "${rawHost}". Supported: agy, claude, codex, cursor, qoder, generic`,
    )
    return 1
  }

  const scope = parseMcpScope(opts.scope)
  if (!scope) {
    console.error(`Invalid --scope "${opts.scope}". Expected: user, project, or local.`)
    return 1
  }

  const cfgRes = await ensureConfigForSetup(opts, host)
  if (!cfgRes.ok) return cfgRes.code
  const configPath = cfgRes.configPath

  const absDistMcpJs = getDistMcpEntryPath()
  if (!opts.useGlobalBin && !(await fileExists(absDistMcpJs))) {
    console.error(`Built MCP entrypoint not found at ${absDistMcpJs}. Run "npm run build" first.`)
    return 1
  }

  if (host === 'agy' || host === 'claude' || host === 'codex' || host === 'qoder') {
    const code = await registerCliHostMcp(host, configPath, absDistMcpJs, scope, opts)
    if (code !== 0) return code
    await maybeInstallSkillForSetup(host, scope, opts)

    console.log('\nNext steps:')
    if (host === 'agy') {
      console.log('  1. Verify MCP registration:  agy mcp list')
      console.log('  2. Open a new Antigravity conversation to use wrangle_agent.')
    } else if (host === 'claude') {
      console.log('  1. Verify MCP registration:  claude mcp list')
      console.log('  2. Open a new Claude Code session to use wrangle_agent.')
    } else if (host === 'codex') {
      console.log('  1. Verify MCP registration:  codex mcp list')
      console.log('  2. Open a new Codex session to use wrangle_agent.')
    } else if (host === 'qoder') {
      console.log(
        '  1. Verify MCP registration in Qoder CLI (`qodercli mcp list`) or Qoder IDE MCP settings.',
      )
      console.log('  2. Open a new Qoder session to use wrangle_agent.')
    }
    return 0
  }

  if (host === 'cursor') {
    const installScope = toInstallScope(scope)
    const cursorMcpPath = resolveCursorMcpConfigPath(installScope)
    const entry = buildMcpServerEntry({
      configPath,
      mcpEntryPath: absDistMcpJs,
      useGlobalBin: opts.useGlobalBin,
    })

    if (opts.printOnly) {
      console.log(`Cursor MCP config target (--print-only): ${cursorMcpPath}`)
      console.log(JSON.stringify({ mcpServers: { 'agent-wrangler': entry } }, null, 2))
    } else {
      const res = await upsertMcpJsonFile(cursorMcpPath, entry)
      const action = res.replaced ? 'Updated' : res.existed ? 'Merged' : 'Created'
      console.log(`${action} Cursor MCP config at: ${res.filePath}`)
    }

    await maybeInstallSkillForSetup(host, scope, opts)
    console.log('\nNext steps:')
    console.log('  1. Reload Cursor window or inspect Cursor Settings -> Tools & MCPs.')
    console.log('  2. Start a new Cursor chat to use wrangle_agent.')
    return 0
  }

  // generic host
  const snippets = renderMcpConfigSnippets({
    configPath,
    mcpEntryPath: absDistMcpJs,
    useGlobalBin: opts.useGlobalBin,
    scope,
  })
  console.log('\nPaste this into your host/harness MCP configuration:\n')
  console.log(snippets.json)
  await maybeInstallSkillForSetup(host, scope, opts)
  console.log('\nTip: run `agent-wrangler mcp-config --format all` for TOML and CLI variants.')
  return 0
}

async function main(): Promise<void> {
  const parsed = parseFlags(process.argv.slice(2))
  switch (parsed.command) {
    case undefined:
    case 'help':
      printHelp()
      return
    case 'init':
      process.exitCode = await cmdInit(parsed)
      return
    case 'policy':
      process.exitCode = await cmdPolicy(parsed.positional[0], parsed.positional[1], parsed.configPath)
      return
    case 'check':
      process.exitCode = await cmdCheck(parsed.configPath)
      return
    case 'test':
      process.exitCode = await cmdTest(parsed.positional[0], parsed.configPath)
      return
    case 'preview':
      process.exitCode = await cmdPreview(parsed.configPath)
      return
    case 'run':
      process.exitCode = await cmdRun(parsed)
      return
    case 'mcp-config':
      process.exitCode = await cmdMcpConfig(parsed)
      return
    case 'install-skill':
      process.exitCode = await cmdInstallSkill(parsed)
      return
    case 'setup':
      process.exitCode = await cmdSetup(parsed.positional[0] ?? parsed.host, parsed)
      return
    default:
      console.error(`Unknown command: ${parsed.command}`)
      printHelp()
      process.exitCode = 1
      const fallbackPath = await resolveConfigPath(parsed.configPath)
      console.error(`(default config path: ${fallbackPath})`)
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err))
  process.exitCode = 1
})

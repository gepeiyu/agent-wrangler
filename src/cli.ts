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
import { TOOL_PRESETS, createStarterConfig } from './presets.js'
import { probeToolBinary, testToolRoundtrip } from './probe.js'
import { spawnCli } from './process.js'
import { executeWrangle } from './wrangler.js'

function printHelp(): void {
  console.log(`agent-wrangler CLI

Usage:
  agent-wrangler init [--root <dir>]... [--presets codex,claude] [--config <path>]
  agent-wrangler check [--config <path>]
  agent-wrangler test <toolName> [--config <path>]
  agent-wrangler preview [--config <path>]
  agent-wrangler run --role <role> --workdir <dir> --prompt <text> [--no-resume] [--reset] [--config <path>]
  agent-wrangler setup-agy [--root <dir>]... [--presets codex,claude] [--config <path>]

Commands:
  init       Create a validated starter config.json using built-in presets (default: codex,claude)
  check      Validate config.json and probe configured CLI binaries (--version)
  test       Run isolated create + resume memory roundtrip test for one tool
  preview    Print the exact wrangle_agent description visible to Antigravity
  run        Execute a single wrangle_agent call directly from the CLI
  setup-agy  Initialize config if missing and register agent-wrangler MCP server with agy CLI
`)
}

interface ParsedCliFlags {
  command?: string
  positional: string[]
  configPath?: string
  roots: string[]
  presets: string[]
  role?: string
  workdir?: string
  prompt?: string
  noResume: boolean
  reset: boolean
}

function parseFlags(argv: string[]): ParsedCliFlags {
  const positional: string[] = []
  const roots: string[] = []
  const presets: string[] = []
  let configPath: string | undefined
  let role: string | undefined
  let workdir: string | undefined
  let prompt: string | undefined
  let noResume = false
  let reset = false

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === '--config' && argv[i + 1]) {
      configPath = argv[++i]
    } else if (arg === '--root' && argv[i + 1]) {
      roots.push(path.resolve(argv[++i]!))
    } else if (arg === '--presets' && argv[i + 1]) {
      const items = argv[++i]!
        .split(',')
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean)
      for (const item of items) {
        presets.push(item === 'agy' ? 'antigravity' : item)
      }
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
    } else if (arg === '-h' || arg === '--help') {
      return {
        command: 'help',
        positional: [],
        roots: [],
        presets: [],
        noResume: false,
        reset: false,
      }
    } else {
      positional.push(arg)
    }
  }

  const [command, ...rest] = positional
  return { command, positional: rest, configPath, roots, presets, role, workdir, prompt, noResume, reset }
}

async function cmdInit(opts: {
  configPath?: string
  roots: string[]
  presets: string[]
}): Promise<number> {
  const roots = opts.roots.length > 0 ? opts.roots : [process.cwd()]
  const presetNames = opts.presets.length > 0 ? opts.presets : ['codex', 'claude']
  const unknown = presetNames.filter((p) => !TOOL_PRESETS[p])
  if (unknown.length > 0) {
    console.error(
      `Unknown preset(s): ${unknown.join(', ')}. Available: ${Object.keys(TOOL_PRESETS).join(', ')}`,
    )
    return 1
  }

  const raw = createStarterConfig({ allowedRoots: roots, presetNames })
  const { configPath, warnings } = await saveConfig(raw, opts.configPath)
  console.log(`Initialized config at: ${configPath}`)
  console.log(`Tools: ${raw.tools.map((t) => t.name).join(', ')}`)
  console.log(`Roles: ${raw.roles.map((r) => `${r.name}(${r.tool}/${r.access})`).join(', ')}`)
  console.log(`Allowed roots: ${raw.security.allowedRoots.join(', ')}`)
  for (const w of warnings) {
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
  const tool = loaded.config.toolsByName[toolName]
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

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath)
    return true
  } catch {
    return false
  }
}

async function cmdSetupAgy(opts: ParsedCliFlags): Promise<number> {
  let configPath = await resolveConfigPath(opts.configPath, { forWrite: false })
  if (!(await fileExists(configPath))) {
    const initCode = await cmdInit({
      configPath: opts.configPath,
      roots: opts.roots,
      presets: opts.presets,
    })
    if (initCode !== 0) return initCode
    configPath = await resolveConfigPath(opts.configPath, { forWrite: false })
  } else {
    // Validate existing config before registering MCP server
    const loaded = await loadConfig(configPath)
    configPath = loaded.configPath
    console.log(`Using existing config: ${configPath}`)
  }

  const absDistMcpJs = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'mcp.js')
  if (!(await fileExists(absDistMcpJs))) {
    console.error(`Built MCP entrypoint not found at ${absDistMcpJs}. Run "npm run build" first.`)
    return 1
  }

  const agyArgs = [
    'mcp',
    'add',
    '--env',
    `AGENT_WRANGLER_CONFIG=${configPath}`,
    'agent-wrangler',
    process.execPath,
    absDistMcpJs,
  ]

  console.log(`Registering MCP server via: agy ${agyArgs.join(' ')}`)
  const outcome = await spawnCli({
    toolName: 'agy',
    command: 'agy',
    args: agyArgs,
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
    console.error(`Failed to register MCP server with agy (exit code ${outcome.code ?? 'null'}).`)
    return 1
  }

  const pluginDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'antigravity-plugin')
  console.log('\nNext steps:')
  console.log('  1. Verify MCP registration:  agy mcp list')
  console.log(`  2. Optional plugin install:  agy plugin install "${pluginDir}"`)
  console.log('  3. Restart or open a new Antigravity conversation to use wrangle_agent.')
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
    case 'setup-agy':
      process.exitCode = await cmdSetupAgy(parsed)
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

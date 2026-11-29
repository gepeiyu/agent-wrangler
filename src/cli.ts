#!/usr/bin/env node
import path from 'node:path'
import {
  ConfigNotFoundError,
  ConfigValidationError,
  loadConfig,
  resolveConfigPath,
  saveConfig,
} from './config.js'
import { buildWrangleDescription, lintDescriptions } from './description.js'
import { TOOL_PRESETS, createStarterConfig } from './presets.js'
import { probeToolBinary, testToolRoundtrip } from './probe.js'

function printHelp(): void {
  console.log(`dsh-agent-wrangler CLI

Usage:
  dsh-agent-wrangler init [--root <dir>]... [--presets agy,codex,claude] [--config <path>]
  dsh-agent-wrangler check [--config <path>]
  dsh-agent-wrangler test <toolName> [--config <path>]
  dsh-agent-wrangler preview [--config <path>]

Commands:
  init      Create a validated starter config.json using built-in presets
  check     Validate config.json and probe configured CLI binaries (--version)
  test      Run isolated create + resume memory roundtrip test for one tool
  preview   Print the exact wrangle_agent description visible to the main LLM
`)
}

function parseFlags(argv: string[]): {
  command?: string
  positional: string[]
  configPath?: string
  roots: string[]
  presets: string[]
} {
  const positional: string[] = []
  const roots: string[] = []
  const presets: string[] = []
  let configPath: string | undefined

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
    } else if (arg === '-h' || arg === '--help') {
      return { command: 'help', positional: [], roots: [], presets: [] }
    } else {
      positional.push(arg)
    }
  }

  const [command, ...rest] = positional
  return { command, positional: rest, configPath, roots, presets }
}

async function cmdInit(opts: {
  configPath?: string
  roots: string[]
  presets: string[]
}): Promise<number> {
  const roots = opts.roots.length > 0 ? opts.roots : [process.cwd()]
  const presetNames = opts.presets.length > 0 ? opts.presets : ['antigravity', 'codex', 'claude']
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
      console.error(`Config not found at ${err.configPath}. Run "dsh-agent-wrangler init" first.`)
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
    console.error('Usage: dsh-agent-wrangler test <toolName> [--config <path>]')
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

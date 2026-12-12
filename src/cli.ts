#!/usr/bin/env node
import { access, readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  bootstrapProject,
} from './bootstrap.js'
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
  buildOpenCodeMcpEntry,
  hostToSkillTarget,
  installSkillFiles,
  normalizeHostTarget,
  normalizeSkillTarget,
  renderMcpConfigSnippets,
  renderOpenCodeConfigJson,
  resolveCursorMcpConfigPath,
  resolveGeminiMcpConfigPath,
  resolveOpenCodeMcpConfigPath,
  upsertMcpJsonFile,
  upsertOpenCodeConfigFile,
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
import { cancelJob, runDetachedJob, startJob, waitForJob } from './job-runner.js'
import {
  getJobRecord,
  isActiveJobStatus,
  isTerminalJobStatus,
  listJobs,
  pruneJobs,
  summarizeJobMetrics,
  type JobStatusFilter,
} from './job-store.js'
import { probeToolBinary, testToolRoundtrip } from './probe.js'
import { spawnCli } from './process.js'
import { SERVER_VERSION } from './mcp.js'
import { pruneReports } from './reports.js'
import {
  closeTask,
  createTask,
  exportTask,
  getTask,
  listTasks,
  pruneTasks,
  updateTask,
  type TaskStatusFilter,
} from './task-store.js'
import {
  addRoleToConfig,
  composeRoleDescription,
  editRoleInConfig,
  removeRoleFromConfig,
  type RoleEditPatch,
} from './roles.js'
import type {
  Access,
  HandoffMode,
  IsolationMode,
  JobRecord,
  RawWranglerConfig,
  ToolConfig,
  WrangleOutput,
} from './types.js'
import {
  runConfigWizard,
  shouldRunInteractiveWizard,
  type WizardCommand,
} from './wizard.js'
import { resolveWorkdir } from './workdir.js'
import { cleanupWorktree, diffWorktree, listWorktrees } from './worktree.js'
import { executeWrangle } from './wrangler.js'

function printHelp(): void {
  console.log(`agent-wrangler CLI

Usage:
  agent-wrangler --version | -V
  agent-wrangler init [--root <dir>]... [--presets <list|all>] [--host <host>] [--write-policy <spec>] [--yes|-y] [--non-interactive] [--interactive|-i] [--config <path>]
  agent-wrangler init --project [--workdir <dir>] [--force]
  agent-wrangler configure [--root <dir>]... [--presets <list|all>] [--write-policy <spec>] [--config <path>]
  agent-wrangler roles list [--json] [--config <path>]
  agent-wrangler roles add <name> --tool <tool> --access <readonly|write> [--slot <slot>] (--desc <text> | --use-for <text> [--avoid <text>] [--precondition <text>] [--output <text>]) [--config <path>]
  agent-wrangler roles edit <name> [--tool <tool>] [--access <readonly|write>] [--slot <slot>] [--desc <text> | --use-for <text> [--avoid <text>] [--precondition <text>] [--output <text>]] [--config <path>]
  agent-wrangler roles remove <name> [--config <path>]
  agent-wrangler policy <tool|all> <full|safe> [--config <path>]
  agent-wrangler check [--json] [--config <path>]
  agent-wrangler test <toolName> [--config <path>]
  agent-wrangler preview [--config <path>]
  agent-wrangler run --role <role> --workdir <dir> --prompt <text> [--no-resume] [--reset] [--isolation none|worktree] [--worktree <name>] [--base-ref <ref>] [--no-keep-worktree] [--task <taskId>] [--task-title <text>] [--from-step <n[,m...]>] [--context-file <path>]... [--handoff excerpt|pointer|none] [--async] [--config <path>]
  agent-wrangler tasks create --workdir <dir> --title <text> [--id <taskId>] [--brief <text> | --brief-file <path>] [--json] [--config <path>]
  agent-wrangler tasks list --workdir <dir> [--status open|blocked|completed|archived|all] [--json] [--config <path>]
  agent-wrangler tasks show <taskId> --workdir <dir> [--timeline] [--step <n>] [--json] [--config <path>]
  agent-wrangler tasks note <taskId> --workdir <dir> --text <text> [--status open|blocked] [--json] [--config <path>]
  agent-wrangler tasks close <taskId> --workdir <dir> [--status completed|archived] [--text <text>] [--json] [--config <path>]
  agent-wrangler tasks prune --workdir <dir> [--older-than <hours>] [--all-closed] [--json] [--config <path>]
  agent-wrangler tasks export <taskId> --workdir <dir> --out <dir> [--json] [--config <path>]
  agent-wrangler jobs list --workdir <dir> [--active|--terminal] [--json] [--config <path>]
  agent-wrangler jobs show <jobId> --workdir <dir> [--json] [--config <path>]
  agent-wrangler jobs wait <jobId> --workdir <dir> [--timeout-ms <n>] [--config <path>]
  agent-wrangler jobs cancel <jobId> --workdir <dir> [--config <path>]
  agent-wrangler jobs prune --workdir <dir> [--older-than <hours>] [--all-terminal] [--include-reports] [--config <path>]
  agent-wrangler reports prune --workdir <dir> [--older-than <hours>] [--all] [--json] [--config <path>]
  agent-wrangler worktree list --workdir <dir> [--json] [--config <path>]
  agent-wrangler worktree diff <name> --workdir <dir> [--max-chars <n>] [--config <path>]
  agent-wrangler worktree cleanup <name> --workdir <dir> [--force] [--keep-branch] [--config <path>]
  agent-wrangler mcp-config [--format json|toml|opencode|cli|all] [--use-global-bin] [--scope user|project|local] [--config <path>]
  agent-wrangler install-skill [--target agents|agy|claude|codex|cursor|qoder|gemini|opencode|all] [--dir <path>] [--scope user|project]
  agent-wrangler setup <agy|claude|codex|cursor|qoder|gemini|opencode|generic> [--root <dir>]... [--presets <list|all>] [--write-policy <spec>] [--yes|-y] [--non-interactive] [--interactive|-i] [--reconfigure] [--scope user|project|local] [--no-skill] [--print-only] [--use-global-bin] [--config <path>]

Commands:
  init           Create config.json (interactive wizard on TTY by default; auto-detect with --yes/--presets/non-TTY), or scaffold project files with --project
  configure      Interactive wizard to edit enabled CLIs, write policies, per-CLI roles, and defaults (backs up config.json.bak)
  roles          List, add, edit, or remove configured roles non-interactively
  policy         Switch a built-in tool (or all built-in tools) between "full" and "safe" write policy
  check          Validate config.json and probe configured CLI binaries (--version)
  test           Run isolated create + resume memory roundtrip test for one tool
  preview        Print the exact wrangle_agent description visible to the host agent
  run            Execute a single wrangle_agent call directly from the CLI (or start an async job with --async)
  tasks          Manage file-backed Markdown task workspaces (.agent-wrangler/tasks/<taskId>/) for full-chain handoffs
  jobs           List, inspect, wait for, cancel, or prune daemonless async jobs under .agent-wrangler/jobs/
  reports        Prune persisted Markdown worker reports under .agent-wrangler/reports/
  worktree       List, inspect diffs, or clean up managed git worktrees under .agent-wrangler/worktrees/
  mcp-config     Print ready-to-use MCP config snippets (JSON, Codex TOML, CLI commands) for any host/harness
  install-skill  Install the universal agent-wrangler SKILL.md into standard or host-specific skill directories
  setup          One-step setup for a host: init config (wizard on first TTY run, or --reconfigure), register/print MCP, and install Skill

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
  tool?: string
  access?: string
  slot?: string
  desc?: string
  useFor?: string
  avoid?: string
  precondition?: string
  output?: string
  workdir?: string
  prompt?: string
  isolation?: string
  worktree?: string
  baseRef?: string
  maxChars?: string
  jobId?: string
  timeoutMs?: string
  olderThan?: string
  taskId?: string
  taskTitle?: string
  fromSteps: string[]
  contextFiles: string[]
  handoff?: string
  title?: string
  brief?: string
  briefFile?: string
  text?: string
  status?: string
  step?: string
  outDir?: string
  yes: boolean
  nonInteractive: boolean
  interactive: boolean
  reconfigure: boolean
  json: boolean
  asyncRun: boolean
  activeOnly: boolean
  terminalOnly: boolean
  allTerminal: boolean
  allClosed: boolean
  timeline: boolean
  all: boolean
  includeReports: boolean
  noResume: boolean
  reset: boolean
  noKeepWorktree: boolean
  force: boolean
  project: boolean
  keepBranch: boolean
  noSkill: boolean
  printOnly: boolean
  useGlobalBin: boolean
  unknownFlags: string[]
  missingValueFlags: string[]
}

function parseFlags(argv: string[]): ParsedCliFlags {
  const positional: string[] = []
  const roots: string[] = []
  const presets: string[] = []
  const fromSteps: string[] = []
  const contextFiles: string[] = []
  const unknownFlags: string[] = []
  const missingValueFlags: string[] = []
  let configPath: string | undefined
  let writePolicy: string | undefined
  let host: string | undefined
  let target: string | undefined
  let dir: string | undefined
  let format: string | undefined
  let scope: string | undefined
  let role: string | undefined
  let tool: string | undefined
  let access: string | undefined
  let slot: string | undefined
  let desc: string | undefined
  let useFor: string | undefined
  let avoid: string | undefined
  let precondition: string | undefined
  let output: string | undefined
  let workdir: string | undefined
  let prompt: string | undefined
  let isolation: string | undefined
  let worktree: string | undefined
  let baseRef: string | undefined
  let maxChars: string | undefined
  let jobId: string | undefined
  let timeoutMs: string | undefined
  let olderThan: string | undefined
  let taskId: string | undefined
  let taskTitle: string | undefined
  let handoff: string | undefined
  let title: string | undefined
  let brief: string | undefined
  let briefFile: string | undefined
  let text: string | undefined
  let status: string | undefined
  let step: string | undefined
  let outDir: string | undefined
  let yes = false
  let nonInteractive = false
  let interactive = false
  let reconfigure = false
  let json = false
  let asyncRun = false
  let activeOnly = false
  let terminalOnly = false
  let allTerminal = false
  let allClosed = false
  let timeline = false
  let all = false
  let includeReports = false
  let noResume = false
  let reset = false
  let noKeepWorktree = false
  let force = false
  let project = false
  let keepBranch = false
  let noSkill = false
  let printOnly = false
  let useGlobalBin = false

  let endOfOptions = false
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (endOfOptions) {
      positional.push(arg)
      continue
    }
    if (arg === '--') {
      endOfOptions = true
      continue
    }

    const consumeValue = (flagName: string): string | undefined => {
      if (i + 1 >= argv.length) {
        missingValueFlags.push(flagName)
        return undefined
      }
      return argv[++i]
    }

    if (arg === '--config') {
      configPath = consumeValue(arg)
    } else if (arg === '--root') {
      const val = consumeValue(arg)
      if (val !== undefined) roots.push(path.resolve(val))
    } else if (arg === '--presets') {
      const val = consumeValue(arg)
      if (val !== undefined) {
        const items = val
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
        for (const item of items) {
          presets.push(item)
        }
      }
    } else if (arg === '--write-policy') {
      writePolicy = consumeValue(arg)
    } else if (arg === '--host') {
      host = consumeValue(arg)
    } else if (arg === '--target') {
      target = consumeValue(arg)
    } else if (arg === '--dir') {
      dir = consumeValue(arg)
    } else if (arg === '--format') {
      format = consumeValue(arg)
    } else if (arg === '--scope') {
      scope = consumeValue(arg)
    } else if (arg === '--role') {
      role = consumeValue(arg)
    } else if (arg === '--tool') {
      tool = consumeValue(arg)
    } else if (arg === '--access') {
      access = consumeValue(arg)
    } else if (arg === '--slot') {
      slot = consumeValue(arg)
    } else if (arg === '--desc') {
      desc = consumeValue(arg)
    } else if (arg === '--use-for') {
      useFor = consumeValue(arg)
    } else if (arg === '--avoid') {
      avoid = consumeValue(arg)
    } else if (arg === '--precondition') {
      precondition = consumeValue(arg)
    } else if (arg === '--output') {
      output = consumeValue(arg)
    } else if (arg === '--workdir') {
      const val = consumeValue(arg)
      if (val !== undefined) workdir = path.resolve(val)
    } else if (arg === '--prompt') {
      prompt = consumeValue(arg)
    } else if (arg === '--isolation') {
      isolation = consumeValue(arg)
    } else if (arg === '--worktree') {
      worktree = consumeValue(arg)
    } else if (arg === '--base-ref') {
      baseRef = consumeValue(arg)
    } else if (arg === '--max-chars') {
      maxChars = consumeValue(arg)
    } else if (arg === '--job-id') {
      jobId = consumeValue(arg)
    } else if (arg === '--timeout-ms') {
      timeoutMs = consumeValue(arg)
    } else if (arg === '--older-than') {
      olderThan = consumeValue(arg)
    } else if (arg === '--task' || arg === '--id') {
      taskId = consumeValue(arg)
    } else if (arg === '--task-title') {
      taskTitle = consumeValue(arg)
    } else if (arg === '--from-step') {
      const val = consumeValue(arg)
      if (val !== undefined) {
        for (const item of val.split(',').map((s) => s.trim()).filter(Boolean)) {
          fromSteps.push(item)
        }
      }
    } else if (arg === '--context-file') {
      const val = consumeValue(arg)
      if (val !== undefined) contextFiles.push(val)
    } else if (arg === '--handoff') {
      handoff = consumeValue(arg)
    } else if (arg === '--title') {
      title = consumeValue(arg)
    } else if (arg === '--brief') {
      brief = consumeValue(arg)
    } else if (arg === '--brief-file') {
      briefFile = consumeValue(arg)
    } else if (arg === '--text') {
      text = consumeValue(arg)
    } else if (arg === '--status') {
      status = consumeValue(arg)
    } else if (arg === '--step') {
      step = consumeValue(arg)
    } else if (arg === '--out') {
      outDir = consumeValue(arg)
    } else if (arg === '--yes' || arg === '-y') {
      yes = true
    } else if (arg === '--non-interactive') {
      nonInteractive = true
    } else if (arg === '--interactive' || arg === '-i') {
      interactive = true
    } else if (arg === '--reconfigure') {
      reconfigure = true
    } else if (arg === '--json') {
      json = true
    } else if (arg === '--async') {
      asyncRun = true
    } else if (arg === '--active') {
      activeOnly = true
    } else if (arg === '--terminal') {
      terminalOnly = true
    } else if (arg === '--all-terminal') {
      allTerminal = true
    } else if (arg === '--all-closed') {
      allClosed = true
    } else if (arg === '--timeline') {
      timeline = true
    } else if (arg === '--all') {
      all = true
    } else if (arg === '--include-reports') {
      includeReports = true
    } else if (arg === '--no-resume') {
      noResume = true
    } else if (arg === '--reset') {
      reset = true
    } else if (arg === '--no-keep-worktree') {
      noKeepWorktree = true
    } else if (arg === '--force') {
      force = true
    } else if (arg === '--project') {
      project = true
    } else if (arg === '--keep-branch') {
      keepBranch = true
    } else if (arg === '--no-skill') {
      noSkill = true
    } else if (arg === '--print-only') {
      printOnly = true
    } else if (arg === '--use-global-bin') {
      useGlobalBin = true
    } else if (arg === '-V' || arg === '--version') {
      return {
        command: 'version',
        positional: [],
        roots: [],
        presets: [],
        fromSteps: [],
        contextFiles: [],
        yes: false,
        nonInteractive: false,
        interactive: false,
        reconfigure: false,
        json: false,
        asyncRun: false,
        activeOnly: false,
        terminalOnly: false,
        allTerminal: false,
        allClosed: false,
        timeline: false,
        all: false,
        includeReports: false,
        noResume: false,
        reset: false,
        noKeepWorktree: false,
        force: false,
        project: false,
        keepBranch: false,
        noSkill: false,
        printOnly: false,
        useGlobalBin: false,
        unknownFlags: [],
        missingValueFlags: [],
      }
    } else if (arg === '-h' || arg === '--help') {
      return {
        command: 'help',
        positional: [],
        roots: [],
        presets: [],
        fromSteps: [],
        contextFiles: [],
        yes: false,
        nonInteractive: false,
        interactive: false,
        reconfigure: false,
        json: false,
        asyncRun: false,
        activeOnly: false,
        terminalOnly: false,
        allTerminal: false,
        allClosed: false,
        timeline: false,
        all: false,
        includeReports: false,
        noResume: false,
        reset: false,
        noKeepWorktree: false,
        force: false,
        project: false,
        keepBranch: false,
        noSkill: false,
        printOnly: false,
        useGlobalBin: false,
        unknownFlags: [],
        missingValueFlags: [],
      }
    } else if (arg.startsWith('-') && arg.length > 1) {
      unknownFlags.push(arg)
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
    tool,
    access,
    slot,
    desc,
    useFor,
    avoid,
    precondition,
    output,
    workdir,
    prompt,
    isolation,
    worktree,
    baseRef,
    maxChars,
    jobId,
    timeoutMs,
    olderThan,
    taskId,
    taskTitle,
    fromSteps,
    contextFiles,
    handoff,
    title,
    brief,
    briefFile,
    text,
    status,
    step,
    outDir,
    yes,
    nonInteractive,
    interactive,
    reconfigure,
    json,
    asyncRun,
    activeOnly,
    terminalOnly,
    allTerminal,
    allClosed,
    timeline,
    all,
    includeReports,
    noResume,
    reset,
    noKeepWorktree,
    force,
    project,
    keepBranch,
    noSkill,
    printOnly,
    useGlobalBin,
    unknownFlags,
    missingValueFlags,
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

async function cmdInitProject(opts: { workdir?: string; force: boolean }): Promise<number> {
  const res = await bootstrapProject({
    workdir: opts.workdir,
    force: opts.force,
  })
  console.log(`Bootstrapped Agent Wrangler project files in: ${res.targetDir}`)
  console.log(`  [${res.stateDir.action}] ${res.stateDir.path}`)
  console.log(`  [${res.wranglerMd.action}] ${res.wranglerMd.path}`)
  console.log(`  [${res.gitignore.action}] ${res.gitignore.path}`)
  console.log('\nNote: Global config (~/.agent-wrangler/config.json) was not modified.')
  return 0
}

function isInteractiveTTY(): boolean {
  return Boolean(process.stdin.isTTY && process.stdout.isTTY)
}

function validateExplicitPresets(explicitPresets: readonly string[]): string | undefined {
  if (explicitPresets.length === 0) return undefined
  const expanded = expandPresetNames(explicitPresets)
  const unknown = expanded.filter((p) => !(p in TOOL_PRESETS))
  if (unknown.length > 0) {
    return `Unknown preset(s): ${unknown.join(', ')}. Available: ${ALL_PRESET_NAMES.join(', ')}, all`
  }
  return undefined
}

async function cmdInit(opts: {
  configPath?: string
  roots: string[]
  presets: string[]
  host?: string
  writePolicy?: string
  project?: boolean
  workdir?: string
  force?: boolean
  yes?: boolean
  nonInteractive?: boolean
  interactive?: boolean
  printOnly?: boolean
  wizardCommand?: WizardCommand
}): Promise<number> {
  if (opts.project) {
    return cmdInitProject({ workdir: opts.workdir, force: Boolean(opts.force) })
  }

  let hostTarget: HostTarget | undefined
  if (opts.host) {
    hostTarget = normalizeHostTarget(opts.host)
    if (!hostTarget) {
      console.error(
        `Unknown host "${opts.host}". Supported: agy, claude, codex, cursor, qoder, gemini, opencode, generic`,
      )
      return 1
    }
  }

  let defaultPolicy: WritePolicy = 'full'
  let writePolicies: WritePolicyMap = {}
  let explicitDefaultPolicy: WritePolicy | undefined
  if (opts.writePolicy) {
    try {
      const parsed = parseWritePolicySpec(opts.writePolicy)
      explicitDefaultPolicy = parsed.defaultPolicy
      defaultPolicy = parsed.defaultPolicy ?? 'full'
      writePolicies = parsed.perTool
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err))
      return 1
    }
  }

  const presetErr = validateExplicitPresets(opts.presets)
  if (presetErr) {
    console.error(presetErr)
    return 1
  }

  const tty = isInteractiveTTY()
  if (opts.interactive && !tty) {
    console.error(
      'Cannot run interactive wizard (--interactive) without a TTY. In non-interactive environments, use --yes, --presets, "agent-wrangler roles", or "agent-wrangler policy".',
    )
    return 1
  }

  const useWizard = shouldRunInteractiveWizard({
    command: opts.wizardCommand ?? 'init',
    isTTY: tty,
    yes: opts.yes,
    nonInteractive: opts.nonInteractive,
    interactive: opts.interactive,
    printOnly: opts.printOnly,
    project: opts.project,
    hasExplicitPresets: opts.presets.length > 0,
    configExists: false,
  })

  if (useWizard) {
    const resolvedPath = await resolveConfigPath(opts.configPath)
    let existingConfig: RawWranglerConfig | undefined
    if (await fileExists(resolvedPath)) {
      const loaded = await loadConfig(resolvedPath)
      existingConfig = loaded.raw
    }
    const result = await runConfigWizard({
      mode: opts.wizardCommand ?? 'init',
      configPath: resolvedPath,
      existingConfig,
      backupExisting: Boolean(existingConfig),
      host: hostTarget,
      initialRoots: opts.roots,
      initialPresets: opts.presets,
      defaultWritePolicy: explicitDefaultPolicy,
      writePolicies,
    })
    return result.saved ? 0 : 1
  }

  const presetRes = await resolvePresetsForInit(opts.presets, hostTarget)
  if (!presetRes.ok) {
    console.error(presetRes.error)
    return 1
  }

  if (presetRes.source === 'detected') {
    console.log(`Auto-detected installed CLI preset(s): ${presetRes.presetNames.join(', ')}`)
    console.log(
      'Note: PATH auto-detection checks binary presence only (not account login/API keys). Prune unused CLIs anytime via "agent-wrangler configure", "agent-wrangler roles remove <name>", or "--presets <list>".',
    )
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

async function cmdConfigure(opts: ParsedCliFlags): Promise<number> {
  const tty = isInteractiveTTY()
  if (!tty) {
    console.error(
      'agent-wrangler configure requires an interactive TTY. In non-interactive environments, use "agent-wrangler init --yes", "agent-wrangler roles <list|add|edit|remove>", or "agent-wrangler policy <tool|all> <full|safe>".',
    )
    return 1
  }
  if (opts.yes || opts.nonInteractive) {
    console.error(
      'agent-wrangler configure is interactive-only and cannot be combined with --yes or --non-interactive. Use "agent-wrangler init --yes", "agent-wrangler roles", or "agent-wrangler policy" instead.',
    )
    return 1
  }

  let explicitDefaultPolicy: WritePolicy | undefined
  let writePolicies: WritePolicyMap = {}
  if (opts.writePolicy) {
    try {
      const parsed = parseWritePolicySpec(opts.writePolicy)
      explicitDefaultPolicy = parsed.defaultPolicy
      writePolicies = parsed.perTool
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err))
      return 1
    }
  }

  const presetErr = validateExplicitPresets(opts.presets)
  if (presetErr) {
    console.error(presetErr)
    return 1
  }

  const configPath = await resolveConfigPath(opts.configPath)
  let existingConfig: RawWranglerConfig | undefined
  if (await fileExists(configPath)) {
    const loaded = await loadConfig(configPath)
    existingConfig = loaded.raw
  }

  const res = await runConfigWizard({
    mode: 'configure',
    configPath,
    existingConfig,
    backupExisting: true,
    initialRoots: opts.roots,
    initialPresets: opts.presets,
    defaultWritePolicy: explicitDefaultPolicy,
    writePolicies,
  })
  return res.saved ? 0 : 1
}

function resolveConfiguredToolName(tools: readonly ToolConfig[], rawTool: string): string {
  const trimmed = rawTool.trim()
  if (tools.some((t) => t.name === trimmed)) return trimmed
  const normalized = normalizePresetName(trimmed)
  if (tools.some((t) => t.name === normalized)) return normalized
  return trimmed
}

function printRolesUsage(): void {
  console.error(
    'Usage:\n' +
      '  agent-wrangler roles list [--json] [--config <path>]\n' +
      '  agent-wrangler roles add <name> --tool <tool> --access <readonly|write> [--slot <slot>] (--desc <text> | --use-for <text> [--avoid <text>] [--precondition <text>] [--output <text>]) [--config <path>]\n' +
      '  agent-wrangler roles edit <name> [--tool <tool>] [--access <readonly|write>] [--slot <slot>] [--desc <text> | --use-for <text> [--avoid <text>] [--precondition <text>] [--output <text>]] [--config <path>]\n' +
      '  agent-wrangler roles remove <name> [--config <path>]',
  )
}

async function cmdRoles(opts: ParsedCliFlags): Promise<number> {
  const action = opts.positional[0]
  const roleName = opts.positional[1]

  if (!action || !['list', 'add', 'edit', 'remove'].includes(action)) {
    printRolesUsage()
    return 1
  }

  if (action === 'list') {
    const loaded = await loadConfig(opts.configPath)
    if (opts.json) {
      console.log(
        JSON.stringify(
          {
            configPath: loaded.configPath,
            roles: loaded.config.roles,
          },
          null,
          2,
        ),
      )
      return 0
    }
    console.log(`Config: ${loaded.configPath}`)
    for (const r of loaded.config.roles) {
      console.log(`  - ${r.name}  tool=${r.tool}  access=${r.access}  slot=${r.sessionSlot}`)
      console.log(`    ${r.description}`)
    }
    return 0
  }

  if (!roleName) {
    printRolesUsage()
    return 1
  }

  if (action === 'remove') {
    const loaded = await loadConfig(opts.configPath)
    const nextRaw = removeRoleFromConfig(loaded.raw, roleName)
    const saved = await saveConfig(nextRaw, loaded.configPath)
    console.log(`Removed role "${roleName.trim()}" from ${saved.configPath}.`)
    return 0
  }

  const hasDesc = opts.desc !== undefined
  const hasStructured =
    opts.useFor !== undefined ||
    opts.avoid !== undefined ||
    opts.precondition !== undefined ||
    opts.output !== undefined

  if (hasDesc && hasStructured) {
    console.error(
      'Ambiguous description flags: provide either --desc <text> OR --use-for <text> [--avoid <text>] [--precondition <text>] [--output <text>], not both.',
    )
    return 1
  }

  if (action === 'add') {
    if (!opts.tool || !opts.access) {
      printRolesUsage()
      return 1
    }
    const access = opts.access.trim().toLowerCase()
    if (access !== 'readonly' && access !== 'write') {
      console.error(`Invalid --access "${opts.access}". Expected "readonly" or "write".`)
      return 1
    }
    if (!hasDesc && !opts.useFor) {
      console.error(
        'Missing role description: provide either --desc <text> or --use-for <text> [--avoid <text>] [--precondition <text>] [--output <text>].',
      )
      return 1
    }

    const description = hasDesc
      ? opts.desc!.trim()
      : composeRoleDescription({
          useFor: opts.useFor!,
          avoid: opts.avoid,
          precondition: opts.precondition,
          output: opts.output,
        })

    const loaded = await loadConfig(opts.configPath)
    const toolName = resolveConfiguredToolName(loaded.raw.tools, opts.tool)
    const sessionSlot = opts.slot !== undefined ? opts.slot.trim() : roleName.trim()

    const nextRaw = addRoleToConfig(loaded.raw, {
      name: roleName.trim(),
      tool: toolName,
      access,
      sessionSlot,
      description,
    })
    const saved = await saveConfig(nextRaw, loaded.configPath)
    console.log(
      `Added role "${roleName.trim()}" (${toolName}/${access}, slot=${sessionSlot}) in ${saved.configPath}.`,
    )
    const hints = lintDescriptions(nextRaw)
    if (hints.length > 0) {
      console.log('--- Description Lint Hints ---')
      for (const h of hints) {
        console.log(`[${h.level.toUpperCase()}] ${h.path}: ${h.message}`)
      }
    }
    for (const w of saved.warnings) {
      console.warn(`Warning: ${w}`)
    }
    return 0
  }

  // edit
  if (hasStructured && opts.useFor === undefined) {
    console.error(
      'Missing --use-for <text>: --avoid, --precondition, and --output require --use-for.',
    )
    return 1
  }

  let parsedAccess: Access | undefined
  if (opts.access !== undefined) {
    const lowered = opts.access.trim().toLowerCase()
    if (lowered !== 'readonly' && lowered !== 'write') {
      console.error(`Invalid --access "${opts.access}". Expected "readonly" or "write".`)
      return 1
    }
    parsedAccess = lowered
  }

  let description: string | undefined
  if (hasDesc) {
    description = opts.desc!.trim()
  } else if (opts.useFor !== undefined) {
    description = composeRoleDescription({
      useFor: opts.useFor,
      avoid: opts.avoid,
      precondition: opts.precondition,
      output: opts.output,
    })
  }

  if (
    opts.tool === undefined &&
    parsedAccess === undefined &&
    opts.slot === undefined &&
    description === undefined
  ) {
    console.error(
      'No fields specified to edit. Provide at least one of --tool, --access, --slot, --desc, or --use-for.',
    )
    return 1
  }

  const loaded = await loadConfig(opts.configPath)
  const patch: RoleEditPatch = {}
  if (opts.tool !== undefined) {
    patch.tool = resolveConfiguredToolName(loaded.raw.tools, opts.tool)
  }
  if (parsedAccess !== undefined) {
    patch.access = parsedAccess
  }
  if (opts.slot !== undefined) {
    patch.sessionSlot = opts.slot.trim()
  }
  if (description !== undefined) {
    patch.description = description
  }

  const nextRaw = editRoleInConfig(loaded.raw, roleName, patch)
  const saved = await saveConfig(nextRaw, loaded.configPath)
  console.log(`Updated role "${roleName.trim()}" in ${saved.configPath}.`)
  const hints = lintDescriptions(nextRaw)
  if (hints.length > 0) {
    console.log('--- Description Lint Hints ---')
    for (const h of hints) {
      console.log(`[${h.level.toUpperCase()}] ${h.path}: ${h.message}`)
    }
  }
  for (const w of saved.warnings) {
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

async function cmdCheck(opts: { configPath?: string; json?: boolean }): Promise<number> {
  try {
    const loaded = await loadConfig(opts.configPath)
    if (opts.json) {
      const toolResults = await Promise.all(
        loaded.config.tools.map(async (tool) => {
          const probe = await probeToolBinary(tool)
          return { name: tool.name, ...probe }
        }),
      )
      const allProbesOk = toolResults.every((r) => r.ok)
      console.log(
        JSON.stringify(
          {
            ok: allProbesOk,
            configPath: loaded.configPath,
            warnings: loaded.warnings,
            tools: toolResults,
          },
          null,
          2,
        ),
      )
      return allProbesOk ? 0 : 1
    }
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
    if (opts.json) {
      const resolvedPath =
        err instanceof ConfigNotFoundError
          ? err.configPath
          : await resolveConfigPath(opts.configPath)
      const payload: Record<string, unknown> = {
        ok: false,
        configPath: resolvedPath,
        warnings: [],
        tools: [],
        error: err instanceof Error ? err.message : String(err),
        ...(err instanceof ConfigValidationError ? { issues: err.issues } : {}),
      }
      console.log(JSON.stringify(payload, null, 2))
      return 1
    }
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
      'Usage: agent-wrangler run --role <role> --workdir <dir> --prompt <text> [--no-resume] [--reset] [--isolation none|worktree] [--worktree <name>] [--base-ref <ref>] [--no-keep-worktree] [--async] [--config <path>]',
    )
    return 1
  }
  let isolation: IsolationMode | undefined
  if (opts.isolation !== undefined) {
    if (opts.isolation !== 'none' && opts.isolation !== 'worktree') {
      console.error(`Invalid --isolation "${opts.isolation}". Expected "none" or "worktree".`)
      return 1
    }
    isolation = opts.isolation
  }
  let handoffMode: HandoffMode | undefined
  if (opts.handoff !== undefined) {
    if (opts.handoff !== 'excerpt' && opts.handoff !== 'pointer' && opts.handoff !== 'none') {
      console.error(`Invalid --handoff "${opts.handoff}". Expected "excerpt", "pointer", or "none".`)
      return 1
    }
    handoffMode = opts.handoff
  }
  let parsedFromSteps: number[] | undefined
  if (opts.fromSteps.length > 0) {
    parsedFromSteps = []
    for (const rawStep of opts.fromSteps) {
      const n = Number(rawStep)
      if (!Number.isInteger(n) || n < 1) {
        console.error(`Invalid --from-step "${rawStep}". Expected a positive integer.`)
        return 1
      }
      parsedFromSteps.push(n)
    }
  }
  const loaded = await loadConfig(opts.configPath)

  if (opts.asyncRun) {
    const started = await startJob(
      loaded.config,
      {
        role: opts.role,
        workdir: opts.workdir,
        prompt: opts.prompt,
        resume: opts.noResume ? false : undefined,
        resetSession: opts.reset ? true : undefined,
        isolation,
        worktreeName: opts.worktree,
        baseRef: opts.baseRef,
        keepWorktree: opts.noKeepWorktree ? false : undefined,
        taskId: opts.taskId,
        taskTitle: opts.taskTitle,
        fromSteps: parsedFromSteps,
        contextFiles: opts.contextFiles.length > 0 ? opts.contextFiles : undefined,
        handoffMode,
      },
      { configPath: loaded.configPath },
    )
    console.log(`jobId=${started.jobId}`)
    console.log(`status=${started.status}`)
    if (started.job.taskId) {
      console.log(`taskId=${started.job.taskId}`)
    }
    if (started.worktreeName) {
      console.log(`worktree=${started.worktreeName}`)
    }
    if (started.branch) {
      console.log(`branch=${started.branch}`)
    }
    console.log(`logPath=${started.logPath}`)
    return 0
  }

  const res = await executeWrangle(loaded.config, {
    role: opts.role,
    workdir: opts.workdir,
    prompt: opts.prompt,
    resume: opts.noResume ? false : undefined,
    resetSession: opts.reset ? true : undefined,
    isolation,
    worktreeName: opts.worktree,
    baseRef: opts.baseRef,
    keepWorktree: opts.noKeepWorktree ? false : undefined,
    taskId: opts.taskId,
    taskTitle: opts.taskTitle,
    fromSteps: parsedFromSteps,
    contextFiles: opts.contextFiles.length > 0 ? opts.contextFiles : undefined,
    handoffMode,
  })
  console.log(`${formatHeader(res)}\n\n${res.output}`)
  return 0
}

async function cmdTasks(opts: ParsedCliFlags): Promise<number> {
  const action = opts.positional[0]
  const idPositional = opts.positional[1]
  if (
    !action ||
    !['create', 'list', 'show', 'note', 'close', 'prune', 'export'].includes(action) ||
    !opts.workdir
  ) {
    console.error(
      'Usage:\n' +
        '  agent-wrangler tasks create --workdir <dir> --title <text> [--id <taskId>] [--brief <text> | --brief-file <path>] [--json] [--config <path>]\n' +
        '  agent-wrangler tasks list --workdir <dir> [--status open|blocked|completed|archived|all] [--json] [--config <path>]\n' +
        '  agent-wrangler tasks show <taskId> --workdir <dir> [--timeline] [--step <n>] [--json] [--config <path>]\n' +
        '  agent-wrangler tasks note <taskId> --workdir <dir> --text <text> [--status open|blocked] [--json] [--config <path>]\n' +
        '  agent-wrangler tasks close <taskId> --workdir <dir> [--status completed|archived] [--text <text>] [--json] [--config <path>]\n' +
        '  agent-wrangler tasks prune --workdir <dir> [--older-than <hours>] [--all-closed] [--json] [--config <path>]\n' +
        '  agent-wrangler tasks export <taskId> --workdir <dir> --out <dir> [--json] [--config <path>]',
    )
    return 1
  }

  const loaded = await loadConfig(opts.configPath)
  const allowedRoots = loaded.config.security.canonicalAllowedRoots

  if (action === 'create') {
    if (!opts.title) {
      console.error('Missing required --title <text> for "tasks create".')
      return 1
    }
    if (opts.brief !== undefined && opts.briefFile !== undefined) {
      console.error('Provide either --brief <text> or --brief-file <path>, not both.')
      return 1
    }
    let briefText = opts.brief
    if (opts.briefFile) {
      briefText = await readFile(path.resolve(opts.briefFile), 'utf8')
    }
    const created = await createTask({
      workdir: opts.workdir,
      allowedRoots,
      title: opts.title,
      taskId: opts.taskId,
      brief: briefText,
    })
    if (opts.json) {
      console.log(
        JSON.stringify(
          {
            task: created.task,
            taskDir: created.paths.taskDir,
            briefPath: created.paths.briefPath,
            handoffPath: created.paths.handoffPath,
            timelinePath: created.paths.timelinePath,
          },
          null,
          2,
        ),
      )
      return 0
    }
    console.log(`Created task "${created.task.taskId}" (${created.task.title})`)
    console.log(`  Brief:    ${created.paths.briefPath}`)
    console.log(`  Handoff:  ${created.paths.handoffPath}`)
    console.log(`  Timeline: ${created.paths.timelinePath}`)
    return 0
  }

  if (action === 'list') {
    const rawStatus = (opts.status ?? 'all').trim().toLowerCase()
    if (!['all', 'open', 'blocked', 'completed', 'archived'].includes(rawStatus)) {
      console.error(`Invalid --status "${opts.status}". Expected open, blocked, completed, archived, or all.`)
      return 1
    }
    const listed = await listTasks(opts.workdir, allowedRoots, {
      statusFilter: rawStatus as TaskStatusFilter,
    })
    if (opts.json) {
      console.log(JSON.stringify(listed, null, 2))
      return 0
    }
    if (listed.tasks.length === 0) {
      console.log('No tasks found.')
      return 0
    }
    for (const t of listed.tasks) {
      const latest = t.latestStep !== undefined ? `  latest=#${t.latestStep}(${t.latestRole}/${t.latestStatus})` : ''
      console.log(`${t.taskId}  status=${t.status}  steps=${t.stepCount}${latest}  title="${t.title}"`)
    }
    return 0
  }

  if (action === 'prune') {
    let olderThanHours = loaded.config.defaults.taskRetentionHours
    if (opts.olderThan !== undefined) {
      const parsedHours = Number(opts.olderThan)
      if (!Number.isFinite(parsedHours) || parsedHours < 0) {
        console.error(`Invalid --older-than "${opts.olderThan}". Expected a non-negative number of hours.`)
        return 1
      }
      olderThanHours = parsedHours
    }
    const res = await pruneTasks(opts.workdir, allowedRoots, {
      olderThanHours,
      allClosed: opts.allClosed,
    })
    if (opts.json) {
      console.log(JSON.stringify({ workdir: opts.workdir, ...res }, null, 2))
      return 0
    }
    console.log(
      `Pruned ${res.pruned.length} task(s) (kept=${res.kept}, skippedOpen=${res.skippedOpen}).`,
    )
    return 0
  }

  const targetTaskId = idPositional ?? opts.taskId
  if (!targetTaskId) {
    console.error(`Missing <taskId> for "tasks ${action}".`)
    return 1
  }

  if (action === 'show') {
    let stepNum: number | undefined
    if (opts.step !== undefined) {
      const parsed = Number(opts.step)
      if (!Number.isInteger(parsed) || parsed < 1) {
        console.error(`Invalid --step "${opts.step}". Expected a positive integer.`)
        return 1
      }
      stepNum = parsed
    }
    const found = await getTask(opts.workdir, allowedRoots, targetTaskId, {
      includeBrief: true,
      includeHandoff: true,
      includeTimeline: true,
      step: stepNum,
    })
    if (!found) {
      console.error(`Task "${targetTaskId}" not found.`)
      return 1
    }
    if (opts.json) {
      console.log(
        JSON.stringify(
          {
            task: found.task,
            taskDir: found.paths.taskDir,
            briefPath: found.paths.briefPath,
            handoffPath: found.paths.handoffPath,
            timelinePath: found.paths.timelinePath,
            ...(found.stepPath ? { stepPath: found.stepPath, stepContent: found.stepContent } : {}),
            ...(opts.timeline ? { timeline: found.timeline } : { handoff: found.handoff }),
          },
          null,
          2,
        ),
      )
      return 0
    }
    if (stepNum !== undefined && found.stepContent !== undefined) {
      console.log(found.stepContent)
      return 0
    }
    if (opts.timeline && found.timeline !== undefined) {
      console.log(found.timeline)
      return 0
    }
    console.log(found.handoff ?? '')
    return 0
  }

  if (action === 'note') {
    if (!opts.text && !opts.status) {
      console.error('Provide --text <text> and/or --status <open|blocked> for "tasks note".')
      return 1
    }
    let nextStatus: 'open' | 'blocked' | undefined
    if (opts.status !== undefined) {
      const lowered = opts.status.trim().toLowerCase()
      if (lowered !== 'open' && lowered !== 'blocked') {
        console.error(`Invalid --status "${opts.status}". Expected "open" or "blocked".`)
        return 1
      }
      nextStatus = lowered
    }
    const updated = await updateTask(opts.workdir, allowedRoots, targetTaskId, {
      note: opts.text,
      status: nextStatus,
    })
    if (opts.json) {
      console.log(JSON.stringify({ task: updated.task, handoffPath: updated.paths.handoffPath }, null, 2))
      return 0
    }
    console.log(`Updated task "${updated.task.taskId}" (status=${updated.task.status}, notes=${updated.task.notes.length}).`)
    return 0
  }

  if (action === 'close') {
    let closeStatus: 'completed' | 'archived' = 'completed'
    if (opts.status !== undefined) {
      const lowered = opts.status.trim().toLowerCase()
      if (lowered !== 'completed' && lowered !== 'archived') {
        console.error(`Invalid --status "${opts.status}". Expected "completed" or "archived".`)
        return 1
      }
      closeStatus = lowered
    }
    const closed = await closeTask(opts.workdir, allowedRoots, targetTaskId, {
      status: closeStatus,
      note: opts.text,
    })
    if (opts.json) {
      console.log(JSON.stringify({ task: closed.task, timelinePath: closed.paths.timelinePath }, null, 2))
      return 0
    }
    console.log(`Closed task "${closed.task.taskId}" with status="${closed.task.status}".`)
    return 0
  }

  // export
  if (!opts.outDir) {
    console.error('Missing required --out <dir> for "tasks export".')
    return 1
  }
  const exported = await exportTask(opts.workdir, allowedRoots, targetTaskId, opts.outDir)
  if (opts.json) {
    console.log(JSON.stringify(exported, null, 2))
    return 0
  }
  console.log(`Exported ${exported.exportedFiles.length} file(s) from task "${exported.taskId}" to ${exported.outDir}`)
  return 0
}

function formatCliJobHeader(job: JobRecord): string {
  const outputLike: WrangleOutput = {
    output: job.summary ?? '',
    tool: job.tool,
    role: job.role,
    access: job.access,
    sessionSlot: job.sessionSlot,
    sessionId: job.sessionId ?? '',
    reusedSession: job.reusedSession ?? false,
    resumeFallback: job.resumeFallback ?? false,
    truncated: job.truncated ?? false,
    durationMs: job.durationMs ?? 0,
    ...(job.verification ? { verification: job.verification } : {}),
    ...(job.reportPath ? { reportPath: job.reportPath } : {}),
  }
  return formatHeader(outputLike).replace(/^\[wrangle /, `[wrangle jobId=${job.jobId} `)
}

async function cmdJobs(opts: ParsedCliFlags): Promise<number> {
  const action = opts.positional[0]
  const jobIdArg = opts.positional[1]

  if (!action || !['list', 'show', 'wait', 'cancel', 'prune'].includes(action) || !opts.workdir) {
    console.error(
      'Usage:\n' +
        '  agent-wrangler jobs list --workdir <dir> [--active|--terminal] [--config <path>]\n' +
        '  agent-wrangler jobs show <jobId> --workdir <dir> [--config <path>]\n' +
        '  agent-wrangler jobs wait <jobId> --workdir <dir> [--timeout-ms <n>] [--config <path>]\n' +
        '  agent-wrangler jobs cancel <jobId> --workdir <dir> [--config <path>]\n' +
        '  agent-wrangler jobs prune --workdir <dir> [--older-than <hours>] [--all-terminal] [--config <path>]',
    )
    return 1
  }

  const loaded = await loadConfig(opts.configPath)
  const allowedRoots = loaded.config.security.canonicalAllowedRoots
  const canonicalWorkdir = await resolveWorkdir(opts.workdir, allowedRoots)

  if (action === 'list') {
    if (opts.activeOnly && opts.terminalOnly) {
      console.error('Cannot combine --active and --terminal.')
      return 1
    }
    const statusFilter: JobStatusFilter = opts.activeOnly
      ? 'active'
      : opts.terminalOnly
        ? 'terminal'
        : 'all'
    const { jobs } = await listJobs(canonicalWorkdir, allowedRoots, {
      statusFilter,
      reconcile: true,
    })
    const metrics = summarizeJobMetrics(jobs)
    if (opts.json) {
      console.log(
        JSON.stringify(
          {
            workdir: canonicalWorkdir,
            jobs,
            metrics,
          },
          null,
          2,
        ),
      )
      return 0
    }
    if (jobs.length === 0) {
      console.log('No jobs found.')
      return 0
    }
    for (const job of jobs) {
      const wt = job.worktreeName ? `  worktree=${job.worktreeName}` : ''
      const dur = typeof job.durationMs === 'number' ? `  durationMs=${job.durationMs}` : ''
      const chg = typeof job.changedFilesCount === 'number' ? `  changed=${job.changedFilesCount}` : ''
      console.log(
        `${job.jobId}  status=${job.status}  role=${job.role}  tool=${job.tool}  slot=${job.sessionSlot}${wt}${chg}${dur}`,
      )
    }
    const medianStr = metrics.medianDurationMs !== null ? `${metrics.medianDurationMs}` : 'n/a'
    console.log(
      `Summary: total=${metrics.total} active=${metrics.active} succeeded=${metrics.succeeded} failed=${metrics.failed} timedOut=${metrics.timedOut} cancelled=${metrics.cancelled} medianDurationMs=${medianStr} totalDurationMs=${metrics.totalDurationMs}`,
    )
    return 0
  }

  if (action === 'prune') {
    let olderThanHours = loaded.config.defaults.jobRetentionHours
    if (opts.olderThan !== undefined) {
      const parsedHours = Number(opts.olderThan)
      if (!Number.isFinite(parsedHours) || parsedHours < 0) {
        console.error(`Invalid --older-than "${opts.olderThan}". Expected a non-negative number of hours.`)
        return 1
      }
      olderThanHours = parsedHours
    }
    const res = await pruneJobs(canonicalWorkdir, allowedRoots, {
      olderThanHours,
      allTerminal: opts.allTerminal,
      includeReports: opts.includeReports,
    })
    if (opts.json) {
      console.log(JSON.stringify({ workdir: canonicalWorkdir, ...res }, null, 2))
      return 0
    }
    const reportNote = opts.includeReports ? `, prunedReports=${res.prunedReports.length}` : ''
    console.log(
      `Pruned ${res.pruned.length} job(s) (kept=${res.kept}, skippedActive=${res.skippedActive}${reportNote}).`,
    )
    return 0
  }

  if (!jobIdArg) {
    console.error(`Usage: agent-wrangler jobs ${action} <jobId> --workdir <dir> [--config <path>]`)
    return 1
  }

  if (action === 'show') {
    const { job } = await getJobRecord(canonicalWorkdir, allowedRoots, jobIdArg, { reconcile: true })
    if (!job) {
      console.error(`Job "${jobIdArg}" not found.`)
      return 1
    }
    console.log(JSON.stringify(job, null, 2))
    return 0
  }

  if (action === 'cancel') {
    const res = await cancelJob(canonicalWorkdir, allowedRoots, jobIdArg)
    console.log(
      `Job "${res.job.jobId}" status=${res.job.status} (alreadyTerminal=${res.alreadyTerminal})`,
    )
    return 0
  }

  // wait
  let waitTimeoutMs = loaded.config.defaults.timeoutMs
  if (opts.timeoutMs !== undefined) {
    const parsedMs = Number(opts.timeoutMs)
    if (!Number.isInteger(parsedMs) || parsedMs <= 0) {
      console.error(`Invalid --timeout-ms "${opts.timeoutMs}". Expected a positive integer.`)
      return 1
    }
    waitTimeoutMs = parsedMs
  }
  const job = await waitForJob(canonicalWorkdir, allowedRoots, jobIdArg, {
    timeoutMs: waitTimeoutMs,
  })
  if (!job) {
    console.error(`Job "${jobIdArg}" not found.`)
    return 1
  }
  if (!isTerminalJobStatus(job.status)) {
    console.error(
      `Timed out waiting for job "${job.jobId}" after ${waitTimeoutMs}ms (current status: ${job.status}).`,
    )
    return 1
  }
  if (job.status === 'succeeded') {
    console.log(`${formatCliJobHeader(job)}\n\n${job.summary ?? ''}`)
    return 0
  }
  console.error(`Job "${job.jobId}" ended with status=${job.status}: ${job.error ?? '(no error message)'}`)
  console.error(`Log: ${job.logPath}`)
  if (job.reportPath) {
    console.error(`Report: ${job.reportPath}`)
  }
  return 1
}

async function cmdReports(opts: ParsedCliFlags): Promise<number> {
  const action = opts.positional[0]
  if (action !== 'prune' || !opts.workdir) {
    console.error(
      'Usage:\n' +
        '  agent-wrangler reports prune --workdir <dir> [--older-than <hours>] [--all] [--json] [--config <path>]',
    )
    return 1
  }

  const loaded = await loadConfig(opts.configPath)
  const allowedRoots = loaded.config.security.canonicalAllowedRoots
  const canonicalWorkdir = await resolveWorkdir(opts.workdir, allowedRoots)

  let olderThanHours = loaded.config.defaults.reportRetentionHours
  if (opts.olderThan !== undefined) {
    const parsedHours = Number(opts.olderThan)
    if (!Number.isFinite(parsedHours) || parsedHours < 0) {
      console.error(`Invalid --older-than "${opts.olderThan}". Expected a non-negative number of hours.`)
      return 1
    }
    olderThanHours = parsedHours
  }

  const res = await pruneReports(canonicalWorkdir, allowedRoots, {
    olderThanHours,
    all: opts.all,
  })
  if (opts.json) {
    console.log(JSON.stringify({ workdir: canonicalWorkdir, ...res }, null, 2))
    return 0
  }
  console.log(`Pruned ${res.pruned.length} report(s) (kept=${res.kept}).`)
  return 0
}

async function cmdJobRunnerInternal(opts: ParsedCliFlags): Promise<number> {
  if (!opts.workdir || !opts.jobId || !opts.configPath) {
    console.error(
      'Internal error: __job-runner requires --workdir <dir> --job-id <id> --config <path>',
    )
    return 1
  }
  await runDetachedJob({
    configPath: opts.configPath,
    workdir: opts.workdir,
    jobId: opts.jobId,
  })
  return 0
}

async function cmdWorktree(opts: ParsedCliFlags): Promise<number> {
  const action = opts.positional[0]
  const name = opts.positional[1]

  if (!action || !['list', 'diff', 'cleanup'].includes(action) || !opts.workdir) {
    console.error(
      'Usage:\n' +
        '  agent-wrangler worktree list --workdir <dir> [--config <path>]\n' +
        '  agent-wrangler worktree diff <name> --workdir <dir> [--max-chars <n>] [--config <path>]\n' +
        '  agent-wrangler worktree cleanup <name> --workdir <dir> [--force] [--keep-branch] [--config <path>]',
    )
    return 1
  }

  const loaded = await loadConfig(opts.configPath)
  const allowedRoots = loaded.config.security.canonicalAllowedRoots

  if (action === 'list') {
    const canonicalWorkdir = await resolveWorkdir(opts.workdir, allowedRoots)
    const items = await listWorktrees(canonicalWorkdir, allowedRoots)
    if (opts.json) {
      console.log(
        JSON.stringify(
          {
            workdir: canonicalWorkdir,
            worktrees: items,
          },
          null,
          2,
        ),
      )
      return 0
    }
    if (items.length === 0) {
      console.log('No managed worktrees found.')
      return 0
    }
    for (const item of items) {
      const dirtyLabel = item.dirty ? 'dirty' : 'clean'
      console.log(
        `${item.name}  branch=${item.branch}  base=${item.baseRef}  commitsAhead=${item.commitsAhead}  changed=${item.changedFilesCount}  untracked=${item.untrackedFilesCount}  status=${dirtyLabel}  path=${item.path}`,
      )
    }
    return 0
  }

  if (action === 'diff') {
    if (!name) {
      console.error(
        'Usage: agent-wrangler worktree diff <name> --workdir <dir> [--max-chars <n>] [--config <path>]',
      )
      return 1
    }
    let maxDiffChars: number | undefined
    if (opts.maxChars !== undefined) {
      const parsedNum = Number(opts.maxChars)
      if (!Number.isInteger(parsedNum) || parsedNum < 200) {
        console.error(`Invalid --max-chars "${opts.maxChars}". Expected an integer >= 200.`)
        return 1
      }
      maxDiffChars = parsedNum
    }
    const diff = await diffWorktree(opts.workdir, allowedRoots, name, { maxDiffChars })
    console.log(
      `[worktree name=${diff.name} branch=${diff.branch} base=${diff.baseRef} commitsAhead=${diff.commitsAhead} changed=${diff.changedFilesCount} untracked=${diff.untrackedFilesCount} truncated=${diff.truncated}]`,
    )
    console.log(`Path: ${diff.path}`)
    if (diff.statusLines.length > 0) {
      console.log('\n--- Status ---')
      console.log(diff.statusLines.join('\n'))
    }
    if (diff.diffStat) {
      console.log('\n--- Diff Stat ---')
      console.log(diff.diffStat)
    }
    if (diff.patch) {
      console.log('\n--- Patch ---')
      console.log(diff.patch)
    }
    return 0
  }

  // cleanup
  if (!name) {
    console.error(
      'Usage: agent-wrangler worktree cleanup <name> --workdir <dir> [--force] [--keep-branch] [--config <path>]',
    )
    return 1
  }
  const result = await cleanupWorktree(opts.workdir, allowedRoots, name, {
    force: opts.force,
    deleteBranch: !opts.keepBranch,
  })
  console.log(
    `Cleaned up worktree "${result.name}" (removedWorktree=${result.removedWorktree}, deletedBranch=${result.deletedBranch}, clearedSessionSlots=${result.clearedSessionSlots.length > 0 ? result.clearedSessionSlots.join(',') : 'none'})`,
  )
  return 0
}

async function cmdMcpConfig(opts: ParsedCliFlags): Promise<number> {
  const scope = parseMcpScope(opts.scope)
  if (!scope) {
    console.error(`Invalid --scope "${opts.scope}". Expected: user, project, or local.`)
    return 1
  }

  const format = (opts.format ?? 'json').trim().toLowerCase()
  if (!['json', 'toml', 'opencode', 'cli', 'all'].includes(format)) {
    console.error(`Invalid --format "${opts.format}". Expected: json, toml, opencode, cli, or all.`)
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
  if (format === 'opencode') {
    console.log(snippets.opencodeJson)
    return 0
  }
  if (format === 'cli') {
    console.log(`# Antigravity (agy)\n${snippets.cli.agy.display}\n`)
    console.log(`# Claude Code\n${snippets.cli.claude.display}\n`)
    console.log(`# Codex CLI\n${snippets.cli.codex.display}\n`)
    console.log(`# Qoder CLI\n${snippets.cli.qoder.display}`)
    return 0
  }

  console.log('# Universal MCP JSON (Cursor / Qoder IDE / Claude Desktop / .mcp.json / other)')
  console.log(snippets.json)
  console.log('\n# OpenCode JSON (~/.config/opencode/opencode.json or ./opencode.json)')
  console.log(snippets.opencodeJson)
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
      `Unknown skill target "${rawTarget}". Supported: agents, agy, claude, codex, cursor, qoder, gemini, opencode, all`,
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
  const tty = isInteractiveTTY()
  if ((opts.interactive || opts.reconfigure) && !tty && !opts.printOnly) {
    console.error(
      `Cannot run interactive setup (${opts.reconfigure ? '--reconfigure' : '--interactive'}) without a TTY. Use --yes, "agent-wrangler roles", or "agent-wrangler policy" in non-interactive shells.`,
    )
    return { ok: false, code: 1 }
  }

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
      yes: opts.yes,
      nonInteractive: opts.nonInteractive,
      interactive: opts.interactive,
      printOnly: opts.printOnly,
      wizardCommand: 'setup',
    })
    if (initCode !== 0) return { ok: false, code: initCode }
    configPath = await resolveConfigPath(opts.configPath)
    return { ok: true, configPath }
  }

  if (opts.reconfigure) {
    if (opts.printOnly) {
      console.log(`Using existing config (reconfigure skipped under --print-only): ${configPath}`)
      return { ok: true, configPath }
    }
    if (opts.yes || opts.nonInteractive) {
      console.error(
        '--reconfigure requires an interactive wizard and cannot be combined with --yes or --non-interactive. Use "agent-wrangler roles" or "agent-wrangler policy" instead.',
      )
      return { ok: false, code: 1 }
    }
    let explicitDefaultPolicy: WritePolicy | undefined
    let writePolicies: WritePolicyMap = {}
    if (opts.writePolicy) {
      try {
        const parsed = parseWritePolicySpec(opts.writePolicy)
        explicitDefaultPolicy = parsed.defaultPolicy
        writePolicies = parsed.perTool
      } catch (err) {
        console.error(err instanceof Error ? err.message : String(err))
        return { ok: false, code: 1 }
      }
    }
    const presetErr = validateExplicitPresets(opts.presets)
    if (presetErr) {
      console.error(presetErr)
      return { ok: false, code: 1 }
    }
    const loaded = await loadConfig(configPath)
    const res = await runConfigWizard({
      mode: 'setup',
      configPath: loaded.configPath,
      existingConfig: loaded.raw,
      backupExisting: true,
      host,
      initialRoots: opts.roots,
      initialPresets: opts.presets,
      defaultWritePolicy: explicitDefaultPolicy,
      writePolicies,
    })
    if (!res.saved) return { ok: false, code: 1 }
    return { ok: true, configPath: res.configPath }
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
      'Usage: agent-wrangler setup <agy|claude|codex|cursor|qoder|gemini|opencode|generic> [--root <dir>]... [--presets <list|all>] [--write-policy <spec>] [--yes|-y] [--non-interactive] [--interactive|-i] [--reconfigure] [--scope user|project|local] [--no-skill] [--print-only]',
    )
    return 1
  }

  const host = normalizeHostTarget(rawHost)
  if (!host) {
    console.error(
      `Unknown setup target "${rawHost}". Supported: agy, claude, codex, cursor, qoder, gemini, opencode, generic`,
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

  if (host === 'gemini') {
    const installScope = toInstallScope(scope)
    const geminiMcpPath = resolveGeminiMcpConfigPath(installScope)
    const entry = buildMcpServerEntry({
      configPath,
      mcpEntryPath: absDistMcpJs,
      useGlobalBin: opts.useGlobalBin,
    })

    if (opts.printOnly) {
      console.log(`Gemini CLI MCP config target (--print-only): ${geminiMcpPath}`)
      console.log(JSON.stringify({ mcpServers: { 'agent-wrangler': entry } }, null, 2))
    } else {
      const res = await upsertMcpJsonFile(geminiMcpPath, entry)
      const action = res.replaced ? 'Updated' : res.existed ? 'Merged' : 'Created'
      console.log(`${action} Gemini CLI MCP config at: ${res.filePath}`)
    }

    await maybeInstallSkillForSetup(host, scope, opts)
    console.log('\nNext steps:')
    console.log('  1. Start Gemini CLI and run `/mcp` to verify agent-wrangler is connected.')
    console.log('  2. Use wrangle_agent from Gemini CLI to delegate tasks to configured workers.')
    return 0
  }

  if (host === 'opencode') {
    const installScope = toInstallScope(scope)
    const openCodeConfigPath = resolveOpenCodeMcpConfigPath(installScope)
    const openCodeEntry = buildOpenCodeMcpEntry({
      configPath,
      mcpEntryPath: absDistMcpJs,
      useGlobalBin: opts.useGlobalBin,
    })
    // Avoid creating `.opencode/skills/` at project scope (OpenCode auto-runs npm/bun install inside `.opencode/`).
    // Instead install to `.agents/skills/` and register `.agents/skills` in `opencode.json` `skills.paths`.
    // For user scope, OpenCode auto-loads `~/.agents/skills/` natively.
    const projectSkillPath = installScope === 'project' && !opts.noSkill ? '.agents/skills' : undefined

    if (opts.printOnly) {
      console.log(`OpenCode MCP config target (--print-only): ${openCodeConfigPath}`)
      console.log(renderOpenCodeConfigJson(openCodeEntry, { skillPath: projectSkillPath }))
    } else {
      const res = await upsertOpenCodeConfigFile(openCodeConfigPath, openCodeEntry, {
        skillPath: projectSkillPath,
      })
      const action = res.replaced ? 'Updated' : res.existed ? 'Merged' : 'Created'
      console.log(`${action} OpenCode MCP config at: ${res.filePath}`)
    }

    await maybeInstallSkillForSetup(host, scope, opts)
    console.log('\nNext steps:')
    console.log('  1. Verify MCP registration:  opencode mcp list')
    console.log('  2. Restart OpenCode to load the updated opencode.json (MCP timeout is set to 600s).')
    console.log(
      '  3. For long-running tasks (e.g. large refactors or multi-file implementations), prefer wrangle_job async or keep timeout >= 600000ms.',
    )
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
  if (parsed.command !== 'help' && parsed.command !== 'version') {
    if (parsed.missingValueFlags.length > 0) {
      console.error(`Missing value for option(s): ${parsed.missingValueFlags.join(', ')}`)
      process.exitCode = 1
      return
    }
    if (parsed.unknownFlags.length > 0) {
      console.error(`Unknown option(s): ${parsed.unknownFlags.join(', ')}`)
      process.exitCode = 1
      return
    }
  }
  switch (parsed.command) {
    case 'version':
      console.log(SERVER_VERSION)
      return
    case undefined:
    case 'help':
      printHelp()
      return
    case 'init':
      process.exitCode = await cmdInit(parsed)
      return
    case 'configure':
      process.exitCode = await cmdConfigure(parsed)
      return
    case 'roles':
      process.exitCode = await cmdRoles(parsed)
      return
    case 'policy':
      process.exitCode = await cmdPolicy(parsed.positional[0], parsed.positional[1], parsed.configPath)
      return
    case 'check':
      process.exitCode = await cmdCheck({ configPath: parsed.configPath, json: parsed.json })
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
    case 'tasks':
      process.exitCode = await cmdTasks(parsed)
      return
    case 'jobs':
      process.exitCode = await cmdJobs(parsed)
      return
    case 'reports':
      process.exitCode = await cmdReports(parsed)
      return
    case '__job-runner': {
      const code = await cmdJobRunnerInternal(parsed)
      process.exit(code)
      return
    }
    case 'worktree':
      process.exitCode = await cmdWorktree(parsed)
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

import path from 'node:path'
import readline from 'node:readline/promises'
import { resolveConfigPath, saveConfig, validateConfig } from './config.js'
import { buildWrangleDescription, lintDescriptions } from './description.js'
import {
  ALL_PRESET_NAMES,
  CONFIG_SCHEMA_URL,
  DEFAULT_ROLES,
  TOOL_PRESETS,
  WRITE_POLICY_ARGS,
  applyWritePolicy,
  clonePreset,
  detectInstalledPresets,
  expandPresetNames,
  getDefaultPresetsForHost,
  hostToPresetName,
  isPresetName,
  normalizePresetName,
  type HostTarget,
  type PresetName,
  type WritePolicy,
  type WritePolicyMap,
} from './presets.js'
import { probeToolBinary } from './probe.js'
import {
  addRoleToConfig,
  composeRoleDescription,
  editRoleInConfig,
  findCompatibleSlots,
  findSlotOwner,
} from './roles.js'
import type {
  Access,
  DefaultsConfig,
  DescriptionLintHint,
  IsolationMode,
  ProbeResult,
  RawWranglerConfig,
  RoleConfig,
  ToolConfig,
  WranglerConfig,
} from './types.js'
import { canonicalizeExistingDir } from './workdir.js'

export type WizardCommand = 'init' | 'setup' | 'configure'

export interface ShouldRunWizardParams {
  command: WizardCommand
  isTTY: boolean
  yes?: boolean
  nonInteractive?: boolean
  interactive?: boolean
  printOnly?: boolean
  project?: boolean
  hasExplicitPresets?: boolean
  configExists?: boolean
  reconfigure?: boolean
}

/**
 * Deterministic decision helper (`REQ-CFG-01` & `REQ-CFG-04`) controlling whether
 * `init`, `setup`, or `configure` launches the interactive onboarding wizard.
 */
export function shouldRunInteractiveWizard(params: ShouldRunWizardParams): boolean {
  if (
    !params.isTTY ||
    params.yes ||
    params.nonInteractive ||
    params.printOnly ||
    params.project
  ) {
    return false
  }

  if (params.command === 'configure') {
    return true
  }

  if (params.command === 'setup') {
    if (params.configExists) {
      return Boolean(params.reconfigure)
    }
    if (params.interactive) {
      return true
    }
    return !params.hasExplicitPresets
  }

  // init (without --project)
  if (params.interactive) {
    return true
  }
  return !params.hasExplicitPresets
}

export class WizardCancelledError extends Error {
  constructor(message = 'Wizard cancelled by user') {
    super(message)
    this.name = 'WizardCancelledError'
  }
}

export interface WizardIO {
  print(message: string): void
  ask(prompt: string, defaultValue?: string): Promise<string>
  confirm(prompt: string, defaultYes?: boolean): Promise<boolean>
  close(): void
}

function formatQuestionPrompt(prompt: string, defaultValue?: string): string {
  const base = prompt.trimEnd().replace(/[:?]\s*$/, '')
  const punct = prompt.trimEnd().endsWith('?') ? '?' : ':'
  if (defaultValue !== undefined && defaultValue.length > 0) {
    return `${base} [${defaultValue}]${punct} `
  }
  return `${base}${punct} `
}

function isReadlineCancelError(err: unknown): boolean {
  if (err instanceof WizardCancelledError) return true
  if (!err || typeof err !== 'object') return false
  const e = err as { name?: string; code?: string }
  return (
    e.name === 'AbortError' ||
    e.code === 'ABORT_ERR' ||
    e.code === 'ERR_USE_AFTER_CLOSE'
  )
}

/**
 * Zero-dependency `WizardIO` backed by Node.js built-in `node:readline/promises` (`INV-07`).
 */
export function createReadlineWizardIO(
  input: NodeJS.ReadableStream = process.stdin,
  output: NodeJS.WritableStream = process.stdout,
): WizardIO {
  const rl = readline.createInterface({
    input,
    output,
    terminal: Boolean((input as NodeJS.ReadStream).isTTY),
  })

  let closed = false
  let cancelled = false
  let activeAbort: AbortController | null = null

  rl.on('SIGINT', () => {
    cancelled = true
    activeAbort?.abort()
    rl.close()
  })

  rl.on('close', () => {
    closed = true
    activeAbort?.abort()
  })

  const ask = async (prompt: string, defaultValue?: string): Promise<string> => {
    if (closed || cancelled) {
      throw new WizardCancelledError()
    }
    const controller = new AbortController()
    activeAbort = controller
    try {
      const formatted = formatQuestionPrompt(prompt, defaultValue)
      const raw = await rl.question(formatted, { signal: controller.signal })
      if (cancelled) {
        throw new WizardCancelledError()
      }
      const trimmed = raw.trim()
      if (trimmed.length === 0 && defaultValue !== undefined) {
        return defaultValue
      }
      return trimmed
    } catch (err) {
      if (cancelled || closed || isReadlineCancelError(err)) {
        throw new WizardCancelledError()
      }
      throw err
    } finally {
      if (activeAbort === controller) {
        activeAbort = null
      }
    }
  }

  const confirm = async (prompt: string, defaultYes = true): Promise<boolean> => {
    const hint = defaultYes ? '[Y/n]' : '[y/N]'
    while (true) {
      const answer = (await ask(`${prompt} ${hint}`)).toLowerCase()
      if (answer === '') return defaultYes
      if (answer === 'y' || answer === 'yes') return true
      if (answer === 'n' || answer === 'no') return false
      output.write('Please answer "y" or "n".\n')
    }
  }

  return {
    print(message: string): void {
      output.write(`${message}\n`)
    },
    ask,
    confirm,
    close(): void {
      if (!closed) {
        closed = true
        rl.close()
      }
    },
  }
}

export interface RunConfigWizardOptions {
  mode: WizardCommand
  io?: WizardIO
  configPath?: string
  existingConfig?: RawWranglerConfig
  host?: HostTarget
  initialRoots?: string[]
  initialPresets?: string[]
  defaultWritePolicy?: WritePolicy
  writePolicies?: WritePolicyMap
  backupExisting?: boolean
  cwd?: string
  detectPresets?: (opts?: { excludeHost?: HostTarget }) => Promise<PresetName[]>
  probeBinary?: (tool: Pick<ToolConfig, 'name' | 'command' | 'env'>) => Promise<ProbeResult>
}

export interface RunConfigWizardResult {
  saved: boolean
  cancelled: boolean
  configPath: string
  backupPath?: string
  raw?: RawWranglerConfig
  config?: WranglerConfig
  warnings?: string[]
  lintHints?: DescriptionLintHint[]
  probeResults?: Record<string, ProbeResult>
}

function sameStringArray(a: readonly string[] | undefined, b: readonly string[]): boolean {
  if (!a || a.length !== b.length) return false
  return a.every((v, i) => v === b[i])
}

function inferToolWritePolicy(tool: ToolConfig): WritePolicy | 'custom' {
  if (!isPresetName(tool.name)) return 'custom'
  const writeArgs = tool.accessArgs?.write
  if (sameStringArray(writeArgs, WRITE_POLICY_ARGS[tool.name].safe)) {
    return 'safe'
  }
  return 'full'
}

function formatRoleTable(roles: readonly RoleConfig[]): string[] {
  if (roles.length === 0) {
    return ['  (no roles configured for this CLI)']
  }
  return roles.map(
    (r, idx) =>
      `  ${idx + 1}. ${r.name} | access=${r.access} | slot=${r.sessionSlot} | ${r.description}`,
  )
}

async function promptAllowedRoots(
  io: WizardIO,
  defaultRoots: readonly string[],
): Promise<string[]> {
  io.print('\nStep 1/4 — Workspace Allowlist (security.allowedRoots)')
  io.print(`  Default root(s): ${defaultRoots.join(', ')}`)

  while (true) {
    const rawInput = await io.ask(
      'Allowed workspace root(s) (comma-separated absolute paths, Enter to keep default)',
      defaultRoots.join(', '),
    )
    const entries = rawInput
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)

    if (entries.length === 0) {
      io.print('  Error: At least one existing absolute directory path is required.')
      continue
    }

    const validated: string[] = []
    const seen = new Set<string>()
    let hadError = false
    for (const entry of entries) {
      try {
        await canonicalizeExistingDir(entry, 'security.allowedRoots')
        const resolved = path.resolve(entry)
        if (!seen.has(resolved)) {
          seen.add(resolved)
          validated.push(resolved)
        }
      } catch (err) {
        io.print(`  Invalid root "${entry}": ${err instanceof Error ? err.message : String(err)}`)
        hadError = true
      }
    }

    if (!hadError && validated.length > 0) {
      return validated
    }
  }
}

async function promptSelectedTools(
  io: WizardIO,
  options: {
    installedPresets: readonly PresetName[]
    host?: HostTarget
    existingConfig?: RawWranglerConfig
    initialPresets?: readonly string[]
    defaultWritePolicy?: WritePolicy
    writePolicies?: WritePolicyMap
  },
): Promise<ToolConfig[]> {
  io.print('\nStep 2/4 — Detect & Select Local CLIs (tools[])')

  const installedSet = new Set<PresetName>(options.installedPresets)
  const hostPreset = hostToPresetName(options.host)
  const customTools = (options.existingConfig?.tools ?? [])
    .filter((t) => !isPresetName(t.name))
    .map((t) => structuredClone(t))

  let defaultPresets: PresetName[]
  if (options.initialPresets && options.initialPresets.length > 0) {
    defaultPresets = expandPresetNames(options.initialPresets).filter(isPresetName)
  } else if (options.existingConfig) {
    defaultPresets = options.existingConfig.tools
      .map((t) => t.name)
      .filter(isPresetName)
  } else {
    const autoDetected = options.installedPresets.filter((p) => p !== hostPreset)
    defaultPresets = autoDetected.length > 0 ? autoDetected : getDefaultPresetsForHost(options.host)
  }

  const defaultPresetSet = new Set<PresetName>(defaultPresets)
  for (let i = 0; i < ALL_PRESET_NAMES.length; i++) {
    const presetName = ALL_PRESET_NAMES[i]!
    const preset = TOOL_PRESETS[presetName]
    const status = installedSet.has(presetName) ? 'installed' : 'not found'
    const hostNote = presetName === hostPreset ? ' (host - excluded by default)' : ''
    const selectedMark = defaultPresetSet.has(presetName) ? '*' : ' '
    io.print(
      `  ${selectedMark} ${i + 1}. ${presetName.padEnd(11)} (${preset.command.padEnd(8)}) [${status}]${hostNote}`,
    )
  }

  if (customTools.length > 0) {
    io.print(
      `  Preserved custom tool(s): ${customTools.map((t) => `${t.name} (${t.command})`).join(', ')}`,
    )
  }

  const defaultSelectionStr =
    defaultPresets.length > 0 ? defaultPresets.join(',') : customTools.length > 0 ? 'none' : ''

  let chosenPresets: PresetName[] = []
  while (true) {
    const answer = await io.ask(
      'Select built-in CLIs by number or name (comma-separated, "all", or Enter for defaults)',
      defaultSelectionStr,
    )
    const tokens = answer
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)

    if (tokens.length === 1 && tokens[0]!.toLowerCase() === 'none') {
      if (customTools.length > 0) {
        chosenPresets = []
        break
      }
      io.print('  Error: At least one CLI tool must be enabled.')
      continue
    }

    const resolved: PresetName[] = []
    const seen = new Set<PresetName>()
    let invalidToken: string | undefined

    for (const token of tokens) {
      if (/^\d+$/.test(token)) {
        const idx = Number(token)
        if (idx < 1 || idx > ALL_PRESET_NAMES.length) {
          invalidToken = token
          break
        }
        const preset = ALL_PRESET_NAMES[idx - 1]!
        if (!seen.has(preset)) {
          seen.add(preset)
          resolved.push(preset)
        }
        continue
      }

      const normalized = normalizePresetName(token)
      if (normalized === 'all') {
        for (const preset of ALL_PRESET_NAMES) {
          if (!seen.has(preset)) {
            seen.add(preset)
            resolved.push(preset)
          }
        }
        continue
      }

      if (isPresetName(normalized)) {
        if (!seen.has(normalized)) {
          seen.add(normalized)
          resolved.push(normalized)
        }
        continue
      }

      invalidToken = token
      break
    }

    if (invalidToken) {
      io.print(
        `  Invalid CLI selection "${invalidToken}". Use indices 1-${ALL_PRESET_NAMES.length}, preset names (${ALL_PRESET_NAMES.join(', ')}), or "all".`,
      )
      continue
    }

    if (resolved.length === 0 && customTools.length === 0) {
      io.print('  Error: At least one CLI tool must be enabled.')
      continue
    }

    chosenPresets = resolved
    break
  }

  const existingToolsByName = new Map(
    (options.existingConfig?.tools ?? []).map((t) => [t.name, t]),
  )
  const fallbackPolicy: WritePolicy = options.defaultWritePolicy ?? 'full'

  const tools: ToolConfig[] = []
  for (const presetName of chosenPresets) {
    const existing = existingToolsByName.get(presetName)
    if (existing) {
      const copy = structuredClone(existing)
      const explicitPolicy = options.writePolicies?.[presetName] ?? options.defaultWritePolicy
      if (explicitPolicy) {
        applyWritePolicy(copy, explicitPolicy)
      }
      tools.push(copy)
    } else {
      const policy = options.writePolicies?.[presetName] ?? fallbackPolicy
      tools.push(clonePreset(presetName, policy)!)
    }
  }

  for (const custom of customTools) {
    tools.push(custom)
  }

  return tools
}

async function promptGuidedDescription(io: WizardIO): Promise<string> {
  let useFor = ''
  while (!useFor) {
    useFor = (await io.ask('  Use for (required)')).trim()
    if (!useFor) {
      io.print('  Error: "Use for" cannot be empty.')
    }
  }
  const avoid = (await io.ask('  Avoid (optional)', '')).trim()
  const precondition = (await io.ask('  Precondition (optional)', '')).trim()
  const output = (await io.ask('  Output (optional)', '')).trim()
  return composeRoleDescription({
    useFor,
    ...(avoid ? { avoid } : {}),
    ...(precondition ? { precondition } : {}),
    ...(output ? { output } : {}),
  })
}

async function promptDirectDescription(io: WizardIO, defaultValue?: string): Promise<string> {
  while (true) {
    const desc = (await io.ask('  Description', defaultValue)).trim()
    if (desc) return desc
    io.print('  Error: Description cannot be empty.')
  }
}

async function promptAddRoleForTool(
  io: WizardIO,
  draftBase: Pick<RawWranglerConfig, 'tools' | 'defaults' | 'security'>,
  allRoles: RoleConfig[],
  toolName: string,
): Promise<RoleConfig[]> {
  let roleName = ''
  while (true) {
    roleName = (await io.ask('  Role name')).trim()
    if (!roleName) {
      io.print('  Error: Role name cannot be empty.')
      continue
    }
    if (allRoles.some((r) => r.name === roleName)) {
      io.print(`  Error: Role "${roleName}" already exists. Choose a unique name.`)
      continue
    }
    break
  }

  let access: Access = 'write'
  while (true) {
    const rawAccess = (await io.ask('  Access (readonly/write)', 'write')).toLowerCase()
    if (rawAccess === 'readonly' || rawAccess === 'write') {
      access = rawAccess
      break
    }
    io.print('  Error: Expected "readonly" or "write".')
  }

  const compatibleSlots = findCompatibleSlots({ roles: allRoles }, toolName, access)
  if (compatibleSlots.length > 0) {
    io.print(
      `  Compatible existing slot(s) on (${toolName}, ${access}): ${compatibleSlots.join(', ')}`,
    )
  }

  let sessionSlot = roleName
  while (true) {
    sessionSlot = (await io.ask('  Session slot', roleName)).trim()
    if (!sessionSlot) {
      io.print('  Error: Session slot cannot be empty.')
      continue
    }
    const owner = findSlotOwner({ roles: allRoles }, sessionSlot)
    if (owner && (owner.tool !== toolName || owner.access !== access)) {
      io.print(
        `  Conflict: Slot "${sessionSlot}" is already bound by role "${owner.roleName}" to (${owner.tool}, ${owner.access}); cannot bind to (${toolName}, ${access}).`,
      )
      continue
    }
    break
  }

  let description = ''
  while (true) {
    const mode = (
      await io.ask('  Description style ([g] guided 4-part / [d] direct line)', 'g')
    ).toLowerCase()
    if (mode === 'g' || mode === 'guided') {
      description = await promptGuidedDescription(io)
      break
    }
    if (mode === 'd' || mode === 'direct') {
      description = await promptDirectDescription(io)
      break
    }
    io.print('  Error: Enter "g" (guided 4-part) or "d" (direct line).')
  }

  const next = addRoleToConfig(
    {
      ...draftBase,
      roles: allRoles,
    },
    {
      name: roleName,
      tool: toolName,
      access,
      sessionSlot,
      description,
    },
  )
  io.print(`  Added role "${roleName}" (${toolName}/${access}, slot=${sessionSlot}).`)
  return next.roles
}

async function promptEditRoleForTool(
  io: WizardIO,
  draftBase: Pick<RawWranglerConfig, 'tools' | 'defaults' | 'security'>,
  allRoles: RoleConfig[],
  targetRole: RoleConfig,
): Promise<RoleConfig[]> {
  io.print(`  Editing role "${targetRole.name}" (press Enter to keep current values):`)

  let access: Access = targetRole.access
  while (true) {
    const rawAccess = (await io.ask('  Access (readonly/write)', targetRole.access)).toLowerCase()
    if (rawAccess === 'readonly' || rawAccess === 'write') {
      access = rawAccess
      break
    }
    io.print('  Error: Expected "readonly" or "write".')
  }

  const compatibleSlots = findCompatibleSlots(
    { roles: allRoles },
    targetRole.tool,
    access,
    targetRole.name,
  )
  if (compatibleSlots.length > 0) {
    io.print(
      `  Compatible existing slot(s) on (${targetRole.tool}, ${access}): ${compatibleSlots.join(', ')}`,
    )
  }

  let sessionSlot = targetRole.sessionSlot
  while (true) {
    sessionSlot = (await io.ask('  Session slot', targetRole.sessionSlot)).trim()
    if (!sessionSlot) {
      io.print('  Error: Session slot cannot be empty.')
      continue
    }
    const owner = findSlotOwner({ roles: allRoles }, sessionSlot, targetRole.name)
    if (owner && (owner.tool !== targetRole.tool || owner.access !== access)) {
      io.print(
        `  Conflict: Slot "${sessionSlot}" is already bound by role "${owner.roleName}" to (${owner.tool}, ${owner.access}); cannot bind to (${targetRole.tool}, ${access}).`,
      )
      continue
    }
    break
  }

  let description = targetRole.description
  while (true) {
    const descAction = (
      await io.ask('  Description ([k] keep / [g] guided 4-part / [d] direct line)', 'k')
    ).toLowerCase()
    if (descAction === 'k' || descAction === 'keep') {
      break
    }
    if (descAction === 'g' || descAction === 'guided') {
      description = await promptGuidedDescription(io)
      break
    }
    if (descAction === 'd' || descAction === 'direct') {
      description = await promptDirectDescription(io, targetRole.description)
      break
    }
    io.print('  Error: Enter "k" (keep), "g" (guided 4-part), or "d" (direct line).')
  }

  const next = editRoleInConfig(
    {
      ...draftBase,
      roles: allRoles,
    },
    targetRole.name,
    {
      access,
      sessionSlot,
      description,
    },
  )
  io.print(`  Updated role "${targetRole.name}".`)
  return next.roles
}

async function promptPerCliConfiguration(
  io: WizardIO,
  tools: ToolConfig[],
  initialRoles: RoleConfig[],
  draftBase: Pick<RawWranglerConfig, 'defaults' | 'security'>,
  options: {
    defaultWritePolicy?: WritePolicy
    writePolicies?: WritePolicyMap
  },
): Promise<RoleConfig[]> {
  io.print('\nStep 3/4 — Per-CLI Write Policy & Roles')

  let allRoles = structuredClone(initialRoles)

  for (let i = 0; i < tools.length; i++) {
    const tool = tools[i]!
    io.print(`\n[${i + 1}/${tools.length}] CLI: ${tool.name} (${tool.command})`)

    // a. Write policy (built-in presets only)
    if (isPresetName(tool.name)) {
      const detectedPolicy = inferToolWritePolicy(tool)
      const currentPolicy: WritePolicy =
        options.writePolicies?.[tool.name] ??
        options.defaultWritePolicy ??
        (detectedPolicy === 'safe' ? 'safe' : 'full')
      const fullFlags = WRITE_POLICY_ARGS[tool.name].full.join(' ') || '(none)'
      const safeFlags = WRITE_POLICY_ARGS[tool.name].safe.join(' ') || '(none)'
      io.print(`  Write policies: full=[${fullFlags}] | safe=[${safeFlags}]`)

      while (true) {
        const chosen = (
          await io.ask(`  Write policy for ${tool.name} (full/safe)`, currentPolicy)
        ).toLowerCase()
        if (chosen === 'full' || chosen === 'safe') {
          applyWritePolicy(tool, chosen)
          break
        }
        io.print('  Error: Expected "full" or "safe".')
      }
    } else {
      io.print('  Custom tool — preserving existing command, templates, and accessArgs.')
    }

    // b & c. Current roles + per-CLI action loop
    const printCurrentToolRoles = () => {
      const toolRoles = allRoles.filter((r) => r.tool === tool.name)
      io.print(`  Roles for ${tool.name}:`)
      for (const line of formatRoleTable(toolRoles)) {
        io.print(line)
      }
      return toolRoles
    }

    printCurrentToolRoles()

    while (true) {
      const rawAction = await io.ask(
        `  Action for ${tool.name} ([Enter/k] keep, [a] add, [e <n>] edit, [r <n>] remove, [d] done)`,
        'k',
      )
      const action = rawAction.trim()
      const lower = action.toLowerCase()

      if (lower === '' || lower === 'k' || lower === 'keep' || lower === 'd' || lower === 'done') {
        break
      }

      if (lower === 'a' || lower === 'add') {
        allRoles = await promptAddRoleForTool(io, { ...draftBase, tools }, allRoles, tool.name)
        printCurrentToolRoles()
        continue
      }

      const editMatch = /^e(?:dit)?(?:\s+(\d+))?$/i.exec(action)
      if (editMatch) {
        const toolRoles = allRoles.filter((r) => r.tool === tool.name)
        if (toolRoles.length === 0) {
          io.print(`  No roles configured for ${tool.name} to edit.`)
          continue
        }
        const indexStr =
          editMatch[1] ?? (await io.ask(`  Role number to edit (1-${toolRoles.length})`))
        const idx = Number(indexStr)
        if (!Number.isInteger(idx) || idx < 1 || idx > toolRoles.length) {
          io.print(`  Invalid role number "${indexStr}". Expected 1-${toolRoles.length}.`)
          continue
        }
        allRoles = await promptEditRoleForTool(
          io,
          { ...draftBase, tools },
          allRoles,
          toolRoles[idx - 1]!,
        )
        printCurrentToolRoles()
        continue
      }

      const removeMatch = /^r(?:emove)?(?:\s+(\d+))?$/i.exec(action)
      if (removeMatch) {
        const toolRoles = allRoles.filter((r) => r.tool === tool.name)
        if (toolRoles.length === 0) {
          io.print(`  No roles configured for ${tool.name} to remove.`)
          continue
        }
        const indexStr =
          removeMatch[1] ?? (await io.ask(`  Role number to remove (1-${toolRoles.length})`))
        const idx = Number(indexStr)
        if (!Number.isInteger(idx) || idx < 1 || idx > toolRoles.length) {
          io.print(`  Invalid role number "${indexStr}". Expected 1-${toolRoles.length}.`)
          continue
        }
        const target = toolRoles[idx - 1]!
        allRoles = allRoles.filter((r) => r.name !== target.name)
        io.print(`  Removed role "${target.name}".`)
        printCurrentToolRoles()
        continue
      }

      io.print('  Unknown action. Use Enter/k (keep), a (add), e <n> (edit), r <n> (remove), or d (done).')
    }
  }

  // Non-empty roles invariant across all enabled CLIs
  while (allRoles.length === 0) {
    io.print('\nAt least one role is required across enabled CLIs before continuing.')
    let targetToolName: string
    if (tools.length === 1) {
      targetToolName = tools[0]!.name
    } else {
      io.print(
        `Enabled CLIs: ${tools.map((t, idx) => `${idx + 1}. ${t.name}`).join(', ')}`,
      )
      while (true) {
        const picked = (
          await io.ask(`Select CLI to add a role to (1-${tools.length} or name)`, tools[0]!.name)
        ).trim()
        if (/^\d+$/.test(picked)) {
          const idx = Number(picked)
          if (idx >= 1 && idx <= tools.length) {
            targetToolName = tools[idx - 1]!.name
            break
          }
        }
        const matched = tools.find(
          (t) => t.name === picked || t.name === normalizePresetName(picked),
        )
        if (matched) {
          targetToolName = matched.name
          break
        }
        io.print(`  Invalid CLI "${picked}". Choose 1-${tools.length} or a configured CLI name.`)
      }
    }
    allRoles = await promptAddRoleForTool(io, { ...draftBase, tools }, allRoles, targetToolName)
  }

  return allRoles
}

async function promptPositiveInt(
  io: WizardIO,
  label: string,
  defaultValue: number,
  minValue = 1,
  maxValue?: number,
): Promise<number> {
  while (true) {
    const raw = await io.ask(label, String(defaultValue))
    const parsed = Number(raw)
    if (
      !Number.isInteger(parsed) ||
      parsed < minValue ||
      (maxValue !== undefined && parsed > maxValue)
    ) {
      const range =
        maxValue !== undefined ? `integer between ${minValue} and ${maxValue}` : `integer >= ${minValue}`
      io.print(`  Invalid value "${raw}". Expected ${range}.`)
      continue
    }
    return parsed
  }
}

async function promptDefaults(
  io: WizardIO,
  existingDefaults?: DefaultsConfig,
): Promise<DefaultsConfig> {
  const defaults: DefaultsConfig = existingDefaults
    ? structuredClone(existingDefaults)
    : {
        resume: true,
        timeoutMs: 1_800_000,
        maxOutputChars: 20_000,
        maxConcurrentPerWorkdir: 4,
      }

  io.print('\nStep 4/4 — Global Defaults')
  const configureAdvanced = await io.confirm(
    'Configure advanced defaults (worktree isolation, WRANGLER.md injection, timeout, concurrency)?',
    false,
  )

  if (!configureAdvanced) {
    return defaults
  }

  while (true) {
    const currentIso: IsolationMode = defaults.defaultIsolation ?? 'none'
    const iso = (
      await io.ask('  defaults.defaultIsolation (none/worktree)', currentIso)
    ).toLowerCase()
    if (iso === 'none' || iso === 'worktree') {
      defaults.defaultIsolation = iso
      break
    }
    io.print('  Invalid isolation mode. Expected "none" or "worktree".')
  }

  defaults.injectWranglerMd = await io.confirm(
    '  defaults.injectWranglerMd (inject WRANGLER.md on fresh sessions)?',
    defaults.injectWranglerMd ?? true,
  )

  defaults.maxConcurrentPerWorkdir = await promptPositiveInt(
    io,
    '  defaults.maxConcurrentPerWorkdir',
    defaults.maxConcurrentPerWorkdir ?? 4,
    1,
  )

  defaults.timeoutMs = await promptPositiveInt(
    io,
    '  defaults.timeoutMs',
    defaults.timeoutMs,
    1,
  )

  const defaultSummary = Math.min(defaults.maxSummaryChars ?? 4_000, defaults.maxOutputChars)
  defaults.maxSummaryChars = await promptPositiveInt(
    io,
    `  defaults.maxSummaryChars (200..${defaults.maxOutputChars})`,
    defaultSummary,
    200,
    defaults.maxOutputChars,
  )

  defaults.jobRetentionHours = await promptPositiveInt(
    io,
    '  defaults.jobRetentionHours',
    defaults.jobRetentionHours ?? 168,
    1,
  )

  return defaults
}

/**
 * Interactive configuration wizard (`SPEC-005`: `REQ-CFG-02`, `REQ-CFG-03`, `REQ-CFG-04`).
 */
export async function runConfigWizard(
  options: RunConfigWizardOptions,
): Promise<RunConfigWizardResult> {
  const io = options.io ?? createReadlineWizardIO()
  const targetConfigPath = await resolveConfigPath(options.configPath)
  const detectPresets = options.detectPresets ?? detectInstalledPresets
  const probeBinary = options.probeBinary ?? probeToolBinary
  const cwd = options.cwd ?? process.cwd()

  try {
    const modeLabel = options.existingConfig
      ? `Reconfiguring ${targetConfigPath}`
      : `Initializing ${targetConfigPath}`
    io.print(`Agent Wrangler Interactive Setup (${modeLabel})`)

    // Step 1: Workspace Allowlist
    const defaultRoots =
      options.initialRoots && options.initialRoots.length > 0
        ? options.initialRoots
        : options.existingConfig?.security.allowedRoots &&
            options.existingConfig.security.allowedRoots.length > 0
          ? options.existingConfig.security.allowedRoots
          : [cwd]
    const allowedRoots = await promptAllowedRoots(io, defaultRoots)

    // Step 2: Detect & Select CLIs
    const installedPresets = await detectPresets({})
    const tools = await promptSelectedTools(io, {
      installedPresets,
      host: options.host,
      existingConfig: options.existingConfig,
      initialPresets: options.initialPresets,
      defaultWritePolicy: options.defaultWritePolicy,
      writePolicies: options.writePolicies,
    })

    // Seed initial roles per enabled tool
    const existingToolNames = new Set((options.existingConfig?.tools ?? []).map((t) => t.name))
    const initialRoles: RoleConfig[] = []
    for (const tool of tools) {
      if (options.existingConfig && existingToolNames.has(tool.name)) {
        for (const r of options.existingConfig.roles) {
          if (r.tool === tool.name) {
            initialRoles.push(structuredClone(r))
          }
        }
      } else {
        for (const r of DEFAULT_ROLES) {
          if (r.tool === tool.name) {
            initialRoles.push(structuredClone(r))
          }
        }
      }
    }

    const baseDefaults: DefaultsConfig = options.existingConfig
      ? structuredClone(options.existingConfig.defaults)
      : {
          resume: true,
          timeoutMs: 1_800_000,
          maxOutputChars: 20_000,
          maxConcurrentPerWorkdir: 4,
        }

    // Step 3: Per-CLI Policy & Role Loop
    const roles = await promptPerCliConfiguration(
      io,
      tools,
      initialRoles,
      { defaults: baseDefaults, security: { allowedRoots } },
      {
        defaultWritePolicy: options.defaultWritePolicy,
        writePolicies: options.writePolicies,
      },
    )

    // Step 4: Minimal Global Rules + Optional Advanced Defaults
    const defaults = await promptDefaults(io, options.existingConfig?.defaults)

    // Review, Validate & Lint
    const draft: RawWranglerConfig = {
      $schema: options.existingConfig?.$schema ?? CONFIG_SCHEMA_URL,
      tools,
      roles,
      defaults,
      security: {
        allowedRoots,
      },
    }

    const validation = await validateConfig(draft)
    const lintHints = lintDescriptions(draft)

    io.print('\n--- Configuration Summary ---')
    io.print(`Config path: ${targetConfigPath}`)
    io.print(`Allowed roots: ${draft.security.allowedRoots.join(', ')}`)
    io.print(
      `Enabled CLIs: ${draft.tools
        .map((t) => `${t.name}(${inferToolWritePolicy(t)})`)
        .join(', ')}`,
    )
    io.print('Roles:')
    for (const r of draft.roles) {
      io.print(`  - ${r.name} -> ${r.tool} (${r.access}, slot=${r.sessionSlot})`)
    }
    if (validation.warnings.length > 0) {
      io.print('Warnings:')
      for (const w of validation.warnings) {
        io.print(`  [WARN] ${w}`)
      }
    }
    if (lintHints.length > 0) {
      io.print('Description lint hints:')
      for (const h of lintHints) {
        io.print(`  [${h.level.toUpperCase()}] ${h.path}: ${h.message}`)
      }
    }

    const shouldSave = await io.confirm(`Save configuration to ${targetConfigPath}?`, true)
    if (!shouldSave) {
      io.print(`Setup cancelled. No configuration files were modified.`)
      return { saved: false, cancelled: true, configPath: targetConfigPath }
    }

    const saved = await saveConfig(draft, targetConfigPath, {
      backup: Boolean(options.backupExisting ?? options.existingConfig),
    })

    if (saved.backupPath) {
      io.print(`Backed up previous config to: ${saved.backupPath}`)
    }
    io.print(`Saved configuration to: ${saved.configPath}`)

    // Post-save live preview
    io.print('\n--- Live Preview (wrangle_agent) ---')
    io.print(buildWrangleDescription(saved.config))

    // Optional binary probe (check)
    let probeResults: Record<string, ProbeResult> | undefined
    let shouldProbe = false
    try {
      shouldProbe = await io.confirm('Run CLI binary probe (check) now?', true)
    } catch (err) {
      if (err instanceof WizardCancelledError) {
        shouldProbe = false
      } else {
        throw err
      }
    }

    if (shouldProbe) {
      probeResults = {}
      io.print('\n--- CLI Binary Probe ---')
      for (const tool of saved.config.tools) {
        const res = await probeBinary(tool)
        probeResults[tool.name] = res
        if (res.ok) {
          const via = res.viaNodeScript ? ` -> node ${res.viaNodeScript}` : ''
          io.print(`  [OK]   ${tool.name} (${tool.command}): ${res.version} [${res.resolvedPath}${via}]`)
        } else {
          io.print(`  [FAIL] ${tool.name} (${tool.command}): ${res.error}`)
        }
      }
    }

    return {
      saved: true,
      cancelled: false,
      configPath: saved.configPath,
      backupPath: saved.backupPath,
      raw: draft,
      config: saved.config,
      warnings: saved.warnings,
      lintHints,
      probeResults,
    }
  } catch (err) {
    if (err instanceof WizardCancelledError) {
      io.print('\nSetup cancelled. No configuration files were modified.')
      return { saved: false, cancelled: true, configPath: targetConfigPath }
    }
    throw err
  } finally {
    io.close()
  }
}

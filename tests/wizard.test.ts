import { execFile } from 'node:child_process'
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { loadConfig, saveConfig } from '../src/config.js'
import { buildWrangleDescription, lintDescriptions } from '../src/description.js'
import { WRITE_POLICY_ARGS } from '../src/presets.js'
import type { ProbeResult, RawWranglerConfig } from '../src/types.js'
import {
  WizardCancelledError,
  createReadlineWizardIO,
  runConfigWizard,
  shouldRunInteractiveWizard,
  type WizardIO,
} from '../src/wizard.js'

const execFileAsync = promisify(execFile)
const __dirname = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(__dirname, '..')
const distCliJs = path.join(repoRoot, 'dist', 'cli.js')

let tmpRoot: string

type ScriptStep = string | boolean | null // null simulates EOF / Ctrl+C cancellation

function createScriptedIO(script: ScriptStep[]): {
  io: WizardIO
  outputs: string[]
  prompts: string[]
  isClosed: () => boolean
  remaining: () => number
} {
  const queue = [...script]
  const outputs: string[] = []
  const prompts: string[] = []
  let closed = false

  const nextValue = (): ScriptStep => {
    if (queue.length === 0) {
      throw new WizardCancelledError('Unexpected EOF in scripted WizardIO')
    }
    return queue.shift()!
  }

  const io: WizardIO = {
    print(message: string): void {
      outputs.push(message)
    },
    async ask(prompt: string, defaultValue?: string): Promise<string> {
      prompts.push(prompt)
      const val = nextValue()
      if (val === null) {
        throw new WizardCancelledError()
      }
      if (typeof val === 'boolean') {
        return val ? 'y' : 'n'
      }
      const trimmed = val.trim()
      if (trimmed === '' && defaultValue !== undefined) {
        return defaultValue
      }
      return trimmed
    },
    async confirm(prompt: string, defaultYes = true): Promise<boolean> {
      prompts.push(prompt)
      const val = nextValue()
      if (val === null) {
        throw new WizardCancelledError()
      }
      if (typeof val === 'boolean') return val
      const lowered = val.trim().toLowerCase()
      if (lowered === '') return defaultYes
      if (lowered === 'y' || lowered === 'yes') return true
      if (lowered === 'n' || lowered === 'no') return false
      throw new Error(`Invalid scripted confirm value: "${val}"`)
    },
    close(): void {
      closed = true
    },
  }

  return {
    io,
    outputs,
    prompts,
    isClosed: () => closed,
    remaining: () => queue.length,
  }
}

async function runCli(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const res = await execFileAsync(process.execPath, [distCliJs, ...args], {
      windowsHide: true,
      timeout: 15_000,
    })
    return { code: 0, stdout: res.stdout, stderr: res.stderr }
  } catch (err) {
    const e = err as { code?: number; stdout?: string; stderr?: string }
    return {
      code: typeof e.code === 'number' ? e.code : 1,
      stdout: e.stdout ?? '',
      stderr: e.stderr ?? '',
    }
  }
}

beforeAll(async () => {
  tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'aw-spec005-wizard-'))
})

afterAll(async () => {
  await rm(tmpRoot, { recursive: true, force: true })
})

describe('SPEC-005 REQ-CFG-01: shouldRunInteractiveWizard Decision Matrix', () => {
  it('enforces non-interactive bypass, explicit --interactive, and default TTY rules deterministically', () => {
    // Non-TTY always false
    expect(shouldRunInteractiveWizard({ command: 'init', isTTY: false })).toBe(false)
    expect(shouldRunInteractiveWizard({ command: 'init', isTTY: false, interactive: true })).toBe(false)
    expect(shouldRunInteractiveWizard({ command: 'configure', isTTY: false })).toBe(false)
    expect(shouldRunInteractiveWizard({ command: 'setup', isTTY: false, configExists: false })).toBe(false)

    // --yes, --non-interactive, --print-only, init --project always false even on TTY
    expect(shouldRunInteractiveWizard({ command: 'init', isTTY: true, yes: true })).toBe(false)
    expect(shouldRunInteractiveWizard({ command: 'init', isTTY: true, nonInteractive: true })).toBe(false)
    expect(shouldRunInteractiveWizard({ command: 'setup', isTTY: true, printOnly: true })).toBe(false)
    expect(shouldRunInteractiveWizard({ command: 'init', isTTY: true, project: true })).toBe(false)
    expect(
      shouldRunInteractiveWizard({ command: 'init', isTTY: true, project: true, interactive: true }),
    ).toBe(false)

    // configure on TTY -> true
    expect(shouldRunInteractiveWizard({ command: 'configure', isTTY: true })).toBe(true)

    // init on TTY: interactive by default unless --presets passed without --interactive
    expect(shouldRunInteractiveWizard({ command: 'init', isTTY: true })).toBe(true)
    expect(
      shouldRunInteractiveWizard({ command: 'init', isTTY: true, hasExplicitPresets: true }),
    ).toBe(false)
    expect(
      shouldRunInteractiveWizard({
        command: 'init',
        isTTY: true,
        hasExplicitPresets: true,
        interactive: true,
      }),
    ).toBe(true)

    // setup on TTY: wizard on first run (unless --presets without -i); preserves existing config unless --reconfigure
    expect(
      shouldRunInteractiveWizard({ command: 'setup', isTTY: true, configExists: false }),
    ).toBe(true)
    expect(
      shouldRunInteractiveWizard({
        command: 'setup',
        isTTY: true,
        configExists: false,
        hasExplicitPresets: true,
      }),
    ).toBe(false)
    expect(
      shouldRunInteractiveWizard({
        command: 'setup',
        isTTY: true,
        configExists: false,
        hasExplicitPresets: true,
        interactive: true,
      }),
    ).toBe(true)
    expect(
      shouldRunInteractiveWizard({ command: 'setup', isTTY: true, configExists: true }),
    ).toBe(false)
    expect(
      shouldRunInteractiveWizard({
        command: 'setup',
        isTTY: true,
        configExists: true,
        interactive: true,
      }),
    ).toBe(false)
    expect(
      shouldRunInteractiveWizard({
        command: 'setup',
        isTTY: true,
        configExists: true,
        reconfigure: true,
      }),
    ).toBe(true)
  })
})

describe('SPEC-005 Scenarios CFG-A, CFG-C, CFG-D & Edge Cases (Scripted WizardIO)', () => {
  it('Scenario CFG-A: fresh TTY onboarding with per-CLI policy & custom 4-part role, collapsed defaults, live preview', async () => {
    const dir = path.join(tmpRoot, 'cfg-a')
    await mkdir(dir, { recursive: true })
    const cfgPath = path.join(dir, 'config.json')

    const scripted = createScriptedIO([
      '', // Step 1: confirm default allowedRoots ([dir])
      '', // Step 2: confirm detected defaults (antigravity, codex)
      // Step 3a: antigravity
      'full', // write policy
      'a', // add custom role under antigravity
      'ui_design', // role name
      'write', // access
      '', // sessionSlot default (ui_design)
      'g', // guided 4-part description
      'UI components and responsive layouts', // Use for
      'Backend database migrations', // Avoid
      'Approved wireframe or design spec', // Precondition
      'Accessible components and styles', // Output
      'd', // done with antigravity
      // Step 3b: codex
      'safe', // write policy -> safe
      'k', // keep default codex roles
      // Step 4: global defaults collapsed
      false, // Configure advanced defaults? [y/N]
      // Step 5: save confirmation
      true, // Save configuration? [Y/n]
      // Step 6: skip probe
      false, // Run CLI binary probe? [Y/n]
    ])

    const res = await runConfigWizard({
      mode: 'setup',
      host: 'opencode',
      configPath: cfgPath,
      cwd: dir,
      io: scripted.io,
      detectPresets: async () => ['antigravity', 'codex'],
    })

    expect(res.saved).toBe(true)
    expect(res.cancelled).toBe(false)
    expect(res.backupPath).toBeUndefined()
    expect(scripted.isClosed()).toBe(true)
    expect(scripted.remaining()).toBe(0)

    const loaded = await loadConfig(cfgPath)
    expect(loaded.config.tools.map((t) => t.name)).toEqual(['antigravity', 'codex'])
    expect(loaded.config.toolsByName.codex!.accessArgs?.write).toEqual(WRITE_POLICY_ARGS.codex.safe)
    expect(loaded.config.toolsByName.antigravity!.accessArgs?.write).toEqual(
      WRITE_POLICY_ARGS.antigravity.full,
    )

    const uiRole = loaded.config.rolesByName.ui_design
    expect(uiRole).toBeDefined()
    expect(uiRole!.tool).toBe('antigravity')
    expect(uiRole!.access).toBe('write')
    expect(uiRole!.sessionSlot).toBe('ui_design')
    expect(uiRole!.description).toBe(
      'Use for: UI components and responsive layouts. Avoid: Backend database migrations. Precondition: Approved wireframe or design spec. Output: Accessible components and styles.',
    )

    expect(loaded.config.defaults.resume).toBe(true)
    expect(loaded.config.defaults.timeoutMs).toBe(1_800_000)
    expect(loaded.config.defaults.maxOutputChars).toBe(20_000)
    expect(loaded.config.defaults.maxConcurrentPerWorkdir).toBe(4)
    expect(loaded.config.defaults.defaultIsolation).toBe('none')

    expect(lintDescriptions(loaded.raw)).toEqual([])

    const fullOutput = scripted.outputs.join('\n')
    expect(fullOutput).toContain(buildWrangleDescription(loaded.config))
    // No .bak created on fresh init
    await expect(access(`${cfgPath}.bak`)).rejects.toThrow()
  })

  it('Scenario CFG-C: incremental configure backs up config.json.bak, preserves custom tool, expands advanced defaults, and runs probe', async () => {
    const dir = path.join(tmpRoot, 'cfg-c')
    await mkdir(dir, { recursive: true })
    const cfgPath = path.join(dir, 'config.json')
    const bakPath = `${cfgPath}.bak`

    const existing: RawWranglerConfig = {
      tools: [
        {
          name: 'my-cli',
          description: 'Custom internal worker CLI',
          command: 'my-custom-bin',
          promptVia: 'argv',
          createTemplate: ['{{accessArgs}}', '--prompt', '{{prompt}}'],
          resumeTemplate: ['{{accessArgs}}', '--resume', '{{sessionId}}', '--prompt', '{{prompt}}'],
          accessArgs: { readonly: ['--ro'], write: ['--rw'] },
          result: { from: 'stdout' },
          sessionIdRegex: 'sid=([A-Za-z0-9-]+)',
          env: { MY_CLI_MODE: 'strict' },
        },
      ],
      roles: [
        {
          name: 'execution',
          tool: 'my-cli',
          sessionSlot: 'execution',
          access: 'write',
          description:
            'Use for: custom CLI edits. Avoid: reviews. Precondition: clear task. Output: diff summary.',
        },
      ],
      defaults: {
        resume: true,
        timeoutMs: 1_800_000,
        maxOutputChars: 20_000,
        maxConcurrentPerWorkdir: 4,
      },
      security: {
        allowedRoots: [dir],
      },
    }
    await saveConfig(existing, cfgPath)
    const originalBytes = await readFile(cfgPath, 'utf8')

    const scripted = createScriptedIO([
      '', // Step 1: keep existing allowedRoots
      '', // Step 2: keep default ('none' built-in presets, preserving custom tool my-cli)
      // Step 3: my-cli (custom tool -> NO write policy prompt!)
      'k', // keep execution role
      // Step 4: expand advanced defaults
      true, // Configure advanced defaults? -> y
      'worktree', // defaultIsolation
      false, // injectWranglerMd
      '6', // maxConcurrentPerWorkdir
      '900000', // timeoutMs
      '2500', // maxSummaryChars
      '72', // jobRetentionHours
      // Step 5: confirm save
      true,
      // Step 6: run probe
      true,
    ])

    const fakeProbe = async (tool: { command: string }): Promise<ProbeResult> => ({
      ok: true,
      command: tool.command,
      resolvedPath: `/usr/local/bin/${tool.command}`,
      version: '1.2.3',
      durationMs: 12,
    })

    const res = await runConfigWizard({
      mode: 'configure',
      configPath: cfgPath,
      existingConfig: existing,
      backupExisting: true,
      io: scripted.io,
      detectPresets: async () => [],
      probeBinary: fakeProbe,
    })

    expect(res.saved).toBe(true)
    expect(res.backupPath).toBe(bakPath)
    expect(scripted.remaining()).toBe(0)

    // Verify atomic backup matches exact previous bytes
    expect(await readFile(bakPath, 'utf8')).toBe(originalBytes)

    // Verify custom tool preserved intact and advanced defaults updated
    const loaded = await loadConfig(cfgPath)
    expect(loaded.config.tools).toHaveLength(1)
    expect(loaded.config.toolsByName['my-cli']).toEqual(existing.tools[0])
    expect(loaded.config.defaults.defaultIsolation).toBe('worktree')
    expect(loaded.config.defaults.injectWranglerMd).toBe(false)
    expect(loaded.config.defaults.maxConcurrentPerWorkdir).toBe(6)
    expect(loaded.config.defaults.timeoutMs).toBe(900_000)
    expect(loaded.config.defaults.maxSummaryChars).toBe(2_500)
    expect(loaded.config.defaults.jobRetentionHours).toBe(72)

    expect(res.probeResults?.['my-cli']?.ok).toBe(true)
    expect(scripted.outputs.join('\n')).toContain('[OK]')
    expect(scripted.outputs.join('\n')).toContain('my-cli (my-custom-bin): 1.2.3')
  })

  it('Scenario CFG-D: mid-wizard EOF/cancel and declining save leave config.json and .bak untouched', async () => {
    const dir = path.join(tmpRoot, 'cfg-d')
    await mkdir(dir, { recursive: true })
    const cfgPath = path.join(dir, 'config.json')
    const bakPath = `${cfgPath}.bak`

    const existing: RawWranglerConfig = {
      tools: [
        {
          name: 'codex',
          description: 'Codex worker',
          command: 'codex',
          promptVia: 'stdin',
          createTemplate: ['exec', '{{accessArgs}}', '--output-last-message', '{{outputFile}}', '-'],
          resumeTemplate: ['exec', 'resume', '{{sessionId}}', '--output-last-message', '{{outputFile}}', '-'],
          accessArgs: { readonly: ['--sandbox', 'read-only'], write: ['--full-auto'] },
          result: { from: 'file' },
          sessionIdPath: 'thread_id',
        },
      ],
      roles: [
        {
          name: 'execution',
          tool: 'codex',
          sessionSlot: 'execution',
          access: 'write',
          description: 'Use for: code. Avoid: reviews. Precondition: plan. Output: diff.',
        },
      ],
      defaults: { resume: true, timeoutMs: 600_000, maxOutputChars: 20_000 },
      security: { allowedRoots: [dir] },
    }
    await saveConfig(existing, cfgPath)
    const originalBytes = await readFile(cfgPath, 'utf8')

    // Case 1: EOF / Ctrl+C mid-wizard
    const cancelScript = createScriptedIO([
      '', // Step 1: allowedRoots
      null, // EOF during Step 2
    ])
    const cancelRes = await runConfigWizard({
      mode: 'configure',
      configPath: cfgPath,
      existingConfig: existing,
      backupExisting: true,
      io: cancelScript.io,
      detectPresets: async () => ['codex'],
    })

    expect(cancelRes.saved).toBe(false)
    expect(cancelRes.cancelled).toBe(true)
    expect(cancelScript.isClosed()).toBe(true)
    expect(cancelScript.outputs.join('\n')).toContain('Setup cancelled')
    expect(await readFile(cfgPath, 'utf8')).toBe(originalBytes)
    await expect(access(bakPath)).rejects.toThrow()

    // Case 2: Decline at final save confirmation
    const declineScript = createScriptedIO([
      '', // roots
      '', // tools
      'safe', // codex policy
      'k', // codex roles
      false, // advanced defaults
      false, // Save configuration? -> n
    ])
    const declineRes = await runConfigWizard({
      mode: 'configure',
      configPath: cfgPath,
      existingConfig: existing,
      backupExisting: true,
      io: declineScript.io,
      detectPresets: async () => ['codex'],
    })
    expect(declineRes.saved).toBe(false)
    expect(declineRes.cancelled).toBe(true)
    expect(await readFile(cfgPath, 'utf8')).toBe(originalBytes)
    await expect(access(bakPath)).rejects.toThrow()
  })

  it('Edge cases: invalid root re-prompt, inline slot conflict rejection, empty-role guard, and readline EOF cancellation', async () => {
    const dir = path.join(tmpRoot, 'cfg-edge')
    await mkdir(dir, { recursive: true })
    const fileNotDir = path.join(dir, 'plain-file.txt')
    await writeFile(fileNotDir, 'hi', 'utf8')
    const cfgPath = path.join(dir, 'config.json')

    const scripted = createScriptedIO([
      // Step 1: non-existent path -> file path -> valid dir
      path.join(dir, 'does-not-exist'),
      fileNotDir,
      dir,
      // Step 2: select only codex (index 2)
      '2',
      // Step 3: codex policy & roles
      'full',
      // Remove both default roles (execution and rework) so 0 roles remain!
      'r 1', // removes execution (leaves rework as #1)
      'r 1', // removes rework (0 roles left)
      'k', // try advancing past Step 3 -> empty-role guard kicks in!
      // Empty-role guard forces adding a role to codex
      'primary_exec', // role name
      'write', // access
      'main_slot', // sessionSlot
      'd', // direct description
      'Use for: coding. Avoid: Q&A. Precondition: spec. Output: diff.',
      // Step 4: collapse advanced defaults
      false,
      // Step 5: save
      true,
      // Step 6: skip probe
      false,
    ])

    const res = await runConfigWizard({
      mode: 'init',
      configPath: cfgPath,
      cwd: dir,
      io: scripted.io,
      detectPresets: async () => ['codex'],
    })
    expect(res.saved).toBe(true)
    expect(scripted.remaining()).toBe(0)

    const out = scripted.outputs.join('\n')
    expect(out).toContain('Invalid root')
    expect(out).toContain('At least one role is required')
    const loaded = await loadConfig(cfgPath)
    expect(loaded.config.roles.map((r) => r.name)).toEqual(['primary_exec'])

    // Test inline slot conflict rejection during add & edit
    const conflictCfgPath = path.join(dir, 'conflict-config.json')
    const slotScript = createScriptedIO([
      dir, // roots
      'codex', // presets
      'full', // codex policy
      'a', // add readonly role trying to reuse write slot "execution"
      'audit', // name
      'readonly', // access
      'execution', // conflicting slot -> rejected inline!
      'audit_slot', // valid slot
      'd', // direct desc
      'Use for: audit. Avoid: edits. Precondition: diff. Output: report.',
      'e 3', // edit role #3 (audit) -> try conflicting slot, then keep valid
      'readonly',
      'execution', // conflicting slot -> rejected inline!
      'audit_slot',
      'k', // keep desc
      'd', // done
      false, // advanced defaults
      true, // save
      false, // probe
    ])

    const slotRes = await runConfigWizard({
      mode: 'init',
      configPath: conflictCfgPath,
      cwd: dir,
      io: slotScript.io,
      detectPresets: async () => ['codex'],
    })
    expect(slotRes.saved).toBe(true)
    expect(slotScript.remaining()).toBe(0)
    expect(slotScript.outputs.join('\n')).toContain('Conflict: Slot "execution" is already bound')

    // Test createReadlineWizardIO cleanly throws WizardCancelledError on EOF
    const input = new PassThrough()
    const output = new PassThrough()
    const rlIo = createReadlineWizardIO(input, output)
    input.end()
    await expect(rlIo.ask('Prompt')).rejects.toThrow(WizardCancelledError)
    rlIo.close()
  })
})

describe('SPEC-005 Scenario CFG-B: Non-TTY Bypass, Non-TTY Guards & Setup Existing Config Preservation (CLI E2E)', () => {
  it('bypasses wizard automatically on non-TTY / --yes / --presets, rejects --interactive & configure on non-TTY, and preserves existing config on setup', async () => {
    const dir = path.join(tmpRoot, 'cfg-b-cli')
    await mkdir(dir, { recursive: true })

    // 1. Non-TTY init runs automatically without hanging
    const cfgAuto = path.join(dir, 'auto-config.json')
    const initAuto = await runCli(['init', '--root', dir, '--presets', 'codex', '--config', cfgAuto])
    expect(initAuto.code).toBe(0)
    expect(initAuto.stdout).toContain('Initialized config at:')

    // 2. init --yes runs automatically
    const cfgYes = path.join(dir, 'yes-config.json')
    const initYes = await runCli(['init', '--yes', '--root', dir, '--presets', 'codex', '--config', cfgYes])
    expect(initYes.code).toBe(0)

    // 3. init --interactive on non-TTY exits 1 with actionable error
    const initInteractiveNonTty = await runCli(['init', '--interactive', '--root', dir, '--config', cfgYes])
    expect(initInteractiveNonTty.code).toBe(1)
    expect(initInteractiveNonTty.stderr).toContain('without a TTY')

    // 4. configure on non-TTY exits 1 recommending init --yes, roles, policy
    const cfgNonTty = await runCli(['configure', '--config', cfgAuto])
    expect(cfgNonTty.code).toBe(1)
    expect(cfgNonTty.stderr).toContain('requires an interactive TTY')
    expect(cfgNonTty.stderr).toContain('init --yes')
    expect(cfgNonTty.stderr).toContain('roles')
    expect(cfgNonTty.stderr).toContain('policy')

    // 5. setup generic initializes config automatically on first run (non-TTY) and preserves existing config on second run
    const setupCfg = path.join(dir, 'setup-config.json')
    const setup1 = await runCli([
      'setup',
      'generic',
      '--root',
      dir,
      '--presets',
      'codex',
      '--no-skill',
      '--config',
      setupCfg,
    ])
    expect(setup1.code).toBe(0)
    expect(setup1.stdout).toContain('Initialized config at:')

    // Customize the saved config so we can prove second setup preserves it untouched
    const loaded = await loadConfig(setupCfg)
    loaded.raw.defaults.timeoutMs = 123_456
    await saveConfig(loaded.raw, setupCfg)
    const customizedBytes = await readFile(setupCfg, 'utf8')

    const setup2 = await runCli([
      'setup',
      'generic',
      '--root',
      dir,
      '--presets',
      'claude',
      '--no-skill',
      '--config',
      setupCfg,
    ])
    expect(setup2.code).toBe(0)
    expect(setup2.stdout).toContain('Using existing config:')
    expect(await readFile(setupCfg, 'utf8')).toBe(customizedBytes)

    // 6. setup --reconfigure on non-TTY exits 1 cleanly
    const setupReconfNonTty = await runCli([
      'setup',
      'generic',
      '--reconfigure',
      '--no-skill',
      '--config',
      setupCfg,
    ])
    expect(setupReconfNonTty.code).toBe(1)
    expect(setupReconfNonTty.stderr).toContain('--reconfigure')
    expect(setupReconfNonTty.stderr).toContain('without a TTY')
    expect(await readFile(setupCfg, 'utf8')).toBe(customizedBytes)
  })
})

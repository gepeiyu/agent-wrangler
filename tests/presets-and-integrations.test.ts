import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { validateConfig } from '../src/config.js'
import { buildWrangleDescription, lintDescriptions } from '../src/description.js'
import {
  DEFAULT_OPENCODE_MCP_TIMEOUT_MS,
  OPENCODE_SCHEMA_URL,
  buildMcpRegisterCommand,
  buildOpenCodeMcpEntry,
  formatShellArg,
  getBundledSkillFilePath,
  hostToSkillTarget,
  installSkillFiles,
  normalizeHostTarget,
  normalizeSkillTarget,
  renderMcpConfigSnippets,
  resolveCursorMcpConfigPath,
  resolveGeminiMcpConfigPath,
  resolveOpenCodeMcpConfigPath,
  resolveSkillInstallDirs,
  upsertMcpJsonFile,
  upsertOpenCodeConfigFile,
} from '../src/integrations.js'
import { SERVER_VERSION } from '../src/mcp.js'
import {
  ALL_PRESET_NAMES,
  CONFIG_SCHEMA_URL,
  TOOL_PRESETS,
  WRITE_POLICY_ARGS,
  applyWritePolicy,
  createStarterConfig,
  detectInstalledPresets,
  expandPresetNames,
  getDefaultPresetsForHost,
  hostToPresetName,
  normalizePresetName,
  parseWritePolicySpec,
  type HostTarget,
} from '../src/presets.js'
import { extractResult, extractSessionId, renderTemplate } from '../src/utils.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(__dirname, '..')

let tmpRoot: string

beforeAll(async () => {
  tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'aw-integrations-test-'))
})

afterAll(async () => {
  await rm(tmpRoot, { recursive: true, force: true })
})

describe('Universal Presets, Write Policies, PATH Auto-Detect & English Descriptions', () => {
  it('validates all 7 presets via --presets all, emits valid schema URL, and passes description lint cleanly', async () => {
    const raw = createStarterConfig({ allowedRoots: [tmpRoot], presetNames: ['all'] })
    expect(raw.$schema).toBe(CONFIG_SCHEMA_URL)
    expect(raw.tools.map((t) => t.name)).toEqual([...ALL_PRESET_NAMES])

    const { config, warnings } = await validateConfig(raw)
    for (const toolName of ALL_PRESET_NAMES) {
      expect(config.toolsByName[toolName]).toBeDefined()
      expect(config.roles.some((r) => r.tool === toolName)).toBe(true)
      expect(config.roles.some((r) => r.tool === toolName && r.access === 'write')).toBe(true)
      expect(config.toolsByName[toolName]!.accessArgs?.write).toEqual(WRITE_POLICY_ARGS[toolName].full)
    }

    const agyExec = config.rolesByName.agy_exec
    expect(agyExec).toBeDefined()
    expect(agyExec!.tool).toBe('antigravity')
    expect(agyExec!.access).toBe('write')
    expect(agyExec!.sessionSlot).toBe('agy_exec')

    // All built-in English descriptions must stay within length limits with zero lint warnings/hints
    expect(warnings.filter((w) => w.includes('.description'))).toEqual([])
    expect(lintDescriptions(raw)).toEqual([])
  })

  it('supports global and per-tool write policies (full/safe) and in-place applyWritePolicy', async () => {
    expect(parseWritePolicySpec('safe')).toEqual({ defaultPolicy: 'safe', perTool: {} })
    expect(parseWritePolicySpec('full')).toEqual({ defaultPolicy: 'full', perTool: {} })
    expect(parseWritePolicySpec('safe,agy=full,qodercli=full')).toEqual({
      defaultPolicy: 'safe',
      perTool: { antigravity: 'full', qoder: 'full' },
    })
    expect(() => parseWritePolicySpec('')).toThrow()
    expect(() => parseWritePolicySpec('bogus')).toThrow()
    expect(() => parseWritePolicySpec('unknown=safe')).toThrow()
    expect(() => parseWritePolicySpec('codex=readonly')).toThrow()

    const safeAll = createStarterConfig({
      allowedRoots: [tmpRoot],
      presetNames: ['all'],
      writePolicy: 'safe',
    })
    for (const tool of safeAll.tools) {
      expect(tool.accessArgs?.write).toEqual(
        WRITE_POLICY_ARGS[tool.name as keyof typeof WRITE_POLICY_ARGS].safe,
      )
    }

    const mixed = createStarterConfig({
      allowedRoots: [tmpRoot],
      presetNames: ['antigravity', 'codex', 'claude'],
      writePolicy: 'safe',
      writePolicies: { claude: 'full' },
    })
    expect(mixed.tools.find((t) => t.name === 'antigravity')?.accessArgs?.write).toEqual([
      '--mode',
      'accept-edits',
    ])
    expect(mixed.tools.find((t) => t.name === 'codex')?.accessArgs?.write).toEqual(['--full-auto'])
    expect(mixed.tools.find((t) => t.name === 'claude')?.accessArgs?.write).toEqual([
      '--dangerously-skip-permissions',
    ])

    const codexTool = mixed.tools.find((t) => t.name === 'codex')!
    expect(applyWritePolicy(codexTool, 'full')).toBe(true)
    expect(codexTool.accessArgs?.write).toEqual(['--dangerously-bypass-approvals-and-sandbox'])

    const customTool = { ...codexTool, name: 'my-custom-agent' }
    expect(applyWritePolicy(customTool, 'safe')).toBe(false)
  })

  it('auto-detects installed CLIs on PATH and excludes the host itself during setup', async () => {
    const fakeBinDir = path.join(tmpRoot, 'fake-path-bin')
    await mkdir(fakeBinDir, { recursive: true })

    const makeFakeBin = async (baseName: string, kind: 'exe' | 'shim' = 'exe') => {
      if (process.platform === 'win32') {
        if (kind === 'shim') {
          const jsPath = path.join(fakeBinDir, `${baseName}.js`)
          const cmdPath = path.join(fakeBinDir, `${baseName}.cmd`)
          await writeFile(jsPath, 'console.log("ok")\n', 'utf8')
          await writeFile(cmdPath, `@echo off\r\n"%_prog%" "%dp0%\\${baseName}.js" %*\r\n`, 'utf8')
          return
        }
        await writeFile(path.join(fakeBinDir, `${baseName}.exe`), 'MZ', 'utf8')
        return
      }
      const filePath = path.join(fakeBinDir, baseName)
      await writeFile(filePath, '#!/bin/sh\n', 'utf8')
      await chmod(filePath, 0o755)
    }

    await makeFakeBin('agy', 'exe')
    await makeFakeBin('codex', 'shim')
    await makeFakeBin('qodercli', 'exe')
    await makeFakeBin('gemini', 'shim')

    const isolatedEnv: NodeJS.ProcessEnv = { PATH: fakeBinDir, Path: fakeBinDir }

    expect(await detectInstalledPresets({ env: isolatedEnv })).toEqual([
      'antigravity',
      'codex',
      'qoder',
      'gemini',
    ])
    expect(await detectInstalledPresets({ excludeHost: 'agy', env: isolatedEnv })).toEqual([
      'codex',
      'qoder',
      'gemini',
    ])
    expect(await detectInstalledPresets({ excludeHost: 'qoder', env: isolatedEnv })).toEqual([
      'antigravity',
      'codex',
      'gemini',
    ])
    expect(await detectInstalledPresets({ excludeHost: 'gemini', env: isolatedEnv })).toEqual([
      'antigravity',
      'codex',
      'qoder',
    ])

    const emptyBinDir = path.join(tmpRoot, 'empty-bin')
    await mkdir(emptyBinDir, { recursive: true })
    expect(await detectInstalledPresets({ env: { PATH: emptyBinDir, Path: emptyBinDir } })).toEqual([])
  })

  it('chooses complementary fallback presets for every supported HostTarget and validates cleanly', async () => {
    const expectedByHost: Record<HostTarget, string[]> = {
      agy: ['codex', 'claude'],
      claude: ['antigravity', 'codex'],
      codex: ['antigravity', 'claude'],
      cursor: ['antigravity', 'codex', 'claude'],
      qoder: ['antigravity', 'codex', 'claude'],
      gemini: ['antigravity', 'codex', 'claude'],
      opencode: ['antigravity', 'codex', 'claude'],
      generic: ['antigravity', 'codex', 'claude'],
    }

    for (const [host, expectedTools] of Object.entries(expectedByHost) as Array<[HostTarget, string[]]>) {
      expect(getDefaultPresetsForHost(host)).toEqual(expectedTools)
      const raw = createStarterConfig({ allowedRoots: [tmpRoot], host })
      expect(raw.tools.map((t) => t.name)).toEqual(expectedTools)
      const { config } = await validateConfig(raw)
      for (const toolName of expectedTools) {
        expect(config.roles.some((r) => r.tool === toolName)).toBe(true)
      }
    }
  })

  it('normalizes preset aliases (agy, qodercli, gemini-cli, all) without duplicates', () => {
    expect(expandPresetNames(['agy', 'antigravity', 'qodercli', 'qoder', 'gemini-cli', 'gemini'])).toEqual([
      'antigravity',
      'qoder',
      'gemini',
    ])
    expect(expandPresetNames(['all'])).toEqual([...ALL_PRESET_NAMES])
  })

  it('extracts antigravity, cursor, and qoder JSON responses and session IDs with stdout fallback', async () => {
    const agyPreset = TOOL_PRESETS.antigravity!
    const agyJson = JSON.stringify({
      conversation_id: 'conv-1234',
      status: 'SUCCESS',
      response: 'Antigravity plan output',
    })
    expect(extractSessionId(agyPreset, agyJson)).toBe('conv-1234')
    expect(await extractResult(agyPreset, agyJson)).toBe('Antigravity plan output')
    expect(await extractResult(agyPreset, 'plain fallback text')).toBe('plain fallback text')

    const cursorPreset = TOOL_PRESETS.cursor!
    const cursorJson = JSON.stringify({
      type: 'result',
      is_error: false,
      result: 'Cursor edit summary',
      session_id: 'cur-sess-99',
    })
    expect(extractSessionId(cursorPreset, cursorJson)).toBe('cur-sess-99')
    expect(await extractResult(cursorPreset, cursorJson)).toBe('Cursor edit summary')
    // Legacy chatId fallback via sessionIdRegex
    expect(extractSessionId(cursorPreset, '{"chatId":"legacy-chat-7","result":"ok"}')).toBe(
      'legacy-chat-7',
    )
    const cursorCreateArgs = renderTemplate(cursorPreset.createTemplate, {
      prompt: 'Inspect repo',
      accessArgs: cursorPreset.accessArgs!.readonly,
    })
    expect(cursorCreateArgs).toContain('--trust')
    expect(cursorCreateArgs).toContain('--mode')
    expect(cursorCreateArgs).toContain('plan')
    const cursorResumeArgs = renderTemplate(cursorPreset.resumeTemplate, {
      prompt: 'Continue',
      sessionId: 'cur-sess-99',
      accessArgs: cursorPreset.accessArgs!.write,
    })
    expect(cursorResumeArgs).toContain('--resume')
    expect(cursorResumeArgs).toContain('cur-sess-99')
    expect(cursorResumeArgs).toContain('--force')

    const qoderPreset = TOOL_PRESETS.qoder!
    const qoderJson = JSON.stringify({
      session_id: 'qod-sess-42',
      result: 'Qoder refactor done',
    })
    expect(extractSessionId(qoderPreset, qoderJson)).toBe('qod-sess-42')
    expect(await extractResult(qoderPreset, qoderJson)).toBe('Qoder refactor done')
    const qoderResumeArgs = renderTemplate(qoderPreset.resumeTemplate, {
      prompt: 'Fix lint',
      sessionId: 'qod-sess-42',
      accessArgs: qoderPreset.accessArgs!.write,
    })
    expect(qoderResumeArgs).toContain('--resume')
    expect(qoderResumeArgs).toContain('qod-sess-42')
    expect(qoderResumeArgs).toContain('--yolo')

    const geminiPreset = TOOL_PRESETS.gemini!
    const geminiJson = JSON.stringify({
      session_id: 'gem-sess-77',
      response: 'Gemini CLI analysis complete',
    })
    expect(extractSessionId(geminiPreset, geminiJson)).toBe('gem-sess-77')
    expect(await extractResult(geminiPreset, geminiJson)).toBe('Gemini CLI analysis complete')
    const geminiReadonlyArgs = renderTemplate(geminiPreset.createTemplate, {
      prompt: 'Inspect architecture',
      accessArgs: geminiPreset.accessArgs!.readonly,
    })
    expect(geminiReadonlyArgs).toContain('--approval-mode')
    expect(geminiReadonlyArgs).toContain('plan')
    const geminiResumeArgs = renderTemplate(geminiPreset.resumeTemplate, {
      prompt: 'Apply fix',
      sessionId: 'gem-sess-77',
      accessArgs: geminiPreset.accessArgs!.write,
    })
    expect(geminiResumeArgs).toContain('--resume')
    expect(geminiResumeArgs).toContain('gem-sess-77')
    expect(geminiResumeArgs).toContain('--approval-mode')
    expect(geminiResumeArgs).toContain('yolo')
  })

  it('SPEC-006 REQ-HRD-01 & REQ-HRD-05: supports built-in opencode worker preset, bidirectional agy<->opencode detection, and codex resume accessArgs parity', async () => {
    // 1. opencode preset metadata, JSONL event extraction, and policy switching
    const ocPreset = TOOL_PRESETS.opencode!
    expect(ocPreset.command).toBe('opencode')
    expect(ocPreset.promptVia).toBe('stdin')
    expect(ocPreset.accessArgs?.readonly).toEqual(['--agent', 'plan'])
    expect(WRITE_POLICY_ARGS.opencode).toEqual({ full: ['--auto'], safe: [] })
    expect(normalizePresetName('open-code')).toBe('opencode')
    expect(hostToPresetName('opencode')).toBe('opencode')

    const ocJsonlFixture = [
      JSON.stringify({
        type: 'step_start',
        timestamp: 1767036059000,
        sessionID: 'ses_494719016ffe85dkDMj0FPRbHK',
        part: { id: 'prt_1', type: 'step-start' },
      }),
      JSON.stringify({
        type: 'text',
        timestamp: 1767036059338,
        sessionID: 'ses_494719016ffe85dkDMj0FPRbHK',
        part: {
          id: 'prt_2',
          sessionID: 'ses_494719016ffe85dkDMj0FPRbHK',
          messageID: 'msg_1',
          type: 'text',
          text: 'OpenCode final summary output',
        },
      }),
      JSON.stringify({
        type: 'step_finish',
        timestamp: 1767036059900,
        sessionID: 'ses_494719016ffe85dkDMj0FPRbHK',
        part: { id: 'prt_3', type: 'step-finish', reason: 'stop' },
      }),
    ].join('\n')

    expect(extractSessionId(ocPreset, ocJsonlFixture)).toBe('ses_494719016ffe85dkDMj0FPRbHK')
    expect(await extractResult(ocPreset, ocJsonlFixture)).toBe('OpenCode final summary output')

    const ocCreateWrite = renderTemplate(ocPreset.createTemplate, {
      accessArgs: WRITE_POLICY_ARGS.opencode.full,
    })
    expect(ocCreateWrite).toEqual(['run', '--format', 'json', '--auto'])
    const ocResumeRo = renderTemplate(ocPreset.resumeTemplate, {
      sessionId: 'ses_abc',
      accessArgs: ocPreset.accessArgs!.readonly,
    })
    expect(ocResumeRo).toEqual(['run', '--format', 'json', '-s', 'ses_abc', '--agent', 'plan'])

    const ocStarter = createStarterConfig({
      allowedRoots: [tmpRoot],
      presetNames: ['opencode'],
      writePolicy: 'full',
    })
    expect(ocStarter.roles.some((r) => r.name === 'opencode_exec' && r.tool === 'opencode')).toBe(
      true,
    )
    const { warnings: ocWarnings } = await validateConfig(ocStarter)
    expect(ocWarnings.some((w) => w.includes('--auto'))).toBe(true)
    expect(applyWritePolicy(ocStarter.tools[0]!, 'safe')).toBe(true)
    expect(ocStarter.tools[0]!.accessArgs?.write).toEqual([])

    // 2. Bidirectional PATH detection: setup agy includes opencode; setup opencode excludes opencode
    const pairBinDir = path.join(tmpRoot, 'agy-opencode-pair-bin')
    await mkdir(pairBinDir, { recursive: true })
    const mkBin = async (name: string) => {
      if (process.platform === 'win32') {
        await writeFile(path.join(pairBinDir, `${name}.exe`), 'MZ', 'utf8')
      } else {
        const p = path.join(pairBinDir, name)
        await writeFile(p, '#!/bin/sh\n', 'utf8')
        await chmod(p, 0o755)
      }
    }
    await mkBin('agy')
    await mkBin('opencode')
    const pairEnv: NodeJS.ProcessEnv = { PATH: pairBinDir, Path: pairBinDir }
    expect(await detectInstalledPresets({ excludeHost: 'agy', env: pairEnv })).toEqual(['opencode'])
    expect(await detectInstalledPresets({ excludeHost: 'opencode', env: pairEnv })).toEqual([
      'antigravity',
    ])

    // 3. REQ-HRD-05: codex create + resume {{accessArgs}} parity (safe, full, readonly)
    const codexPreset = TOOL_PRESETS.codex!
    expect(codexPreset.createTemplate).toContain('{{accessArgs}}')
    expect(codexPreset.resumeTemplate).toContain('{{accessArgs}}')
    expect(codexPreset.accessArgs?.readonly).toEqual(['-c', 'sandbox_mode="read-only"'])

    const codexCreateSafe = renderTemplate(codexPreset.createTemplate, {
      outputFile: '/tmp/out.txt',
      accessArgs: WRITE_POLICY_ARGS.codex.safe,
    })
    const codexResumeSafe = renderTemplate(codexPreset.resumeTemplate, {
      sessionId: 'thr-123',
      outputFile: '/tmp/out.txt',
      accessArgs: WRITE_POLICY_ARGS.codex.safe,
    })
    expect(codexCreateSafe).toContain('--full-auto')
    expect(codexResumeSafe).toContain('--full-auto')

    const codexCreateRo = renderTemplate(codexPreset.createTemplate, {
      outputFile: '/tmp/out.txt',
      accessArgs: codexPreset.accessArgs!.readonly,
    })
    const codexResumeRo = renderTemplate(codexPreset.resumeTemplate, {
      sessionId: 'thr-123',
      outputFile: '/tmp/out.txt',
      accessArgs: codexPreset.accessArgs!.readonly,
    })
    expect(codexCreateRo).toContain('-c')
    expect(codexCreateRo).toContain('sandbox_mode="read-only"')
    expect(codexResumeRo).toContain('-c')
    expect(codexResumeRo).toContain('sandbox_mode="read-only"')
  })

  it('produces English host-agnostic descriptions, English SKILL.md covering all 6 MCP tools, and dynamic SERVER_VERSION', async () => {
    const raw = createStarterConfig({ allowedRoots: [tmpRoot], presetNames: ['all'] })
    const { config } = await validateConfig(raw)
    const desc = buildWrangleDescription(config)
    expect(desc).toContain('host agent')
    expect(desc).toContain('planning')
    expect(desc).toContain('agy_exec')
    expect(desc).toContain('cursor_exec')
    expect(desc).toContain('qoder_exec')
    expect(desc).toContain('gemini_exec')
    expect(desc).toContain('opencode_exec')
    expect(/[\u4e00-\u9fff]/.test(desc)).toBe(false)

    const skillText = await readFile(getBundledSkillFilePath(), 'utf8')
    expect(skillText).toContain('name: agent-wrangler')
    for (const toolName of [
      'wrangle_agent',
      'wrangle_list_roles',
      'wrangle_check',
      'wrangle_reset_slot',
      'wrangle_worktree',
      'wrangle_job',
    ]) {
      expect(skillText).toContain(toolName)
    }
    expect(/[\u4e00-\u9fff]/.test(skillText)).toBe(false)
    expect(skillText.toLowerCase()).not.toContain('dsh')

    const pkg = JSON.parse(await readFile(path.join(repoRoot, 'package.json'), 'utf8')) as {
      version: string
    }
    expect(SERVER_VERSION).toBe(pkg.version)
  })
})

describe('Multi-Harness MCP Snippets, Cursor JSON Merge & Skill Installer', () => {
  it('normalizes host and skill targets with aliases', () => {
    expect(normalizeHostTarget('antigravity')).toBe('agy')
    expect(normalizeHostTarget('claude-code')).toBe('claude')
    expect(normalizeHostTarget('qodercli')).toBe('qoder')
    expect(normalizeHostTarget('gemini-cli')).toBe('gemini')
    expect(normalizeHostTarget('opencode')).toBe('opencode')
    expect(normalizeHostTarget('open-code')).toBe('opencode')
    expect(normalizeHostTarget('cursor')).toBe('cursor')
    expect(normalizeHostTarget('generic')).toBe('generic')
    expect(normalizeHostTarget('unknown')).toBeUndefined()

    expect(normalizeSkillTarget('standard')).toBe('agents')
    expect(normalizeSkillTarget('opencode')).toBe('agents')
    expect(normalizeSkillTarget('open-code')).toBe('agents')
    expect(hostToSkillTarget('opencode')).toBe('agents')
    expect(normalizeSkillTarget('qodercli')).toBe('qoder')
    expect(normalizeSkillTarget('gemini-cli')).toBe('gemini')
    expect(normalizeSkillTarget('all')).toBe('all')
    expect(normalizeSkillTarget('invalid')).toBeUndefined()
  })

  it('generates valid JSON, TOML, and CLI registration specs for agy, claude, codex, and qoder', () => {
    const cfgPath = path.join(tmpRoot, 'config.json')
    const mcpPath = path.join(repoRoot, 'dist', 'mcp.js')
    const snippets = renderMcpConfigSnippets({
      configPath: cfgPath,
      mcpEntryPath: mcpPath,
      nodeExecPath: '/usr/local/bin/node',
      scope: 'user',
    })

    const parsedJson = JSON.parse(snippets.json) as {
      mcpServers: { 'agent-wrangler': { command: string; args: string[]; env: Record<string, string> } }
    }
    expect(parsedJson.mcpServers['agent-wrangler'].command).toBe('/usr/local/bin/node')
    expect(parsedJson.mcpServers['agent-wrangler'].args).toEqual([path.resolve(mcpPath)])
    expect(parsedJson.mcpServers['agent-wrangler'].env.AGENT_WRANGLER_CONFIG).toBe(path.resolve(cfgPath))

    const parsedOpenCode = JSON.parse(snippets.opencodeJson) as {
      $schema: string
      mcp: {
        'agent-wrangler': {
          type: string
          command: string[]
          enabled: boolean
          timeout: number
          environment: Record<string, string>
        }
      }
      experimental: { mcp_timeout: number }
    }
    expect(parsedOpenCode.$schema).toBe(OPENCODE_SCHEMA_URL)
    expect(parsedOpenCode.mcp['agent-wrangler'].type).toBe('local')
    expect(parsedOpenCode.mcp['agent-wrangler'].command).toEqual([
      '/usr/local/bin/node',
      path.resolve(mcpPath),
    ])
    expect(parsedOpenCode.mcp['agent-wrangler'].enabled).toBe(true)
    expect(parsedOpenCode.mcp['agent-wrangler'].timeout).toBe(DEFAULT_OPENCODE_MCP_TIMEOUT_MS)
    expect(parsedOpenCode.mcp['agent-wrangler'].environment.AGENT_WRANGLER_CONFIG).toBe(
      path.resolve(cfgPath),
    )
    expect(parsedOpenCode.experimental.mcp_timeout).toBe(DEFAULT_OPENCODE_MCP_TIMEOUT_MS)

    expect(snippets.toml).toContain('[mcp_servers.agent-wrangler]')
    expect(snippets.toml).toContain('[mcp_servers.agent-wrangler.env]')
    expect(snippets.toml).toContain(`AGENT_WRANGLER_CONFIG = ${JSON.stringify(path.resolve(cfgPath))}`)

    const agyCmd = buildMcpRegisterCommand('agy', { configPath: cfgPath, mcpEntryPath: mcpPath })
    expect(agyCmd.command).toBe('agy')
    expect(agyCmd.args.slice(0, 5)).toEqual([
      'mcp',
      'add',
      '--env',
      `AGENT_WRANGLER_CONFIG=${path.resolve(cfgPath)}`,
      'agent-wrangler',
    ])

    const claudeCmd = buildMcpRegisterCommand('claude', {
      configPath: cfgPath,
      mcpEntryPath: mcpPath,
      scope: 'project',
    })
    expect(claudeCmd.command).toBe('claude')
    expect(claudeCmd.args).toContain('--scope')
    expect(claudeCmd.args).toContain('project')
    expect(claudeCmd.args).toContain('-e')
    expect(claudeCmd.args).toContain('--')

    const codexCmd = buildMcpRegisterCommand('codex', { configPath: cfgPath, mcpEntryPath: mcpPath })
    expect(codexCmd.command).toBe('codex')
    expect(codexCmd.args.slice(0, 5)).toEqual([
      'mcp',
      'add',
      'agent-wrangler',
      '--env',
      `AGENT_WRANGLER_CONFIG=${path.resolve(cfgPath)}`,
    ])

    const qoderCmd = buildMcpRegisterCommand('qoder', {
      configPath: cfgPath,
      mcpEntryPath: mcpPath,
      scope: 'user',
    })
    expect(qoderCmd.command).toBe('qodercli')
    expect(qoderCmd.args).toContain('--scope')
    expect(qoderCmd.args).toContain('user')
    expect(qoderCmd.args).toContain('--env')
    expect(qoderCmd.args).toContain('--')
  })

  it('safely creates, merges, updates, and protects ~/.cursor/mcp.json via upsertMcpJsonFile', async () => {
    const fakeHome = path.join(tmpRoot, 'cursor-home')
    const fakeCwd = path.join(tmpRoot, 'cursor-proj')
    expect(resolveCursorMcpConfigPath('user', { homeDir: fakeHome })).toBe(
      path.join(fakeHome, '.cursor', 'mcp.json'),
    )
    expect(resolveCursorMcpConfigPath('project', { cwd: fakeCwd })).toBe(
      path.join(fakeCwd, '.cursor', 'mcp.json'),
    )
    expect(resolveGeminiMcpConfigPath('user', { homeDir: fakeHome })).toBe(
      path.join(fakeHome, '.gemini', 'settings.json'),
    )
    expect(resolveGeminiMcpConfigPath('project', { cwd: fakeCwd })).toBe(
      path.join(fakeCwd, '.gemini', 'settings.json'),
    )

    const mcpFile = path.join(fakeHome, '.cursor', 'mcp.json')
    const entry1 = { command: 'node', args: ['/a/mcp.js'], env: { AGENT_WRANGLER_CONFIG: '/cfg1.json' } }

    const first = await upsertMcpJsonFile(mcpFile, entry1)
    expect(first.existed).toBe(false)
    expect(first.replaced).toBe(false)

    await writeFile(
      mcpFile,
      JSON.stringify({
        otherTopKey: true,
        mcpServers: {
          existing: { command: 'npx', args: ['some-server'] },
        },
      }),
      'utf8',
    )
    const merged = await upsertMcpJsonFile(mcpFile, entry1)
    expect(merged.existed).toBe(true)
    expect(merged.replaced).toBe(false)

    const parsedAfterMerge = JSON.parse(await readFile(mcpFile, 'utf8')) as {
      otherTopKey: boolean
      mcpServers: Record<string, unknown>
    }
    expect(parsedAfterMerge.otherTopKey).toBe(true)
    expect(parsedAfterMerge.mcpServers.existing).toEqual({ command: 'npx', args: ['some-server'] })
    expect(parsedAfterMerge.mcpServers['agent-wrangler']).toEqual(entry1)

    const entry2 = { command: 'agent-wrangler-mcp', args: [], env: { AGENT_WRANGLER_CONFIG: '/cfg2.json' } }
    const replaced = await upsertMcpJsonFile(mcpFile, entry2)
    expect(replaced.replaced).toBe(true)
    const parsedAfterReplace = JSON.parse(await readFile(mcpFile, 'utf8')) as {
      mcpServers: Record<string, unknown>
    }
    expect(parsedAfterReplace.mcpServers['agent-wrangler']).toEqual(entry2)

    const brokenFile = path.join(tmpRoot, 'broken-mcp.json')
    await writeFile(brokenFile, '{ invalid json', 'utf8')
    await expect(upsertMcpJsonFile(brokenFile, entry1)).rejects.toThrow('not valid JSON')
    expect(await readFile(brokenFile, 'utf8')).toBe('{ invalid json')
  })

  it('safely creates, merges, preserves higher timeout, wires skills.paths, and protects opencode.json', async () => {
    const fakeHome = path.join(tmpRoot, 'opencode-home')
    const fakeCwd = path.join(tmpRoot, 'opencode-proj')
    expect(resolveOpenCodeMcpConfigPath('user', { homeDir: fakeHome })).toBe(
      path.join(fakeHome, '.config', 'opencode', 'opencode.json'),
    )
    expect(resolveOpenCodeMcpConfigPath('project', { cwd: fakeCwd })).toBe(
      path.join(fakeCwd, 'opencode.json'),
    )

    const ocFile = path.join(fakeCwd, 'opencode.json')
    const entry1 = buildOpenCodeMcpEntry({
      configPath: path.join(tmpRoot, 'cfg1.json'),
      mcpEntryPath: path.join(repoRoot, 'dist', 'mcp.js'),
      nodeExecPath: '/usr/local/bin/node',
    })

    const first = await upsertOpenCodeConfigFile(ocFile, entry1, { skillPath: '.agents/skills' })
    expect(first.existed).toBe(false)
    expect(first.replaced).toBe(false)
    const parsed1 = JSON.parse(await readFile(ocFile, 'utf8')) as {
      $schema: string
      skills: { paths: string[] }
      mcp: Record<string, unknown>
      experimental: { mcp_timeout: number }
    }
    expect(parsed1.$schema).toBe(OPENCODE_SCHEMA_URL)
    expect(parsed1.skills.paths).toEqual(['.agents/skills'])
    expect(parsed1.mcp['agent-wrangler']).toEqual(entry1)
    expect(parsed1.experimental.mcp_timeout).toBe(DEFAULT_OPENCODE_MCP_TIMEOUT_MS)

    // Merge into existing config with other MCP server, higher timeout, and pre-existing skill path
    await writeFile(
      ocFile,
      JSON.stringify({
        username: 'dev',
        skills: { paths: ['./custom-skills', '.agents/skills'] },
        mcp: { existing: { type: 'remote', url: 'https://example.com' } },
        experimental: { mcp_timeout: 900_000, primary_tools: ['edit'] },
      }),
      'utf8',
    )
    const merged = await upsertOpenCodeConfigFile(ocFile, entry1, { skillPath: '.agents/skills' })
    expect(merged.existed).toBe(true)
    expect(merged.replaced).toBe(false)
    const parsed2 = JSON.parse(await readFile(ocFile, 'utf8')) as {
      $schema: string
      username: string
      skills: { paths: string[] }
      mcp: Record<string, unknown>
      experimental: { mcp_timeout: number; primary_tools: string[] }
    }
    expect(parsed2.$schema).toBe(OPENCODE_SCHEMA_URL)
    expect(parsed2.username).toBe('dev')
    expect(parsed2.skills.paths).toEqual(['./custom-skills', '.agents/skills'])
    expect(parsed2.mcp.existing).toEqual({ type: 'remote', url: 'https://example.com' })
    expect(parsed2.mcp['agent-wrangler']).toEqual(entry1)
    expect(parsed2.experimental.mcp_timeout).toBe(900_000)
    expect(parsed2.experimental.primary_tools).toEqual(['edit'])

    // Broken JSON is rejected without clobbering
    const brokenOc = path.join(tmpRoot, 'broken-opencode.json')
    await writeFile(brokenOc, '{ invalid', 'utf8')
    await expect(upsertOpenCodeConfigFile(brokenOc, entry1)).rejects.toThrow('not valid JSON')
    expect(await readFile(brokenOc, 'utf8')).toBe('{ invalid')
  })

  it('installs universal SKILL.md into standard, per-host, all, and custom directories', async () => {
    const fakeHome = path.join(tmpRoot, 'skill-home')
    const fakeCwd = path.join(tmpRoot, 'skill-proj')

    const userAllDirs = resolveSkillInstallDirs('all', 'user', { homeDir: fakeHome, cwd: fakeCwd })
    expect(userAllDirs).toEqual([
      path.join(fakeHome, '.agents', 'skills', 'agent-wrangler'),
      path.join(fakeHome, '.gemini', 'config', 'skills', 'agent-wrangler'),
      path.join(fakeHome, '.claude', 'skills', 'agent-wrangler'),
      path.join(fakeHome, '.codex', 'skills', 'agent-wrangler'),
      path.join(fakeHome, '.cursor', 'skills', 'agent-wrangler'),
      path.join(fakeHome, '.qoder', 'skills', 'agent-wrangler'),
      path.join(fakeHome, '.gemini', 'skills', 'agent-wrangler'),
    ])

    const projectAllDirs = resolveSkillInstallDirs('all', 'project', { homeDir: fakeHome, cwd: fakeCwd })
    expect(projectAllDirs).toHaveLength(6)
    expect(projectAllDirs).toContain(path.join(fakeCwd, '.qoder', 'skills', 'agent-wrangler'))
    expect(projectAllDirs).toContain(path.join(fakeCwd, '.cursor', 'skills', 'agent-wrangler'))
    expect(projectAllDirs).toContain(path.join(fakeCwd, '.gemini', 'skills', 'agent-wrangler'))

    const installed = await installSkillFiles({ target: 'all', scope: 'user', homeDir: fakeHome })
    expect(installed.installedFiles).toHaveLength(7)
    const expectedContent = await readFile(getBundledSkillFilePath(), 'utf8')
    for (const file of installed.installedFiles) {
      expect(await readFile(file, 'utf8')).toBe(expectedContent)
    }

    const customParent = path.join(tmpRoot, 'custom-harness-skills')
    const customInstalled = await installSkillFiles({
      target: 'agents',
      customDir: customParent,
    })
    expect(customInstalled.installedFiles).toEqual([
      path.join(customParent, 'agent-wrangler', 'SKILL.md'),
    ])
  })

  it('Review P3-2 regression: formatShellArg quotes shell metacharacters like ; ? < > [ while leaving flags unquoted', () => {
    expect(formatShellArg('--scope')).toBe('--scope')
    expect(formatShellArg('C:\\git\\agent-wrangler\\dist\\mcp.js')).toBe(
      'C:\\git\\agent-wrangler\\dist\\mcp.js',
    )
    expect(formatShellArg('foo;rm')).toBe('"foo;rm"')
    expect(formatShellArg('path?query')).toBe('"path?query"')
    expect(formatShellArg('a<b')).toBe('"a<b"')
    expect(formatShellArg('a>b')).toBe('"a>b"')
    expect(formatShellArg('a[0]')).toBe('"a[0]"')
  })
})

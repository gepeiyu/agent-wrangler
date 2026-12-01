import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { validateConfig } from '../src/config.js'
import { buildWrangleDescription } from '../src/description.js'
import {
  buildMcpRegisterCommand,
  getBundledSkillFilePath,
  installSkillFiles,
  normalizeHostTarget,
  normalizeSkillTarget,
  renderMcpConfigSnippets,
  resolveCursorMcpConfigPath,
  resolveSkillInstallDirs,
  upsertMcpJsonFile,
} from '../src/integrations.js'
import {
  ALL_PRESET_NAMES,
  TOOL_PRESETS,
  createStarterConfig,
  expandPresetNames,
  getDefaultPresetsForHost,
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

describe('Universal Presets & Host-Agnostic Descriptions', () => {
  it('validates all 5 presets together via --presets all and maps at least one role per tool', async () => {
    const raw = createStarterConfig({ allowedRoots: [tmpRoot], presetNames: ['all'] })
    expect(raw.tools.map((t) => t.name)).toEqual([...ALL_PRESET_NAMES])

    const { config } = await validateConfig(raw)
    for (const toolName of ALL_PRESET_NAMES) {
      expect(config.toolsByName[toolName]).toBeDefined()
      expect(config.roles.some((r) => r.tool === toolName)).toBe(true)
    }
  })

  it('chooses complementary default presets for every supported HostTarget and validates cleanly', async () => {
    const expectedByHost: Record<HostTarget, string[]> = {
      agy: ['codex', 'claude'],
      claude: ['antigravity', 'codex'],
      codex: ['antigravity', 'claude'],
      cursor: ['antigravity', 'codex', 'claude'],
      qoder: ['antigravity', 'codex', 'claude'],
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

  it('normalizes preset aliases (agy, qodercli, all) without duplicates', () => {
    expect(expandPresetNames(['agy', 'antigravity', 'qodercli', 'qoder'])).toEqual([
      'antigravity',
      'qoder',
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
    expect(qoderResumeArgs).toContain('--permission-mode')
    expect(qoderResumeArgs).toContain('accept_edits')
  })

  it('produces host-agnostic wrangle_agent descriptions without hardcoding Antigravity as sole host', async () => {
    const raw = createStarterConfig({ allowedRoots: [tmpRoot], presetNames: ['all'] })
    const { config } = await validateConfig(raw)
    const desc = buildWrangleDescription(config)
    expect(desc).toContain('当前主代理')
    expect(desc).not.toContain('由主代理（Antigravity）')
    expect(desc).toContain('planning')
    expect(desc).toContain('cursor_exec')
    expect(desc).toContain('qoder_exec')
  })
})

describe('Multi-Harness MCP Snippets, Cursor JSON Merge & Skill Installer', () => {
  it('normalizes host and skill targets with aliases', () => {
    expect(normalizeHostTarget('antigravity')).toBe('agy')
    expect(normalizeHostTarget('claude-code')).toBe('claude')
    expect(normalizeHostTarget('qodercli')).toBe('qoder')
    expect(normalizeHostTarget('cursor')).toBe('cursor')
    expect(normalizeHostTarget('generic')).toBe('generic')
    expect(normalizeHostTarget('unknown')).toBeUndefined()

    expect(normalizeSkillTarget('standard')).toBe('agents')
    expect(normalizeSkillTarget('qodercli')).toBe('qoder')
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

    const mcpFile = path.join(fakeHome, '.cursor', 'mcp.json')
    const entry1 = { command: 'node', args: ['/a/mcp.js'], env: { AGENT_WRANGLER_CONFIG: '/cfg1.json' } }

    // 1. Creates new file
    const first = await upsertMcpJsonFile(mcpFile, entry1)
    expect(first.existed).toBe(false)
    expect(first.replaced).toBe(false)

    // 2. Preserves sibling servers and unrelated top-level keys on merge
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

    // 3. Replaces existing entry cleanly
    const entry2 = { command: 'agent-wrangler-mcp', args: [], env: { AGENT_WRANGLER_CONFIG: '/cfg2.json' } }
    const replaced = await upsertMcpJsonFile(mcpFile, entry2)
    expect(replaced.replaced).toBe(true)
    const parsedAfterReplace = JSON.parse(await readFile(mcpFile, 'utf8')) as {
      mcpServers: Record<string, unknown>
    }
    expect(parsedAfterReplace.mcpServers['agent-wrangler']).toEqual(entry2)

    // 4. Rejects corrupted JSON without overwriting
    const brokenFile = path.join(tmpRoot, 'broken-mcp.json')
    await writeFile(brokenFile, '{ invalid json', 'utf8')
    await expect(upsertMcpJsonFile(brokenFile, entry1)).rejects.toThrow('not valid JSON')
    expect(await readFile(brokenFile, 'utf8')).toBe('{ invalid json')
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
    ])

    const projectAllDirs = resolveSkillInstallDirs('all', 'project', { homeDir: fakeHome, cwd: fakeCwd })
    // agents & agy both map to <cwd>/.agents/skills/agent-wrangler and are deduplicated
    expect(projectAllDirs).toHaveLength(5)
    expect(projectAllDirs).toContain(path.join(fakeCwd, '.qoder', 'skills', 'agent-wrangler'))
    expect(projectAllDirs).toContain(path.join(fakeCwd, '.cursor', 'skills', 'agent-wrangler'))

    const installed = await installSkillFiles({ target: 'all', scope: 'user', homeDir: fakeHome })
    expect(installed.installedFiles).toHaveLength(6)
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

  it('keeps skills/agent-wrangler/SKILL.md and antigravity-plugin/skills/agent-wrangler/SKILL.md byte-for-byte identical', async () => {
    const rootSkill = await readFile(path.join(repoRoot, 'skills', 'agent-wrangler', 'SKILL.md'), 'utf8')
    const pluginSkill = await readFile(
      path.join(repoRoot, 'antigravity-plugin', 'skills', 'agent-wrangler', 'SKILL.md'),
      'utf8',
    )
    expect(pluginSkill).toBe(rootSkill)
  })
})

import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  ConfigValidationError,
  getConfigMtimeMs,
  loadConfig,
  resolveConfigPath,
  saveConfig,
  validateConfig,
} from '../src/config.js'
import type { RawPluginConfig } from '../src/types.js'

let tmpRoot: string

function makeValidConfig(allowedRoot: string): RawPluginConfig {
  return {
    tools: [
      {
        name: 'tool-a',
        description: '擅长架构规划与评审',
        command: 'node',
        promptVia: 'argv',
        createTemplate: ['{{accessArgs}}', '-p', '{{prompt}}'],
        resumeTemplate: ['{{accessArgs}}', '--resume', '{{sessionId}}', '-p', '{{prompt}}'],
        accessArgs: { readonly: ['--ro'], write: ['--wr'] },
        result: { from: 'json', path: 'result' },
        sessionIdPath: 'session_id',
      },
      {
        name: 'tool-b',
        description: '擅长代码执行与修改',
        command: 'node',
        promptVia: 'stdin',
        createTemplate: ['exec', '{{accessArgs}}', '-o', '{{outputFile}}'],
        resumeTemplate: ['exec', 'resume', '{{sessionId}}', '-o', '{{outputFile}}'],
        accessArgs: { readonly: ['--ro'], write: ['--wr'] },
        result: { from: 'file' },
        sessionIdRegex: 'thread_id=([A-Za-z0-9-]+)',
        resumeFailurePattern: 'session.*expired',
      },
    ],
    roles: [
      {
        name: 'planning',
        tool: 'tool-a',
        sessionSlot: 'plan',
        access: 'readonly',
        description: '适用：方案设计。不适用：直接改代码。前置：无。产出：方案。',
      },
      {
        name: 'review',
        tool: 'tool-a',
        sessionSlot: 'plan',
        access: 'readonly',
        description: '适用：代码审查。不适用：改代码。前置：已有改动。产出：意见。',
      },
      {
        name: 'execution',
        tool: 'tool-b',
        sessionSlot: 'exec',
        access: 'write',
        description: '适用：执行代码改动。不适用：需求不明。前置：方案已定。产出：代码变更。',
      },
    ],
    defaults: {
      resume: true,
      timeoutMs: 60_000,
      maxOutputChars: 10_000,
      maxConcurrentPerWorkdir: 4,
    },
    security: {
      allowedRoots: [allowedRoot],
    },
  }
}

async function expectValidationError(raw: unknown, expectedPath: string) {
  try {
    await validateConfig(raw)
    expect.unreachable(`Expected ConfigValidationError at path "${expectedPath}"`)
  } catch (err) {
    expect(err).toBeInstanceOf(ConfigValidationError)
    const paths = (err as ConfigValidationError).issues.map((i) => i.path)
    expect(paths).toContain(expectedPath)
  }
}

beforeAll(async () => {
  tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'daw-cfg-test-'))
})

afterAll(async () => {
  await rm(tmpRoot, { recursive: true, force: true })
})

describe('Config validation (Appendix A #1-#13 + §6.5)', () => {
  it('accepts a valid config and saves/reloads cleanly', async () => {
    const raw = makeValidConfig(tmpRoot)
    const cfgPath = path.join(tmpRoot, 'config.json')
    await saveConfig(raw, cfgPath)
    const loaded = await loadConfig(cfgPath)
    expect(loaded.config.tools).toHaveLength(2)
    expect(loaded.config.roles).toHaveLength(3)
    expect(loaded.config.defaults.maxConcurrentPerWorkdir).toBe(4)
  })

  it('#1 rejects duplicate tool names', async () => {
    const raw = makeValidConfig(tmpRoot)
    raw.tools[1]!.name = 'tool-a'
    await expectValidationError(raw, 'tools[1].name')
  })

  it('#2 rejects missing {{prompt}} for argv and forbids {{prompt}} for stdin', async () => {
    const raw1 = makeValidConfig(tmpRoot)
    raw1.tools[0]!.createTemplate = ['{{accessArgs}}']
    await expectValidationError(raw1, 'tools[0].createTemplate')

    const raw2 = makeValidConfig(tmpRoot)
    raw2.tools[1]!.createTemplate = ['exec', '{{prompt}}', '-o', '{{outputFile}}']
    await expectValidationError(raw2, 'tools[1].createTemplate')
  })

  it('#3 rejects resumeTemplate without {{sessionId}}', async () => {
    const raw = makeValidConfig(tmpRoot)
    raw.tools[0]!.resumeTemplate = ['{{accessArgs}}', '-p', '{{prompt}}']
    await expectValidationError(raw, 'tools[0].resumeTemplate')
  })

  it('#4 rejects unknown placeholder, inline {{accessArgs}}, {{sessionId}} in create, and {{outputFile}} mismatch', async () => {
    const rUnknown = makeValidConfig(tmpRoot)
    rUnknown.tools[0]!.createTemplate = ['{{bogus}}', '{{prompt}}']
    await expectValidationError(rUnknown, 'tools[0].createTemplate')

    const rInline = makeValidConfig(tmpRoot)
    rInline.tools[0]!.createTemplate = ['--flag={{accessArgs}}', '{{prompt}}']
    await expectValidationError(rInline, 'tools[0].createTemplate[0]')

    const rSessInCreate = makeValidConfig(tmpRoot)
    rSessInCreate.tools[0]!.createTemplate = ['{{sessionId}}', '{{prompt}}']
    await expectValidationError(rSessInCreate, 'tools[0].createTemplate')

    const rUnexpectedOut = makeValidConfig(tmpRoot)
    rUnexpectedOut.tools[0]!.createTemplate = ['{{outputFile}}', '{{prompt}}']
    await expectValidationError(rUnexpectedOut, 'tools[0].createTemplate')

    const rMissingOut = makeValidConfig(tmpRoot)
    rMissingOut.tools[1]!.resumeTemplate = ['exec', 'resume', '{{sessionId}}']
    await expectValidationError(rMissingOut, 'tools[1].resumeTemplate')
  })

  it('#5 rejects result.from="json" without path', async () => {
    const raw = makeValidConfig(tmpRoot)
    raw.tools[0]!.result = { from: 'json', path: '' }
    await expectValidationError(raw, 'tools[0].result.path')
  })

  it('#6 rejects missing sessionIdPath/Regex and invalid or capture-less regex', async () => {
    const rNone = makeValidConfig(tmpRoot)
    delete rNone.tools[0]!.sessionIdPath
    await expectValidationError(rNone, 'tools[0].sessionIdPath')

    const rNoGroup = makeValidConfig(tmpRoot)
    rNoGroup.tools[1]!.sessionIdRegex = 'thread_id=[A-Za-z0-9-]+'
    await expectValidationError(rNoGroup, 'tools[1].sessionIdRegex')

    const rBadRegex = makeValidConfig(tmpRoot)
    rBadRegex.tools[1]!.sessionIdRegex = '([unclosed'
    await expectValidationError(rBadRegex, 'tools[1].sessionIdRegex')
  })

  it('#7 rejects {{accessArgs}} template without both readonly and write keys', async () => {
    const raw = makeValidConfig(tmpRoot)
    delete raw.tools[0]!.accessArgs
    await expectValidationError(raw, 'tools[0].accessArgs')
  })

  it('#8 rejects duplicate role name, unknown role tool, empty slot, invalid access', async () => {
    const rDup = makeValidConfig(tmpRoot)
    rDup.roles[1]!.name = 'planning'
    await expectValidationError(rDup, 'roles[1].name')

    const rBadTool = makeValidConfig(tmpRoot)
    rBadTool.roles[0]!.tool = 'nonexistent'
    await expectValidationError(rBadTool, 'roles[0].tool')

    const rEmptySlot = makeValidConfig(tmpRoot)
    rEmptySlot.roles[0]!.sessionSlot = ''
    await expectValidationError(rEmptySlot, 'roles[0].sessionSlot')

    const rBadAccess = makeValidConfig(tmpRoot)
    ;(rBadAccess.roles[0] as unknown as Record<string, unknown>).access = 'admin'
    await expectValidationError(rBadAccess, 'roles[0].access')
  })

  it('#9 rejects roles sharing sessionSlot with different tool or access', async () => {
    const rDiffTool = makeValidConfig(tmpRoot)
    rDiffTool.roles[1]!.tool = 'tool-b'
    await expectValidationError(rDiffTool, 'roles[1].sessionSlot')

    const rDiffAccess = makeValidConfig(tmpRoot)
    rDiffAccess.roles[1]!.access = 'write'
    await expectValidationError(rDiffAccess, 'roles[1].sessionSlot')
  })

  it('#10 rejects non-positive or non-integer timeouts and maxOutputChars', async () => {
    const raw = makeValidConfig(tmpRoot)
    raw.defaults.timeoutMs = 0
    raw.defaults.maxOutputChars = -10
    raw.tools[0]!.timeoutMs = 1.5
    try {
      await validateConfig(raw)
      expect.unreachable()
    } catch (err) {
      const paths = (err as ConfigValidationError).issues.map((i) => i.path)
      expect(paths).toContain('defaults.timeoutMs')
      expect(paths).toContain('defaults.maxOutputChars')
      expect(paths).toContain('tools[0].timeoutMs')
    }
  })

  it('#11 rejects empty, relative, nonexistent, or non-directory allowedRoots', async () => {
    const rEmpty = makeValidConfig(tmpRoot)
    rEmpty.security.allowedRoots = []
    await expectValidationError(rEmpty, 'security.allowedRoots')

    const rRel = makeValidConfig(tmpRoot)
    rRel.security.allowedRoots = ['./relative/path']
    await expectValidationError(rRel, 'security.allowedRoots[0]')

    const rMissing = makeValidConfig(tmpRoot)
    rMissing.security.allowedRoots = [path.join(tmpRoot, 'does-not-exist-dir')]
    await expectValidationError(rMissing, 'security.allowedRoots[0]')

    const filePath = path.join(tmpRoot, 'plain-file.txt')
    await writeFile(filePath, 'hello', 'utf8')
    const rFile = makeValidConfig(tmpRoot)
    rFile.security.allowedRoots = [filePath]
    await expectValidationError(rFile, 'security.allowedRoots[0]')
  })

  it('#12 emits warnings (not errors) for permission-bypass flags outside write and inside write', async () => {
    const raw = makeValidConfig(tmpRoot)
    raw.tools[0]!.createTemplate = ['--dangerously-skip-permissions', '{{accessArgs}}', '{{prompt}}']
    raw.tools[0]!.accessArgs!.write = ['--dangerously-skip-permissions']
    const res = await validateConfig(raw)
    expect(res.warnings.some((w) => w.includes('tools[0].createTemplate[0]'))).toBe(true)
    expect(res.warnings.some((w) => w.includes('tools[0].accessArgs.write'))).toBe(true)
  })

  it('#13 rejects uncompilable resumeFailurePattern', async () => {
    const raw = makeValidConfig(tmpRoot)
    raw.tools[0]!.resumeFailurePattern = '[invalid('
    await expectValidationError(raw, 'tools[0].resumeFailurePattern')
  })

  it('§6.5 rejects empty tool/role descriptions and warns over 200 chars', async () => {
    const rEmptyTool = makeValidConfig(tmpRoot)
    rEmptyTool.tools[0]!.description = '   '
    await expectValidationError(rEmptyTool, 'tools[0].description')

    const rEmptyRole = makeValidConfig(tmpRoot)
    rEmptyRole.roles[0]!.description = ''
    await expectValidationError(rEmptyRole, 'roles[0].description')

    const rLong = makeValidConfig(tmpRoot)
    rLong.tools[0]!.description = '测'.repeat(205)
    rLong.roles[0]!.description = '角'.repeat(205)
    const res = await validateConfig(rLong)
    expect(res.warnings.some((w) => w.includes('tools[0].description'))).toBe(true)
    expect(res.warnings.some((w) => w.includes('roles[0].description'))).toBe(true)
  })

  it('resolves config path with explicit > AGENT_WRANGLER_CONFIG > DSH_AGENT_WRANGLER_CONFIG priority and reports mtimeMs', async () => {
    const prevPrimary = process.env.AGENT_WRANGLER_CONFIG
    const prevLegacy = process.env.DSH_AGENT_WRANGLER_CONFIG
    try {
      const explicitFile = path.join(tmpRoot, 'explicit.json')
      const primaryEnvFile = path.join(tmpRoot, 'primary-env.json')
      const legacyEnvFile = path.join(tmpRoot, 'legacy-env.json')

      process.env.AGENT_WRANGLER_CONFIG = primaryEnvFile
      process.env.DSH_AGENT_WRANGLER_CONFIG = legacyEnvFile

      expect(await resolveConfigPath(explicitFile)).toBe(path.resolve(explicitFile))
      expect(await resolveConfigPath()).toBe(path.resolve(primaryEnvFile))

      delete process.env.AGENT_WRANGLER_CONFIG
      expect(await resolveConfigPath()).toBe(path.resolve(legacyEnvFile))

      expect(await getConfigMtimeMs(path.join(tmpRoot, 'missing-config.json'))).toBeNull()
      await writeFile(explicitFile, '{}', 'utf8')
      const mtime = await getConfigMtimeMs(explicitFile)
      expect(typeof mtime).toBe('number')
      expect(mtime).toBeGreaterThan(0)
    } finally {
      if (prevPrimary === undefined) delete process.env.AGENT_WRANGLER_CONFIG
      else process.env.AGENT_WRANGLER_CONFIG = prevPrimary
      if (prevLegacy === undefined) delete process.env.DSH_AGENT_WRANGLER_CONFIG
      else process.env.DSH_AGENT_WRANGLER_CONFIG = prevLegacy
    }
  })
})

import { mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  ConfigValidationError,
  getConfigFingerprint,
  getConfigMtimeMs,
  getPrimaryConfigPath,
  loadConfig,
  resolveConfigPath,
  saveConfig,
  validateConfig,
} from '../src/config.js'
import type { RawWranglerConfig } from '../src/types.js'

let tmpRoot: string

function makeValidConfig(allowedRoot: string): RawWranglerConfig {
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
    expect(loaded.config.defaults.defaultIsolation).toBe('none')
  })

  it('validates optional defaults.defaultIsolation ("none" | "worktree")', async () => {
    const rawOk = makeValidConfig(tmpRoot)
    rawOk.defaults.defaultIsolation = 'worktree'
    const res = await validateConfig(rawOk)
    expect(res.config.defaults.defaultIsolation).toBe('worktree')

    const rawBad = makeValidConfig(tmpRoot)
    ;(rawBad.defaults as unknown as Record<string, unknown>).defaultIsolation = 'docker'
    await expectValidationError(rawBad, 'defaults.defaultIsolation')
  })

  it('SPEC-002 validates optional defaults.injectWranglerMd, maxWranglerMdChars, and maxSummaryChars with backward compatibility', async () => {
    // Omitted fields resolve to spec defaults
    const legacy = makeValidConfig(tmpRoot)
    const legacyRes = await validateConfig(legacy)
    expect(legacyRes.config.defaults.injectWranglerMd).toBe(true)
    expect(legacyRes.config.defaults.maxWranglerMdChars).toBe(4000)
    expect(legacyRes.config.defaults.maxSummaryChars).toBe(4000)

    // Legacy config with maxOutputChars < 4000 remains valid and caps default maxSummaryChars
    const legacySmall = makeValidConfig(tmpRoot)
    legacySmall.defaults.maxOutputChars = 1000
    const smallRes = await validateConfig(legacySmall)
    expect(smallRes.config.defaults.maxSummaryChars).toBe(1000)

    // Explicit valid overrides
    const custom = makeValidConfig(tmpRoot)
    custom.defaults.injectWranglerMd = false
    custom.defaults.maxWranglerMdChars = 2500
    custom.defaults.maxSummaryChars = 3000
    const customRes = await validateConfig(custom)
    expect(customRes.config.defaults.injectWranglerMd).toBe(false)
    expect(customRes.config.defaults.maxWranglerMdChars).toBe(2500)
    expect(customRes.config.defaults.maxSummaryChars).toBe(3000)

    // Invalid types and bounds
    const badInject = makeValidConfig(tmpRoot)
    ;(badInject.defaults as unknown as Record<string, unknown>).injectWranglerMd = 'yes'
    await expectValidationError(badInject, 'defaults.injectWranglerMd')

    const badMdChars = makeValidConfig(tmpRoot)
    badMdChars.defaults.maxWranglerMdChars = 199
    await expectValidationError(badMdChars, 'defaults.maxWranglerMdChars')

    const badSumMin = makeValidConfig(tmpRoot)
    badSumMin.defaults.maxSummaryChars = 100
    await expectValidationError(badSumMin, 'defaults.maxSummaryChars')

    const badSumMax = makeValidConfig(tmpRoot)
    badSumMax.defaults.maxOutputChars = 2000
    badSumMax.defaults.maxSummaryChars = 2500
    await expectValidationError(badSumMax, 'defaults.maxSummaryChars')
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

  it('resolves config path with explicit > AGENT_WRANGLER_CONFIG > ~/.agent-wrangler/config.json priority and reports mtimeMs', async () => {
    const prevPrimary = process.env.AGENT_WRANGLER_CONFIG
    try {
      const explicitFile = path.join(tmpRoot, 'explicit.json')
      const primaryEnvFile = path.join(tmpRoot, 'primary-env.json')

      process.env.AGENT_WRANGLER_CONFIG = primaryEnvFile

      expect(await resolveConfigPath(explicitFile)).toBe(path.resolve(explicitFile))
      expect(await resolveConfigPath()).toBe(path.resolve(primaryEnvFile))

      delete process.env.AGENT_WRANGLER_CONFIG
      expect(await resolveConfigPath()).toBe(getPrimaryConfigPath())

      expect(await getConfigMtimeMs(path.join(tmpRoot, 'missing-config.json'))).toBeNull()
      await writeFile(explicitFile, '{}', 'utf8')
      const mtime = await getConfigMtimeMs(explicitFile)
      expect(typeof mtime).toBe('number')
      expect(mtime).toBeGreaterThan(0)
    } finally {
      if (prevPrimary === undefined) delete process.env.AGENT_WRANGLER_CONFIG
      else process.env.AGENT_WRANGLER_CONFIG = prevPrimary
    }
  })

  it('SPEC-003 validates defaults.jobRetentionHours (default 168, positive integer >= 1)', async () => {
    const base = makeValidConfig(tmpRoot)
    const defaultRes = await validateConfig(base)
    expect(defaultRes.config.defaults.jobRetentionHours).toBe(168)

    const custom = makeValidConfig(tmpRoot)
    custom.defaults.jobRetentionHours = 24
    const customRes = await validateConfig(custom)
    expect(customRes.config.defaults.jobRetentionHours).toBe(24)

    for (const invalid of [0, -5, 1.5]) {
      const bad = makeValidConfig(tmpRoot)
      bad.defaults.jobRetentionHours = invalid
      await expectValidationError(bad, 'defaults.jobRetentionHours')
    }
  })

  it('SPEC-004 Scenario OPS-B & REQ-REL-01: loads pure v0.4.0 config cleanly and consolidates config.schema.json', async () => {
    // Pure v0.4.0 config containing NONE of the post-v0.4.0 defaults.* fields
    const v040Raw = {
      tools: makeValidConfig(tmpRoot).tools,
      roles: makeValidConfig(tmpRoot).roles,
      defaults: {
        resume: true,
        timeoutMs: 1_800_000,
        maxOutputChars: 20_000,
      },
      security: {
        allowedRoots: [tmpRoot],
      },
    }
    const v040Path = path.join(tmpRoot, 'v040-legacy-config.json')
    await writeFile(v040Path, JSON.stringify(v040Raw, null, 2), 'utf8')

    const loaded = await loadConfig(v040Path)
    expect(loaded.config.defaults).toEqual({
      resume: true,
      timeoutMs: 1_800_000,
      maxOutputChars: 20_000,
      maxConcurrentPerWorkdir: 4,
      defaultIsolation: 'none',
      injectWranglerMd: true,
      maxWranglerMdChars: 4000,
      maxSummaryChars: 4000,
      jobRetentionHours: 168,
      reportRetentionHours: 168,
      defaultHandoffMode: 'excerpt',
      maxHandoffChars: 3000,
      taskRetentionHours: 720,
    })

    // Verify config.schema.json consolidates all v0.5.0 fields with additionalProperties: false
    const schemaPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'config.schema.json')
    const schema = JSON.parse(await readFile(schemaPath, 'utf8')) as {
      additionalProperties: boolean
      properties: {
        tools: { items: { additionalProperties: boolean; properties: { accessArgs: { additionalProperties: boolean }; result: { additionalProperties: boolean } } } }
        roles: { items: { additionalProperties: boolean } }
        defaults: {
          required: string[]
          additionalProperties: boolean
          properties: Record<string, { default?: unknown; minimum?: number; enum?: string[]; type?: string }>
        }
        security: { additionalProperties: boolean }
      }
    }

    expect(schema.additionalProperties).toBe(false)
    expect(schema.properties.tools.items.additionalProperties).toBe(false)
    expect(schema.properties.tools.items.properties.accessArgs.additionalProperties).toBe(false)
    expect(schema.properties.tools.items.properties.result.additionalProperties).toBe(false)
    expect(schema.properties.roles.items.additionalProperties).toBe(false)
    expect(schema.properties.defaults.additionalProperties).toBe(false)
    expect(schema.properties.security.additionalProperties).toBe(false)

    // None of the post-v0.4.0 defaults fields are required
    expect(schema.properties.defaults.required).toEqual(['resume', 'timeoutMs', 'maxOutputChars'])

    const dp = schema.properties.defaults.properties
    expect(dp.injectWranglerMd).toMatchObject({ type: 'boolean', default: true })
    expect(dp.maxWranglerMdChars).toMatchObject({ type: 'integer', minimum: 200, default: 4000 })
    expect(dp.maxSummaryChars).toMatchObject({ type: 'integer', minimum: 200, default: 4000 })
    expect(dp.defaultIsolation).toMatchObject({
      type: 'string',
      enum: ['none', 'worktree'],
      default: 'none',
    })
    expect(dp.jobRetentionHours).toMatchObject({ type: 'integer', minimum: 1, default: 168 })
    expect(dp.reportRetentionHours).toMatchObject({ type: 'integer', minimum: 1, default: 168 })
  })

  it('Review P2-3 regression: rejects unknown config properties matching additionalProperties: false and warns on --approval-mode yolo', async () => {
    const badRoot = { ...makeValidConfig(tmpRoot), extraRootField: true }
    await expectValidationError(badRoot, 'extraRootField')

    const badDefaults = makeValidConfig(tmpRoot)
    ;(badDefaults.defaults as unknown as Record<string, unknown>).maxSummaryChar = 2000
    await expectValidationError(badDefaults, 'defaults.maxSummaryChar')

    const badTool = makeValidConfig(tmpRoot)
    ;(badTool.tools[0] as unknown as Record<string, unknown>).unknownToolKey = 123
    await expectValidationError(badTool, 'tools[0].unknownToolKey')

    const badRole = makeValidConfig(tmpRoot)
    ;(badRole.roles[0] as unknown as Record<string, unknown>).unknownRoleKey = 'x'
    await expectValidationError(badRole, 'roles[0].unknownRoleKey')

    const badSec = makeValidConfig(tmpRoot)
    ;(badSec.security as unknown as Record<string, unknown>).extraSec = true
    await expectValidationError(badSec, 'security.extraSec')

    const geminiYolo = makeValidConfig(tmpRoot)
    geminiYolo.tools[0]!.accessArgs!.write = ['--approval-mode', 'yolo']
    const res = await validateConfig(geminiYolo)
    expect(
      res.warnings.some((w) => w.includes('tools[0].accessArgs.write') && w.includes('--approval-mode yolo')),
    ).toBe(true)
  })

  it('SPEC-006 REQ-HRD-01/05/06/07: warns on --auto, keeps legacy codex config valid, validates reportRetentionHours, and computes composite config fingerprints', async () => {
    // REQ-HRD-01: --auto permission-bypass warning
    const ocRaw = makeValidConfig(tmpRoot)
    ocRaw.tools[0]!.accessArgs!.write = ['--auto']
    const ocRes = await validateConfig(ocRaw)
    expect(
      ocRes.warnings.some((w) => w.includes('tools[0].accessArgs.write') && w.includes('--auto')),
    ).toBe(true)

    // REQ-HRD-05: existing codex config without {{accessArgs}} in resumeTemplate remains valid
    const legacyCodex = makeValidConfig(tmpRoot)
    legacyCodex.tools[1]!.resumeTemplate = ['exec', 'resume', '{{sessionId}}', '-o', '{{outputFile}}']
    await expect(validateConfig(legacyCodex)).resolves.toBeDefined()

    // REQ-HRD-07: defaults.reportRetentionHours validation
    const customRet = makeValidConfig(tmpRoot)
    customRet.defaults.reportRetentionHours = 48
    const retRes = await validateConfig(customRet)
    expect(retRes.config.defaults.reportRetentionHours).toBe(48)

    for (const badVal of [0, -10, 2.5]) {
      const badRet = makeValidConfig(tmpRoot)
      badRet.defaults.reportRetentionHours = badVal
      await expectValidationError(badRet, 'defaults.reportRetentionHours')
    }

    // REQ-HRD-06: composite stat fingerprint detects content size change at identical mtimeMs
    const fpFile = path.join(tmpRoot, 'fingerprint-test.json')
    expect(await getConfigFingerprint(path.join(tmpRoot, 'no-such-fp.json'))).toBeNull()
    const fixedTime = new Date(Date.now() - 10_000)
    await writeFile(fpFile, '{"a":1}', 'utf8')
    await utimes(fpFile, fixedTime, fixedTime)
    const fp1 = await getConfigFingerprint(fpFile)
    expect(fp1).not.toBeNull()

    await writeFile(fpFile, '{"a":1,"extra":"longer-content"}', 'utf8')
    await utimes(fpFile, fixedTime, fixedTime)
    const fp2 = await getConfigFingerprint(fpFile)
    expect(fp2).not.toBeNull()
    expect(fp2).not.toBe(fp1)
  })
})

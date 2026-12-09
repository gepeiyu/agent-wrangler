import { execFile } from 'node:child_process'
import { access, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { loadConfig, saveConfig } from '../src/config.js'
import { lintDescriptions } from '../src/description.js'
import { getBundledSkillFilePath } from '../src/integrations.js'
import { createStarterConfig } from '../src/presets.js'
import {
  addRoleToConfig,
  composeRoleDescription,
  editRoleInConfig,
  findCompatibleSlots,
  findSlotOwner,
  removeRoleFromConfig,
} from '../src/roles.js'
import type { RawWranglerConfig } from '../src/types.js'

const execFileAsync = promisify(execFile)
const __dirname = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(__dirname, '..')
const distCliJs = path.join(repoRoot, 'dist', 'cli.js')

let tmpRoot: string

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
  tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'aw-spec005-roles-'))
})

afterAll(async () => {
  await rm(tmpRoot, { recursive: true, force: true })
})

describe('SPEC-005 REQ-CFG-05: Pure Role Helpers (src/roles.ts)', () => {
  it('composeRoleDescription builds clean 4-part descriptions that pass lintDescriptions with zero hints', () => {
    const desc = composeRoleDescription({
      useFor: 'Backend APIs and migrations',
      avoid: 'UI styling.',
      precondition: 'Clear spec',
      output: 'Code and tests!',
    })
    expect(desc).toBe(
      'Use for: Backend APIs and migrations. Avoid: UI styling. Precondition: Clear spec. Output: Code and tests!',
    )

    const partial = composeRoleDescription({
      useFor: 'Quick security audit',
      output: 'Risk list',
    })
    expect(partial).toBe('Use for: Quick security audit. Output: Risk list.')

    expect(() => composeRoleDescription({ useFor: '   ' })).toThrow('Use for')

    const raw = createStarterConfig({
      allowedRoots: [tmpRoot],
      presetNames: ['codex'],
    })
    const updated = addRoleToConfig(raw, {
      name: 'api_dev',
      tool: 'codex',
      access: 'write',
      sessionSlot: 'execution',
      description: desc,
    })
    expect(lintDescriptions(updated)).toEqual([])
  })

  it('findCompatibleSlots and findSlotOwner identify matching slots and owners accurately', () => {
    const raw = createStarterConfig({
      allowedRoots: [tmpRoot],
      presetNames: ['antigravity', 'codex'],
    })

    expect(findCompatibleSlots(raw, 'codex', 'write')).toEqual(['execution'])
    expect(findCompatibleSlots(raw, 'codex', 'readonly')).toEqual([])
    expect(findCompatibleSlots(raw, 'antigravity', 'readonly')).toEqual(['planning'])
    expect(findCompatibleSlots(raw, 'antigravity', 'write')).toEqual(['agy_exec'])
    // Excluding the only role on agy_exec yields empty compatible slots
    expect(findCompatibleSlots(raw, 'antigravity', 'write', 'agy_exec')).toEqual([])

    expect(findSlotOwner(raw, 'execution')).toEqual({
      sessionSlot: 'execution',
      tool: 'codex',
      access: 'write',
      roleName: 'execution',
    })
    expect(findSlotOwner(raw, 'execution', 'execution')?.roleName).toBe('rework')
    expect(findSlotOwner(raw, 'nonexistent')).toBeUndefined()
  })

  it('addRoleToConfig, editRoleInConfig, and removeRoleFromConfig enforce immutability and all guardrails', () => {
    const base = createStarterConfig({
      allowedRoots: [tmpRoot],
      presetNames: ['antigravity', 'codex'],
    })
    const snapshot = JSON.stringify(base)

    // Add valid role sharing compatible slot
    const added = addRoleToConfig(base, {
      name: 'api_dev',
      tool: 'codex',
      access: 'write',
      sessionSlot: 'execution',
      description: composeRoleDescription({
        useFor: 'Backend APIs',
        avoid: 'UI styling',
        precondition: 'Clear spec',
        output: 'Code and tests',
      }),
    })
    expect(JSON.stringify(base)).toBe(snapshot) // immutable
    expect(added.roles.some((r) => r.name === 'api_dev')).toBe(true)

    // Duplicate role name rejected
    expect(() =>
      addRoleToConfig(added, {
        name: 'api_dev',
        tool: 'codex',
        access: 'write',
        sessionSlot: 'api_dev',
        description: 'Duplicate',
      }),
    ).toThrow('already exists')

    // Unknown tool rejected
    expect(() =>
      addRoleToConfig(added, {
        name: 'mystery',
        tool: 'nonexistent-cli',
        access: 'write',
        sessionSlot: 'mystery',
        description: 'Unknown tool',
      }),
    ).toThrow('Unknown tool')

    // Conflicting slot binding rejected with existing owner details
    expect(() =>
      addRoleToConfig(added, {
        name: 'bad_slot',
        tool: 'antigravity',
        access: 'readonly',
        sessionSlot: 'execution',
        description: 'Conflicting slot',
      }),
    ).toThrow(/Slot "execution" is already bound by role "execution" to \(codex, write\)/)

    // Edit role cleanly
    const edited = editRoleInConfig(added, 'api_dev', {
      tool: 'antigravity',
      access: 'write',
      sessionSlot: 'agy_exec',
      description: 'Use for: API edits. Avoid: reviews. Precondition: spec. Output: patch.',
    })
    expect(edited.roles.find((r) => r.name === 'api_dev')?.tool).toBe('antigravity')
    expect(edited.roles.find((r) => r.name === 'api_dev')?.sessionSlot).toBe('agy_exec')

    // Edit causing slot conflict (changing access on shared slot) rejected
    expect(() =>
      editRoleInConfig(edited, 'review', {
        access: 'write',
      }),
    ).toThrow(/Slot "planning" is already bound by role "planning" to \(antigravity, readonly\)/)

    // Remove role cleanly
    const removed = removeRoleFromConfig(edited, 'api_dev')
    expect(removed.roles.some((r) => r.name === 'api_dev')).toBe(false)

    // Last-role removal guard
    const singleRoleConfig: RawWranglerConfig = {
      ...base,
      roles: [base.roles[0]!],
    }
    expect(() => removeRoleFromConfig(singleRoleConfig, base.roles[0]!.name)).toThrow(
      'Cannot remove the last remaining role',
    )
  })
})

describe('SPEC-005 REQ-CFG-04: saveConfig Atomic .bak Backup', () => {
  it('writes config.json.bak atomically when backup:true and existing file is present, and preserves files on invalid draft', async () => {
    const dir = path.join(tmpRoot, 'backup-test')
    await mkdir(dir, { recursive: true })
    const cfgPath = path.join(dir, 'config.json')
    const bakPath = `${cfgPath}.bak`

    const initial = createStarterConfig({
      allowedRoots: [dir],
      presetNames: ['codex'],
    })

    // First save with backup:true when file does not exist -> no .bak created
    const first = await saveConfig(initial, cfgPath, { backup: true })
    expect(first.backupPath).toBeUndefined()
    await expect(access(bakPath)).rejects.toThrow()

    const originalBytes = await readFile(cfgPath, 'utf8')

    // Second save with backup:true -> previous bytes copied atomically to .bak
    const modified = addRoleToConfig(initial, {
      name: 'docs_writer',
      tool: 'codex',
      access: 'write',
      sessionSlot: 'docs_writer',
      description: composeRoleDescription({
        useFor: 'Documentation updates',
        avoid: 'Core runtime edits',
        precondition: 'Approved API',
        output: 'Updated markdown',
      }),
    })
    const second = await saveConfig(modified, cfgPath, { backup: true })
    expect(second.backupPath).toBe(bakPath)
    expect(await readFile(bakPath, 'utf8')).toBe(originalBytes)
    const reloaded = await loadConfig(cfgPath)
    expect(reloaded.config.rolesByName.docs_writer).toBeDefined()

    // Invalid draft must fail validation BEFORE touching config.json or .bak
    const currentBytes = await readFile(cfgPath, 'utf8')
    const invalidDraft: RawWranglerConfig = { ...modified, roles: [] }
    await expect(saveConfig(invalidDraft, cfgPath, { backup: true })).rejects.toThrow()
    expect(await readFile(cfgPath, 'utf8')).toBe(currentBytes)
    expect(await readFile(bakPath, 'utf8')).toBe(originalBytes)
  })
})

describe('SPEC-005 Scenario CFG-E & REQ-CFG-06: End-to-End `roles` CLI & SKILL.md', () => {
  it('supports roles add/list(--json)/edit/remove, enforces slot conflicts, last-role guard, and strict flag validation', async () => {
    const workDir = path.join(tmpRoot, 'cli-roles-test')
    await mkdir(workDir, { recursive: true })
    const cfgPath = path.join(workDir, 'config.json')

    const starter = createStarterConfig({
      allowedRoots: [workDir],
      presetNames: ['antigravity', 'codex'],
    })
    await saveConfig(starter, cfgPath)

    // 1. Add api_dev with 4-part structured description sharing slot execution
    const addRes = await runCli([
      'roles',
      'add',
      'api_dev',
      '--tool',
      'codex',
      '--access',
      'write',
      '--slot',
      'execution',
      '--use-for',
      'Backend APIs',
      '--avoid',
      'UI styling',
      '--precondition',
      'Clear spec',
      '--output',
      'Code and tests',
      '--config',
      cfgPath,
    ])
    expect(addRes.code).toBe(0)
    expect(addRes.stdout).toContain('Added role "api_dev"')
    expect(addRes.stdout).not.toContain('Description Lint Hints')

    // 2. roles list --json returns api_dev with composed 4-part description
    const listJsonRes = await runCli(['roles', 'list', '--json', '--config', cfgPath])
    expect(listJsonRes.code).toBe(0)
    const parsedList = JSON.parse(listJsonRes.stdout) as {
      configPath: string
      roles: Array<{ name: string; tool: string; access: string; sessionSlot: string; description: string }>
    }
    const apiDev = parsedList.roles.find((r) => r.name === 'api_dev')
    expect(apiDev).toBeDefined()
    expect(apiDev!.tool).toBe('codex')
    expect(apiDev!.access).toBe('write')
    expect(apiDev!.sessionSlot).toBe('execution')
    expect(apiDev!.description).toBe(
      'Use for: Backend APIs. Avoid: UI styling. Precondition: Clear spec. Output: Code and tests.',
    )

    // 3. roles list (human-readable)
    const listTextRes = await runCli(['roles', 'list', '--config', cfgPath])
    expect(listTextRes.code).toBe(0)
    expect(listTextRes.stdout).toContain('api_dev')

    // 4. roles edit updates description
    const editRes = await runCli([
      'roles',
      'edit',
      'api_dev',
      '--desc',
      'Use for: REST and GraphQL APIs. Avoid: CSS. Precondition: OpenAPI spec. Output: Routes and tests.',
      '--config',
      cfgPath,
    ])
    expect(editRes.code).toBe(0)
    const afterEdit = await loadConfig(cfgPath)
    expect(afterEdit.config.rolesByName.api_dev?.description).toContain('REST and GraphQL APIs')

    // 5. Slot conflict rejected without modifying config.json
    const beforeConflictBytes = await readFile(cfgPath, 'utf8')
    const conflictRes = await runCli([
      'roles',
      'add',
      'bad',
      '--tool',
      'antigravity',
      '--access',
      'readonly',
      '--slot',
      'execution',
      '--desc',
      'Conflicting readonly role on write slot',
      '--config',
      cfgPath,
    ])
    expect(conflictRes.code).toBe(1)
    expect(conflictRes.stderr).toContain('Slot "execution" is already bound')
    expect(await readFile(cfgPath, 'utf8')).toBe(beforeConflictBytes)

    // 6. Ambiguous / missing description flags & unknown flags rejected
    const bothFlags = await runCli([
      'roles',
      'add',
      'ambig',
      '--tool',
      'codex',
      '--access',
      'write',
      '--desc',
      'Direct',
      '--use-for',
      'Structured',
      '--config',
      cfgPath,
    ])
    expect(bothFlags.code).toBe(1)
    expect(bothFlags.stderr).toContain('Ambiguous description flags')

    const neitherFlag = await runCli([
      'roles',
      'add',
      'nodesc',
      '--tool',
      'codex',
      '--access',
      'write',
      '--config',
      cfgPath,
    ])
    expect(neitherFlag.code).toBe(1)
    expect(neitherFlag.stderr).toContain('Missing role description')

    const unknownFlag = await runCli(['roles', 'list', '--bogus-flag', '--config', cfgPath])
    expect(unknownFlag.code).toBe(1)
    expect(unknownFlag.stderr).toContain('Unknown option')

    const missingVal = await runCli(['roles', 'add', 'x', '--tool'])
    expect(missingVal.code).toBe(1)
    expect(missingVal.stderr).toContain('Missing value')

    // 7. Remove api_dev cleanly
    const removeRes = await runCli(['roles', 'remove', 'api_dev', '--config', cfgPath])
    expect(removeRes.code).toBe(0)
    expect((await loadConfig(cfgPath)).config.rolesByName.api_dev).toBeUndefined()

    // 8. Removing the last remaining role is refused and leaves config untouched
    const oneRolePath = path.join(workDir, 'single-role-config.json')
    const singleRaw: RawWranglerConfig = {
      ...starter,
      roles: [starter.roles[0]!],
    }
    await saveConfig(singleRaw, oneRolePath)
    const beforeLastBytes = await readFile(oneRolePath, 'utf8')
    const lastRemoveRes = await runCli([
      'roles',
      'remove',
      starter.roles[0]!.name,
      '--config',
      oneRolePath,
    ])
    expect(lastRemoveRes.code).toBe(1)
    expect(lastRemoveRes.stderr).toContain('Cannot remove the last remaining role')
    expect(await readFile(oneRolePath, 'utf8')).toBe(beforeLastBytes)
  })

  it('REQ-CFG-06: SKILL.md includes Guided Role Configuration (Conversational Setup) in English without adding MCP tools', async () => {
    const skillText = await readFile(getBundledSkillFilePath(), 'utf8')
    expect(skillText).toContain('## Guided Role Configuration (Conversational Setup)')
    expect(skillText).toContain('wrangle_list_roles')
    expect(skillText).toContain('agent-wrangler roles add')
    expect(skillText).toContain('agent-wrangler policy')
    expect(skillText).toContain('agent-wrangler configure')
    expect(skillText).toContain('wrangle_check')
    expect(skillText).toContain('agent-wrangler preview')
    expect(/[\u4e00-\u9fff]/.test(skillText)).toBe(false)
  })
})

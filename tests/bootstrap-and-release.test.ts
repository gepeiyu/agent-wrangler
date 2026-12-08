import { execFile } from 'node:child_process'
import { access, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  GITIGNORE_RUNTIME_COMMENT,
  GITIGNORE_RUNTIME_ENTRY,
  STARTER_WRANGLER_MD_TEMPLATE,
  appendAgentWranglerGitignore,
  bootstrapProject,
  hasAgentWranglerGitignoreEntry,
} from '../src/bootstrap.js'

const execFileAsync = promisify(execFile)
const __dirname = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(__dirname, '..')
const distCliJs = path.join(repoRoot, 'dist', 'cli.js')
const verifyReleaseScript = path.join(repoRoot, 'scripts', 'verify-release.mjs')

let tmpRoot: string

beforeAll(async () => {
  tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'aw-spec004-test-'))
})

afterAll(async () => {
  await rm(tmpRoot, { recursive: true, force: true })
})

describe('SPEC-004 REQ-OPS-01: Project Bootstrap (init --project)', () => {
  it('Scenario OPS-A: scaffolds .agent-wrangler/, WRANGLER.md, and .gitignore idempotently without clobbering edits', async () => {
    const repo = path.join(tmpRoot, 'ops-a-repo')
    await mkdir(repo, { recursive: true })
    await writeFile(path.join(repo, '.gitignore'), 'node_modules/\n', 'utf8')

    // First run
    const first = await bootstrapProject({ workdir: repo })
    expect(first.stateDir.action).toBe('created')
    expect(first.wranglerMd.action).toBe('created')
    expect(first.gitignore.action).toBe('updated')

    const stateDirStat = await stat(path.join(repo, '.agent-wrangler'))
    expect(stateDirStat.isDirectory()).toBe(true)

    const wranglerMd = await readFile(path.join(repo, 'WRANGLER.md'), 'utf8')
    expect(wranglerMd).toBe(STARTER_WRANGLER_MD_TEMPLATE)
    expect(wranglerMd).toContain('## Project Overview')
    expect(wranglerMd).toContain('## Build & Test Commands')
    expect(wranglerMd).toContain('## Architecture & Boundaries')
    expect(wranglerMd).toContain('## Review Checklist')

    const gitignore1 = await readFile(path.join(repo, '.gitignore'), 'utf8')
    expect(gitignore1).toContain('node_modules/')
    expect(gitignore1).toContain(GITIGNORE_RUNTIME_COMMENT)
    expect(gitignore1).toContain(GITIGNORE_RUNTIME_ENTRY)

    // User edits WRANGLER.md and re-runs without --force
    const customWranglerMd = '# Custom Project Rules\nDo not overwrite me.\n'
    await writeFile(path.join(repo, 'WRANGLER.md'), customWranglerMd, 'utf8')

    const second = await bootstrapProject({ workdir: repo })
    expect(second.stateDir.action).toBe('skipped')
    expect(second.wranglerMd.action).toBe('skipped')
    expect(second.gitignore.action).toBe('skipped')

    expect(await readFile(path.join(repo, 'WRANGLER.md'), 'utf8')).toBe(customWranglerMd)
    const gitignore2 = await readFile(path.join(repo, '.gitignore'), 'utf8')
    expect(gitignore2).toBe(gitignore1)
    expect(gitignore2.match(/\.agent-wrangler\/?/g)?.length).toBe(1)

    // Re-run with --force overwrites WRANGLER.md while still leaving .gitignore untouched
    const forced = await bootstrapProject({ workdir: repo, force: true })
    expect(forced.wranglerMd.action).toBe('overwritten')
    expect(forced.gitignore.action).toBe('skipped')
    expect(await readFile(path.join(repo, 'WRANGLER.md'), 'utf8')).toBe(
      STARTER_WRANGLER_MD_TEMPLATE,
    )
  })

  it('creates .gitignore when absent, handles CRLF & variant entries, and rejects invalid target dirs', async () => {
    const freshRepo = path.join(tmpRoot, 'fresh-no-gitignore')
    await mkdir(freshRepo, { recursive: true })
    const res = await bootstrapProject({ workdir: freshRepo })
    expect(res.gitignore.action).toBe('created')
    expect(await readFile(path.join(freshRepo, '.gitignore'), 'utf8')).toBe(
      `${GITIGNORE_RUNTIME_COMMENT}\n${GITIGNORE_RUNTIME_ENTRY}\n`,
    )

    // Existing .gitignore with .agent-wrangler (no trailing slash) and CRLF
    expect(hasAgentWranglerGitignoreEntry('dist/\r\n.agent-wrangler\r\n')).toBe(true)
    expect(hasAgentWranglerGitignoreEntry('dist/\r\n/.agent-wrangler/\r\n')).toBe(true)
    expect(hasAgentWranglerGitignoreEntry('# .agent-wrangler/\ndist/\n')).toBe(false)

    const appendedNoTrailingNewline = appendAgentWranglerGitignore('node_modules/')
    expect(appendedNoTrailingNewline.changed).toBe(true)
    expect(appendedNoTrailingNewline.content).toBe(
      `node_modules/\n\n${GITIGNORE_RUNTIME_COMMENT}\n${GITIGNORE_RUNTIME_ENTRY}\n`,
    )

    // Nonexistent target and file target should fail cleanly
    await expect(bootstrapProject({ workdir: path.join(tmpRoot, 'does-not-exist') })).rejects.toThrow(
      'does not exist',
    )
    const filePath = path.join(tmpRoot, 'not-a-dir.txt')
    await writeFile(filePath, 'hello', 'utf8')
    await expect(bootstrapProject({ workdir: filePath })).rejects.toThrow('not a directory')
  })

  it('CLI `agent-wrangler init --project` scaffolds files without touching global config.json', async () => {
    const cliRepo = path.join(tmpRoot, 'cli-init-project-repo')
    await mkdir(cliRepo, { recursive: true })
    await writeFile(path.join(cliRepo, '.gitignore'), 'dist/\n', 'utf8')

    // Point AGENT_WRANGLER_CONFIG to a nonexistent path to prove init --project never reads/writes it
    const sentinelConfigPath = path.join(tmpRoot, 'untouched-global-config.json')
    const out1 = await execFileAsync(
      process.execPath,
      [distCliJs, 'init', '--project', '--workdir', cliRepo],
      {
        env: { ...process.env, AGENT_WRANGLER_CONFIG: sentinelConfigPath },
        windowsHide: true,
        timeout: 15_000,
      },
    )
    expect(out1.stdout).toContain('[created]')
    expect(out1.stdout).toContain('[updated]')
    expect(out1.stdout).toContain('Global config')

    await expect(access(sentinelConfigPath)).rejects.toThrow()

    // Second invocation without --force skips all
    const out2 = await execFileAsync(
      process.execPath,
      [distCliJs, 'init', '--project', '--workdir', cliRepo],
      {
        env: { ...process.env, AGENT_WRANGLER_CONFIG: sentinelConfigPath },
        windowsHide: true,
        timeout: 15_000,
      },
    )
    expect(out2.stdout).toContain('[skipped]')
    expect(out2.stdout).not.toContain('[created]')
    expect(out2.stdout).not.toContain('[updated]')
  })
})

describe('SPEC-004 REQ-OPS-04: Release Tag Guard, INV-07 & Workflow Contract', () => {
  it('Scenario OPS-C: rejects mismatched git tag v0.5.0 against package.json 0.4.5', async () => {
    const mismatchDir = path.join(tmpRoot, 'tag-mismatch-pkg')
    await mkdir(mismatchDir, { recursive: true })
    await writeFile(
      path.join(mismatchDir, 'package.json'),
      JSON.stringify(
        {
          name: 'agent-wrangler',
          version: '0.4.5',
          dependencies: { '@modelcontextprotocol/sdk': '^1.12.0' },
        },
        null,
        2,
      ),
      'utf8',
    )

    let failed = false
    let stderr = ''
    try {
      await execFileAsync(
        process.execPath,
        [verifyReleaseScript, '--cwd', mismatchDir, '--check-tag', 'v0.5.0'],
        { windowsHide: true, timeout: 10_000 },
      )
    } catch (err) {
      failed = true
      stderr = (err as { stderr?: string }).stderr ?? ''
    }
    expect(failed).toBe(true)
    expect(stderr).toContain('Tag mismatch')
    expect(stderr).toContain('0.4.5')
    expect(stderr).toContain('v0.5.0')
  })

  it('rejects INV-07 violation (extra runtime dependency) and passes for repo root tag', async () => {
    const badDepsDir = path.join(tmpRoot, 'bad-deps-pkg')
    await mkdir(badDepsDir, { recursive: true })
    await writeFile(
      path.join(badDepsDir, 'package.json'),
      JSON.stringify(
        {
          name: 'agent-wrangler',
          version: '0.5.0',
          dependencies: {
            '@modelcontextprotocol/sdk': '^1.12.0',
            'left-pad': '^1.0.0',
          },
        },
        null,
        2,
      ),
      'utf8',
    )

    let failed = false
    let stderr = ''
    try {
      await execFileAsync(
        process.execPath,
        [verifyReleaseScript, '--cwd', badDepsDir, '--check-tag', 'v0.5.0'],
        { windowsHide: true, timeout: 10_000 },
      )
    } catch (err) {
      failed = true
      stderr = (err as { stderr?: string }).stderr ?? ''
    }
    expect(failed).toBe(true)
    expect(stderr).toContain('INV-07')

    const pkg = JSON.parse(await readFile(path.join(repoRoot, 'package.json'), 'utf8')) as {
      version: string
      dependencies: Record<string, string>
      files: string[]
      bin: Record<string, string>
    }
    const okOut = await execFileAsync(
      process.execPath,
      [verifyReleaseScript, '--cwd', repoRoot, '--check-tag', `v${pkg.version}`],
      { windowsHide: true, timeout: 10_000 },
    )
    expect(okOut.stdout).toContain(`v${pkg.version}`)

    // Verify package.json INV-07 & lean files allowlist directly
    expect(Object.keys(pkg.dependencies)).toEqual(['@modelcontextprotocol/sdk'])
    expect(pkg.files).toEqual([
      'dist',
      'skills',
      'assets',
      'config.schema.json',
      'README.md',
      'README.zh-CN.md',
    ])
    expect(Object.keys(pkg.bin).sort()).toEqual(['agent-wrangler', 'agent-wrangler-mcp'])
  })

  it('verifies .github/workflows/release.yml contains tag trigger, matrix, pack check, and provenance publish', async () => {
    const workflow = await readFile(
      path.join(repoRoot, '.github', 'workflows', 'release.yml'),
      'utf8',
    )
    expect(workflow).toContain("v*.*.*")
    expect(workflow).toContain('ubuntu-latest')
    expect(workflow).toContain('windows-latest')
    expect(workflow).toContain('20')
    expect(workflow).toContain('22')
    expect(workflow).toContain('npm run typecheck')
    expect(workflow).toContain('npm run build')
    expect(workflow).toContain('npm test')
    expect(workflow).toContain('npm pack --dry-run')
    expect(workflow).toContain('npm publish --provenance --access public')
    expect(workflow).toContain('id-token: write')
    expect(workflow).toContain('verify-release.mjs')
  })

  it('Review P3-4 regression: CLI rejects unknown/missing-value flags and verify-release parses UTF-16LE pack JSON', async () => {
    // Unknown flag rejected
    let unknownErr = ''
    try {
      await execFileAsync(process.execPath, [distCliJs, 'init', '--project', '--bogus-flag'], {
        windowsHide: true,
        timeout: 10_000,
      })
      expect.unreachable('should fail on unknown flag')
    } catch (err) {
      unknownErr = (err as { stderr?: string }).stderr ?? ''
    }
    expect(unknownErr).toContain('Unknown option')

    // Missing value rejected
    let missingErr = ''
    try {
      await execFileAsync(process.execPath, [distCliJs, 'worktree', 'list', '--workdir'], {
        windowsHide: true,
        timeout: 10_000,
      })
      expect.unreachable('should fail on missing value')
    } catch (err) {
      missingErr = (err as { stderr?: string }).stderr ?? ''
    }
    expect(missingErr).toContain('Missing value')

    // UTF-16LE BOM pack-dry-run.json parsed cleanly by verify-release.mjs
    const utf16PackPath = path.join(tmpRoot, 'pack-utf16le.json')
    const samplePack = JSON.stringify([
      {
        files: [
          { path: 'package.json' },
          { path: 'dist/cli.js' },
          { path: 'dist/mcp.js' },
          { path: 'dist/index.js' },
          { path: 'skills/agent-wrangler/SKILL.md' },
          { path: 'config.schema.json' },
          { path: 'README.md' },
          { path: 'README.zh-CN.md' },
        ],
      },
    ])
    const utf16Buf = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(samplePack, 'utf16le')])
    await writeFile(utf16PackPath, utf16Buf)

    const packCheck = await execFileAsync(
      process.execPath,
      [verifyReleaseScript, '--cwd', repoRoot, '--check-pack', utf16PackPath],
      { windowsHide: true, timeout: 10_000 },
    )
    expect(packCheck.stdout).toContain('Package integrity verified')
  })
})

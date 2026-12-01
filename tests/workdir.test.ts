import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { isPathWithinRoot, resolveWorkdir } from '../src/workdir.js'

let baseDir: string
let allowedDir: string
let subProjectDir: string
let siblingEvilDir: string
let outsideDir: string

beforeAll(async () => {
  baseDir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'daw-wd-test-')))
  allowedDir = path.join(baseDir, 'proj')
  subProjectDir = path.join(allowedDir, 'sub-app')
  siblingEvilDir = path.join(baseDir, 'proj-evil')
  outsideDir = path.join(baseDir, 'outside')
  await mkdir(subProjectDir, { recursive: true })
  await mkdir(siblingEvilDir, { recursive: true })
  await mkdir(outsideDir, { recursive: true })
})

afterAll(async () => {
  await rm(baseDir, { recursive: true, force: true })
})

describe('Directory allowlist & realpath security (§14-A #2)', () => {
  it('permits root itself and nested subdirectories', async () => {
    const r1 = await resolveWorkdir(allowedDir, [allowedDir])
    const r2 = await resolveWorkdir(subProjectDir, [allowedDir])
    expect(r1.toLowerCase()).toBe(allowedDir.toLowerCase())
    expect(r2.toLowerCase()).toBe(subProjectDir.toLowerCase())
  })

  it('rejects sibling directory sharing prefix (proj-evil vs proj)', async () => {
    await expect(resolveWorkdir(siblingEvilDir, [allowedDir])).rejects.toThrow(/outside/)
  })

  it('rejects directory outside allowedRoots and relative paths', async () => {
    await expect(resolveWorkdir(outsideDir, [allowedDir])).rejects.toThrow(/outside/)
    await expect(resolveWorkdir('./proj', [allowedDir])).rejects.toThrow(/absolute/)
  })

  it('rejects files and nonexistent paths', async () => {
    const file = path.join(allowedDir, 'not-a-dir.txt')
    await writeFile(file, 'x', 'utf8')
    await expect(resolveWorkdir(file, [allowedDir])).rejects.toThrow(/not a directory/)
    await expect(resolveWorkdir(path.join(allowedDir, 'missing'), [allowedDir])).rejects.toThrow(
      /does not exist/,
    )
  })

  it('blocks symlink / junction escape pointing outside allowedRoots', async () => {
    const escapeLink = path.join(allowedDir, 'escape-link')
    await symlink(outsideDir, escapeLink, process.platform === 'win32' ? 'junction' : 'dir')
    await expect(resolveWorkdir(escapeLink, [allowedDir])).rejects.toThrow(/outside/)
  })

  it('handles Windows case-insensitive root comparison safely', () => {
    expect(isPathWithinRoot('c:\\git\\MyRepo\\sub', 'C:\\GIT\\myrepo', 'win32')).toBe(true)
    expect(isPathWithinRoot('c:\\git\\MyRepo-evil', 'C:\\GIT\\myrepo', 'win32')).toBe(false)
  })
})

#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'

const REQUIRED_PACK_FILES = [
  'package.json',
  'dist/cli.js',
  'dist/mcp.js',
  'dist/index.js',
  'skills/agent-wrangler/SKILL.md',
  'config.schema.json',
  'README.md',
  'README.zh-CN.md',
]

const FORBIDDEN_PACK_PREFIXES = [
  'ROADMAP.md',
  'specs/',
  'tests/',
  'scripts/',
  '.github/',
  '.agent-wrangler/',
]

function fail(message) {
  console.error(`ERROR: ${message}`)
  process.exit(1)
}

function readJson(filePath) {
  return JSON.parse(readFileSync(filePath, 'utf8'))
}

function checkTag(rawTag, cwd) {
  if (!rawTag) {
    fail('Missing tag argument (pass --check-tag <vX.Y.Z> or set GITHUB_REF_NAME).')
  }
  const tag = rawTag.replace(/^refs\/tags\//, '').trim()
  const pkgPath = path.join(cwd, 'package.json')
  const pkg = readJson(pkgPath)
  const expectedTag = `v${pkg.version}`

  if (tag !== expectedTag) {
    fail(`Tag mismatch: git tag "${tag}" does not match package.json version "${pkg.version}" (expected "${expectedTag}").`)
  }

  // Verify package-lock.json parity when present
  const lockPath = path.join(cwd, 'package-lock.json')
  try {
    const lock = readJson(lockPath)
    if (lock.version !== pkg.version) {
      fail(`package-lock.json version "${lock.version}" does not match package.json version "${pkg.version}".`)
    }
    if (lock.packages && lock.packages[''] && lock.packages[''].version !== pkg.version) {
      fail(`package-lock.json packages[""].version "${lock.packages[''].version}" does not match package.json version "${pkg.version}".`)
    }
  } catch (err) {
    if (err && err.code !== 'ENOENT') throw err
  }

  // Enforce INV-07: production dependencies MUST stay strictly @modelcontextprotocol/sdk only
  const depKeys = Object.keys(pkg.dependencies ?? {})
  if (depKeys.length !== 1 || depKeys[0] !== '@modelcontextprotocol/sdk') {
    fail(`INV-07 violation: package.json dependencies must contain ONLY "@modelcontextprotocol/sdk" (found: ${depKeys.join(', ') || 'none'}).`)
  }

  console.log(`Tag parity & INV-07 verified: ${tag} == package.json@${pkg.version}`)
}

function readTextAutoEncoding(filePath) {
  const buf = readFileSync(filePath)
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return buf.subarray(2).toString('utf16le')
  }
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    // Swap byte pairs for UTF-16BE
    const swapped = Buffer.alloc(buf.length - 2)
    for (let i = 2; i + 1 < buf.length; i += 2) {
      swapped[i - 2] = buf[i + 1]
      swapped[i - 1] = buf[i]
    }
    return swapped.toString('utf16le')
  }
  return buf.toString('utf8').replace(/^\uFEFF/, '')
}

function checkPack(packJsonPath, cwd) {
  const raw = readTextAutoEncoding(packJsonPath)
  const parsed = JSON.parse(raw)
  const entry = Array.isArray(parsed) ? parsed[0] : parsed
  const files = (entry?.files ?? []).map((f) => String(f.path).replace(/\\/g, '/'))
  if (files.length === 0) {
    fail('npm pack --dry-run --json reported zero files.')
  }

  const fileSet = new Set(files)
  for (const required of REQUIRED_PACK_FILES) {
    if (!fileSet.has(required)) {
      fail(`Required file missing from npm pack output: ${required}`)
    }
  }

  for (const file of files) {
    for (const forbidden of FORBIDDEN_PACK_PREFIXES) {
      if (file === forbidden || file.startsWith(forbidden)) {
        fail(`Forbidden file/directory included in npm pack output: ${file}`)
      }
    }
  }

  // Verify declared bins exist in pack output and have Node shebang
  const pkg = readJson(path.join(cwd, 'package.json'))
  const bins = pkg.bin ?? {}
  for (const [binName, relTarget] of Object.entries(bins)) {
    const normalized = String(relTarget).replace(/^\.\//, '').replace(/\\/g, '/')
    if (!fileSet.has(normalized)) {
      fail(`Declared bin "${binName}" (${normalized}) is missing from npm pack output.`)
    }
    const diskPath = path.join(cwd, normalized)
    const content = readFileSync(diskPath, 'utf8')
    if (!content.startsWith('#!/usr/bin/env node')) {
      fail(`Bin file "${normalized}" is missing "#!/usr/bin/env node" shebang.`)
    }
  }

  console.log(`Package integrity verified (${files.length} files, bins: ${Object.keys(bins).join(', ')}).`)
}

function extractChangelog(rawVersion, outFile, cwd) {
  const version = rawVersion.replace(/^v/, '').trim()
  const changelog = readFileSync(path.join(cwd, 'CHANGELOG.md'), 'utf8')
  const escaped = version.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const headerRe = new RegExp(`^## \\[${escaped}\\][^\\n]*\\r?\\n`, 'm')
  const match = headerRe.exec(changelog)
  if (!match) {
    console.log(`No CHANGELOG.md section found for ${version}.`)
    process.exit(0)
  }
  const startIdx = match.index + match[0].length
  const rest = changelog.slice(startIdx)
  const nextHeaderIdx = rest.search(/^## \[/m)
  const section = (nextHeaderIdx >= 0 ? rest.slice(0, nextHeaderIdx) : rest).trim()
  if (section.length > 0 && outFile) {
    writeFileSync(outFile, `${section}\n`, 'utf8')
    console.log(`Extracted CHANGELOG.md notes for ${version} -> ${outFile}`)
  }
}

const args = process.argv.slice(2)
const cwdIdx = args.indexOf('--cwd')
const cwd = cwdIdx >= 0 && args[cwdIdx + 1] ? path.resolve(args[cwdIdx + 1]) : process.cwd()

const tagIdx = args.indexOf('--check-tag')
if (tagIdx >= 0) {
  checkTag(args[tagIdx + 1] ?? process.env.GITHUB_REF_NAME ?? '', cwd)
  process.exit(0)
}

const packIdx = args.indexOf('--check-pack')
if (packIdx >= 0) {
  if (!args[packIdx + 1]) {
    fail('Usage: node scripts/verify-release.mjs --check-pack <pack-dry-run.json>')
  }
  checkPack(path.resolve(args[packIdx + 1]), cwd)
  process.exit(0)
}

const changelogIdx = args.indexOf('--extract-changelog')
if (changelogIdx >= 0) {
  extractChangelog(args[changelogIdx + 1] ?? '', args[changelogIdx + 2] ?? '', cwd)
  process.exit(0)
}

fail('Usage: node scripts/verify-release.mjs [--cwd <dir>] (--check-tag <vX.Y.Z> | --check-pack <file.json> | --extract-changelog <version> <out.md>)')

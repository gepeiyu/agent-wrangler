import { access, mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { WRANGLER_MD_FILE_NAME } from './protocol.js'
import { STATE_DIR_NAME } from './session-store.js'

export const GITIGNORE_FILE_NAME = '.gitignore'

export const GITIGNORE_RUNTIME_COMMENT =
  '# Agent Wrangler runtime state (sessions, locks, reports, jobs, worktrees)'
export const GITIGNORE_RUNTIME_ENTRY = '.agent-wrangler/'

export const STARTER_WRANGLER_MD_TEMPLATE = `# Project Conventions (WRANGLER.md)

> Read-only project guidance automatically injected into fresh Agent Wrangler worker sessions.
> This file cannot override \`security.allowedRoots\`, tool commands, \`accessArgs\`, or role permissions.

## Project Overview

- **Purpose**: Briefly describe what this repository builds and its primary runtime/language stack.
- **Key Entrypoints**: List main source directories, packages, or CLI/server entrypoints.

## Build & Test Commands

\`\`\`bash
# Install dependencies
npm install

# Typecheck & build
npm run typecheck
npm run build

# Run tests
npm test
\`\`\`

## Architecture & Boundaries

- Keep changes focused on the requested scope and follow existing module boundaries.
- Avoid introducing unnecessary runtime dependencies or breaking public interfaces.
- Preserve cross-platform compatibility (POSIX and Windows paths, line endings, and process handling).

## Review Checklist

- [ ] All typechecks, builds, and automated tests pass cleanly.
- [ ] Edge cases, error paths, and security boundaries are verified.
- [ ] Public docs, schemas, or specs are updated when behavior changes.
`

export type BootstrapFileAction = 'created' | 'updated' | 'overwritten' | 'skipped'

export interface BootstrapProjectOptions {
  /** Target project directory (defaults to process.cwd()). */
  workdir?: string
  /** Overwrite an existing WRANGLER.md when true (default: false). */
  force?: boolean
}

export interface BootstrapProjectResult {
  targetDir: string
  stateDir: {
    path: string
    action: 'created' | 'skipped'
  }
  wranglerMd: {
    path: string
    action: 'created' | 'overwritten' | 'skipped'
  }
  gitignore: {
    path: string
    action: 'created' | 'updated' | 'skipped'
  }
}

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath)
    return true
  } catch {
    return false
  }
}

/**
 * Returns true if `.gitignore` already ignores `.agent-wrangler` or `.agent-wrangler/`.
 * Matches trimmed non-comment lines (with or without leading `/` or trailing `/`),
 * handling both LF and CRLF line endings.
 */
export function hasAgentWranglerGitignoreEntry(content: string): boolean {
  const lines = content.split(/\r?\n/)
  for (const rawLine of lines) {
    const trimmed = rawLine.trim()
    if (!trimmed || trimmed.startsWith('#')) {
      continue
    }
    const normalized = trimmed.replace(/^\/+/, '').replace(/\/+$/, '')
    if (normalized === STATE_DIR_NAME || normalized === `${STATE_DIR_NAME}/*`) {
      return true
    }
  }
  return false
}

/**
 * Compute updated `.gitignore` content idempotently (REQ-OPS-01).
 * Returns `{ changed: false, content }` when `.agent-wrangler` is already ignored.
 */
export function appendAgentWranglerGitignore(existingContent: string): {
  changed: boolean
  content: string
} {
  if (hasAgentWranglerGitignoreEntry(existingContent)) {
    return { changed: false, content: existingContent }
  }

  const block = `${GITIGNORE_RUNTIME_COMMENT}\n${GITIGNORE_RUNTIME_ENTRY}\n`
  if (existingContent.trim().length === 0) {
    return { changed: true, content: block }
  }

  const separator = existingContent.endsWith('\n') ? '\n' : '\n\n'
  return {
    changed: true,
    content: `${existingContent}${separator}${block}`,
  }
}

/**
 * Scaffold project-local Agent Wrangler orchestration files in `<targetDir>` (REQ-OPS-01):
 * 1. Ensure `<targetDir>/.agent-wrangler/` exists.
 * 2. Create `<targetDir>/WRANGLER.md` from starter template (or overwrite only with `force: true`).
 * 3. Idempotently add `.agent-wrangler/` to `<targetDir>/.gitignore`.
 *
 * Strictly local to `<targetDir>`: never reads or modifies `~/.agent-wrangler/config.json`.
 */
export async function bootstrapProject(
  options: BootstrapProjectOptions = {},
): Promise<BootstrapProjectResult> {
  const targetDir = path.resolve(options.workdir ?? process.cwd())

  let dirStat
  try {
    dirStat = await stat(targetDir)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code
    if (code === 'ENOENT') {
      throw new Error(`Target directory does not exist: ${targetDir}`)
    }
    throw err
  }
  if (!dirStat.isDirectory()) {
    throw new Error(`Target path is not a directory: ${targetDir}`)
  }

  // 1. Ensure .agent-wrangler/ exists
  const stateDirPath = path.join(targetDir, STATE_DIR_NAME)
  const stateDirExisted = await pathExists(stateDirPath)
  await mkdir(stateDirPath, { recursive: true })

  // 2. Create or optionally overwrite WRANGLER.md
  const wranglerMdPath = path.join(targetDir, WRANGLER_MD_FILE_NAME)
  const wranglerMdExisted = await pathExists(wranglerMdPath)
  let wranglerMdAction: 'created' | 'overwritten' | 'skipped'
  if (!wranglerMdExisted) {
    await writeFile(wranglerMdPath, STARTER_WRANGLER_MD_TEMPLATE, 'utf8')
    wranglerMdAction = 'created'
  } else if (options.force) {
    await writeFile(wranglerMdPath, STARTER_WRANGLER_MD_TEMPLATE, 'utf8')
    wranglerMdAction = 'overwritten'
  } else {
    wranglerMdAction = 'skipped'
  }

  // 3. Idempotently create or update .gitignore
  const gitignorePath = path.join(targetDir, GITIGNORE_FILE_NAME)
  let gitignoreAction: 'created' | 'updated' | 'skipped'
  let existingGitignore: string | null = null
  try {
    existingGitignore = await readFile(gitignorePath, 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      throw err
    }
  }

  if (existingGitignore === null) {
    const { content } = appendAgentWranglerGitignore('')
    await writeFile(gitignorePath, content, 'utf8')
    gitignoreAction = 'created'
  } else {
    const { changed, content } = appendAgentWranglerGitignore(existingGitignore)
    if (changed) {
      await writeFile(gitignorePath, content, 'utf8')
      gitignoreAction = 'updated'
    } else {
      gitignoreAction = 'skipped'
    }
  }

  return {
    targetDir,
    stateDir: {
      path: stateDirPath,
      action: stateDirExisted ? 'skipped' : 'created',
    },
    wranglerMd: {
      path: wranglerMdPath,
      action: wranglerMdAction,
    },
    gitignore: {
      path: gitignorePath,
      action: gitignoreAction,
    },
  }
}

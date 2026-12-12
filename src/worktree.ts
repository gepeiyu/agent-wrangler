import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { access, mkdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import { DEFAULT_METADATA_LOCK_STALE_MS, withFileLock } from './file-lock.js'
import {
  STATE_DIR_NAME,
  WorktreeBusyError,
  atomicRenameWithRetry,
  clearWorktreeSlots,
  isWorktreeLockActive,
  withWorktreeLock,
} from './session-store.js'
import type {
  IsolationMode,
  VerificationSummary,
  WorktreeCleanupResult,
  WorktreeDiffResult,
  WorktreeListItem,
  WorktreeMetadataRecord,
  WorktreeMetadataStore,
} from './types.js'
import {
  isPathWithinRoot,
  normalizePathForCompare,
  resolveWorkdir,
  tryResolveGitRepoRoot,
} from './workdir.js'

const execFileAsync = promisify(execFile)

export const WORKTREES_DIR_NAME = 'worktrees'
export const WORKTREES_META_FILE_NAME = 'worktrees.json'
export const WORKTREE_BRANCH_PREFIX = 'wrangler/'
export const MAX_DIFF_STAT_CHARS = 4000
export const DEFAULT_MAX_DIFF_CHARS = 20_000
export const MIN_MAX_DIFF_CHARS = 200

const WORKTREE_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i
const GIT_DEFAULT_TIMEOUT_MS = 15_000
const GIT_MAX_BUFFER_BYTES = 20 * 1024 * 1024

export interface GitCommandResult {
  code: number
  stdout: string
  stderr: string
}

export interface GitStatusEntry {
  status: string
  filePath: string
  line: string
  untracked: boolean
}

export interface ParsedGitStatus {
  entries: GitStatusEntry[]
  changedFilesCount: number
  untrackedFilesCount: number
  statusLines: string[]
}

export interface GitRepoInspection {
  canonicalWorkdir: string
  repoRoot: string
  relativeSubdir: string
  mainWorktreeDirty: boolean
  stateDirIgnored: boolean
}

export interface PreparedWorktree {
  created: boolean
  name: string
  branch: string
  worktreePath: string
  execCwd: string
  baseRef: string
  baseSha: string
}

export function isIgnoredStatePath(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, '/').replace(/^"+|"+$/g, '')
  return (
    normalized === STATE_DIR_NAME ||
    normalized.startsWith(`${STATE_DIR_NAME}/`)
  )
}

function extractPorcelainPath(rawPath: string): string {
  // Handle rename/copy syntax: "old -> new"
  const arrowIdx = rawPath.indexOf(' -> ')
  const candidate = arrowIdx >= 0 ? rawPath.slice(arrowIdx + 4) : rawPath
  return candidate.trim().replace(/^"+|"+$/g, '')
}

/**
 * Parse `git status --porcelain=v1` output across Windows (CRLF) and POSIX (LF),
 * excluding `.agent-wrangler/` runtime state entries.
 */
export function parseGitStatusPorcelain(stdout: string): ParsedGitStatus {
  const entries: GitStatusEntry[] = []
  let untrackedFilesCount = 0

  for (const rawLine of stdout.split(/\r?\n/)) {
    if (rawLine.length < 4) continue
    const status = rawLine.slice(0, 2)
    const rest = rawLine.slice(3)
    const filePath = extractPorcelainPath(rest)
    if (!filePath || isIgnoredStatePath(filePath)) continue
    // Also exclude renames whose source was inside .agent-wrangler/
    const arrowIdx = rest.indexOf(' -> ')
    if (arrowIdx >= 0) {
      const oldPath = rest.slice(0, arrowIdx).trim().replace(/^"+|"+$/g, '')
      if (isIgnoredStatePath(oldPath) && isIgnoredStatePath(filePath)) continue
    }
    const untracked = status === '??'
    if (untracked) untrackedFilesCount++
    entries.push({
      status,
      filePath,
      line: `${status} ${rest.trimEnd()}`,
      untracked,
    })
  }

  return {
    entries,
    changedFilesCount: entries.length,
    untrackedFilesCount,
    statusLines: entries.map((e) => e.line),
  }
}

/**
 * Execute `git` strictly with `shell: false` and `windowsHide: true` (INV-01).
 */
export async function runGit(
  args: readonly string[],
  cwd: string,
  options?: { timeoutMs?: number; signal?: AbortSignal },
): Promise<GitCommandResult> {
  try {
    const { stdout, stderr } = await execFileAsync('git', [...args], {
      cwd,
      shell: false,
      windowsHide: true,
      timeout: options?.timeoutMs ?? GIT_DEFAULT_TIMEOUT_MS,
      maxBuffer: GIT_MAX_BUFFER_BYTES,
      signal: options?.signal,
    })
    return { code: 0, stdout, stderr }
  } catch (err) {
    const execErr = err as NodeJS.ErrnoException & {
      code?: number | string
      stdout?: string
      stderr?: string
    }
    if (execErr.name === 'AbortError' || options?.signal?.aborted) {
      throw new Error(`git ${args[0] ?? ''} aborted by caller`, { cause: err })
    }
    if (execErr.code === 'ENOENT') {
      throw new Error('git executable not found on PATH; git is required for worktree isolation', {
        cause: err,
      })
    }
    if (typeof execErr.code === 'number') {
      return {
        code: execErr.code,
        stdout: typeof execErr.stdout === 'string' ? execErr.stdout : '',
        stderr: typeof execErr.stderr === 'string' ? execErr.stderr : '',
      }
    }
    throw new Error(
      `git ${args.join(' ')} failed: ${execErr.message || String(err)}`,
      { cause: err },
    )
  }
}

/**
 * Strictly validate a managed worktree name against REQ-WT-02 before any git or fs call.
 */
export function validateWorktreeName(rawName: string): string {
  if (typeof rawName !== 'string' || rawName.length === 0) {
    throw new Error('Invalid worktreeName: must be a non-empty string.')
  }
  if (
    rawName.includes('..') ||
    rawName.includes('/') ||
    rawName.includes('\\') ||
    rawName.startsWith('.') ||
    rawName.startsWith('-') ||
    rawName.toLowerCase().endsWith('.lock') ||
    !WORKTREE_NAME_RE.test(rawName)
  ) {
    throw new Error(
      `Invalid worktreeName "${rawName}": must match /^[a-z0-9][a-z0-9._-]{0,63}$/i and must not contain "..", path separators, leading "." or "-", or end with ".lock".`,
    )
  }
  return rawName
}

/**
 * Deterministically map a `sessionSlot` to a valid `slot-<sanitized>` worktree name.
 */
export function sanitizeSessionSlotForWorktree(sessionSlot: string): string {
  let cleaned = sessionSlot
    .trim()
    .replace(/[^a-z0-9._-]+/gi, '-')
    .replace(/\.{2,}/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[._-]+/, '')
    .replace(/[-.]+$/, '')

  while (cleaned.toLowerCase().endsWith('.lock')) {
    cleaned = cleaned.slice(0, -5).replace(/[-.]+$/, '')
  }

  if (!cleaned) {
    cleaned = 'default'
  }

  // Reserve 5 chars for "slot-" prefix within 64-char limit
  const maxBodyLen = 64 - 'slot-'.length
  if (cleaned.length > maxBodyLen) {
    cleaned = cleaned.slice(0, maxBodyLen).replace(/[-.]+$/, '') || 'default'
  }
  while (cleaned.toLowerCase().endsWith('.lock')) {
    cleaned = cleaned.slice(0, -5).replace(/[-.]+$/, '') || 'default'
  }

  return validateWorktreeName(`slot-${cleaned}`)
}

async function getGitStatus(cwd: string, signal?: AbortSignal): Promise<ParsedGitStatus> {
  // Exclude .agent-wrangler via git pathspec first to avoid traversing nested worktrees.
  // Pass `-c core.quotepath=false` so non-ASCII/Unicode filenames are preserved verbatim (REQ-HRD-02).
  const excluded = await runGit(
    [
      '-c',
      'core.quotepath=false',
      'status',
      '--porcelain=v1',
      '-uall',
      '--',
      ':(top,exclude).agent-wrangler',
    ],
    cwd,
    { signal },
  )
  if (excluded.code === 0) {
    return parseGitStatusPorcelain(excluded.stdout)
  }
  const fallback = await runGit(
    ['-c', 'core.quotepath=false', 'status', '--porcelain=v1', '-uall'],
    cwd,
    { signal },
  )
  if (fallback.code !== 0) {
    return { entries: [], changedFilesCount: 0, untrackedFilesCount: 0, statusLines: [] }
  }
  return parseGitStatusPorcelain(fallback.stdout)
}

async function canonicalizeAllowedRoots(allowedRoots: readonly string[]): Promise<string[]> {
  const canonical: string[] = []
  for (const root of allowedRoots) {
    try {
      canonical.push(await realpath(root))
    } catch {
      // Skip unavailable roots
    }
  }
  return canonical
}

function computeRelativeSubdir(repoRoot: string, canonicalWorkdir: string): string {
  if (normalizePathForCompare(repoRoot) === normalizePathForCompare(canonicalWorkdir)) {
    return ''
  }
  const rel = path.relative(repoRoot, canonicalWorkdir)
  if (!rel || rel === '.' || rel.startsWith('..') || path.isAbsolute(rel)) {
    return ''
  }
  return rel.split(path.sep).join('/')
}

async function checkStateDirIgnored(repoRoot: string, signal?: AbortSignal): Promise<boolean> {
  // Check ".agent-wrangler" first; if unmatched (e.g. a trailing-slash ".agent-wrangler/"
  // rule before the directory exists on disk), also check a child path inside it.
  // Note: `git check-ignore -q` only accepts a single pathname.
  const direct = await runGit(['check-ignore', '-q', STATE_DIR_NAME], repoRoot, { signal })
  if (direct.code === 0) return true
  const nested = await runGit(
    ['check-ignore', '-q', `${STATE_DIR_NAME}/sessions.json`],
    repoRoot,
    { signal },
  )
  return nested.code === 0
}

/**
 * Inspect Git repository for worktree operations (REQ-WT-01).
 * Validates both `workdir` and resolved `<repoRoot>` against `allowedRoots` (INV-02).
 */
export async function inspectGitRepo(
  workdir: string,
  allowedRoots: readonly string[],
  signal?: AbortSignal,
): Promise<GitRepoInspection> {
  const canonicalWorkdir = await resolveWorkdir(workdir, allowedRoots)
  const topRes = await runGit(['rev-parse', '--show-toplevel'], canonicalWorkdir, { signal })
  if (topRes.code !== 0 || !topRes.stdout.trim()) {
    throw new Error(
      `isolation: "worktree" requires a Git repository, but "${canonicalWorkdir}" is not inside a Git repository.`,
    )
  }

  const rawRoot = topRes.stdout.trim()
  const repoRoot = await realpath(rawRoot).catch(() => path.resolve(rawRoot))

  const canonicalRoots = await canonicalizeAllowedRoots(allowedRoots)
  const repoAllowed = canonicalRoots.some((root) => isPathWithinRoot(repoRoot, root))
  if (!repoAllowed) {
    throw new Error(
      `Git repository root "${repoRoot}" is outside security.allowedRoots; refusing to manage worktrees in an unapproved parent repository.`,
    )
  }

  const [status, stateDirIgnored] = await Promise.all([
    getGitStatus(repoRoot, signal),
    checkStateDirIgnored(repoRoot, signal),
  ])

  return {
    canonicalWorkdir,
    repoRoot,
    relativeSubdir: computeRelativeSubdir(repoRoot, canonicalWorkdir),
    mainWorktreeDirty: status.changedFilesCount > 0,
    stateDirIgnored,
  }
}

/**
 * Non-throwing Git inspection for `isolation: "none"` verification metadata & gitignore notice.
 * Returns `null` when `canonicalWorkdir` is not in a Git repo or `<repoRoot>` is outside `allowedRoots`.
 */
export async function tryInspectGitRepo(
  canonicalWorkdir: string,
  allowedRoots: readonly string[],
  signal?: AbortSignal,
): Promise<GitRepoInspection | null> {
  const repoRoot = await tryResolveGitRepoRoot(canonicalWorkdir)
  if (!repoRoot) return null

  const canonicalRoots = await canonicalizeAllowedRoots(allowedRoots)
  if (!canonicalRoots.some((root) => isPathWithinRoot(repoRoot, root))) {
    return null
  }

  const [status, stateDirIgnored] = await Promise.all([
    getGitStatus(repoRoot, signal),
    checkStateDirIgnored(repoRoot, signal),
  ])

  return {
    canonicalWorkdir,
    repoRoot,
    relativeSubdir: computeRelativeSubdir(repoRoot, canonicalWorkdir),
    mainWorktreeDirty: status.changedFilesCount > 0,
    stateDirIgnored,
  }
}

// ── worktrees.json metadata persistence ──

const metadataWriteChains = new Map<string, Promise<unknown>>()

function withMetadataLock<T>(repoRoot: string, fn: () => Promise<T>): Promise<T> {
  const key = normalizePathForCompare(repoRoot)
  const stateDir = path.join(repoRoot, STATE_DIR_NAME)
  const prev = metadataWriteChains.get(key) ?? Promise.resolve()
  const next = prev
    .catch(() => undefined)
    .then(() =>
      withFileLock(stateDir, 'worktrees-meta', { staleMs: DEFAULT_METADATA_LOCK_STALE_MS }, fn),
    )
  metadataWriteChains.set(key, next)
  return next.finally(() => {
    if (metadataWriteChains.get(key) === next) {
      metadataWriteChains.delete(key)
    }
  })
}

function getWorktreesDir(repoRoot: string): string {
  return path.join(repoRoot, STATE_DIR_NAME, WORKTREES_DIR_NAME)
}

function getWorktreesMetaPath(repoRoot: string): string {
  return path.join(repoRoot, STATE_DIR_NAME, WORKTREES_META_FILE_NAME)
}

export async function readWorktreeMetadataStore(repoRoot: string): Promise<WorktreeMetadataStore> {
  const metaPath = getWorktreesMetaPath(repoRoot)
  try {
    const rawText = await readFile(metaPath, 'utf8')
    const parsed = JSON.parse(rawText) as Partial<WorktreeMetadataStore>
    if (
      parsed &&
      parsed.version === 1 &&
      typeof parsed.worktrees === 'object' &&
      parsed.worktrees !== null &&
      !Array.isArray(parsed.worktrees)
    ) {
      return {
        version: 1,
        worktrees: { ...parsed.worktrees },
      }
    }
  } catch {
    // Missing or malformed metadata falls back to empty store
  }
  return { version: 1, worktrees: {} }
}

async function writeWorktreeMetadataStore(
  repoRoot: string,
  store: WorktreeMetadataStore,
): Promise<void> {
  const stateDir = path.join(repoRoot, STATE_DIR_NAME)
  const metaPath = getWorktreesMetaPath(repoRoot)
  await mkdir(stateDir, { recursive: true })
  const tmpPath = path.join(stateDir, `.worktrees.${randomBytes(6).toString('hex')}.tmp`)
  try {
    await writeFile(tmpPath, JSON.stringify(store, null, 2) + '\n', 'utf8')
    await atomicRenameWithRetry(tmpPath, metaPath)
  } catch (err) {
    await rm(tmpPath, { force: true }).catch(() => undefined)
    throw err
  }
}

export async function upsertWorktreeMetadata(
  repoRoot: string,
  record: WorktreeMetadataRecord,
): Promise<void> {
  await withMetadataLock(repoRoot, async () => {
    const store = await readWorktreeMetadataStore(repoRoot)
    store.worktrees[record.name] = record
    await writeWorktreeMetadataStore(repoRoot, store)
  })
}

export async function deleteWorktreeMetadata(repoRoot: string, name: string): Promise<void> {
  await withMetadataLock(repoRoot, async () => {
    const store = await readWorktreeMetadataStore(repoRoot)
    if (name in store.worktrees) {
      delete store.worktrees[name]
      await writeWorktreeMetadataStore(repoRoot, store)
    }
  })
}

// ── Git worktree list & commit helpers ──

interface RawGitWorktreeEntry {
  path: string
  headSha: string
  branch?: string
  detached: boolean
  prunable: boolean
}

async function parseGitWorktreeList(
  repoRoot: string,
  signal?: AbortSignal,
): Promise<RawGitWorktreeEntry[]> {
  const res = await runGit(['worktree', 'list', '--porcelain'], repoRoot, { signal })
  if (res.code !== 0) return []

  const entries: RawGitWorktreeEntry[] = []
  let current: Partial<RawGitWorktreeEntry> | null = null

  const flush = async () => {
    const entry = current
    current = null
    if (entry?.path) {
      const normalized = await realpath(entry.path).catch(() => path.resolve(entry.path!))
      entries.push({
        path: normalized,
        headSha: entry.headSha ?? '',
        branch: entry.branch,
        detached: entry.detached ?? false,
        prunable: entry.prunable ?? false,
      })
    }
  }

  for (const line of res.stdout.split(/\r?\n/)) {
    if (line.trim() === '') {
      await flush()
      continue
    }
    if (line.startsWith('worktree ')) {
      await flush()
      current = { path: line.slice('worktree '.length).trim(), detached: false, prunable: false }
    } else if (current) {
      if (line.startsWith('HEAD ')) {
        current.headSha = line.slice('HEAD '.length).trim()
      } else if (line.startsWith('branch ')) {
        const ref = line.slice('branch '.length).trim()
        current.branch = ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref
      } else if (line === 'detached') {
        current.detached = true
      } else if (line.startsWith('prunable')) {
        current.prunable = true
      }
    }
  }
  await flush()

  return entries
}

async function resolveCommitSha(
  repoRoot: string,
  ref: string,
  signal?: AbortSignal,
): Promise<string | null> {
  const res = await runGit(['rev-parse', '--verify', `${ref}^{commit}`], repoRoot, { signal })
  if (res.code !== 0) return null
  return res.stdout.trim() || null
}

async function branchExists(
  repoRoot: string,
  branchName: string,
  signal?: AbortSignal,
): Promise<boolean> {
  const res = await runGit(['show-ref', '--verify', '--quiet', `refs/heads/${branchName}`], repoRoot, {
    signal,
  })
  return res.code === 0
}

async function countCommitsAhead(
  worktreePath: string,
  baseSha: string | undefined,
  signal?: AbortSignal,
): Promise<number> {
  if (!baseSha) return 0
  const res = await runGit(['rev-list', '--count', `${baseSha}..HEAD`], worktreePath, { signal })
  if (res.code !== 0) return 0
  const n = Number.parseInt(res.stdout.trim(), 10)
  return Number.isFinite(n) && n > 0 ? n : 0
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await access(p)
    return true
  } catch {
    return false
  }
}

async function resolveSubdirInWorktree(
  worktreePath: string,
  relativeSubdir: string,
  baseRef: string,
): Promise<string> {
  if (!relativeSubdir) return worktreePath
  const subPath = path.join(worktreePath, ...relativeSubdir.split('/'))
  try {
    const info = await stat(subPath)
    if (!info.isDirectory()) {
      throw new Error(
        `Subdirectory "${relativeSubdir}" exists in worktree "${worktreePath}" (ref "${baseRef}") but is not a directory.`,
      )
    }
    return await realpath(subPath)
  } catch (err) {
    if (err instanceof Error && err.message.includes('not a directory')) {
      throw err
    }
    throw new Error(
      `Subdirectory "${relativeSubdir}" does not exist in worktree checkout "${worktreePath}" (baseRef "${baseRef}"). Commit the directory or run from repository root.`,
      { cause: err },
    )
  }
}

/**
 * Ensure a managed worktree exists for an isolated execution (REQ-WT-02 & REQ-WT-03).
 */
export async function prepareWorktree(options: {
  repoInfo: GitRepoInspection
  worktreeName: string
  baseRef?: string
  sessionKey: string
  resetSession?: boolean
  allowedRoots: readonly string[]
  signal?: AbortSignal
}): Promise<PreparedWorktree> {
  const { repoInfo, sessionKey, resetSession, allowedRoots, signal } = options
  const name = validateWorktreeName(options.worktreeName)
  const branch = `${WORKTREE_BRANCH_PREFIX}${name}`
  const worktreesDir = getWorktreesDir(repoInfo.repoRoot)
  const expectedPath = path.join(worktreesDir, name)
  const requestedBaseRef = options.baseRef
  const effectiveBaseRef = requestedBaseRef ?? 'HEAD'

  const dirExists = await pathExists(expectedPath)
  if (dirExists) {
    const canonicalPath = await realpath(expectedPath)
    const metaStore = await readWorktreeMetadataStore(repoInfo.repoRoot)
    const existingMeta = metaStore.worktrees[name]

    // Verify existing directory is a valid git worktree before reusing/resetting
    const topCheck = await runGit(['rev-parse', '--show-toplevel'], canonicalPath, { signal })
    if (topCheck.code !== 0) {
      throw new Error(
        `Directory "${canonicalPath}" exists but is not a valid git worktree. Remove it manually or run wrangle_worktree cleanup with force=true.`,
      )
    }

    const status = await getGitStatus(canonicalPath, signal)
    const headSha = (await resolveCommitSha(canonicalPath, 'HEAD', signal)) ?? ''
    const baseSha = existingMeta?.baseSha ?? headSha
    const commitsAhead = await countCommitsAhead(canonicalPath, baseSha, signal)

    if (resetSession) {
      if (status.changedFilesCount > 0 || status.untrackedFilesCount > 0 || commitsAhead > 0) {
        throw new Error(
          `Cannot reset worktree "${name}" with resetSession=true: worktree has ${status.changedFilesCount} uncommitted change(s) and ${commitsAhead} commit(s) ahead of ${existingMeta?.baseRef ?? 'base'}. Inspect with wrangle_worktree (action="diff") or remove with wrangle_worktree (action="cleanup", force=true) first.`,
        )
      }
      // Clean worktree -> remove and recreate freshly from baseRef (caller already holds worktree lock)
      await cleanupWorktree(repoInfo.repoRoot, allowedRoots, name, {
        force: false,
        deleteBranch: true,
        skipWorktreeLock: true,
        signal,
      })
    } else {
      const record: WorktreeMetadataRecord = existingMeta ?? {
        name,
        branch,
        baseRef: effectiveBaseRef,
        baseSha,
        sessionKey,
        createdAt: new Date().toISOString(),
      }
      if (!existingMeta) {
        await upsertWorktreeMetadata(repoInfo.repoRoot, record)
      }
      const execCwd = await resolveSubdirInWorktree(
        canonicalPath,
        repoInfo.relativeSubdir,
        record.baseRef,
      )
      return {
        created: false,
        name,
        branch: record.branch,
        worktreePath: canonicalPath,
        execCwd,
        baseRef: record.baseRef,
        baseSha: record.baseSha,
      }
    }
  }

  // Prune stale git worktree administrative metadata before creation (handles manually deleted dirs)
  await runGit(['worktree', 'prune'], repoInfo.repoRoot, { signal })

  // Validate baseRef / unborn HEAD
  const resolvedBaseSha = await resolveCommitSha(repoInfo.repoRoot, effectiveBaseRef, signal)
  if (!resolvedBaseSha) {
    if (effectiveBaseRef === 'HEAD') {
      throw new Error(
        `Cannot create git worktree from ref 'HEAD': repository has no commits yet.`,
      )
    }
    throw new Error(
      `Invalid baseRef '${effectiveBaseRef}': commit or reference does not exist.`,
    )
  }

  await mkdir(worktreesDir, { recursive: true })

  let finalBaseSha = resolvedBaseSha
  const hasExistingBranch = await branchExists(repoInfo.repoRoot, branch, signal)
  if (hasExistingBranch) {
    const activeWorktrees = await parseGitWorktreeList(repoInfo.repoRoot, signal)
    const attachedElsewhere = activeWorktrees.find(
      (wt) => wt.branch === branch && !wt.prunable,
    )
    if (attachedElsewhere) {
      throw new Error(
        `Branch "${branch}" is already checked out in another worktree at "${attachedElsewhere.path}".`,
      )
    }

    const branchSha = await resolveCommitSha(repoInfo.repoRoot, branch, signal)
    if (!branchSha) {
      throw new Error(`Existing branch "${branch}" does not point to a valid commit.`)
    }
    if (requestedBaseRef !== undefined && branchSha !== resolvedBaseSha) {
      throw new Error(
        `Branch "${branch}" already exists at ${branchSha.slice(0, 7)}, which conflicts with requested baseRef "${requestedBaseRef}" (${resolvedBaseSha.slice(0, 7)}). Clean up the branch or omit baseRef.`,
      )
    }

    // Pre-check monorepo subdir existence before attaching worktree so we never leave an orphan checkout.
    if (repoInfo.relativeSubdir) {
      const treeCheck = await runGit(
        ['cat-file', '-t', `${branchSha}:${repoInfo.relativeSubdir}`],
        repoInfo.repoRoot,
        { signal },
      )
      if (treeCheck.code !== 0 || treeCheck.stdout.trim() !== 'tree') {
        throw new Error(
          `Subdirectory "${repoInfo.relativeSubdir}" does not exist in branch "${branch}" (baseRef "${effectiveBaseRef}"). Commit the directory or run from repository root.`,
        )
      }
    }

    const attachRes = await runGit(['worktree', 'add', expectedPath, branch], repoInfo.repoRoot, {
      signal,
    })
    if (attachRes.code !== 0) {
      throw new Error(
        `Failed to attach existing branch "${branch}" to worktree "${expectedPath}": ${attachRes.stderr.trim() || attachRes.stdout.trim()}`,
      )
    }
    finalBaseSha = branchSha
  } else {
    // Pre-check monorepo subdir existence in baseSha before creating directory or branch.
    if (repoInfo.relativeSubdir) {
      const treeCheck = await runGit(
        ['cat-file', '-t', `${resolvedBaseSha}:${repoInfo.relativeSubdir}`],
        repoInfo.repoRoot,
        { signal },
      )
      if (treeCheck.code !== 0 || treeCheck.stdout.trim() !== 'tree') {
        throw new Error(
          `Subdirectory "${repoInfo.relativeSubdir}" does not exist in baseRef "${effectiveBaseRef}" (${resolvedBaseSha.slice(0, 7)}). Commit the directory or run from repository root.`,
        )
      }
    }

    const addRes = await runGit(
      ['worktree', 'add', '-b', branch, expectedPath, resolvedBaseSha],
      repoInfo.repoRoot,
      { signal },
    )
    if (addRes.code !== 0) {
      throw new Error(
        `Failed to create git worktree "${name}" at "${expectedPath}": ${addRes.stderr.trim() || addRes.stdout.trim()}`,
      )
    }
  }

  const canonicalWorktreePath = await realpath(expectedPath)
  let execCwd: string
  try {
    execCwd = await resolveSubdirInWorktree(
      canonicalWorktreePath,
      repoInfo.relativeSubdir,
      effectiveBaseRef,
    )
  } catch (err) {
    // Roll back freshly created worktree (and new branch if created here) on subdir resolution failure.
    await runGit(['worktree', 'remove', '--force', canonicalWorktreePath], repoInfo.repoRoot).catch(
      () => undefined,
    )
    await rm(canonicalWorktreePath, { recursive: true, force: true }).catch(() => undefined)
    await runGit(['worktree', 'prune'], repoInfo.repoRoot).catch(() => undefined)
    if (!hasExistingBranch) {
      await runGit(['branch', '-D', branch], repoInfo.repoRoot).catch(() => undefined)
    }
    throw err
  }

  await upsertWorktreeMetadata(repoInfo.repoRoot, {
    name,
    branch,
    baseRef: effectiveBaseRef,
    baseSha: finalBaseSha,
    sessionKey,
    createdAt: new Date().toISOString(),
  })

  return {
    created: true,
    name,
    branch,
    worktreePath: canonicalWorktreePath,
    execCwd,
    baseRef: effectiveBaseRef,
    baseSha: finalBaseSha,
  }
}

function boundText(text: string, maxChars: number): { text: string; truncated: boolean } {
  if (text.length <= maxChars) {
    return { text, truncated: false }
  }
  const suffix = '\n...(truncated)'
  const budget = Math.max(0, maxChars - suffix.length)
  return {
    text: text.slice(0, budget) + suffix,
    truncated: true,
  }
}

async function computeDiffStat(
  targetRoot: string,
  untrackedFilesCount: number,
  options?: { baseSha?: string; commitsAhead?: number; signal?: AbortSignal },
): Promise<string> {
  const commitsAhead = options?.commitsAhead ?? 0
  let diffRes: GitCommandResult
  if (commitsAhead > 0 && options?.baseSha) {
    diffRes = await runGit(
      ['-c', 'core.quotepath=false', 'diff', '--stat', options.baseSha],
      targetRoot,
      {
        signal: options.signal,
      },
    )
  } else {
    const hasHead = (await resolveCommitSha(targetRoot, 'HEAD', options?.signal)) !== null
    diffRes = hasHead
      ? await runGit(['-c', 'core.quotepath=false', 'diff', '--stat', 'HEAD'], targetRoot, {
          signal: options?.signal,
        })
      : await runGit(['-c', 'core.quotepath=false', 'diff', '--stat', '--cached'], targetRoot, {
          signal: options?.signal,
        })
  }

  const parts: string[] = []
  const rawStat = diffRes.code === 0 ? diffRes.stdout.trimEnd() : ''
  if (rawStat) {
    parts.push(rawStat)
  }
  if (untrackedFilesCount > 0) {
    parts.push(
      `(+${untrackedFilesCount} untracked ${untrackedFilesCount === 1 ? 'file' : 'files'})`,
    )
  }

  const combined = parts.join('\n')
  return boundText(combined, MAX_DIFF_STAT_CHARS).text
}

/**
 * Compute standardized VerificationSummary after a worker run (REQ-WT-05).
 */
export async function computeVerificationSummary(options: {
  isolation: IsolationMode
  targetRoot: string
  worktreeName?: string
  worktreePath?: string
  branch?: string
  baseRef?: string
  baseSha?: string
  mainWorktreeDirty?: boolean
  signal?: AbortSignal
}): Promise<VerificationSummary> {
  const status = await getGitStatus(options.targetRoot, options.signal)
  const commitsAhead =
    options.isolation === 'worktree'
      ? await countCommitsAhead(options.targetRoot, options.baseSha, options.signal)
      : undefined
  const diffStat = await computeDiffStat(options.targetRoot, status.untrackedFilesCount, {
    baseSha: options.baseSha,
    commitsAhead,
    signal: options.signal,
  })

  return {
    isGitRepo: true,
    isolation: options.isolation,
    ...(options.worktreeName ? { worktreeName: options.worktreeName } : {}),
    ...(options.worktreePath ? { worktreePath: options.worktreePath } : {}),
    ...(options.branch ? { branch: options.branch } : {}),
    ...(options.baseRef ? { baseRef: options.baseRef } : {}),
    ...(commitsAhead !== undefined ? { commitsAhead } : {}),
    changedFilesCount: status.changedFilesCount,
    untrackedFilesCount: status.untrackedFilesCount,
    diffStat,
    ...(options.mainWorktreeDirty !== undefined
      ? { mainWorktreeDirty: options.mainWorktreeDirty }
      : {}),
  }
}

/**
 * List all managed worktrees under `<repoRoot>/.agent-wrangler/worktrees/` (REQ-WT-06).
 */
export async function listWorktrees(
  workdir: string,
  allowedRoots: readonly string[],
  signal?: AbortSignal,
): Promise<WorktreeListItem[]> {
  const repoInfo = await inspectGitRepo(workdir, allowedRoots, signal)
  const managedRoot = getWorktreesDir(repoInfo.repoRoot)
  const canonicalManagedRoot = await realpath(managedRoot).catch(() => path.resolve(managedRoot))

  const [gitEntries, metaStore] = await Promise.all([
    parseGitWorktreeList(repoInfo.repoRoot, signal),
    readWorktreeMetadataStore(repoInfo.repoRoot),
  ])

  const items: WorktreeListItem[] = []
  for (const entry of gitEntries) {
    if (entry.prunable) continue
    if (!isPathWithinRoot(entry.path, canonicalManagedRoot)) continue
    if (normalizePathForCompare(entry.path) === normalizePathForCompare(canonicalManagedRoot)) {
      continue
    }
    const rel = path.relative(canonicalManagedRoot, entry.path)
    // Only direct children under worktrees/<name>
    if (!rel || rel.includes(path.sep) || rel.includes('/') || rel.includes('\\')) {
      continue
    }
    if (!(await pathExists(entry.path))) continue

    const name = rel
    const meta = metaStore.worktrees[name]
    const status = await getGitStatus(entry.path, signal)
    const commitsAhead = await countCommitsAhead(entry.path, meta?.baseSha, signal)
    const headSha = entry.headSha || (await resolveCommitSha(entry.path, 'HEAD', signal)) || ''

    items.push({
      name,
      path: entry.path,
      branch: entry.branch ?? meta?.branch ?? `${WORKTREE_BRANCH_PREFIX}${name}`,
      baseRef: meta?.baseRef ?? 'HEAD',
      headSha,
      commitsAhead,
      changedFilesCount: status.changedFilesCount,
      untrackedFilesCount: status.untrackedFilesCount,
      dirty: status.changedFilesCount > 0 || status.untrackedFilesCount > 0,
    })
  }

  items.sort((a, b) => a.name.localeCompare(b.name))
  return items
}

/**
 * Inspect diff and status for a managed worktree (REQ-WT-06).
 */
export async function diffWorktree(
  workdir: string,
  allowedRoots: readonly string[],
  worktreeName: string,
  options?: { maxDiffChars?: number; signal?: AbortSignal },
): Promise<WorktreeDiffResult> {
  const name = validateWorktreeName(worktreeName)
  const maxDiffChars = options?.maxDiffChars ?? DEFAULT_MAX_DIFF_CHARS
  if (!Number.isInteger(maxDiffChars) || maxDiffChars < MIN_MAX_DIFF_CHARS) {
    throw new Error(
      `Invalid maxDiffChars (${maxDiffChars}): must be an integer >= ${MIN_MAX_DIFF_CHARS}.`,
    )
  }

  const repoInfo = await inspectGitRepo(workdir, allowedRoots, options?.signal)
  const expectedPath = path.join(getWorktreesDir(repoInfo.repoRoot), name)
  if (!(await pathExists(expectedPath))) {
    throw new Error(`Managed worktree "${name}" does not exist at "${expectedPath}".`)
  }
  const canonicalPath = await realpath(expectedPath)
  const metaStore = await readWorktreeMetadataStore(repoInfo.repoRoot)
  const meta = metaStore.worktrees[name]

  const branchRes = await runGit(['rev-parse', '--abbrev-ref', 'HEAD'], canonicalPath, {
    signal: options?.signal,
  })
  const currentBranch =
    branchRes.code === 0 && branchRes.stdout.trim() && branchRes.stdout.trim() !== 'HEAD'
      ? branchRes.stdout.trim()
      : (meta?.branch ?? `${WORKTREE_BRANCH_PREFIX}${name}`)

  const status = await getGitStatus(canonicalPath, options?.signal)
  const commitsAhead = await countCommitsAhead(canonicalPath, meta?.baseSha, options?.signal)
  const diffStat = await computeDiffStat(canonicalPath, status.untrackedFilesCount, {
    baseSha: meta?.baseSha,
    commitsAhead,
    signal: options?.signal,
  })

  const diffArgs =
    commitsAhead > 0 && meta?.baseSha
      ? ['-c', 'core.quotepath=false', 'diff', meta.baseSha]
      : ['-c', 'core.quotepath=false', 'diff', 'HEAD']
  const patchRes = await runGit(diffArgs, canonicalPath, { signal: options?.signal })
  const rawPatch = patchRes.code === 0 ? patchRes.stdout : ''
  const bounded = boundText(rawPatch, maxDiffChars)

  return {
    name,
    path: canonicalPath,
    branch: currentBranch,
    baseRef: meta?.baseRef ?? 'HEAD',
    commitsAhead,
    changedFilesCount: status.changedFilesCount,
    untrackedFilesCount: status.untrackedFilesCount,
    statusLines: status.statusLines,
    diffStat,
    patch: bounded.text,
    truncated: bounded.truncated,
  }
}

/**
 * Safely remove a managed worktree, optionally deleting its `wrangler/<name>` branch,
 * removing metadata from `worktrees.json`, and clearing `*@wt:<name>` session slots (REQ-WT-04 & REQ-WT-06).
 */
export async function cleanupWorktree(
  workdir: string,
  allowedRoots: readonly string[],
  worktreeName: string,
  options?: {
    force?: boolean
    deleteBranch?: boolean
    signal?: AbortSignal
    /** Internal: true when caller already holds `withWorktreeLock(repoRoot, name)`. */
    skipWorktreeLock?: boolean
  },
): Promise<WorktreeCleanupResult> {
  const name = validateWorktreeName(worktreeName)
  const force = options?.force === true
  const deleteBranch = options?.deleteBranch ?? true
  const signal = options?.signal

  const repoInfo = await inspectGitRepo(workdir, allowedRoots, signal)
  const branch = `${WORKTREE_BRANCH_PREFIX}${name}`
  const expectedPath = path.join(getWorktreesDir(repoInfo.repoRoot), name)

  const performCleanup = async (): Promise<WorktreeCleanupResult> => {
    const dirExists = await pathExists(expectedPath)
    const normalizedPath = dirExists
      ? await realpath(expectedPath)
      : path.resolve(expectedPath)

    const [gitEntries, metaStore, hasBranch] = await Promise.all([
      parseGitWorktreeList(repoInfo.repoRoot, signal),
      readWorktreeMetadataStore(repoInfo.repoRoot),
      branchExists(repoInfo.repoRoot, branch, signal),
    ])
    const meta = metaStore.worktrees[name]
    const registeredEntry = gitEntries.find(
      (e) => normalizePathForCompare(e.path) === normalizePathForCompare(normalizedPath),
    )

    if (!dirExists && !registeredEntry && !hasBranch && !meta) {
      throw new Error(`Managed worktree "${name}" was not found.`)
    }

    // Compute commits on `wrangler/<name>` ahead of its recorded baseSha (works even when dir was deleted).
    let branchCommitsAheadOfBase: number | null = null
    if (hasBranch && meta?.baseSha) {
      const revCount = await runGit(
        ['rev-list', '--count', `${meta.baseSha}..refs/heads/${branch}`],
        repoInfo.repoRoot,
        { signal },
      )
      if (revCount.code === 0) {
        const parsed = Number.parseInt(revCount.stdout.trim(), 10)
        if (Number.isFinite(parsed) && parsed >= 0) {
          branchCommitsAheadOfBase = parsed
        }
      }
    }

    // Pre-flight safety checks before mutating git worktree state (REQ-WT-04)
    if (dirExists) {
      const status = await getGitStatus(normalizedPath, signal)
      const commitsAhead = await countCommitsAhead(normalizedPath, meta?.baseSha, signal)

      if ((status.changedFilesCount > 0 || status.untrackedFilesCount > 0) && !force) {
        throw new Error(
          `Refusing to remove dirty worktree "${name}" (${status.changedFilesCount} changed, ${status.untrackedFilesCount} untracked). Re-run with force=true to discard uncommitted changes.`,
        )
      }

      if (deleteBranch && hasBranch && !force && commitsAhead > 0) {
        throw new Error(
          `Refusing to delete branch "${branch}" with ${commitsAhead} unmerged commit(s) ahead of ${meta?.baseRef ?? 'base'}. Re-run with force=true or deleteBranch=false (--keep-branch).`,
        )
      }
    } else if (
      deleteBranch &&
      hasBranch &&
      !force &&
      branchCommitsAheadOfBase !== null &&
      branchCommitsAheadOfBase > 0
    ) {
      throw new Error(
        `Refusing to delete branch "${branch}" with ${branchCommitsAheadOfBase} unmerged commit(s) ahead of ${meta?.baseRef ?? 'base'}. Re-run with force=true or deleteBranch=false (--keep-branch).`,
      )
    }

    let removedWorktree = false
    if (dirExists || registeredEntry) {
      const removeArgs = force
        ? ['worktree', 'remove', '--force', normalizedPath]
        : ['worktree', 'remove', normalizedPath]
      const removeRes = await runGit(removeArgs, repoInfo.repoRoot, { signal })
      if (removeRes.code === 0) {
        removedWorktree = true
      } else if (force && dirExists) {
        await rm(normalizedPath, { recursive: true, force: true })
        removedWorktree = true
      } else if (!dirExists && registeredEntry) {
        // Stale entry will be cleared by prune below
        removedWorktree = false
      } else {
        throw new Error(
          `Failed to remove worktree "${name}": ${removeRes.stderr.trim() || removeRes.stdout.trim()}`,
        )
      }
    }

    await runGit(['worktree', 'prune'], repoInfo.repoRoot, { signal })

    let deletedBranch = false
    if (deleteBranch && (await branchExists(repoInfo.repoRoot, branch, signal))) {
      // Safe to use -D when we verified 0 commits were created on this branch ahead of its recorded baseSha
      // (prevents false failures when baseRef itself is a branch not merged into main HEAD).
      const branchFlag = force || branchCommitsAheadOfBase === 0 ? '-D' : '-d'
      const delRes = await runGit(['branch', branchFlag, branch], repoInfo.repoRoot, { signal })
      if (delRes.code !== 0) {
        throw new Error(
          `Worktree "${name}" was removed, but deleting branch "${branch}" failed: ${delRes.stderr.trim() || delRes.stdout.trim()}. Re-run with force=true to force-delete the branch.`,
        )
      }
      deletedBranch = true
    }

    await deleteWorktreeMetadata(repoInfo.repoRoot, name)
    const { clearedSlots } = await clearWorktreeSlots(repoInfo.repoRoot, name, allowedRoots)

    return {
      name,
      path: normalizedPath,
      removedWorktree,
      deletedBranch,
      clearedSessionSlots: clearedSlots,
    }
  }

  if (options?.skipWorktreeLock) {
    return performCleanup()
  }

  // Reject immediately if another worker holds the worktree lock (even mid-creation).
  if (await isWorktreeLockActive(repoInfo.repoRoot, name)) {
    throw new WorktreeBusyError(name)
  }

  // Quick existence check before creating `.agent-wrangler/locks/` for nonexistent worktree queries.
  const [dirExistsQuick, metaQuick, hasBranchQuick] = await Promise.all([
    pathExists(expectedPath),
    readWorktreeMetadataStore(repoInfo.repoRoot),
    branchExists(repoInfo.repoRoot, branch, signal),
  ])
  if (!dirExistsQuick && !metaQuick.worktrees[name] && !hasBranchQuick) {
    const gitEntriesQuick = await parseGitWorktreeList(repoInfo.repoRoot, signal)
    const normalizedQuick = path.resolve(expectedPath)
    const registeredQuick = gitEntriesQuick.find(
      (e) => normalizePathForCompare(e.path) === normalizePathForCompare(normalizedQuick),
    )
    if (!registeredQuick) {
      throw new Error(`Managed worktree "${name}" was not found.`)
    }
  }

  return withWorktreeLock(repoInfo.repoRoot, name, signal, performCleanup, { nonBlocking: true })
}

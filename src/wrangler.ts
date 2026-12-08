import { access } from 'node:fs/promises'
import path from 'node:path'
import type {
  IsolationMode,
  VerificationSummary,
  WranglerConfig,
  WrangleOutput,
} from './types.js'
import {
  discoverWranglerMd,
  prependWranglerMd,
  type DiscoveredWranglerMd,
} from './protocol.js'
import { buildBoundedSummary, persistWorkerReport } from './reports.js'
import { runTool } from './run-tool.js'
import {
  SESSIONS_FILE_NAME,
  STATE_DIR_NAME,
  buildSessionKey,
  commitSlot,
  readSlot,
  resolveStateDir,
  withSlotLock,
  withWorkdirSemaphore,
  withWorktreeLock,
  type ResolvedStateDir,
} from './session-store.js'
import { truncate } from './utils.js'
import { resolveWorkdir } from './workdir.js'
import {
  cleanupWorktree,
  computeVerificationSummary,
  inspectGitRepo,
  prepareWorktree,
  sanitizeSessionSlotForWorktree,
  tryInspectGitRepo,
  validateWorktreeName,
  type GitRepoInspection,
  type PreparedWorktree,
} from './worktree.js'

const NL = '\n'

export interface WrangleArgs {
  role: string
  workdir: string
  prompt: string
  resume?: boolean
  resetSession?: boolean
  isolation?: IsolationMode
  worktreeName?: string
  baseRef?: string
  keepWorktree?: boolean
}

export interface ExecuteWrangleOptions {
  onSpawn?: (pid: number) => void
  onSlotLockAcquired?: () => Promise<void> | void
  skipWorkdirSemaphore?: boolean
}

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await access(targetPath)
    return true
  } catch {
    return false
  }
}

export async function executeWrangle(
  config: WranglerConfig,
  args: WrangleArgs,
  signal?: AbortSignal,
  options: ExecuteWrangleOptions = {},
): Promise<WrangleOutput> {
  const role = config.rolesByName[args.role]
  if (!role) {
    const available = config.roles.map((r) => r.name).join(', ')
    throw new Error(`Unknown role: "${args.role}". Available roles: ${available}`)
  }

  const tool = config.toolsByName[role.tool]
  if (!tool) {
    throw new Error(`Role "${role.name}" references missing tool "${role.tool}"`)
  }

  if (
    args.isolation !== undefined &&
    args.isolation !== 'none' &&
    args.isolation !== 'worktree'
  ) {
    throw new Error(
      `Invalid isolation "${String(args.isolation)}": must be "none" or "worktree".`,
    )
  }

  const effectiveIsolation: IsolationMode =
    args.isolation ?? config.defaults.defaultIsolation ?? 'none'

  if (effectiveIsolation !== 'worktree') {
    const invalidParams: string[] = []
    if (args.worktreeName !== undefined) invalidParams.push('worktreeName')
    if (args.baseRef !== undefined) invalidParams.push('baseRef')
    if (args.keepWorktree !== undefined) invalidParams.push('keepWorktree')
    if (invalidParams.length > 0) {
      throw new Error(
        `Parameter(s) ${invalidParams.join(', ')} are only valid when effective isolation is "worktree" (got "${effectiveIsolation}").`,
      )
    }
  }

  let effectiveWorktreeName: string | undefined
  if (effectiveIsolation === 'worktree') {
    effectiveWorktreeName =
      args.worktreeName !== undefined
        ? validateWorktreeName(args.worktreeName)
        : sanitizeSessionSlotForWorktree(role.sessionSlot)
  }
  const keepWorktree = args.keepWorktree ?? true

  const allowedRoots = config.security.canonicalAllowedRoots
  const workdir = await resolveWorkdir(args.workdir, allowedRoots)

  let repoInfo: GitRepoInspection | null = null
  let stateRoot: string
  let resolvedStateDir: ResolvedStateDir
  let sessionKey: string

  if (effectiveIsolation === 'worktree') {
    repoInfo = await inspectGitRepo(workdir, allowedRoots, signal)
    stateRoot = repoInfo.repoRoot
    const dirPath = path.join(stateRoot, STATE_DIR_NAME)
    resolvedStateDir = {
      dirName: STATE_DIR_NAME,
      stateRoot,
      dirPath,
      filePath: path.join(dirPath, SESSIONS_FILE_NAME),
      relativeSubdir: repoInfo.relativeSubdir,
    }
    sessionKey = buildSessionKey(role.sessionSlot, {
      relativeSubdir: repoInfo.relativeSubdir,
      worktreeName: effectiveWorktreeName,
    })
  } else {
    resolvedStateDir = await resolveStateDir(workdir, allowedRoots)
    stateRoot = resolvedStateDir.stateRoot
    sessionKey = buildSessionKey(role.sessionSlot, {
      relativeSubdir: resolvedStateDir.relativeSubdir,
    })
  }

  const stateDirExistedBefore = await pathExists(resolvedStateDir.dirPath)

  const runInsideSlotLock = () =>
    withSlotLock(stateRoot, sessionKey, signal, async () => {
      await options.onSlotLockAcquired?.()
      let prepared: PreparedWorktree | undefined
      if (effectiveIsolation === 'worktree' && repoInfo && effectiveWorktreeName) {
        prepared = await prepareWorktree({
          repoInfo,
          worktreeName: effectiveWorktreeName,
          baseRef: args.baseRef,
          sessionKey,
          resetSession: args.resetSession,
          allowedRoots,
          signal,
        })
      }

      const execCwd = prepared ? prepared.execCwd : workdir

      const { record: slot, corruptedRecovered, stateDirName } = await readSlot(
        workdir,
        sessionKey,
        allowedRoots,
        resolvedStateDir,
      )
      const wantResume = !args.resetSession && (args.resume ?? config.defaults.resume)
      const canResume =
        wantResume &&
        !!slot &&
        slot.tool === role.tool &&
        slot.access === role.access &&
        !!slot.sessionId

      const protocolWarnings: string[] = []
      let wranglerMdLoaded = false
      let cachedWranglerMd: DiscoveredWranglerMd | null = null

      const loadWranglerMd = async (): Promise<DiscoveredWranglerMd | null> => {
        if (!config.defaults.injectWranglerMd) return null
        if (!wranglerMdLoaded) {
          wranglerMdLoaded = true
          cachedWranglerMd = await discoverWranglerMd(workdir, allowedRoots, {
            warnings: protocolWarnings,
            ...(repoInfo ? { repoRoot: repoInfo.repoRoot } : {}),
          })
        }
        return cachedWranglerMd
      }

      const preparePrompt = async (
        freshSession: boolean,
      ): Promise<{ prompt: string; injected: boolean }> => {
        if (!freshSession || !config.defaults.injectWranglerMd) {
          return { prompt: args.prompt, injected: false }
        }
        const doc = await loadWranglerMd()
        if (!doc) {
          return { prompt: args.prompt, injected: false }
        }
        const preparedPrompt = prependWranglerMd(
          args.prompt,
          doc,
          workdir,
          config.defaults.maxWranglerMdChars,
        )
        return { prompt: preparedPrompt.prompt, injected: true }
      }

      const dispatch = (promptText: string, sessionId?: string) =>
        runTool(tool, config.defaults, {
          prompt: promptText,
          cwd: execCwd,
          access: role.access,
          sessionId,
          signal,
          onSpawn: options.onSpawn,
        })

      const t0 = Date.now()
      const initialPrompt = await preparePrompt(!canResume)
      let wranglerMdInjected = initialPrompt.injected
      let run = await dispatch(initialPrompt.prompt, canResume ? slot!.sessionId : undefined)
      let resumeFallback = false
      if (canResume && run.resumeFailed) {
        resumeFallback = true
        const fallbackPrompt = await preparePrompt(true)
        wranglerMdInjected = fallbackPrompt.injected
        run = await dispatch(fallbackPrompt.prompt, undefined)
      }

      const reused = canResume && !resumeFallback
      // Only carry forward the previous ID when the session was actually resumed.
      // Otherwise (new session / reset / fallback), clear the slot if ID extraction failed.
      const sessionId = run.sessionId ?? (reused ? slot!.sessionId : '')
      const now = new Date().toISOString()

      const { createdDir, stateDirName: committedDirName } = await commitSlot(
        workdir,
        sessionKey,
        sessionId
          ? {
              tool: role.tool,
              access: role.access,
              sessionId,
              createdAt: reused ? slot!.createdAt : now,
              lastUsedAt: now,
            }
          : null,
        allowedRoots,
        resolvedStateDir,
      )

      // Compute VerificationSummary (REQ-WT-05)
      let verification: VerificationSummary
      let activeGitInfo: GitRepoInspection | null = repoInfo
      if (effectiveIsolation === 'worktree' && prepared && repoInfo) {
        verification = await computeVerificationSummary({
          isolation: 'worktree',
          targetRoot: prepared.worktreePath,
          worktreeName: prepared.name,
          worktreePath: prepared.worktreePath,
          branch: prepared.branch,
          baseRef: prepared.baseRef,
          baseSha: prepared.baseSha,
          mainWorktreeDirty: repoInfo.mainWorktreeDirty,
          signal,
        })
      } else {
        activeGitInfo = await tryInspectGitRepo(workdir, allowedRoots, signal)
        if (activeGitInfo) {
          verification = await computeVerificationSummary({
            isolation: 'none',
            targetRoot: activeGitInfo.repoRoot,
            signal,
          })
        } else {
          verification = {
            isGitRepo: false,
            isolation: 'none',
            changedFilesCount: 0,
            untrackedFilesCount: 0,
            diffStat: '',
          }
        }
      }

      // Non-destructive retention & auto-cleanup when keepWorktree === false (REQ-WT-04)
      let keepWorktreeWarning: string | undefined
      if (effectiveIsolation === 'worktree' && prepared && repoInfo && keepWorktree === false) {
        const hasChanges =
          verification.changedFilesCount > 0 ||
          verification.untrackedFilesCount > 0 ||
          (verification.commitsAhead ?? 0) > 0
        if (role.access === 'readonly' || !hasChanges) {
          await cleanupWorktree(repoInfo.repoRoot, allowedRoots, prepared.name, {
            force: role.access === 'readonly',
            deleteBranch: true,
            skipWorktreeLock: true,
            signal,
          })
        } else {
          keepWorktreeWarning = `[warning] Worktree "${prepared.name}" (${prepared.branch}) has uncommitted changes or commits ahead of ${prepared.baseRef}; kept on disk despite keepWorktree=false. Inspect with wrangle_worktree (action="diff") or remove with wrangle_worktree cleanup --force.`
        }
      }

      const durationMs = Date.now() - t0
      const effectiveSummaryLimit = Math.min(
        config.defaults.maxSummaryChars,
        config.defaults.maxOutputChars,
      )
      const willTruncate = run.truncated || run.text.length > effectiveSummaryLimit

      // Always persist full un-truncated worker report before building bounded summary (REQ-MD-04 & REQ-MD-05)
      let reportPath: string | undefined
      let reportWarning: string | undefined
      let summaryText: string
      let finalTruncated: boolean

      try {
        const persisted = await persistWorkerReport({
          workdir,
          allowedRoots,
          resolvedStateDir,
          status: 'succeeded',
          role: role.name,
          tool: role.tool,
          access: role.access,
          sessionSlot: role.sessionSlot,
          sessionId,
          reusedSession: reused,
          resumeFallback,
          truncated: willTruncate,
          durationMs,
          verification,
          workerOutput: run.text,
        })
        reportPath = persisted.reportPath
        const bounded = buildBoundedSummary(run.text, effectiveSummaryLimit, reportPath)
        summaryText = bounded.text
        finalTruncated = run.truncated || bounded.truncated
      } catch (err) {
        reportWarning = `[warning] Failed to persist worker report: ${err instanceof Error ? err.message : String(err)}`
        const fallbackTrunc = truncate(run.text, config.defaults.maxOutputChars)
        summaryText = fallbackTrunc.text
        finalTruncated = run.truncated || fallbackTrunc.truncated
      }

      // Assemble notices (REQ-WT-01, REQ-WT-04, REQ-MD-01, REQ-MD-04)
      const notices: string[] = [...protocolWarnings]
      if (effectiveIsolation === 'worktree' && prepared?.created && repoInfo?.mainWorktreeDirty) {
        notices.push(
          `[notice] Main working tree has uncommitted changes; worktree "${prepared.name}" branched from "${prepared.baseRef}" and does NOT contain uncommitted edits from the main working tree.`,
        )
      }
      if (corruptedRecovered) {
        notices.push(
          `[notice] Corrupted ${stateDirName}/sessions.json was backed up to sessions.json.bak and reset.`,
        )
      }
      if (activeGitInfo) {
        if (!activeGitInfo.stateDirIgnored) {
          notices.push(
            `[notice] "${STATE_DIR_NAME}/" is not ignored by Git. Add "${STATE_DIR_NAME}/" to .gitignore (or run "agent-wrangler init --project") to keep runtime state untracked.`,
          )
        }
      } else if (createdDir || !stateDirExistedBefore) {
        notices.push(
          `[notice] Created ${committedDirName}/ in workdir. Consider adding "${committedDirName}/" to .gitignore.`,
        )
      }
      if (run.readonlyViolations && run.readonlyViolations.length > 0) {
        notices.push(
          `[warning] Readonly role "${role.name}" (${role.tool}) modified workspace files: ${run.readonlyViolations.join(', ')}`,
        )
      }
      if (keepWorktreeWarning) {
        notices.push(keepWorktreeWarning)
      }
      if (reportWarning) {
        notices.push(reportWarning)
      }

      const outputText =
        notices.length > 0 ? `${notices.join(NL)}${NL}${NL}${summaryText}` : summaryText

      return {
        output: outputText,
        tool: role.tool,
        role: role.name,
        access: role.access,
        sessionSlot: role.sessionSlot,
        sessionId,
        reusedSession: reused,
        resumeFallback,
        truncated: finalTruncated,
        durationMs,
        verification,
        ...(reportPath ? { reportPath } : {}),
        wranglerMdInjected,
      }
    })

  // Strict lock ordering: wt:<worktreeName> -> slot:<sessionKey> -> metadata locks (prevents deadlocks
  // while serializing different roles/subdirectories targeting the same explicit worktreeName).
  const runUnderLocks = () =>
    effectiveIsolation === 'worktree' && effectiveWorktreeName
      ? withWorktreeLock(stateRoot, effectiveWorktreeName, signal, runInsideSlotLock)
      : runInsideSlotLock()

  if (options.skipWorkdirSemaphore) {
    return runUnderLocks()
  }
  return withWorkdirSemaphore(stateRoot, config.defaults.maxConcurrentPerWorkdir, signal, runUnderLocks)
}

import { access } from 'node:fs/promises'
import path from 'node:path'
import {
  ToolRunError,
  type HandoffMode,
  type IsolationMode,
  type VerificationSummary,
  type WranglerConfig,
  type WrangleOutput,
} from './types.js'
import { withWorkdirSyncLease } from './file-lock.js'
import { prepareTaskHandoff, prependTaskHandoff } from './handoff.js'
import { listJobRecordsAtStateDir } from './job-store.js'
import {
  discoverWranglerMd,
  prependWranglerMd,
  type DiscoveredWranglerMd,
} from './protocol.js'
import {
  buildBoundedSummary,
  formatFailureDiagnosticOutput,
  persistWorkerReport,
  type ReportStatus,
} from './reports.js'
import { runTool } from './run-tool.js'
import {
  SESSIONS_FILE_NAME,
  STATE_DIR_NAME,
  buildSessionKey,
  commitSlot,
  readSlot,
  resolveStateDir,
  withSlotLock,
  withWorktreeLock,
  type ResolvedStateDir,
} from './session-store.js'
import {
  commitTaskStep,
  ensureTaskForExecution,
  type TaskWorkspacePaths,
} from './task-store.js'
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
  taskId?: string
  taskTitle?: string
  fromSteps?: number[]
  contextFiles?: string[]
  handoffMode?: HandoffMode
}

export interface ExecuteWrangleOptions {
  onSpawn?: (pid: number) => void
  onSlotLockAcquired?: () => Promise<void> | void
  skipWorkdirSemaphore?: boolean
  jobId?: string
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

  if (
    args.handoffMode !== undefined &&
    args.handoffMode !== 'excerpt' &&
    args.handoffMode !== 'pointer' &&
    args.handoffMode !== 'none'
  ) {
    throw new Error(
      `Invalid handoffMode "${String(args.handoffMode)}": must be "excerpt", "pointer", or "none".`,
    )
  }
  if (args.fromSteps && args.fromSteps.length > 0 && !args.taskId) {
    throw new Error('Parameter fromSteps is only valid when taskId is provided.')
  }
  if (args.taskTitle && !args.taskId) {
    throw new Error('Parameter taskTitle is only valid when taskId is provided.')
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

      // Resolve task workspace (when taskId is supplied) without holding task lock across execution (REQ-TSK-05/06).
      let activeTask: Awaited<ReturnType<typeof ensureTaskForExecution>>['task'] | undefined
      let activeTaskPaths: TaskWorkspacePaths | undefined
      if (args.taskId) {
        const ensured = await ensureTaskForExecution({
          workdir,
          allowedRoots,
          resolvedStateDir,
          taskId: args.taskId,
          taskTitle: args.taskTitle,
          signal,
        })
        activeTask = ensured.task
        activeTaskPaths = ensured.paths
      }

      const effectiveHandoffMode: HandoffMode =
        args.handoffMode ?? config.defaults.defaultHandoffMode ?? 'excerpt'
      let resolvedParentSteps: number[] = []
      let handoffInjected = false
      let handoffDegradedToPointer = false
      const handoffNotices: string[] = []

      const preparePrompt = async (
        freshSession: boolean,
      ): Promise<{ prompt: string; injected: boolean }> => {
        let basePrompt = args.prompt
        let injectedWrangler = false
        if (freshSession && config.defaults.injectWranglerMd) {
          const doc = await loadWranglerMd()
          if (doc) {
            const preparedPrompt = prependWranglerMd(
              basePrompt,
              doc,
              workdir,
              config.defaults.maxWranglerMdChars,
            )
            basePrompt = preparedPrompt.prompt
            injectedWrangler = true
          }
        }

        const preparedHandoff = await prepareTaskHandoff({
          task: activeTask,
          paths: activeTaskPaths,
          explicitFromSteps: args.fromSteps,
          contextFiles: args.contextFiles,
          workdir,
          allowedRoots,
          requestedMode: effectiveHandoffMode,
          maxHandoffChars: config.defaults.maxHandoffChars,
          promptVia: tool.promptVia ?? 'argv',
          basePromptChars: basePrompt.length,
          isResumedSession: !freshSession,
          sessionKey,
        })
        resolvedParentSteps = preparedHandoff.parentSteps
        handoffInjected = preparedHandoff.envelopeText.length > 0
        handoffDegradedToPointer = preparedHandoff.degradedToPointer
        handoffNotices.length = 0
        handoffNotices.push(...preparedHandoff.notices)

        if (preparedHandoff.envelopeText.length > 0) {
          // Keep WRANGLER.md at top if injected, then task handoff, then user prompt.
          if (injectedWrangler && basePrompt !== args.prompt) {
            const wranglerPrefix = basePrompt.slice(0, basePrompt.length - args.prompt.length)
            return {
              prompt: `${wranglerPrefix}${prependTaskHandoff(args.prompt, preparedHandoff.envelopeText)}`,
              injected: true,
            }
          }
          return {
            prompt: prependTaskHandoff(basePrompt, preparedHandoff.envelopeText),
            injected: injectedWrangler,
          }
        }

        return { prompt: basePrompt, injected: injectedWrangler }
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

      const computeBestEffortVerification = async (
        verifySignal?: AbortSignal,
      ): Promise<{ verification: VerificationSummary; activeGitInfo: GitRepoInspection | null }> => {
        if (effectiveIsolation === 'worktree' && prepared && repoInfo) {
          const ver = await computeVerificationSummary({
            isolation: 'worktree',
            targetRoot: prepared.worktreePath,
            worktreeName: prepared.name,
            worktreePath: prepared.worktreePath,
            branch: prepared.branch,
            baseRef: prepared.baseRef,
            baseSha: prepared.baseSha,
            mainWorktreeDirty: repoInfo.mainWorktreeDirty,
            signal: verifySignal,
          })
          return { verification: ver, activeGitInfo: repoInfo }
        }
        const inspected = await tryInspectGitRepo(workdir, allowedRoots, verifySignal)
        if (inspected) {
          const ver = await computeVerificationSummary({
            isolation: 'none',
            targetRoot: inspected.repoRoot,
            signal: verifySignal,
          })
          return { verification: ver, activeGitInfo: inspected }
        }
        return {
          verification: {
            isGitRepo: false,
            isolation: 'none',
            changedFilesCount: 0,
            untrackedFilesCount: 0,
            diffStat: '',
          },
          activeGitInfo: null,
        }
      }

      const t0 = Date.now()
      const initialPrompt = await preparePrompt(!canResume)
      let wranglerMdInjected = initialPrompt.injected
      let resumeFallback = false
      let run
      try {
        run = await dispatch(initialPrompt.prompt, canResume ? slot!.sessionId : undefined)
        if (canResume && run.resumeFailed) {
          resumeFallback = true
          const fallbackPrompt = await preparePrompt(true)
          wranglerMdInjected = fallbackPrompt.injected
          run = await dispatch(fallbackPrompt.prompt, undefined)
        }
      } catch (err) {
        if (err instanceof ToolRunError) {
          const durationMs = Date.now() - t0
          const reportStatus: ReportStatus =
            err.kind === 'timeout'
              ? 'timed_out'
              : err.kind === 'aborted'
                ? 'cancelled'
                : 'failed'
          let partialVerification: VerificationSummary | undefined
          try {
            const res = await computeBestEffortVerification(undefined)
            partialVerification = res.verification
          } catch {
            // Best-effort only; never mask the original ToolRunError.
          }
          try {
            const failureBody = formatFailureDiagnosticOutput({
              errorMessage: err.message,
              exitCode: err.exitCode,
              stderrExcerpt: err.stderrExcerpt,
              stdoutExcerpt: err.stdoutExcerpt,
            })
            let diagnosticReportPath: string
            if (activeTask) {
              const committed = await commitTaskStep({
                workdir,
                allowedRoots,
                resolvedStateDir,
                taskId: activeTask.taskId,
                parentSteps: resolvedParentSteps,
                status: reportStatus,
                role: role.name,
                tool: role.tool,
                access: role.access,
                sessionSlot: role.sessionSlot,
                sessionKey,
                sessionId: canResume && !resumeFallback ? (slot?.sessionId ?? '') : '',
                reusedSession: canResume && !resumeFallback,
                resumeFallback,
                truncated: false,
                durationMs,
                exitCode: err.exitCode,
                verification: partialVerification,
                workerOutput: failureBody,
                jobId: options.jobId,
                error: err.message,
              })
              diagnosticReportPath = committed.reportPath
            } else {
              const persisted = await persistWorkerReport({
                workdir,
                allowedRoots,
                resolvedStateDir,
                status: reportStatus,
                role: role.name,
                tool: role.tool,
                access: role.access,
                sessionSlot: role.sessionSlot,
                sessionId: canResume && !resumeFallback ? (slot?.sessionId ?? '') : '',
                reusedSession: canResume && !resumeFallback,
                resumeFallback,
                truncated: false,
                durationMs,
                exitCode: err.exitCode,
                verification: partialVerification,
                workerOutput: failureBody,
              })
              diagnosticReportPath = persisted.reportPath
            }
            throw new ToolRunError(
              err.kind,
              `${err.message} (diagnostic report: ${diagnosticReportPath})`,
              {
                cause: err,
                exitCode: err.exitCode,
                stdoutExcerpt: err.stdoutExcerpt,
                stderrExcerpt: err.stderrExcerpt,
                reportPath: diagnosticReportPath,
              },
            )
          } catch (reportErr) {
            if (reportErr instanceof ToolRunError && reportErr.reportPath) {
              throw reportErr
            }
            const warnDetail =
              reportErr instanceof Error ? reportErr.message : String(reportErr)
            throw new ToolRunError(
              err.kind,
              `${err.message} [warning: failed to persist diagnostic report: ${warnDetail}]`,
              {
                cause: err,
                exitCode: err.exitCode,
                stdoutExcerpt: err.stdoutExcerpt,
                stderrExcerpt: err.stderrExcerpt,
              },
            )
          }
        }
        throw err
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
      const { verification, activeGitInfo } = await computeBestEffortVerification(signal)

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

      // Always persist full un-truncated worker report (or task step) before building bounded summary (REQ-MD-04 & REQ-TSK-03)
      let reportPath: string | undefined
      let committedTaskStep: number | undefined
      let reportWarning: string | undefined
      let summaryText: string
      let finalTruncated: boolean

      try {
        if (activeTask) {
          const committed = await commitTaskStep({
            workdir,
            allowedRoots,
            resolvedStateDir,
            taskId: activeTask.taskId,
            parentSteps: resolvedParentSteps,
            status: 'succeeded',
            role: role.name,
            tool: role.tool,
            access: role.access,
            sessionSlot: role.sessionSlot,
            sessionKey,
            sessionId,
            reusedSession: reused,
            resumeFallback,
            truncated: willTruncate,
            durationMs,
            verification,
            workerOutput: run.text,
            jobId: options.jobId,
            signal,
          })
          reportPath = committed.reportPath
          committedTaskStep = committed.stepRecord.step
        } else {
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
        }
        const bounded = buildBoundedSummary(run.text, effectiveSummaryLimit, reportPath)
        summaryText = bounded.text
        finalTruncated = run.truncated || bounded.truncated
      } catch (err) {
        reportWarning = `[warning] Failed to persist worker report: ${err instanceof Error ? err.message : String(err)}`
        const fallbackTrunc = truncate(run.text, config.defaults.maxOutputChars)
        summaryText = fallbackTrunc.text
        finalTruncated = run.truncated || fallbackTrunc.truncated
      }

      // Assemble notices (REQ-WT-01, REQ-WT-04, REQ-MD-01, REQ-MD-04, REQ-TSK-05)
      const notices: string[] = [...protocolWarnings, ...handoffNotices]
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
        ...(activeTask ? { taskId: activeTask.taskId } : {}),
        ...(committedTaskStep !== undefined ? { taskStep: committedTaskStep } : {}),
        ...(activeTask ? { parentSteps: resolvedParentSteps } : {}),
        ...(handoffInjected ? { handoffInjected: true } : {}),
        ...(handoffDegradedToPointer ? { handoffDegradedToPointer: true } : {}),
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
  return withWorkdirSyncLease(
    resolvedStateDir.dirPath,
    config.defaults.maxConcurrentPerWorkdir,
    {
      role: role.name,
      signal,
      getExternalActiveCount: async () => {
        const activeJobs = await listJobRecordsAtStateDir(resolvedStateDir.dirPath, {
          statusFilter: 'active',
          reconcile: true,
          signal,
        })
        return activeJobs.length
      },
    },
    runUnderLocks,
  )
}

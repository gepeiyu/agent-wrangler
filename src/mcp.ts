#!/usr/bin/env node
import { readFileSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type CallToolResult,
  type Tool,
} from '@modelcontextprotocol/sdk/types.js'
import {
  ConfigNotFoundError,
  ConfigValidationError,
  getConfigFingerprint,
  loadConfig,
  resolveConfigPath,
} from './config.js'
import { buildWrangleDescription, formatHeader } from './description.js'
import { cancelJob, startJob, waitForJob } from './job-runner.js'
import {
  isTerminalJobStatus,
  listJobs,
  type JobStatusFilter,
} from './job-store.js'
import { probeToolBinary } from './probe.js'
import { discoverWranglerMd, summarizeProjectConventions } from './protocol.js'
import { clearSlot, listSlots } from './session-store.js'
import {
  closeTask,
  createTask,
  getTask,
  listTasks,
  updateTask,
  type TaskStatusFilter,
} from './task-store.js'
import type {
  HandoffMode,
  IsolationMode,
  JobRecord,
  ProjectConventionsSummary,
  RawWranglerConfig,
  WrangleOutput,
  WranglerConfig,
} from './types.js'
import { resolveWorkdir } from './workdir.js'
import { cleanupWorktree, diffWorktree, listWorktrees } from './worktree.js'
import { executeWrangle } from './wrangler.js'

const SERVER_NAME = 'agent-wrangler'

function readPackageVersion(): string {
  try {
    const pkgPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'package.json')
    const parsed = JSON.parse(readFileSync(pkgPath, 'utf8')) as { version?: unknown }
    if (typeof parsed.version === 'string' && parsed.version.trim().length > 0) {
      return parsed.version.trim()
    }
  } catch {
    // Fallback if package.json is unavailable
  }
  return '0.0.0'
}

export const SERVER_VERSION = readPackageVersion()

interface ConfigCache {
  configPath: string | null
  fingerprint: string | null
  config: WranglerConfig | null
  raw: RawWranglerConfig | null
  warnings: string[]
  loadError: Error | null
}

function formatConfigGuidance(configPath: string, error: Error): string {
  const lines = [
    `agent-wrangler is not ready: ${error.message}`,
    `Expected config path: ${configPath}`,
  ]
  if (error instanceof ConfigNotFoundError) {
    lines.push(
      'Run `agent-wrangler init --root <your-projects-dir>` to auto-detect installed CLIs and create a config file, or set AGENT_WRANGLER_CONFIG.',
    )
  } else if (error instanceof ConfigValidationError) {
    lines.push('Fix the validation errors above and save config.json (changes reload automatically).')
  }
  return lines.join('\n')
}

function makeTextResult(
  text: string,
  options?: { isError?: boolean; structuredContent?: Record<string, unknown> },
): CallToolResult {
  return {
    content: [{ type: 'text', text }],
    ...(options?.isError ? { isError: true } : {}),
    ...(options?.structuredContent ? { structuredContent: options.structuredContent } : {}),
  }
}

const WRANGLE_AGENT_ALLOWED_ARGS = new Set([
  'role',
  'workdir',
  'prompt',
  'resume',
  'resetSession',
  'isolation',
  'worktreeName',
  'baseRef',
  'keepWorktree',
  'taskId',
  'taskTitle',
  'fromSteps',
  'contextFiles',
  'handoffMode',
])
const WRANGLE_LIST_ROLES_ALLOWED_ARGS = new Set(['workdir'])
const WRANGLE_CHECK_ALLOWED_ARGS = new Set<string>()
const WRANGLE_RESET_SLOT_ALLOWED_ARGS = new Set(['workdir', 'sessionSlot'])
const WRANGLE_WORKTREE_ALLOWED_ARGS = new Set([
  'workdir',
  'action',
  'worktreeName',
  'force',
  'deleteBranch',
  'maxDiffChars',
])
const WRANGLE_JOB_ALLOWED_ARGS = new Set([
  'action',
  'workdir',
  'jobId',
  'role',
  'prompt',
  'resume',
  'resetSession',
  'isolation',
  'worktreeName',
  'baseRef',
  'keepWorktree',
  'taskId',
  'taskTitle',
  'fromSteps',
  'contextFiles',
  'handoffMode',
  'waitMs',
  'statusFilter',
])
const WRANGLE_TASK_ALLOWED_ARGS = new Set([
  'action',
  'workdir',
  'taskId',
  'title',
  'brief',
  'note',
  'status',
  'statusFilter',
  'includeBrief',
  'includeHandoff',
  'includeTimeline',
  'step',
])

function parseTaskDispatchArgs(args: Record<string, unknown>):
  | {
      ok: true
      taskId?: string
      taskTitle?: string
      fromSteps?: number[]
      contextFiles?: string[]
      handoffMode?: HandoffMode
    }
  | { ok: false; error: string } {
  if (args.taskId !== undefined && (typeof args.taskId !== 'string' || args.taskId.trim().length === 0)) {
    return { ok: false, error: 'Invalid argument: taskId must be a non-empty string.' }
  }
  if (args.taskTitle !== undefined && (typeof args.taskTitle !== 'string' || args.taskTitle.trim().length === 0)) {
    return { ok: false, error: 'Invalid argument: taskTitle must be a non-empty string.' }
  }
  let fromSteps: number[] | undefined
  if (args.fromSteps !== undefined) {
    if (
      !Array.isArray(args.fromSteps) ||
      !args.fromSteps.every((n) => typeof n === 'number' && Number.isInteger(n) && n > 0)
    ) {
      return { ok: false, error: 'Invalid argument: fromSteps must be an array of positive integers.' }
    }
    fromSteps = args.fromSteps as number[]
  }
  let contextFiles: string[] | undefined
  if (args.contextFiles !== undefined) {
    if (
      !Array.isArray(args.contextFiles) ||
      !args.contextFiles.every((f) => typeof f === 'string' && f.trim().length > 0)
    ) {
      return { ok: false, error: 'Invalid argument: contextFiles must be an array of non-empty strings.' }
    }
    contextFiles = args.contextFiles as string[]
  }
  let handoffMode: HandoffMode | undefined
  if (args.handoffMode !== undefined) {
    if (
      args.handoffMode !== 'excerpt' &&
      args.handoffMode !== 'pointer' &&
      args.handoffMode !== 'none'
    ) {
      return {
        ok: false,
        error: 'Invalid argument: handoffMode must be "excerpt", "pointer", or "none".',
      }
    }
    handoffMode = args.handoffMode
  }
  return {
    ok: true,
    ...(args.taskId !== undefined ? { taskId: (args.taskId as string).trim() } : {}),
    ...(args.taskTitle !== undefined ? { taskTitle: (args.taskTitle as string).trim() } : {}),
    ...(fromSteps ? { fromSteps } : {}),
    ...(contextFiles ? { contextFiles } : {}),
    ...(handoffMode ? { handoffMode } : {}),
  }
}

function findUnknownArgs(args: Record<string, unknown>, allowed: ReadonlySet<string>): string[] {
  return Object.keys(args).filter((k) => !allowed.has(k) && args[k] !== undefined)
}

function formatJobCollectHeader(job: JobRecord): string {
  const outputLike: WrangleOutput = {
    output: job.summary ?? '',
    tool: job.tool,
    role: job.role,
    access: job.access,
    sessionSlot: job.sessionSlot,
    sessionId: job.sessionId ?? '',
    reusedSession: job.reusedSession ?? false,
    resumeFallback: job.resumeFallback ?? false,
    truncated: job.truncated ?? false,
    durationMs: job.durationMs ?? 0,
    ...(job.verification ? { verification: job.verification } : {}),
    ...(job.reportPath ? { reportPath: job.reportPath } : {}),
    ...(job.taskId ? { taskId: job.taskId } : {}),
    ...(job.taskStep !== undefined ? { taskStep: job.taskStep } : {}),
  }
  const baseHeader = formatHeader(outputLike)
  return baseHeader.replace(/^\[wrangle /, `[wrangle jobId=${job.jobId} `)
}

export interface CreateMcpServerOptions {
  explicitConfigPath?: string
}

export function createWranglerMcpServer(options: CreateMcpServerOptions = {}): Server {
  const cache: ConfigCache = {
    configPath: null,
    fingerprint: null,
    config: null,
    raw: null,
    warnings: [],
    loadError: null,
  }

  async function getFreshConfig(): Promise<{
    configPath: string
    config: WranglerConfig | null
    raw: RawWranglerConfig | null
    warnings: string[]
    loadError: Error | null
  }> {
    const configPath = await resolveConfigPath(options.explicitConfigPath)
    let fingerprint: string | null
    try {
      fingerprint = await getConfigFingerprint(configPath)
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err))
      cache.configPath = configPath
      cache.fingerprint = null
      cache.config = null
      cache.raw = null
      cache.warnings = []
      cache.loadError = error
      return { configPath, config: null, raw: null, warnings: [], loadError: error }
    }

    if (
      cache.configPath === configPath &&
      cache.fingerprint === fingerprint &&
      (cache.config !== null || cache.loadError !== null)
    ) {
      return {
        configPath,
        config: cache.config,
        raw: cache.raw,
        warnings: cache.warnings,
        loadError: cache.loadError,
      }
    }

    if (fingerprint === null) {
      const notFound = new ConfigNotFoundError(configPath)
      cache.configPath = configPath
      cache.fingerprint = null
      cache.config = null
      cache.raw = null
      cache.warnings = []
      cache.loadError = notFound
      return { configPath, config: null, raw: null, warnings: [], loadError: notFound }
    }

    try {
      const loaded = await loadConfig(configPath)
      cache.configPath = loaded.configPath
      cache.fingerprint = fingerprint
      cache.config = loaded.config
      cache.raw = loaded.raw
      cache.warnings = loaded.warnings
      cache.loadError = null
      return {
        configPath: loaded.configPath,
        config: loaded.config,
        raw: loaded.raw,
        warnings: loaded.warnings,
        loadError: null,
      }
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err))
      cache.configPath = configPath
      cache.fingerprint = fingerprint
      cache.config = null
      cache.raw = null
      cache.warnings = []
      cache.loadError = error
      return { configPath, config: null, raw: null, warnings: [], loadError: error }
    }
  }

  const server = new Server(
    { name: SERVER_NAME, version: SERVER_VERSION },
    { capabilities: { tools: {} } },
  )

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    const state = await getFreshConfig()
    const wrangleDesc = state.config
      ? buildWrangleDescription(state.config)
      : formatConfigGuidance(
          state.configPath,
          state.loadError ?? new ConfigNotFoundError(state.configPath),
        )

    const roleSchema: Record<string, unknown> = {
      type: 'string',
      description: 'Configured role name to execute',
    }
    if (state.config) {
      roleSchema.enum = state.config.roles.map((r) => r.name)
    }

    const tools: Tool[] = [
      {
        name: 'wrangle_agent',
        description: wrangleDesc,
        inputSchema: {
          type: 'object',
          properties: {
            role: roleSchema,
            workdir: {
              type: 'string',
              description: 'Absolute project directory path within security.allowedRoots',
            },
            prompt: {
              type: 'string',
              description:
                'Self-contained instructions for the external agent (never include API keys, tokens, or secrets)',
            },
            resume: {
              type: 'boolean',
              description: 'Attempt to resume the existing slot session (defaults to defaults.resume)',
            },
            resetSession: {
              type: 'boolean',
              description: 'Force a fresh session and overwrite the current slot',
            },
            isolation: {
              type: 'string',
              enum: ['none', 'worktree'],
              description:
                'Execution isolation mode: "none" (default, runs in workdir) or "worktree" (runs in an isolated git worktree under .agent-wrangler/worktrees/)',
            },
            worktreeName: {
              type: 'string',
              description:
                'Optional managed worktree name (only valid when isolation="worktree"; defaults to slot-<sessionSlot>)',
            },
            baseRef: {
              type: 'string',
              description:
                'Git ref (branch, tag, or commit) to branch a new worktree from (default "HEAD"; only valid when isolation="worktree")',
            },
            keepWorktree: {
              type: 'boolean',
              description:
                'Retain the managed worktree on disk after completion (default true; only valid when isolation="worktree")',
            },
            taskId: {
              type: 'string',
              description:
                'Optional task workspace ID under .agent-wrangler/tasks/<taskId>/ for full-lifecycle Markdown handoff and lineage tracking',
            },
            taskTitle: {
              type: 'string',
              description:
                'Optional task title; if taskId does not exist yet, auto-creates the task workspace on first delegation',
            },
            fromSteps: {
              type: 'array',
              items: { type: 'integer', minimum: 1 },
              description:
                'Optional parent step numbers within taskId to hand off from (defaults to latest leaf step(s))',
            },
            contextFiles: {
              type: 'array',
              items: { type: 'string' },
              description:
                'Optional read-only file paths (validated within security.allowedRoots) passed as pointers to the worker',
            },
            handoffMode: {
              type: 'string',
              enum: ['excerpt', 'pointer', 'none'],
              description:
                'Task handoff injection mode: "excerpt" (default, bounded summary + paths with argv auto-downgrade), "pointer" (paths only), or "none"',
            },
          },
          required: ['role', 'workdir', 'prompt'],
          additionalProperties: false,
        },
      },
      {
        name: 'wrangle_list_roles',
        description:
          'Return the active agent-wrangler config path, configured tools, roles, session slots, and permissions; optionally pass workdir to inspect saved slots and discovered WRANGLER.md project conventions.',
        inputSchema: {
          type: 'object',
          properties: {
            workdir: {
              type: 'string',
              description:
                'Optional absolute project directory path (within security.allowedRoots) to inspect saved session slots and WRANGLER.md conventions',
            },
          },
          additionalProperties: false,
        },
      },
      {
        name: 'wrangle_check',
        description:
          'Validate agent-wrangler config.json and probe all configured CLI binaries, returning resolved paths, Windows shim targets, versions, and warnings.',
        inputSchema: {
          type: 'object',
          properties: {},
          additionalProperties: false,
        },
      },
      {
        name: 'wrangle_reset_slot',
        description:
          'Validate workdir against security.allowedRoots and clear a project session slot so the next delegation starts from a fresh session.',
        inputSchema: {
          type: 'object',
          properties: {
            workdir: {
              type: 'string',
              description: 'Absolute project directory path within security.allowedRoots',
            },
            sessionSlot: {
              type: 'string',
              description:
                'Session slot name to clear (e.g. planning, execution, second_opinion; inspect with wrangle_list_roles)',
            },
          },
          required: ['workdir', 'sessionSlot'],
          additionalProperties: false,
        },
      },
      {
        name: 'wrangle_worktree',
        description:
          'List, inspect diffs, or safely clean up managed git worktrees under .agent-wrangler/worktrees/ within security.allowedRoots.',
        inputSchema: {
          type: 'object',
          properties: {
            workdir: {
              type: 'string',
              description: 'Absolute project directory path within security.allowedRoots',
            },
            action: {
              type: 'string',
              enum: ['list', 'diff', 'cleanup'],
            },
            worktreeName: {
              type: 'string',
              description: 'Managed worktree name (required for diff and cleanup)',
            },
            force: {
              type: 'boolean',
              description:
                'Force removal of dirty worktree or unmerged branch (cleanup only, default false)',
            },
            deleteBranch: {
              type: 'boolean',
              description: 'Delete associated wrangler/<name> branch on cleanup (default true)',
            },
            maxDiffChars: {
              type: 'integer',
              minimum: 200,
              description: 'Optional max characters for diff output (default 20000)',
            },
          },
          required: ['workdir', 'action'],
          additionalProperties: false,
        },
      },
      {
        name: 'wrangle_job',
        description:
          'Start, inspect, collect, cancel, or list daemonless async worker jobs (short-lived detached per-job wrappers with optional auto-isolated git worktrees).',
        inputSchema: {
          type: 'object',
          properties: {
            action: {
              type: 'string',
              enum: ['start', 'status', 'collect', 'cancel', 'list'],
            },
            workdir: {
              type: 'string',
              description: 'Absolute project directory path within security.allowedRoots',
            },
            jobId: {
              type: 'string',
              description: 'Job ID (required for status, collect, cancel)',
            },
            role: roleSchema,
            prompt: {
              type: 'string',
              description: 'Self-contained instructions (required for start)',
            },
            resume: {
              type: 'boolean',
              description: 'Attempt to resume the existing slot session (start only)',
            },
            resetSession: {
              type: 'boolean',
              description: 'Force a fresh session and overwrite the current slot (start only)',
            },
            isolation: {
              type: 'string',
              enum: ['none', 'worktree'],
              description:
                'Execution isolation mode (start only; worktree auto-allocates job-<shortId> when worktreeName is omitted)',
            },
            worktreeName: {
              type: 'string',
              description: 'Optional managed worktree name (start only, when isolation="worktree")',
            },
            baseRef: {
              type: 'string',
              description:
                'Git ref to branch a new worktree from (start only, when isolation="worktree")',
            },
            keepWorktree: {
              type: 'boolean',
              description:
                'Retain managed worktree on disk after completion (start only, default true)',
            },
            taskId: {
              type: 'string',
              description:
                'Optional task workspace ID (start only; parallel jobs share the snapshotted parent steps and commit sequentially)',
            },
            taskTitle: {
              type: 'string',
              description:
                'Optional task title to auto-create taskId if missing (start only)',
            },
            fromSteps: {
              type: 'array',
              items: { type: 'integer', minimum: 1 },
              description: 'Optional parent step numbers within taskId (start only)',
            },
            contextFiles: {
              type: 'array',
              items: { type: 'string' },
              description:
                'Optional read-only context file paths validated within security.allowedRoots (start only)',
            },
            handoffMode: {
              type: 'string',
              enum: ['excerpt', 'pointer', 'none'],
              description: 'Task handoff injection mode (start only)',
            },
            waitMs: {
              type: 'integer',
              minimum: 0,
              maximum: 60000,
              description:
                'Optional short wait window in ms for status/collect before returning current state (default 0)',
            },
            statusFilter: {
              type: 'string',
              enum: ['all', 'active', 'terminal'],
              description: 'Optional filter for list (default all)',
            },
          },
          required: ['action', 'workdir'],
          additionalProperties: false,
        },
      },
      {
        name: 'wrangle_task',
        description:
          'Create, list, inspect, update, or close file-backed Markdown task workspaces (.agent-wrangler/tasks/<taskId>/) for full-lifecycle multi-agent handoffs (BRIEF.md, HANDOFF.md, TIMELINE.md, steps/*.md).',
        inputSchema: {
          type: 'object',
          properties: {
            action: {
              type: 'string',
              enum: ['create', 'list', 'get', 'update', 'close'],
            },
            workdir: {
              type: 'string',
              description: 'Absolute project directory path within security.allowedRoots',
            },
            taskId: {
              type: 'string',
              description:
                'Task ID (optional custom slug for create; required for get, update, close)',
            },
            title: {
              type: 'string',
              description: 'Short task title (required for create)',
            },
            brief: {
              type: 'string',
              description:
                'Markdown goal/scope/acceptance criteria (initial BRIEF.md for create, or appended update section for update)',
            },
            note: {
              type: 'string',
              description: 'Decision or progress note appended to HANDOFF.md and TIMELINE.md (update/close)',
            },
            status: {
              type: 'string',
              enum: ['open', 'blocked', 'completed', 'archived'],
              description:
                'Target task status ("open"|"blocked" for update; "completed"|"archived" for close, default "completed")',
            },
            statusFilter: {
              type: 'string',
              enum: ['all', 'open', 'blocked', 'completed', 'archived'],
              description: 'Optional filter for list (default "all")',
            },
            includeBrief: {
              type: 'boolean',
              description: 'Include BRIEF.md text in get response (default true)',
            },
            includeHandoff: {
              type: 'boolean',
              description: 'Include HANDOFF.md text in get response (default true)',
            },
            includeTimeline: {
              type: 'boolean',
              description: 'Include TIMELINE.md text in get response (default false)',
            },
            step: {
              type: 'integer',
              minimum: 1,
              description: 'Optional step number whose full Markdown artifact to return in get',
            },
          },
          required: ['action', 'workdir'],
          additionalProperties: false,
        },
      },
    ]

    return { tools }
  })

  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    const { name, arguments: rawArgs } = request.params
    const args = (rawArgs ?? {}) as Record<string, unknown>
    const state = await getFreshConfig()

    if (!state.config) {
      const guidance = formatConfigGuidance(
        state.configPath,
        state.loadError ?? new ConfigNotFoundError(state.configPath),
      )
      return makeTextResult(guidance, { isError: true })
    }

    const config = state.config

    try {
      switch (name) {
        case 'wrangle_agent': {
          const unknown = findUnknownArgs(args, WRANGLE_AGENT_ALLOWED_ARGS)
          if (unknown.length > 0) {
            return makeTextResult(`Unknown argument(s) for wrangle_agent: ${unknown.join(', ')}.`, {
              isError: true,
            })
          }
          const role = typeof args.role === 'string' ? args.role : ''
          const workdir = typeof args.workdir === 'string' ? args.workdir : ''
          const prompt = typeof args.prompt === 'string' ? args.prompt : ''

          if (!role || !workdir || !prompt) {
            return makeTextResult(
              'Missing required arguments: role, workdir, and prompt must be non-empty strings.',
              { isError: true },
            )
          }

          if (args.resume !== undefined && typeof args.resume !== 'boolean') {
            return makeTextResult('Invalid argument: resume must be a boolean.', { isError: true })
          }
          if (args.resetSession !== undefined && typeof args.resetSession !== 'boolean') {
            return makeTextResult('Invalid argument: resetSession must be a boolean.', {
              isError: true,
            })
          }
          if (args.isolation !== undefined && typeof args.isolation !== 'string') {
            return makeTextResult('Invalid argument: isolation must be "none" or "worktree".', {
              isError: true,
            })
          }
          if (args.worktreeName !== undefined && typeof args.worktreeName !== 'string') {
            return makeTextResult('Invalid argument: worktreeName must be a string.', {
              isError: true,
            })
          }
          if (args.baseRef !== undefined && typeof args.baseRef !== 'string') {
            return makeTextResult('Invalid argument: baseRef must be a string.', {
              isError: true,
            })
          }
          if (args.keepWorktree !== undefined && typeof args.keepWorktree !== 'boolean') {
            return makeTextResult('Invalid argument: keepWorktree must be a boolean.', {
              isError: true,
            })
          }

          const taskArgs = parseTaskDispatchArgs(args)
          if (!taskArgs.ok) {
            return makeTextResult(taskArgs.error, { isError: true })
          }

          const resume = args.resume as boolean | undefined
          const resetSession = args.resetSession as boolean | undefined
          const isolation = args.isolation as IsolationMode | undefined
          const worktreeName = args.worktreeName as string | undefined
          const baseRef = args.baseRef as string | undefined
          const keepWorktree = args.keepWorktree as boolean | undefined

          const res = await executeWrangle(
            config,
            {
              role,
              workdir,
              prompt,
              resume,
              resetSession,
              isolation,
              worktreeName,
              baseRef,
              keepWorktree,
              taskId: taskArgs.taskId,
              taskTitle: taskArgs.taskTitle,
              fromSteps: taskArgs.fromSteps,
              contextFiles: taskArgs.contextFiles,
              handoffMode: taskArgs.handoffMode,
            },
            extra.signal,
          )
          return makeTextResult(`${formatHeader(res)}\n\n${res.output}`, {
            structuredContent: res as unknown as Record<string, unknown>,
          })
        }

        case 'wrangle_list_roles': {
          const unknown = findUnknownArgs(args, WRANGLE_LIST_ROLES_ALLOWED_ARGS)
          if (unknown.length > 0) {
            return makeTextResult(
              `Unknown argument(s) for wrangle_list_roles: ${unknown.join(', ')}.`,
              { isError: true },
            )
          }
          if (args.workdir !== undefined && typeof args.workdir !== 'string') {
            return makeTextResult('Invalid argument: workdir must be a string.', { isError: true })
          }
          const workdirArg = typeof args.workdir === 'string' ? args.workdir.trim() : ''
          let slotInfo:
            | {
                workdir: string
                stateDirName: string
                slots: Record<string, unknown>
                corruptedRecovered: boolean
              }
            | undefined
          let projectConventions: ProjectConventionsSummary | undefined
          let activeTasks:
            | Array<{
                taskId: string
                title: string
                status: string
                stepCount: number
                updatedAt: string
                handoffPath: string
              }>
            | undefined
          const protocolWarnings: string[] = []

          if (workdirArg) {
            const canonicalWorkdir = await resolveWorkdir(
              workdirArg,
              config.security.canonicalAllowedRoots,
            )
            const listed = await listSlots(canonicalWorkdir, config.security.canonicalAllowedRoots)
            slotInfo = {
              workdir: canonicalWorkdir,
              stateDirName: listed.stateDirName,
              slots: listed.slots,
              corruptedRecovered: listed.corruptedRecovered,
            }
            const doc = await discoverWranglerMd(
              canonicalWorkdir,
              config.security.canonicalAllowedRoots,
              { warnings: protocolWarnings },
            )
            projectConventions = summarizeProjectConventions(
              doc,
              config.defaults.maxWranglerMdChars,
            )
            const openTasks = await listTasks(
              canonicalWorkdir,
              config.security.canonicalAllowedRoots,
              { statusFilter: 'open' },
            )
            activeTasks = openTasks.tasks.slice(0, 10).map((t) => ({
              taskId: t.taskId,
              title: t.title,
              status: t.status,
              stepCount: t.stepCount,
              updatedAt: t.updatedAt,
              handoffPath: t.handoffPath,
            }))
          }

          const payload: Record<string, unknown> = {
            configPath: state.configPath,
            allowedRoots: config.security.allowedRoots,
            defaults: config.defaults,
            warnings: [...state.warnings, ...protocolWarnings],
            tools: config.tools.map((t) => ({
              name: t.name,
              command: t.command,
              description: t.description,
              promptVia: t.promptVia ?? 'argv',
              result: t.result,
            })),
            roles: config.roles,
            ...(slotInfo ? { workdirSlots: slotInfo } : {}),
            ...(projectConventions ? { projectConventions } : {}),
            ...(activeTasks ? { activeTasks } : {}),
          }

          return makeTextResult(JSON.stringify(payload, null, 2), {
            structuredContent: payload,
          })
        }

        case 'wrangle_check': {
          const unknown = findUnknownArgs(args, WRANGLE_CHECK_ALLOWED_ARGS)
          if (unknown.length > 0) {
            return makeTextResult(`Unknown argument(s) for wrangle_check: ${unknown.join(', ')}.`, {
              isError: true,
            })
          }
          const toolResults = await Promise.all(
            config.tools.map(async (tool) => {
              const probe = await probeToolBinary(tool, extra.signal)
              return { name: tool.name, ...probe }
            }),
          )
          const allOk = toolResults.every((r) => r.ok)
          const payload: Record<string, unknown> = {
            ok: allOk,
            configPath: state.configPath,
            warnings: state.warnings,
            tools: toolResults,
          }
          return makeTextResult(JSON.stringify(payload, null, 2), {
            structuredContent: payload,
          })
        }

        case 'wrangle_reset_slot': {
          const unknown = findUnknownArgs(args, WRANGLE_RESET_SLOT_ALLOWED_ARGS)
          if (unknown.length > 0) {
            return makeTextResult(
              `Unknown argument(s) for wrangle_reset_slot: ${unknown.join(', ')}.`,
              { isError: true },
            )
          }
          const workdirArg = typeof args.workdir === 'string' ? args.workdir : ''
          const sessionSlot = typeof args.sessionSlot === 'string' ? args.sessionSlot.trim() : ''
          if (!workdirArg || !sessionSlot) {
            return makeTextResult(
              'Missing required arguments: workdir and sessionSlot must be non-empty strings.',
              { isError: true },
            )
          }
          const canonicalWorkdir = await resolveWorkdir(
            workdirArg,
            config.security.canonicalAllowedRoots,
          )
          const cleared = await clearSlot(
            canonicalWorkdir,
            sessionSlot,
            extra.signal,
            config.security.canonicalAllowedRoots,
          )
          const payload: Record<string, unknown> = {
            workdir: canonicalWorkdir,
            sessionSlot,
            resolvedSlotKey: cleared.resolvedSlotKey,
            cleared: cleared.cleared,
            stateDirName: cleared.stateDirName,
          }
          return makeTextResult(JSON.stringify(payload, null, 2), {
            structuredContent: payload,
          })
        }

        case 'wrangle_worktree': {
          const unknown = findUnknownArgs(args, WRANGLE_WORKTREE_ALLOWED_ARGS)
          if (unknown.length > 0) {
            return makeTextResult(
              `Unknown argument(s) for wrangle_worktree: ${unknown.join(', ')}.`,
              { isError: true },
            )
          }
          const workdirArg = typeof args.workdir === 'string' ? args.workdir : ''
          const action = typeof args.action === 'string' ? args.action : ''
          if (!workdirArg || !action) {
            return makeTextResult(
              'Missing required arguments: workdir and action ("list" | "diff" | "cleanup") are required.',
              { isError: true },
            )
          }

          if (action === 'list') {
            const bad = (['worktreeName', 'force', 'deleteBranch', 'maxDiffChars'] as const).filter(
              (f) => args[f] !== undefined,
            )
            if (bad.length > 0) {
              return makeTextResult(
                `Parameter(s) ${bad.join(', ')} are not valid for action="list".`,
                { isError: true },
              )
            }
            const items = await listWorktrees(
              workdirArg,
              config.security.canonicalAllowedRoots,
              extra.signal,
            )
            const payload: Record<string, unknown> = { worktrees: items }
            return makeTextResult(JSON.stringify(payload, null, 2), {
              structuredContent: payload,
            })
          }

          if (action === 'diff') {
            const bad = (['force', 'deleteBranch'] as const).filter((f) => args[f] !== undefined)
            if (bad.length > 0) {
              return makeTextResult(
                `Parameter(s) ${bad.join(', ')} are only valid for action="cleanup" (got action="diff").`,
                { isError: true },
              )
            }
            const worktreeName = typeof args.worktreeName === 'string' ? args.worktreeName : ''
            if (!worktreeName) {
              return makeTextResult(
                'Missing required argument: worktreeName is required for action="diff".',
                { isError: true },
              )
            }
            if (args.maxDiffChars !== undefined && typeof args.maxDiffChars !== 'number') {
              return makeTextResult('Invalid argument: maxDiffChars must be an integer >= 200.', {
                isError: true,
              })
            }
            const result = await diffWorktree(
              workdirArg,
              config.security.canonicalAllowedRoots,
              worktreeName,
              {
                maxDiffChars: args.maxDiffChars as number | undefined,
                signal: extra.signal,
              },
            )
            return makeTextResult(JSON.stringify(result, null, 2), {
              structuredContent: result as unknown as Record<string, unknown>,
            })
          }

          if (action === 'cleanup') {
            if (args.maxDiffChars !== undefined) {
              return makeTextResult(
                'Parameter maxDiffChars is only valid for action="diff" (got action="cleanup").',
                { isError: true },
              )
            }
            const worktreeName = typeof args.worktreeName === 'string' ? args.worktreeName : ''
            if (!worktreeName) {
              return makeTextResult(
                'Missing required argument: worktreeName is required for action="cleanup".',
                { isError: true },
              )
            }
            if (args.force !== undefined && typeof args.force !== 'boolean') {
              return makeTextResult('Invalid argument: force must be a boolean.', {
                isError: true,
              })
            }
            if (args.deleteBranch !== undefined && typeof args.deleteBranch !== 'boolean') {
              return makeTextResult('Invalid argument: deleteBranch must be a boolean.', {
                isError: true,
              })
            }
            const result = await cleanupWorktree(
              workdirArg,
              config.security.canonicalAllowedRoots,
              worktreeName,
              {
                force: args.force as boolean | undefined,
                deleteBranch: args.deleteBranch as boolean | undefined,
                signal: extra.signal,
              },
            )
            return makeTextResult(JSON.stringify(result, null, 2), {
              structuredContent: result as unknown as Record<string, unknown>,
            })
          }

          return makeTextResult(
            `Invalid action "${action}". Expected one of: list, diff, cleanup.`,
            { isError: true },
          )
        }

        case 'wrangle_job': {
          const unknown = findUnknownArgs(args, WRANGLE_JOB_ALLOWED_ARGS)
          if (unknown.length > 0) {
            return makeTextResult(`Unknown argument(s) for wrangle_job: ${unknown.join(', ')}.`, {
              isError: true,
            })
          }
          const action = typeof args.action === 'string' ? args.action : ''
          const workdirArg = typeof args.workdir === 'string' ? args.workdir : ''
          if (!action || !workdirArg) {
            return makeTextResult(
              'Missing required arguments: action ("start" | "status" | "collect" | "cancel" | "list") and workdir are required.',
              { isError: true },
            )
          }

          if (!['start', 'status', 'collect', 'cancel', 'list'].includes(action)) {
            return makeTextResult(
              `Invalid action "${action}". Expected one of: start, status, collect, cancel, list.`,
              { isError: true },
            )
          }

          const startOnlyFields = [
            'role',
            'prompt',
            'resume',
            'resetSession',
            'isolation',
            'worktreeName',
            'baseRef',
            'keepWorktree',
            'taskId',
            'taskTitle',
            'fromSteps',
            'contextFiles',
            'handoffMode',
          ] as const

          if (action !== 'start') {
            const bad = startOnlyFields.filter((f) => args[f] !== undefined)
            if (bad.length > 0) {
              return makeTextResult(
                `Parameter(s) ${bad.join(', ')} are only valid for action="start" (got action="${action}").`,
                { isError: true },
              )
            }
          }

          if ((action === 'start' || action === 'list') && args.jobId !== undefined) {
            return makeTextResult(
              `Parameter jobId is not valid for action="${action}".`,
              { isError: true },
            )
          }

          if ((action === 'status' || action === 'collect' || action === 'cancel')) {
            if (typeof args.jobId !== 'string' || args.jobId.trim().length === 0) {
              return makeTextResult(
                `Missing required argument: jobId must be a non-empty string for action="${action}".`,
                { isError: true },
              )
            }
          }

          if (action !== 'status' && action !== 'collect' && args.waitMs !== undefined) {
            return makeTextResult(
              `Parameter waitMs is only valid for action="status" or action="collect" (got action="${action}").`,
              { isError: true },
            )
          }
          if (args.waitMs !== undefined) {
            if (
              typeof args.waitMs !== 'number' ||
              !Number.isInteger(args.waitMs) ||
              args.waitMs < 0 ||
              args.waitMs > 60_000
            ) {
              return makeTextResult(
                'Invalid argument: waitMs must be an integer between 0 and 60000.',
                { isError: true },
              )
            }
          }

          if (action !== 'list' && args.statusFilter !== undefined) {
            return makeTextResult(
              `Parameter statusFilter is only valid for action="list" (got action="${action}").`,
              { isError: true },
            )
          }
          if (args.statusFilter !== undefined) {
            if (
              args.statusFilter !== 'all' &&
              args.statusFilter !== 'active' &&
              args.statusFilter !== 'terminal'
            ) {
              return makeTextResult(
                'Invalid argument: statusFilter must be "all", "active", or "terminal".',
                { isError: true },
              )
            }
          }

          if (action === 'start') {
            const role = typeof args.role === 'string' ? args.role : ''
            const prompt = typeof args.prompt === 'string' ? args.prompt : ''
            if (!role || !prompt) {
              return makeTextResult(
                'Missing required arguments for action="start": role and prompt must be non-empty strings.',
                { isError: true },
              )
            }
            if (args.resume !== undefined && typeof args.resume !== 'boolean') {
              return makeTextResult('Invalid argument: resume must be a boolean.', { isError: true })
            }
            if (args.resetSession !== undefined && typeof args.resetSession !== 'boolean') {
              return makeTextResult('Invalid argument: resetSession must be a boolean.', {
                isError: true,
              })
            }
            if (args.isolation !== undefined && typeof args.isolation !== 'string') {
              return makeTextResult(
                'Invalid argument: isolation must be "none" or "worktree".',
                { isError: true },
              )
            }
            if (args.worktreeName !== undefined && typeof args.worktreeName !== 'string') {
              return makeTextResult('Invalid argument: worktreeName must be a string.', {
                isError: true,
              })
            }
            if (args.baseRef !== undefined && typeof args.baseRef !== 'string') {
              return makeTextResult('Invalid argument: baseRef must be a string.', {
                isError: true,
              })
            }
            if (args.keepWorktree !== undefined && typeof args.keepWorktree !== 'boolean') {
              return makeTextResult('Invalid argument: keepWorktree must be a boolean.', {
                isError: true,
              })
            }

            const taskArgs = parseTaskDispatchArgs(args)
            if (!taskArgs.ok) {
              return makeTextResult(taskArgs.error, { isError: true })
            }

            const started = await startJob(
              config,
              {
                role,
                workdir: workdirArg,
                prompt,
                resume: args.resume as boolean | undefined,
                resetSession: args.resetSession as boolean | undefined,
                isolation: args.isolation as IsolationMode | undefined,
                worktreeName: args.worktreeName as string | undefined,
                baseRef: args.baseRef as string | undefined,
                keepWorktree: args.keepWorktree as boolean | undefined,
                taskId: taskArgs.taskId,
                taskTitle: taskArgs.taskTitle,
                fromSteps: taskArgs.fromSteps,
                contextFiles: taskArgs.contextFiles,
                handoffMode: taskArgs.handoffMode,
              },
              {
                configPath: state.configPath,
                signal: extra.signal,
              },
            )
            const payload: Record<string, unknown> = {
              jobId: started.jobId,
              status: started.status,
              ...(started.worktreeName ? { worktreeName: started.worktreeName } : {}),
              ...(started.branch ? { branch: started.branch } : {}),
              logPath: started.logPath,
              job: started.job,
            }
            return makeTextResult(JSON.stringify(payload, null, 2), {
              structuredContent: payload,
            })
          }

          const allowedRoots = config.security.canonicalAllowedRoots
          const canonicalWorkdir = await resolveWorkdir(workdirArg, allowedRoots)

          if (action === 'list') {
            const statusFilter = (args.statusFilter as JobStatusFilter | undefined) ?? 'all'
            const listed = await listJobs(canonicalWorkdir, allowedRoots, {
              statusFilter,
              reconcile: true,
              signal: extra.signal,
            })
            const payload: Record<string, unknown> = {
              workdir: canonicalWorkdir,
              statusFilter,
              jobs: listed.jobs,
            }
            return makeTextResult(JSON.stringify(payload, null, 2), {
              structuredContent: payload,
            })
          }

          const jobId = (args.jobId as string).trim()

          if (action === 'status') {
            const waitMs = (args.waitMs as number | undefined) ?? 0
            const job = await waitForJob(canonicalWorkdir, allowedRoots, jobId, {
              timeoutMs: waitMs,
              signal: extra.signal,
            })
            if (!job) {
              return makeTextResult(
                `Job "${jobId}" not found for workdir "${canonicalWorkdir}".`,
                { isError: true },
              )
            }
            const payload: Record<string, unknown> = { job }
            return makeTextResult(JSON.stringify(payload, null, 2), {
              structuredContent: payload,
            })
          }

          if (action === 'collect') {
            const waitMs = (args.waitMs as number | undefined) ?? 0
            const job = await waitForJob(canonicalWorkdir, allowedRoots, jobId, {
              timeoutMs: waitMs,
              signal: extra.signal,
            })
            if (!job) {
              return makeTextResult(
                `Job "${jobId}" not found for workdir "${canonicalWorkdir}".`,
                { isError: true },
              )
            }

            if (!isTerminalJobStatus(job.status)) {
              const payload: Record<string, unknown> = { ready: false, job }
              return makeTextResult(JSON.stringify(payload, null, 2), {
                structuredContent: payload,
              })
            }

            if (job.status === 'succeeded') {
              const header = formatJobCollectHeader(job)
              const body = job.summary ?? ''
              const payload: Record<string, unknown> = {
                ready: true,
                jobId: job.jobId,
                status: job.status,
                role: job.role,
                tool: job.tool,
                access: job.access,
                sessionSlot: job.sessionSlot,
                sessionId: job.sessionId ?? '',
                reusedSession: job.reusedSession ?? false,
                resumeFallback: job.resumeFallback ?? false,
                truncated: job.truncated ?? false,
                durationMs: job.durationMs ?? 0,
                ...(job.reportPath ? { reportPath: job.reportPath } : {}),
                ...(job.verification ? { verification: job.verification } : {}),
                summary: body,
                job,
              }
              return makeTextResult(`${header}\n\n${body}`, {
                structuredContent: payload,
              })
            }

            // failed / timed_out / cancelled
            const errorPayload: Record<string, unknown> = {
              ready: true,
              jobId: job.jobId,
              status: job.status,
              error: job.error ?? `Job ended with status "${job.status}"`,
              logPath: job.logPath,
              ...(job.reportPath ? { reportPath: job.reportPath } : {}),
              ...(job.exitCode !== undefined ? { exitCode: job.exitCode } : {}),
              ...(job.verification ? { verification: job.verification } : {}),
              job,
            }
            const lines = [
              `[wrangle-job jobId=${job.jobId} status=${job.status} role=${job.role} tool=${job.tool}]`,
              `Error: ${errorPayload.error as string}`,
              `Log: ${job.logPath}`,
            ]
            if (job.reportPath) {
              lines.push(`Report: ${job.reportPath}`)
            }
            if (job.verification) {
              lines.push(
                `Worktree: ${job.verification.worktreeName ?? '(none)'} (changed=${job.verification.changedFilesCount}, untracked=${job.verification.untrackedFilesCount})`,
              )
            }
            return makeTextResult(lines.join('\n'), {
              isError: true,
              structuredContent: errorPayload,
            })
          }

          // cancel
          const cancelled = await cancelJob(canonicalWorkdir, allowedRoots, jobId, extra.signal)
          const payload: Record<string, unknown> = {
            job: cancelled.job,
            alreadyTerminal: cancelled.alreadyTerminal,
          }
          return makeTextResult(JSON.stringify(payload, null, 2), {
            structuredContent: payload,
          })
        }

        case 'wrangle_task': {
          const unknown = findUnknownArgs(args, WRANGLE_TASK_ALLOWED_ARGS)
          if (unknown.length > 0) {
            return makeTextResult(`Unknown argument(s) for wrangle_task: ${unknown.join(', ')}.`, {
              isError: true,
            })
          }

          const action = typeof args.action === 'string' ? args.action.trim() : ''
          const workdirArg = typeof args.workdir === 'string' ? args.workdir.trim() : ''
          if (!action || !workdirArg) {
            return makeTextResult(
              'Missing required arguments: action and workdir must be non-empty strings.',
              { isError: true },
            )
          }
          if (!['create', 'list', 'get', 'update', 'close'].includes(action)) {
            return makeTextResult(
              `Invalid action "${action}". Expected one of: create, list, get, update, close.`,
              { isError: true },
            )
          }

          const allowedRoots = config.security.canonicalAllowedRoots

          if (action === 'create') {
            const title = typeof args.title === 'string' ? args.title.trim() : ''
            if (!title) {
              return makeTextResult(
                'Missing required argument for action="create": title must be a non-empty string.',
                { isError: true },
              )
            }
            if (args.taskId !== undefined && typeof args.taskId !== 'string') {
              return makeTextResult('Invalid argument: taskId must be a string.', { isError: true })
            }
            if (args.brief !== undefined && typeof args.brief !== 'string') {
              return makeTextResult('Invalid argument: brief must be a string.', { isError: true })
            }
            const created = await createTask({
              workdir: workdirArg,
              allowedRoots,
              title,
              taskId: args.taskId as string | undefined,
              brief: args.brief as string | undefined,
              signal: extra.signal,
            })
            const payload: Record<string, unknown> = {
              task: created.task,
              taskDir: created.paths.taskDir,
              briefPath: created.paths.briefPath,
              handoffPath: created.paths.handoffPath,
              timelinePath: created.paths.timelinePath,
            }
            return makeTextResult(JSON.stringify(payload, null, 2), {
              structuredContent: payload,
            })
          }

          if (action === 'list') {
            const rawFilter = args.statusFilter
            if (
              rawFilter !== undefined &&
              rawFilter !== 'all' &&
              rawFilter !== 'open' &&
              rawFilter !== 'blocked' &&
              rawFilter !== 'completed' &&
              rawFilter !== 'archived'
            ) {
              return makeTextResult(
                'Invalid argument: statusFilter must be "all", "open", "blocked", "completed", or "archived".',
                { isError: true },
              )
            }
            const listed = await listTasks(workdirArg, allowedRoots, {
              statusFilter: (rawFilter as TaskStatusFilter | undefined) ?? 'all',
            })
            const payload: Record<string, unknown> = {
              workdir: listed.workdir,
              statusFilter: rawFilter ?? 'all',
              tasks: listed.tasks,
            }
            return makeTextResult(JSON.stringify(payload, null, 2), {
              structuredContent: payload,
            })
          }

          const taskId = typeof args.taskId === 'string' ? args.taskId.trim() : ''
          if (!taskId) {
            return makeTextResult(
              `Missing required argument: taskId must be a non-empty string for action="${action}".`,
              { isError: true },
            )
          }

          if (action === 'get') {
            if (args.includeBrief !== undefined && typeof args.includeBrief !== 'boolean') {
              return makeTextResult('Invalid argument: includeBrief must be a boolean.', { isError: true })
            }
            if (args.includeHandoff !== undefined && typeof args.includeHandoff !== 'boolean') {
              return makeTextResult('Invalid argument: includeHandoff must be a boolean.', { isError: true })
            }
            if (args.includeTimeline !== undefined && typeof args.includeTimeline !== 'boolean') {
              return makeTextResult('Invalid argument: includeTimeline must be a boolean.', { isError: true })
            }
            if (
              args.step !== undefined &&
              (typeof args.step !== 'number' || !Number.isInteger(args.step) || args.step < 1)
            ) {
              return makeTextResult('Invalid argument: step must be a positive integer.', { isError: true })
            }
            const found = await getTask(workdirArg, allowedRoots, taskId, {
              includeBrief: (args.includeBrief as boolean | undefined) ?? true,
              includeHandoff: (args.includeHandoff as boolean | undefined) ?? true,
              includeTimeline: (args.includeTimeline as boolean | undefined) ?? false,
              step: args.step as number | undefined,
            })
            if (!found) {
              return makeTextResult(`Task "${taskId}" not found.`, { isError: true })
            }
            const payload: Record<string, unknown> = {
              task: found.task,
              taskDir: found.paths.taskDir,
              briefPath: found.paths.briefPath,
              handoffPath: found.paths.handoffPath,
              timelinePath: found.paths.timelinePath,
              ...(found.brief !== undefined ? { brief: found.brief } : {}),
              ...(found.handoff !== undefined ? { handoff: found.handoff } : {}),
              ...(found.timeline !== undefined ? { timeline: found.timeline } : {}),
              ...(found.stepPath !== undefined ? { stepPath: found.stepPath } : {}),
              ...(found.stepContent !== undefined ? { stepContent: found.stepContent } : {}),
            }
            return makeTextResult(JSON.stringify(payload, null, 2), {
              structuredContent: payload,
            })
          }

          if (action === 'update') {
            if (args.note !== undefined && typeof args.note !== 'string') {
              return makeTextResult('Invalid argument: note must be a string.', { isError: true })
            }
            if (args.brief !== undefined && typeof args.brief !== 'string') {
              return makeTextResult('Invalid argument: brief must be a string.', { isError: true })
            }
            if (args.status !== undefined && args.status !== 'open' && args.status !== 'blocked') {
              return makeTextResult(
                'Invalid argument: status for action="update" must be "open" or "blocked". Use action="close" for completed/archived.',
                { isError: true },
              )
            }
            if (args.note === undefined && args.brief === undefined && args.status === undefined) {
              return makeTextResult(
                'Missing update fields: provide at least one of note, brief, or status.',
                { isError: true },
              )
            }
            const updated = await updateTask(workdirArg, allowedRoots, taskId, {
              note: args.note as string | undefined,
              appendBrief: args.brief as string | undefined,
              status: args.status as 'open' | 'blocked' | undefined,
              signal: extra.signal,
            })
            const payload: Record<string, unknown> = {
              task: updated.task,
              handoffPath: updated.paths.handoffPath,
              timelinePath: updated.paths.timelinePath,
            }
            return makeTextResult(JSON.stringify(payload, null, 2), {
              structuredContent: payload,
            })
          }

          // close
          if (args.status !== undefined && args.status !== 'completed' && args.status !== 'archived') {
            return makeTextResult(
              'Invalid argument: status for action="close" must be "completed" or "archived".',
              { isError: true },
            )
          }
          if (args.note !== undefined && typeof args.note !== 'string') {
            return makeTextResult('Invalid argument: note must be a string.', { isError: true })
          }
          const closed = await closeTask(workdirArg, allowedRoots, taskId, {
            status: (args.status as 'completed' | 'archived' | undefined) ?? 'completed',
            note: args.note as string | undefined,
            signal: extra.signal,
          })
          const payload: Record<string, unknown> = {
            task: closed.task,
            handoffPath: closed.paths.handoffPath,
            timelinePath: closed.paths.timelinePath,
          }
          return makeTextResult(JSON.stringify(payload, null, 2), {
            structuredContent: payload,
          })
        }

        default:
          return makeTextResult(`Unknown tool: "${name}"`, { isError: true })
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      return makeTextResult(message, { isError: true })
    }
  })

  return server
}

function parseMcpCliArgs(argv: string[]): { configPath?: string } {
  let configPath: string | undefined
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--config' && argv[i + 1]) {
      configPath = argv[++i]
    }
  }
  return { configPath }
}

export async function startWranglerMcpServer(
  options: CreateMcpServerOptions = {},
): Promise<Server> {
  const server = createWranglerMcpServer(options)
  const transport = new StdioServerTransport()
  await server.connect(transport)
  return server
}

function isDirectEntrypoint(): boolean {
  const argv1 = process.argv[1]
  if (!argv1) return false
  try {
    const selfPath = realpathSync(fileURLToPath(import.meta.url))
    const invokedPath = realpathSync(path.resolve(argv1))
    return process.platform === 'win32'
      ? selfPath.toLowerCase() === invokedPath.toLowerCase()
      : selfPath === invokedPath
  } catch {
    return false
  }
}

if (isDirectEntrypoint()) {
  const { configPath } = parseMcpCliArgs(process.argv.slice(2))
  startWranglerMcpServer({ explicitConfigPath: configPath }).catch((err) => {
    console.error(
      '[agent-wrangler-mcp] Fatal startup error:',
      err instanceof Error ? err.message : String(err),
    )
    process.exit(1)
  })
}

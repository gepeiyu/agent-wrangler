import type {
  DefineToolFn,
  DshHostContext,
  DshToolDefinitionSpec,
  DshToolRunContext,
} from './dsh-compat.d.js'
import type { PluginConfig, WrangleOutput } from './types.js'
import { buildWrangleDescription, formatHeader } from './description.js'
import { runTool } from './run-tool.js'
import {
  STATE_DIR_NAME,
  commitSlot,
  readSlot,
  withSlotLock,
  withWorkdirSemaphore,
} from './session-store.js'
import { resolveWorkdir } from './workdir.js'

const NL = '\n'

export interface WrangleArgs {
  role: string
  workdir: string
  prompt: string
  resume?: boolean
  resetSession?: boolean
}

export async function executeWrangle(
  config: PluginConfig,
  args: WrangleArgs,
  signal?: AbortSignal,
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

  const workdir = await resolveWorkdir(args.workdir, config.security.canonicalAllowedRoots)

  return withWorkdirSemaphore(workdir, config.defaults.maxConcurrentPerWorkdir, signal, () =>
    withSlotLock(workdir, role.sessionSlot, signal, async () => {
      const { record: slot, corruptedRecovered } = await readSlot(workdir, role.sessionSlot)
      const wantResume = !args.resetSession && (args.resume ?? config.defaults.resume)
      const canResume =
        wantResume &&
        !!slot &&
        slot.tool === role.tool &&
        slot.access === role.access &&
        !!slot.sessionId

      const dispatch = (sessionId?: string) =>
        runTool(tool, config.defaults, {
          prompt: args.prompt,
          cwd: workdir,
          access: role.access,
          sessionId,
          signal,
        })

      const t0 = Date.now()
      let run = await dispatch(canResume ? slot!.sessionId : undefined)
      let resumeFallback = false
      if (canResume && run.resumeFailed) {
        resumeFallback = true
        run = await dispatch(undefined)
      }

      const reused = canResume && !resumeFallback
      // Only carry forward the previous ID when the session was actually resumed.
      // Otherwise (new session / reset / fallback), clear the slot if ID extraction failed.
      const sessionId = run.sessionId ?? (reused ? slot!.sessionId : '')
      const now = new Date().toISOString()

      const { createdDir } = await commitSlot(
        workdir,
        role.sessionSlot,
        sessionId
          ? {
              tool: role.tool,
              access: role.access,
              sessionId,
              createdAt: reused ? slot!.createdAt : now,
              lastUsedAt: now,
            }
          : null,
      )

      const notices: string[] = []
      if (corruptedRecovered) {
        notices.push(
          `[notice] Corrupted ${STATE_DIR_NAME}/sessions.json was backed up to sessions.json.bak and reset.`,
        )
      }
      if (createdDir) {
        notices.push(
          `[notice] Created ${STATE_DIR_NAME}/ in workdir. Consider adding "${STATE_DIR_NAME}/" to .gitignore.`,
        )
      }
      if (run.readonlyViolations && run.readonlyViolations.length > 0) {
        notices.push(
          `[warning] Readonly role "${role.name}" (${role.tool}) modified workspace files: ${run.readonlyViolations.join(', ')}`,
        )
      }

      const outputText =
        notices.length > 0 ? `${notices.join(NL)}${NL}${NL}${run.text}` : run.text

      return {
        output: outputText,
        tool: role.tool,
        role: role.name,
        access: role.access,
        sessionSlot: role.sessionSlot,
        sessionId,
        reusedSession: reused,
        resumeFallback,
        truncated: run.truncated,
        durationMs: Date.now() - t0,
      }
    }),
  )
}

export function createWrangleToolSpec(
  config: PluginConfig,
): DshToolDefinitionSpec<WrangleArgs, WrangleOutput> {
  return {
    name: 'wrangle_agent',
    description: buildWrangleDescription(config),
    isConcurrencySafe: () => true,
    parameters: {
      role: {
        type: 'string',
        required: true,
        enum: config.roles.map((r) => r.name),
        description: '角色名，须在配置中存在',
      },
      workdir: {
        type: 'string',
        required: true,
        description: '项目目录绝对路径，必须位于 security.allowedRoots 内',
      },
      prompt: {
        type: 'string',
        required: true,
        description: '发给外部 Agent 的指令，需自包含（外部 Agent 看不到当前对话）',
      },
      resume: {
        type: 'boolean',
        description: '是否尝试恢复槽位既有会话，缺省遵循 defaults.resume',
      },
      resetSession: {
        type: 'boolean',
        description: '强制开启新会话并覆盖当前槽位',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          output: { type: 'string', required: true },
          tool: { type: 'string', required: true },
          role: { type: 'string', required: true },
          access: { type: 'string', required: true, enum: ['readonly', 'write'] },
          sessionSlot: { type: 'string', required: true },
          sessionId: { type: 'string', required: true },
          reusedSession: { type: 'boolean', required: true },
          resumeFallback: { type: 'boolean', required: true },
          truncated: { type: 'boolean', required: true },
          durationMs: { type: 'number', required: true },
        },
      },
      render: (_args: WrangleArgs, v: WrangleOutput) => [
        { type: 'text', text: `${formatHeader(v)}${NL}${NL}${v.output}` },
      ],
      presentationMeta: (_args: WrangleArgs, v: WrangleOutput) => ({
        role: v.role,
        tool: v.tool,
        access: v.access,
        sessionSlot: v.sessionSlot,
        sessionId: v.sessionId,
        reusedSession: v.reusedSession,
        resumeFallback: v.resumeFallback,
        durationMs: v.durationMs,
      }),
    },
    async execute(args: WrangleArgs, exec: DshToolRunContext): Promise<WrangleOutput> {
      return executeWrangle(config, args, exec.signal)
    },
    presentCall: (args: WrangleArgs) => ({
      card: 'generic',
      title: `Wrangle Agent (${args.role})`,
      kind: 'other',
      rawInput: {
        role: args.role,
        workdir: args.workdir,
        resume: args.resume,
        resetSession: args.resetSession,
      },
    }),
    presentResult: (args: WrangleArgs, result) => {
      const meta = result.meta as Partial<WrangleOutput> | undefined
      const suffix = meta?.tool
        ? `${meta.role ?? args.role} · ${meta.tool}${meta.reusedSession ? ' (resumed)' : ''}`
        : args.role
      return {
        card: 'generic',
        title: result.isError ? `Wrangle Agent Failed (${suffix})` : `Wrangle Agent (${suffix})`,
        content: result.content,
      }
    },
  }
}

async function resolveDefineTool(override?: DefineToolFn): Promise<DefineToolFn> {
  if (override) return override
  const modName = '@deepseek-ai/dsh-tools'
  const mod = (await import(modName)) as { defineTool?: DefineToolFn }
  if (typeof mod.defineTool !== 'function') {
    throw new Error('@deepseek-ai/dsh-tools does not export defineTool')
  }
  return mod.defineTool
}

export async function registerWrangleTool(
  ctx: DshHostContext,
  config: PluginConfig,
  defineToolOverride?: DefineToolFn,
): Promise<() => void> {
  const defineTool = await resolveDefineTool(defineToolOverride)
  const definition = defineTool(createWrangleToolSpec(config))
  return ctx.tools.register(definition)
}

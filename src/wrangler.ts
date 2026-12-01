import type { WranglerConfig, WrangleOutput } from './types.js'
import { runTool } from './run-tool.js'
import {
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
  config: WranglerConfig,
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
      const { record: slot, corruptedRecovered, stateDirName } = await readSlot(
        workdir,
        role.sessionSlot,
      )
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

      const { createdDir, stateDirName: committedDirName } = await commitSlot(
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
          `[notice] Corrupted ${stateDirName}/sessions.json was backed up to sessions.json.bak and reset.`,
        )
      }
      if (createdDir) {
        notices.push(
          `[notice] Created ${committedDirName}/ in workdir. Consider adding "${committedDirName}/" to .gitignore.`,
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

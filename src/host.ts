import type { DefineToolFn, DshHostContext } from './dsh-compat.d.js'
import {
  ConfigNotFoundError,
  ConfigValidationError,
  loadConfig,
  resolveConfigPath,
} from './config.js'
import { probeAllBinaries } from './probe.js'
import {
  WRANGLER_RPC_CHANNEL,
  createWranglerRpcHandler,
  type HostStateSnapshot,
} from './rpc.js'
import { registerWrangleTool } from './wrangle-tool.js'

export const name = 'dsh-agent-wrangler'
export const inject = ['tools'] as const

export interface HostApplyOptions {
  configPath?: string
  defineTool?: DefineToolFn
  skipStartupProbe?: boolean
}

export async function apply(ctx: DshHostContext, options: HostApplyOptions = {}): Promise<void> {
  const initialConfigPath = await resolveConfigPath(options.configPath)

  let snapshot: HostStateSnapshot = {
    status: 'unconfigured',
    configPath: initialConfigPath,
    raw: null,
    config: null,
    issues: [],
    warnings: [],
  }

  let activeToolDisposer: (() => void) | null = null

  const disposeCurrentTool = () => {
    if (activeToolDisposer) {
      try {
        activeToolDisposer()
      } finally {
        activeToolDisposer = null
      }
    }
  }

  const activateValidConfig = async (loaded: {
    configPath: string
    raw: NonNullable<HostStateSnapshot['raw']>
    config: NonNullable<HostStateSnapshot['config']>
    warnings: string[]
  }) => {
    disposeCurrentTool()
    activeToolDisposer = await registerWrangleTool(ctx, loaded.config, options.defineTool)
    snapshot = {
      status: 'ready',
      configPath: loaded.configPath,
      raw: loaded.raw,
      config: loaded.config,
      issues: [],
      warnings: loaded.warnings,
    }
    for (const warning of loaded.warnings) {
      ctx.logger.warn(`[dsh-agent-wrangler] ${warning}`)
    }
    ctx.logger.info(
      `[dsh-agent-wrangler] registered wrangle_agent with ${loaded.config.tools.length} tool(s) and ${loaded.config.roles.length} role(s)`,
    )
    if (!options.skipStartupProbe) {
      void probeAllBinaries(loaded.config, ctx.logger).catch((err) => {
        ctx.logger.warn(
          `[dsh-agent-wrangler] startup binary probe failed: ${err instanceof Error ? err.message : String(err)}`,
        )
      })
    }
  }

  // Initial load: never crash the DSH host when unconfigured or invalid so
  // the Settings -> Agent Wrangler UI remains reachable to initialize/repair config.
  try {
    const loaded = await loadConfig(options.configPath)
    await activateValidConfig(loaded)
  } catch (err) {
    if (err instanceof ConfigNotFoundError) {
      snapshot = {
        status: 'unconfigured',
        configPath: err.configPath,
        raw: null,
        config: null,
        issues: [],
        warnings: [],
      }
      ctx.logger.info(
        `[dsh-agent-wrangler] config not found at ${err.configPath}. Open Settings -> Agent Wrangler or run "dsh-agent-wrangler init" to configure.`,
      )
    } else if (err instanceof ConfigValidationError) {
      snapshot = {
        status: 'invalid',
        configPath: initialConfigPath,
        raw: null,
        config: null,
        issues: err.issues,
        warnings: [],
      }
      ctx.logger.error(`[dsh-agent-wrangler] ${err.message}`)
    } else {
      const msg = err instanceof Error ? err.message : String(err)
      snapshot = {
        status: 'invalid',
        configPath: initialConfigPath,
        raw: null,
        config: null,
        issues: [{ path: '$', message: msg }],
        warnings: [],
      }
      ctx.logger.error(`[dsh-agent-wrangler] failed to load config: ${msg}`)
    }
  }

  // Ensure the registered tool is released when the plugin fiber disposes.
  ctx.effect(() => () => {
    disposeCurrentTool()
  }, 'dsh-agent-wrangler:tool')

  // Mount loopback-only /wrangler RPC channel whenever ctx.connection is present.
  const rpcHandler = createWranglerRpcHandler({
    getSnapshot: () => snapshot,
    onConfigSaved: async (saved) => {
      await activateValidConfig(saved)
    },
  })

  const mountRpc = (connection: NonNullable<DshHostContext['connection']>) => {
    connection.rpc.handle(WRANGLER_RPC_CHANNEL, rpcHandler, { authority: 'loopback' })
  }

  const immediateConn = ctx.get('connection')
  if (immediateConn) {
    mountRpc(immediateConn)
  } else if (typeof ctx.inject === 'function') {
    ctx.inject(['connection'], (connCtx) => {
      const conn = connCtx.get('connection')
      if (conn) mountRpc(conn)
    })
  }
}

export {
  loadConfig,
  saveConfig,
  validateConfig,
  resolveConfigPath,
  ConfigValidationError,
  ConfigNotFoundError,
} from './config.js'
export { buildWrangleDescription, lintDescriptions, formatHeader } from './description.js'
export { TOOL_PRESETS, DEFAULT_ROLES, createStarterConfig } from './presets.js'
export { runTool } from './run-tool.js'
export { executeWrangle, createWrangleToolSpec, registerWrangleTool } from './wrangle-tool.js'
export { probeToolBinary, probeAllBinaries, testToolRoundtrip } from './probe.js'
export { resolveWorkdir } from './workdir.js'
export { createWranglerRpcHandler, WRANGLER_RPC_CHANNEL } from './rpc.js'
export * from './types.js'

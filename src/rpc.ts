import type {
  DshConnectionRpcHandler,
  DshRpcResult,
} from './dsh-compat.d.js'
import type {
  HostConfigStatus,
  PluginConfig,
  RawPluginConfig,
  ToolConfig,
  ValidationIssue,
  WranglerPreviewResponse,
  WranglerRpcStateResponse,
} from './types.js'
import { ConfigValidationError, saveConfig, validateConfig } from './config.js'
import { buildWrangleDescription, lintDescriptions } from './description.js'
import { DEFAULT_ROLES, TOOL_PRESETS } from './presets.js'
import { probeToolBinary, testToolRoundtrip } from './probe.js'

export const WRANGLER_RPC_CHANNEL = '/wrangler'

export interface HostStateSnapshot {
  status: HostConfigStatus
  configPath: string
  raw: RawPluginConfig | null
  config: PluginConfig | null
  issues: ValidationIssue[]
  warnings: string[]
}

export interface WranglerRpcDeps {
  getSnapshot: () => HostStateSnapshot
  onConfigSaved: (saved: {
    configPath: string
    raw: RawPluginConfig
    config: PluginConfig
    warnings: string[]
  }) => Promise<void>
}

function ok<T>(value: T): DshRpcResult<T> {
  return { ok: true, value }
}

function fail(code: string, message: string, details?: unknown): DshRpcResult<never> {
  return { ok: false, error: { code, message, ...(details !== undefined ? { details } : {}) } }
}

function buildStateResponse(snap: HostStateSnapshot): WranglerRpcStateResponse {
  const descriptionPreview = snap.config ? buildWrangleDescription(snap.config) : ''
  const descriptionHints = snap.raw ? lintDescriptions(snap.raw) : []
  return {
    status: snap.status,
    configPath: snap.configPath,
    config: snap.raw ? structuredClone(snap.raw) : null,
    issues: snap.issues,
    warnings: snap.warnings,
    descriptionPreview,
    descriptionHints,
    presets: structuredClone(TOOL_PRESETS),
    defaultRoles: structuredClone(DEFAULT_ROLES),
    platform: process.platform,
  }
}

export function createWranglerRpcHandler(deps: WranglerRpcDeps): DshConnectionRpcHandler {
  return async (endpoint, payload, signal) => {
    try {
      switch (endpoint) {
        case 'getState': {
          return ok(buildStateResponse(deps.getSnapshot()))
        }

        case 'preview': {
          const body = (payload ?? {}) as { config?: unknown }
          const rawCandidate = body.config
          try {
            const { config, warnings } = await validateConfig(rawCandidate, {
              skipFilesystemCheck: true,
            })
            const response: WranglerPreviewResponse = {
              valid: true,
              issues: [],
              warnings,
              descriptionPreview: buildWrangleDescription(config),
              descriptionHints: lintDescriptions(rawCandidate as RawPluginConfig),
            }
            return ok(response)
          } catch (err) {
            if (err instanceof ConfigValidationError) {
              const partialRaw =
                rawCandidate && typeof rawCandidate === 'object'
                  ? (rawCandidate as Partial<RawPluginConfig>)
                  : {}
              const safeTools = Array.isArray(partialRaw.tools) ? partialRaw.tools : []
              const safeRoles = Array.isArray(partialRaw.roles) ? partialRaw.roles : []
              const response: WranglerPreviewResponse = {
                valid: false,
                issues: err.issues,
                warnings: [],
                descriptionPreview:
                  safeTools.length > 0 && safeRoles.length > 0
                    ? buildWrangleDescription({ tools: safeTools, roles: safeRoles })
                    : '',
                descriptionHints: lintDescriptions({ tools: safeTools, roles: safeRoles }),
              }
              return ok(response)
            }
            throw err
          }
        }

        case 'saveConfig': {
          const body = (payload ?? {}) as { config?: RawPluginConfig }
          if (!body.config || typeof body.config !== 'object') {
            return fail('INVALID_ARGS', 'Missing config object in saveConfig payload')
          }
          const snap = deps.getSnapshot()
          try {
            const { configPath, config, warnings } = await saveConfig(body.config, snap.configPath)
            await deps.onConfigSaved({ configPath, raw: body.config, config, warnings })
            return ok(buildStateResponse(deps.getSnapshot()))
          } catch (err) {
            if (err instanceof ConfigValidationError) {
              return fail('VALIDATION_ERROR', err.message, { issues: err.issues })
            }
            throw err
          }
        }

        case 'probeTool': {
          const body = (payload ?? {}) as { tool?: ToolConfig }
          if (!body.tool || typeof body.tool !== 'object' || !body.tool.command) {
            return fail('INVALID_ARGS', 'Missing tool definition with command')
          }
          const result = await probeToolBinary(body.tool, signal)
          return ok(result)
        }

        case 'testTool': {
          const body = (payload ?? {}) as { tool?: ToolConfig }
          if (!body.tool || typeof body.tool !== 'object') {
            return fail('INVALID_ARGS', 'Missing tool definition in testTool payload')
          }
          const snap = deps.getSnapshot()
          const defaults = snap.config?.defaults ?? {
            resume: true,
            timeoutMs: 180_000,
            maxOutputChars: 20_000,
            maxConcurrentPerWorkdir: 4,
          }
          const result = await testToolRoundtrip(body.tool, defaults, signal)
          return ok(result)
        }

        default:
          return fail('NOT_FOUND', `Unknown wrangler RPC endpoint: ${endpoint}`)
      }
    } catch (err) {
      return fail('INTERNAL', err instanceof Error ? err.message : String(err))
    }
  }
}

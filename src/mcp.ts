#!/usr/bin/env node
import { realpathSync } from 'node:fs'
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
  getConfigMtimeMs,
  loadConfig,
  resolveConfigPath,
} from './config.js'
import { buildWrangleDescription, formatHeader } from './description.js'
import { probeToolBinary } from './probe.js'
import { clearSlot, listSlots } from './session-store.js'
import type { PluginConfig, RawPluginConfig } from './types.js'
import { resolveWorkdir } from './workdir.js'
import { executeWrangle } from './wrangler.js'

const SERVER_NAME = 'agent-wrangler'
const SERVER_VERSION = '0.3.0'

interface ConfigCache {
  configPath: string | null
  mtimeMs: number | null
  config: PluginConfig | null
  raw: RawPluginConfig | null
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
      'Run `agent-wrangler init --root <your-projects-dir>` (optional `--presets antigravity,codex,claude,cursor,qoder`) to create a config file, or set AGENT_WRANGLER_CONFIG.',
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

export interface CreateMcpServerOptions {
  explicitConfigPath?: string
}

export function createWranglerMcpServer(options: CreateMcpServerOptions = {}): Server {
  const cache: ConfigCache = {
    configPath: null,
    mtimeMs: null,
    config: null,
    raw: null,
    warnings: [],
    loadError: null,
  }

  async function getFreshConfig(): Promise<{
    configPath: string
    config: PluginConfig | null
    raw: RawPluginConfig | null
    warnings: string[]
    loadError: Error | null
  }> {
    const configPath = await resolveConfigPath(options.explicitConfigPath, { forWrite: false })
    let mtimeMs: number | null
    try {
      mtimeMs = await getConfigMtimeMs(configPath)
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err))
      cache.configPath = configPath
      cache.mtimeMs = null
      cache.config = null
      cache.raw = null
      cache.warnings = []
      cache.loadError = error
      return { configPath, config: null, raw: null, warnings: [], loadError: error }
    }

    if (
      cache.configPath === configPath &&
      cache.mtimeMs === mtimeMs &&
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

    if (mtimeMs === null) {
      const notFound = new ConfigNotFoundError(configPath)
      cache.configPath = configPath
      cache.mtimeMs = null
      cache.config = null
      cache.raw = null
      cache.warnings = []
      cache.loadError = notFound
      return { configPath, config: null, raw: null, warnings: [], loadError: notFound }
    }

    try {
      const loaded = await loadConfig(configPath)
      cache.configPath = loaded.configPath
      cache.mtimeMs = mtimeMs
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
      cache.mtimeMs = mtimeMs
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
      : formatConfigGuidance(state.configPath, state.loadError ?? new ConfigNotFoundError(state.configPath))

    const roleSchema: Record<string, unknown> = {
      type: 'string',
      description: '角色名，须在配置中存在',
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
              description: '项目目录绝对路径，必须位于 security.allowedRoots 内',
            },
            prompt: {
              type: 'string',
              description: '发给外部 Agent 的自包含指令（禁止包含密钥或敏感凭证）',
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
          required: ['role', 'workdir', 'prompt'],
          additionalProperties: false,
        },
      },
      {
        name: 'wrangle_list_roles',
        description:
          '返回当前 agent-wrangler 配置路径、全部角色、工具、会话槽位与权限；可选传入 workdir 同时查看该项目已保存的槽位状态。',
        inputSchema: {
          type: 'object',
          properties: {
            workdir: {
              type: 'string',
              description: '可选：项目目录绝对路径（须在 security.allowedRoots 内），用于查询已有槽位状态',
            },
          },
          additionalProperties: false,
        },
      },
      {
        name: 'wrangle_check',
        description:
          '校验 agent-wrangler 配置并对所有已配置 CLI 工具执行二进制探测，返回解析路径、Windows 垫片信息、版本号与告警。',
        inputSchema: {
          type: 'object',
          properties: {},
          additionalProperties: false,
        },
      },
      {
        name: 'wrangle_reset_slot',
        description:
          '经 security.allowedRoots 白名单校验后清空指定工作目录下的会话槽位，使下一次委派从新会话开始。',
        inputSchema: {
          type: 'object',
          properties: {
            workdir: {
              type: 'string',
              description: '项目目录绝对路径，必须位于 security.allowedRoots 内',
            },
            sessionSlot: {
              type: 'string',
              description: '要清空的会话槽位名称（如 planning、execution、second_opinion；可用 wrangle_list_roles 查看）',
            },
          },
          required: ['workdir', 'sessionSlot'],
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
          const role = typeof args.role === 'string' ? args.role : ''
          const workdir = typeof args.workdir === 'string' ? args.workdir : ''
          const prompt = typeof args.prompt === 'string' ? args.prompt : ''
          const resume = typeof args.resume === 'boolean' ? args.resume : undefined
          const resetSession = typeof args.resetSession === 'boolean' ? args.resetSession : undefined

          if (!role || !workdir || !prompt) {
            return makeTextResult('Missing required arguments: role, workdir, and prompt must be non-empty strings.', {
              isError: true,
            })
          }

          const res = await executeWrangle(
            config,
            { role, workdir, prompt, resume, resetSession },
            extra.signal,
          )
          return makeTextResult(`${formatHeader(res)}\n\n${res.output}`, {
            structuredContent: res as unknown as Record<string, unknown>,
          })
        }

        case 'wrangle_list_roles': {
          const workdirArg = typeof args.workdir === 'string' ? args.workdir.trim() : ''
          let slotInfo:
            | {
                workdir: string
                stateDirName: string
                slots: Record<string, unknown>
                corruptedRecovered: boolean
              }
            | undefined

          if (workdirArg) {
            const canonicalWorkdir = await resolveWorkdir(
              workdirArg,
              config.security.canonicalAllowedRoots,
            )
            const listed = await listSlots(canonicalWorkdir)
            slotInfo = {
              workdir: canonicalWorkdir,
              stateDirName: listed.stateDirName,
              slots: listed.slots,
              corruptedRecovered: listed.corruptedRecovered,
            }
          }

          const payload: Record<string, unknown> = {
            configPath: state.configPath,
            allowedRoots: config.security.allowedRoots,
            defaults: config.defaults,
            warnings: state.warnings,
            tools: config.tools.map((t) => ({
              name: t.name,
              command: t.command,
              description: t.description,
              promptVia: t.promptVia ?? 'argv',
              result: t.result,
            })),
            roles: config.roles,
            ...(slotInfo ? { workdirSlots: slotInfo } : {}),
          }

          return makeTextResult(JSON.stringify(payload, null, 2), {
            structuredContent: payload,
          })
        }

        case 'wrangle_check': {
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
          const workdirArg = typeof args.workdir === 'string' ? args.workdir : ''
          const sessionSlot = typeof args.sessionSlot === 'string' ? args.sessionSlot.trim() : ''
          if (!workdirArg || !sessionSlot) {
            return makeTextResult('Missing required arguments: workdir and sessionSlot must be non-empty strings.', {
              isError: true,
            })
          }
          const canonicalWorkdir = await resolveWorkdir(
            workdirArg,
            config.security.canonicalAllowedRoots,
          )
          const cleared = await clearSlot(canonicalWorkdir, sessionSlot, extra.signal)
          const payload: Record<string, unknown> = {
            workdir: canonicalWorkdir,
            sessionSlot,
            cleared: cleared.cleared,
            stateDirName: cleared.stateDirName,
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
    console.error('[agent-wrangler-mcp] Fatal startup error:', err instanceof Error ? err.message : String(err))
    process.exit(1)
  })
}

import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import vm from 'node:vm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type {
  DshConnectionRpcHandler,
  DshHostContext,
  DshToolDefinitionSpec,
} from '../src/dsh-compat.d.js'
import { apply } from '../src/host.js'
import { buildWrangleDescription } from '../src/description.js'
import type {
  ProbeResult,
  RawPluginConfig,
  RoundtripTestResult,
  WranglerPreviewResponse,
  WranglerRpcStateResponse,
} from '../src/types.js'
import { createWrangleToolSpec } from '../src/wrangle-tool.js'
import { validateConfig } from '../src/config.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(__dirname, '..')
const mockCliPath = path.join(__dirname, 'fixtures', 'mock-cli.mjs')

let tmpDir: string

beforeAll(async () => {
  tmpDir = await mkdtemp(path.join(os.tmpdir(), 'daw-host-test-'))
})

afterAll(async () => {
  await rm(tmpDir, { recursive: true, force: true })
})

function createMockHostContext() {
  const registeredTools = new Map<string, DshToolDefinitionSpec>()
  const rpcHandlers = new Map<string, { handler: DshConnectionRpcHandler; authority: string }>()
  const effectDisposers: Array<() => void> = []
  const logs: Array<{ level: string; msg: string }> = []

  const ctx: DshHostContext = {
    logger: {
      info: (msg) => logs.push({ level: 'info', msg }),
      warn: (msg) => logs.push({ level: 'warn', msg }),
      error: (msg) => logs.push({ level: 'error', msg }),
    },
    tools: {
      register(def) {
        const spec = def as DshToolDefinitionSpec
        registeredTools.set(spec.name, spec)
        return () => {
          if (registeredTools.get(spec.name) === spec) {
            registeredTools.delete(spec.name)
          }
        }
      },
    },
    connection: {
      rpc: {
        handle(channel, handler, options) {
          rpcHandlers.set(channel, { handler, authority: options.authority })
          return async () => {
            rpcHandlers.delete(channel)
          }
        },
      },
    },
    get(name: string) {
      if (name === 'tools') return ctx.tools
      if (name === 'connection') return ctx.connection
      return undefined
    },
    inject(_deps, cb) {
      void cb(ctx)
    },
    effect(cb) {
      const disposer = cb()
      if (typeof disposer === 'function') {
        effectDisposers.push(() => void disposer())
      }
      return () => {
        if (typeof disposer === 'function') void disposer()
      }
    },
  }

  return { ctx, registeredTools, rpcHandlers, effectDisposers, logs }
}

describe('Host cold-start, /wrangler loopback RPC, hot-reload, client bundle, and real DSH contract', () => {
  it('survives unconfigured cold start, exposes /wrangler loopback RPC, saves config, and hot-reloads wrangle_agent', async () => {
    const configPath = path.join(tmpDir, 'cold-start-config.json')
    const { ctx, registeredTools, rpcHandlers } = createMockHostContext()

    await apply(ctx, {
      configPath,
      defineTool: (spec) => spec,
      skipStartupProbe: true,
    })

    // Cold start must NOT crash and must mount loopback RPC
    expect(registeredTools.size).toBe(0)
    const rpc = rpcHandlers.get('/wrangler')
    expect(rpc).toBeDefined()
    expect(rpc!.authority).toBe('loopback')

    const ac = new AbortController()
    const stateRes = await rpc!.handler('getState', {}, ac.signal)
    expect(stateRes.ok).toBe(true)
    if (!stateRes.ok) throw new Error('expected ok')
    const initial = stateRes.value as WranglerRpcStateResponse
    expect(initial.status).toBe('unconfigured')
    expect(initial.config).toBeNull()

    // Save a valid config via RPC -> writes config.json & hot-registers wrangle_agent
    const raw: RawPluginConfig = {
      tools: [
        {
          name: 'mock-agent',
          description: '测试用本地代理',
          command: process.execPath,
          promptVia: 'argv',
          createTemplate: [mockCliPath, '--mode', 'json', '{{accessArgs}}', '--prompt', '{{prompt}}'],
          resumeTemplate: [
            mockCliPath,
            '--mode',
            'json',
            '{{accessArgs}}',
            '--resume',
            '{{sessionId}}',
            '--prompt',
            '{{prompt}}',
          ],
          accessArgs: { readonly: ['--access', 'readonly'], write: ['--access', 'write'] },
          result: { from: 'json', path: 'result' },
          sessionIdPath: 'session_id',
        },
      ],
      roles: [
        {
          name: 'planning',
          tool: 'mock-agent',
          sessionSlot: 'planning',
          access: 'readonly',
          description: '适用：规划。不适用：改代码。前置：无。产出：方案。',
        },
      ],
      defaults: {
        resume: true,
        timeoutMs: 10_000,
        maxOutputChars: 5_000,
        maxConcurrentPerWorkdir: 4,
      },
      security: { allowedRoots: [tmpDir] },
    }

    const saveRes = await rpc!.handler('saveConfig', { config: raw }, ac.signal)
    expect(saveRes.ok).toBe(true)
    expect(registeredTools.has('wrangle_agent')).toBe(true)

    // Preview RPC description must match runtime tool description byte-for-byte (§14-C)
    const previewRes = await rpc!.handler('preview', { config: raw }, ac.signal)
    expect(previewRes.ok).toBe(true)
    if (!previewRes.ok) throw new Error('expected ok')
    const preview = previewRes.value as WranglerPreviewResponse
    expect(preview.valid).toBe(true)
    expect(preview.descriptionPreview).toBe(registeredTools.get('wrangle_agent')!.description)

    // Probe tool binary via RPC
    const probeRes = await rpc!.handler('probeTool', { tool: raw.tools[0] }, ac.signal)
    expect(probeRes.ok).toBe(true)
    if (!probeRes.ok) throw new Error('expected ok')
    const probe = probeRes.value as ProbeResult
    expect(probe.ok).toBe(true)
    expect(probe.version).toMatch(/^v\d+/)

    // End-to-end roundtrip create + resume memory test via RPC
    const testRes = await rpc!.handler('testTool', { tool: raw.tools[0] }, ac.signal)
    expect(testRes.ok).toBe(true)
    if (!testRes.ok) throw new Error('expected ok')
    const roundtrip = testRes.value as RoundtripTestResult
    expect(roundtrip.ok).toBe(true)
    expect(roundtrip.steps.map((s) => s.ok)).toEqual([true, true, true, true])

    // Reject invalid saveConfig without breaking active tool
    const badRaw = structuredClone(raw)
    badRaw.security.allowedRoots = []
    const badRes = await rpc!.handler('saveConfig', { config: badRaw }, ac.signal)
    expect(badRes.ok).toBe(false)
    if (badRes.ok) throw new Error('expected fail')
    expect(badRes.error.code).toBe('VALIDATION_ERROR')
    expect(registeredTools.has('wrangle_agent')).toBe(true)
  })

  it('built dist/client.js loads via DSH __ModuleLoader__ factory and registers settings.section slot', async () => {
    const clientBundlePath = path.join(repoRoot, 'dist', 'client.js')
    expect(existsSync(clientBundlePath)).toBe(true)
    const code = await readFile(clientBundlePath, 'utf8')

    let loadedEntry: { id: string; factory: (req: (id: string) => unknown) => Record<string, unknown> } | null =
      null
    const sandbox = {
      window: {
        __ModuleLoader__: {
          load(entry: { id: string; factory: (req: (id: string) => unknown) => Record<string, unknown> }) {
            loadedEntry = entry
          },
        },
      },
    }
    vm.runInNewContext(code, sandbox)
    expect(loadedEntry).not.toBeNull()
    expect(loadedEntry!.id).toBe('dsh-agent-wrangler')

    // Materialize factory with stubbed shell-provided react/jsx-runtime
    const requiredModules: string[] = []
    const modExports = loadedEntry!.factory((specifier: string) => {
      requiredModules.push(specifier)
      return {}
    })
    // Ensure bundle purity: only shell-provided react modules are required
    for (const req of requiredModules) {
      expect(['react', 'react/jsx-runtime']).toContain(req)
    }

    expect(typeof modExports.apply).toBe('function')
    expect(modExports.inject).toEqual(['slots', 'locale', 'connection'])

    // Verify apply(ctx) registers settings.section with id 'agent-wrangler'
    const registeredSlots: Array<{ name: string; id: string; order?: number }> = []
    const registeredLocales: string[] = []
    const mockClientCtx = {
      effect(fn: () => void) {
        fn()
        return () => undefined
      },
      locale: {
        register(ns: string) {
          registeredLocales.push(ns)
          return () => undefined
        },
        bind: () => (k: string) => k,
      },
      connection: {
        rpc: { call: async () => ({ ok: true, value: {} }) },
      },
      slots: {
        inject(_name: string, cb: () => void) {
          cb()
          return () => undefined
        },
        register(opts: { name: string; id: string; order?: number }) {
          registeredSlots.push(opts)
          return () => undefined
        },
      },
    }
    ;(modExports.apply as (ctx: unknown) => void)(mockClientCtx)
    expect(registeredLocales).toEqual(['settings.agentWrangler'])
    expect(registeredSlots).toHaveLength(1)
    expect(registeredSlots[0]!.name).toBe('settings.section')
    expect(registeredSlots[0]!.id).toBe('agent-wrangler')
  })

  it('registers wrangle_agent cleanly against real local @deepseek-ai/dsh-tools defineTool (if installed)', async () => {
    const localDshTools = path.join(
      process.env.APPDATA ?? '',
      'npm',
      'node_modules',
      '@deepseek-ai',
      'dsh',
      'node_modules',
      '@deepseek-ai',
      'dsh-tools',
      'lib',
      'index.js',
    )
    if (!existsSync(localDshTools)) {
      return
    }

    const dshTools = (await import(pathToFileURL(localDshTools).href)) as {
      defineTool: (spec: unknown) => {
        name: string
        description: string
        isConcurrencySafe?: (args: unknown) => boolean
      }
    }

    const { config } = await validateConfig({
      tools: [
        {
          name: 'mock-a',
          description: 'test tool',
          command: process.execPath,
          createTemplate: [mockCliPath, '{{prompt}}'],
          resumeTemplate: [mockCliPath, '--resume', '{{sessionId}}', '{{prompt}}'],
          result: { from: 'json', path: 'result' },
          sessionIdPath: 'session_id',
        },
      ],
      roles: [
        {
          name: 'planning',
          tool: 'mock-a',
          sessionSlot: 'planning',
          access: 'readonly',
          description: '适用：规划。不适用：执行。前置：无。产出：方案。',
        },
      ],
      defaults: { resume: true, timeoutMs: 60_000, maxOutputChars: 10_000 },
      security: { allowedRoots: [tmpDir] },
    })

    const compiled = dshTools.defineTool(createWrangleToolSpec(config))
    expect(compiled.name).toBe('wrangle_agent')
    expect(compiled.description).toBe(buildWrangleDescription(config))
    expect(compiled.isConcurrencySafe?.({ role: 'planning', workdir: tmpDir, prompt: 'hi' })).toBe(
      true,
    )
  })
})

// Minimal ambient declarations matching @deepseek-ai/dsh@0.1.1-rc.2
// so typechecking succeeds both inside a DSH profile and standalone in CI.

export interface DshLogger {
  info(message: string, ...args: unknown[]): void
  warn(message: string, ...args: unknown[]): void
  error(message: string, ...args: unknown[]): void
  debug?(message: string, ...args: unknown[]): void
}

export interface DshContentBlock {
  type: 'text'
  text: string
}

export interface DshToolRunContext {
  readonly callId: string
  readonly name: string
  readonly arguments: unknown
  readonly signal: AbortSignal
  readonly agent?: {
    readonly session?: {
      readonly id?: string
      readonly header?: { readonly cwd?: string }
    }
  }
}

export interface DshToolCardView {
  card: 'generic'
  title?: string
  kind?: string
  rawInput?: unknown
  content?: string
}

export interface DshToolDefinitionSpec<TArgs = any, TOutput = any> {
  name: string
  description: string
  parameters: Record<string, unknown>
  output: {
    schema: Record<string, unknown>
    render: (args: TArgs, value: TOutput) => DshContentBlock[]
    presentationMeta?: (args: TArgs, value: TOutput) => unknown
  }
  timeoutMs?: number
  isConcurrencySafe?: (args: TArgs) => boolean
  execute: (args: TArgs, exec: DshToolRunContext) => Promise<TOutput>
  presentCall?: (args: TArgs) => DshToolCardView | undefined
  presentResult?: (args: TArgs, result: { isError: boolean; content?: string; meta?: unknown }) => DshToolCardView | undefined
}

export type DefineToolFn = <TArgs = any, TOutput = any>(
  spec: DshToolDefinitionSpec<TArgs, TOutput>,
) => unknown

export interface DshToolRuntime {
  register(definition: unknown): () => void
}

export type DshRpcResult<T = unknown> =
  | { ok: true; value: T }
  | { ok: false; error: { code: string; message: string; details?: unknown } }

export type DshConnectionRpcAuthority = 'trusted-host' | 'loopback'

export type DshConnectionRpcHandler = (
  endpoint: string,
  payload: unknown,
  signal: AbortSignal,
) => Promise<DshRpcResult<unknown>>

export interface DshHostConnectionHandle {
  readonly rpc: {
    handle(
      channel: string,
      handler: DshConnectionRpcHandler,
      options: { readonly authority: DshConnectionRpcAuthority },
    ): () => Promise<void>
  }
}

export interface DshClientConnectionHandle {
  readonly isLoopback?: boolean
  readonly rpc: {
    call(
      channel: string,
      endpoint: string,
      payload: unknown,
      signal?: AbortSignal,
    ): Promise<DshRpcResult<unknown>>
  }
}

export interface DshHostContext {
  readonly logger: DshLogger
  readonly tools: DshToolRuntime
  readonly connection?: DshHostConnectionHandle
  get(name: 'tools'): DshToolRuntime | undefined
  get(name: 'connection'): DshHostConnectionHandle | undefined
  get(name: string): unknown
  inject(deps: readonly string[], callback: (ctx: DshHostContext) => void | Promise<void>): unknown
  effect(callback: () => (() => void | Promise<void>) | void, label?: string): () => void
}

export interface DshClientLocaleService {
  register(ns: string, dicts: Record<string, Record<string, string>>): () => void
  bind(ns: string): (key: string, params?: Record<string, string | number>) => string
}

export interface DshClientSlotsService {
  inject(slotName: string, callback: () => (() => void) | void): () => void
  register(
    options: {
      name: string
      id: string
      order?: number
      label?: () => string
      locale?: string
      inject?: () => Record<string, unknown>
    },
    component: unknown,
  ): () => void
}

export interface DshClientContext {
  readonly slots: DshClientSlotsService
  readonly locale: DshClientLocaleService
  readonly connection: DshClientConnectionHandle
  get(name: 'slots'): DshClientSlotsService | undefined
  get(name: 'locale'): DshClientLocaleService | undefined
  get(name: 'connection'): DshClientConnectionHandle | undefined
  get(name: string): unknown
  effect(callback: () => (() => void) | void, label?: string): () => void
}

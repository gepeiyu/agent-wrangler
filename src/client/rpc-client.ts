import type { DshClientConnectionHandle } from '../dsh-compat.d.js'
import type {
  ProbeResult,
  RawPluginConfig,
  RoundtripTestResult,
  ToolConfig,
  WranglerPreviewResponse,
  WranglerRpcStateResponse,
} from '../types.js'

const CHANNEL = '/wrangler'

export interface WranglerRpcClient {
  getState(): Promise<WranglerRpcStateResponse>
  saveConfig(config: RawPluginConfig): Promise<WranglerRpcStateResponse>
  preview(config: RawPluginConfig): Promise<WranglerPreviewResponse>
  probeTool(tool: ToolConfig): Promise<ProbeResult>
  testTool(tool: ToolConfig): Promise<RoundtripTestResult>
}

async function callRpc<T>(
  rpc: DshClientConnectionHandle['rpc'],
  endpoint: string,
  payload: unknown,
): Promise<T> {
  const res = await rpc.call(CHANNEL, endpoint, payload)
  if (!res.ok) {
    const err = new Error(res.error.message || `${endpoint} failed (${res.error.code})`) as Error & {
      code?: string
      details?: unknown
    }
    err.code = res.error.code
    err.details = res.error.details
    throw err
  }
  return res.value as T
}

export function createWranglerRpcClient(rpc: DshClientConnectionHandle['rpc']): WranglerRpcClient {
  return {
    getState: () => callRpc<WranglerRpcStateResponse>(rpc, 'getState', {}),
    saveConfig: (config) => callRpc<WranglerRpcStateResponse>(rpc, 'saveConfig', { config }),
    preview: (config) => callRpc<WranglerPreviewResponse>(rpc, 'preview', { config }),
    probeTool: (tool) => callRpc<ProbeResult>(rpc, 'probeTool', { tool }),
    testTool: (tool) => callRpc<RoundtripTestResult>(rpc, 'testTool', { tool }),
  }
}

/**
 * MCP SDK 延後載入（2026-12-26 效能）：@modelcontextprotocol/sdk 約占 API 冷啟動載入時間的三分之一，只有 POST /mcp 用得到，
 * 所以第一個通過認證的 MCP 請求才 import。共用同一個 promise；載入失敗不留住，下一個請求重試。
 * ⚠️ 其他檔案不要再靜態 import SDK 的值（`import type` 可以），否則這裡就沒有作用。
 */
async function importSdk() {
  const [mcp, http] = await Promise.all([
    import("@modelcontextprotocol/sdk/server/mcp.js"),
    import("@modelcontextprotocol/sdk/server/streamableHttp.js"),
  ])
  return { McpServer: mcp.McpServer, StreamableHTTPServerTransport: http.StreamableHTTPServerTransport }
}

export type McpSdk = Awaited<ReturnType<typeof importSdk>>

/** 成功只載入一次、失敗可重試的 loader（抽出來給測試）。 */
export function retryableOnce<T>(load: () => Promise<T>): () => Promise<T> {
  let pending: Promise<T> | null = null
  return () =>
    (pending ??= load().catch((err: unknown) => {
      pending = null
      throw err
    }))
}

export const loadMcpSdk: () => Promise<McpSdk> = retryableOnce(importSdk)

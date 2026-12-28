import { logger } from "./logger.js"

/**
 * 「回應送出後還要做完的事」：Vercel 的函式回應後可能立刻被凍結，要把工作交給該請求的 waitUntil 才會做完。
 *
 * 不另裝 @vercel/functions：它的 waitUntil 也只是讀這個執行環境放在 globalThis 上的 request context。
 * 不在 Vercel（本機、長駐伺服器、測試）→ 回 false，由呼叫端照原本方式跑。
 */
const REQUEST_CONTEXT = Symbol.for("@vercel/request-context")

type VercelRequestContext = { waitUntil?: (promise: Promise<unknown>) => void }

export function runAfterResponse(work: Promise<unknown>): boolean {
  try {
    const store = (globalThis as Record<symbol, unknown>)[REQUEST_CONTEXT] as { get?: () => VercelRequestContext | undefined } | undefined
    const context = store?.get?.()
    if (typeof context?.waitUntil !== "function") return false
    context.waitUntil(work)
    return true
  } catch (err) {
    logger.warn({ err: err instanceof Error ? err.message : String(err) }, "waitUntil 登記失敗，改用一般計時器")
    return false
  }
}

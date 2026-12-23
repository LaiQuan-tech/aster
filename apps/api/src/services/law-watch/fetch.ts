import { LAW_WATCH_HOSTS } from "./sources.js"

/**
 * 唯讀抓官方頁面：只連清單內網域、只走 https、轉址不得離開清單、有逾時與大小上限。
 * User-Agent 為通用字串，不帶公司或使用者資訊；被擋（403）就如實回報失敗，不繞過。
 */
export class LawFetchError extends Error {}

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>

const USER_AGENT = "statute-monitor/1.0"
const MAX_BYTES = 5 * 1024 * 1024
const MAX_REDIRECTS = 3

export function assertAllowedUrl(raw: string): URL {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new LawFetchError("網址格式錯誤")
  }
  if (url.protocol !== "https:" || url.port || url.username || !LAW_WATCH_HOSTS.has(url.hostname)) {
    throw new LawFetchError(`轉到清單以外的網址（${url.hostname}）`)
  }
  return url
}

async function readCapped(res: Response): Promise<string> {
  if (!res.body) return ""
  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > MAX_BYTES) {
      await reader.cancel().catch(() => undefined)
      throw new LawFetchError("頁面超過大小上限")
    }
    chunks.push(value)
  }
  return Buffer.concat(chunks).toString("utf8")
}

export async function fetchOfficialPage(url: string, timeoutMs: number, fetchImpl: FetchLike = fetch): Promise<string> {
  const signal = AbortSignal.timeout(Math.max(1, Math.round(timeoutMs)))
  let target = assertAllowedUrl(url)
  try {
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const res = await fetchImpl(target.href, {
        method: "GET",
        redirect: "manual",
        signal,
        headers: { "user-agent": USER_AGENT, accept: "text/html, application/json, text/csv" },
      })
      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get("location")
        await res.body?.cancel().catch(() => undefined)
        if (!location) throw new LawFetchError(`HTTP ${res.status} 沒有轉址位置`)
        target = assertAllowedUrl(new URL(location, target).href)
        continue
      }
      if (res.status !== 200) {
        await res.body?.cancel().catch(() => undefined)
        throw new LawFetchError(res.status === 403 ? "HTTP 403（網站拒絕自動存取）" : `HTTP ${res.status}`)
      }
      return await readCapped(res)
    }
    throw new LawFetchError("轉址次數過多")
  } catch (err) {
    if (err instanceof LawFetchError) throw err
    if (signal.aborted) throw new LawFetchError(`逾時（${Math.round(timeoutMs / 1000)} 秒）`)
    const cause = err instanceof Error ? (err.cause as { code?: string } | undefined)?.code : undefined
    throw new LawFetchError(`連線失敗${cause ? `（${cause}）` : ""}`)
  }
}

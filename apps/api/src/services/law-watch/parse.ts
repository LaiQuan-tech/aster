import { createHash } from "node:crypto"
import type { LawSource } from "./sources.js"

/**
 * 官方頁面 → 可比對的快照（純函式）。解析不到就丟 LawParseError：呼叫端要記成「檢查失敗」，不可當成沒有變動。
 *
 *   law       整頁條文：每條各自雜湊，任何一條、修正日期、附件或施行狀態不同＝變動。
 *   additive  清單頁（下載附件、公報、歷年最低工資）：只有「出現以前沒看過的項目」才算變動；
 *             舊項目被擠到下一頁或下架不算，因此儲存的 items 會累積（見 mergeSnapshot）。
 */
export class LawParseError extends Error {}

export interface LawItem {
  id: string
  title: string
  /** YYYY-MM-DD；沒有就 null。 */
  date: string | null
  url: string | null
  /** 公報「預告…草案」。 */
  draft?: boolean
}

export interface LawPageSnapshot {
  mode: "law"
  amendedOn: string
  /** 修正日期／公布日期／發布日期／廢止日期。 */
  dateLabel: string
  /** 條號 → 內容雜湊。 */
  articles: Record<string, string>
  attachments: string[]
  /** 「部分條文尚未生效」等狀態文字；沒有就空字串。 */
  effectiveNote: string
}
export interface ListSnapshot {
  mode: "additive"
  amendedOn: string | null
  items: LawItem[]
}
export type LawSnapshot = LawPageSnapshot | ListSnapshot

export interface LawDiff {
  amendedOn: string | null
  summary: string
  items: LawItem[]
  /** 去重鍵：同一變動不論抓幾次都一樣。 */
  fingerprint: string
}

const MAX_TITLE = 300
const MAX_STORED_ITEMS = 400

export function sha(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 32)
}

const NAMED: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " }
function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, code: string) => {
    if (code[0] !== "#") return NAMED[code.toLowerCase()] ?? whole
    const n = /^#x/i.test(code) ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10)
    return n > 0 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff) ? String.fromCodePoint(n) : ""
  })
}
const stripTags = (html: string) =>
  decodeEntities(html.replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, " ").replace(/<[^>]*>/g, " "))
    .replace(/\s+/g, " ")
    .trim()
/** 去標籤、解實體、收斂空白，再做 NFKC（全形半形視為相同）。 */
export const plainText = (html: string): string => stripTags(html).normalize("NFKC")
const compact = (html: string) => plainText(html).replace(/\s+/g, "")
/** 給人看的標題：保留原本的全形標點。 */
const title = (html: string) => stripTags(html).slice(0, MAX_TITLE)

/** 民國年月日 → YYYY-MM-DD；不合法回 null。 */
export function rocDate(y: string | number, m: string | number, d: string | number): string | null {
  const key = `${Number(y) + 1911}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`
  const t = new Date(`${key}T00:00:00Z`)
  return Number.isNaN(t.getTime()) || t.toISOString().slice(0, 10) !== key ? null : key
}

const latest = (dates: Array<string | null>): string | null =>
  dates.reduce<string | null>((max, d) => (d && (!max || d > max) ? d : max), null)

function parseLaw(html: string, lawName: string, minArticles: number): LawPageSnapshot {
  if (!/<\/html>/i.test(html)) throw new LawParseError("頁面不完整")
  const name = /id="hlLawName"[^>]*>([^<]+)</.exec(html)?.[1]
  if (!name) throw new LawParseError("找不到法規名稱")
  if (compact(name) !== lawName) throw new LawParseError(`法規名稱不符：${title(name)}`)
  const head = html.slice(0, html.indexOf("law-reg-content"))
  const date = /<th>\s*((?:修正|公布|發布|廢止)日期)[:：]\s*<\/th>\s*<td[^>]*>\s*民國\s*(\d+)\s*年\s*(\d+)\s*月\s*(\d+)\s*日/.exec(head)
  const amendedOn = date ? rocDate(date[2]!, date[3]!, date[4]!) : null
  if (!date || !amendedOn) throw new LawParseError("找不到修正日期")

  const articles: Record<string, string> = {}
  const start = html.indexOf("law-reg-content")
  // 只取條文區：到頁尾（<footer）為止，避免把導覽列算進最後一條。
  const footer = html.indexOf("<footer", start)
  const body = html.slice(start, footer > 0 ? footer : undefined)
  const rows = body.split(/<div class="col-no">/).slice(1)
  for (const row of rows) {
    const no = /第\s*([\d-]+)\s*條/.exec(plainText(row.slice(0, row.indexOf("</a>"))))?.[1]
    const at = row.indexOf('class="law-article"')
    if (!no || at < 0) throw new LawParseError("條文區塊格式改變")
    const text = [...row.slice(at).matchAll(/<div class="line-[^"]*">([\s\S]*?)<\/div>/g)].map((m) => compact(m[1]!)).join("\n")
    if (!text) throw new LawParseError(`第 ${no} 條讀不到內容`)
    articles[no] = sha(text)
  }
  const count = Object.keys(articles).length
  if (count < minArticles) throw new LawParseError(`條文數異常（讀到 ${count} 條，至少應有 ${minArticles} 條）`)

  const attachments = [...head.matchAll(/<a[^>]*href="LawGetFile\.ashx\?FileId=(\d+)[^"]*"[^>]*>([^<]*)</g)]
    .map((m) => `${m[1]}:${title(m[2]!)}`)
    .sort()
  const note = /<th>\s*生效狀態[:：]\s*<\/th>\s*<td[^>]*>\s*<p>([\s\S]*?)<a\b/.exec(head)?.[1]
  return { mode: "law", amendedOn, dateLabel: date[1]!, articles, attachments, effectiveNote: note ? title(note) : "" }
}

function parseAttachments(html: string, pattern: RegExp): ListSnapshot {
  const items = new Map<string, LawItem>()
  for (const m of html.matchAll(/<a\b[^>]*href="(?:https:\/\/www\.bli\.gov\.tw)?\/Files\/(\d+)"[^>]*class="download-filebase"[^>]*title="([^"]*)"/g)) {
    // title 內含一層 <br> 的實體；先解實體再去標籤。
    const text = title(decodeEntities(m[2]!)).replace(/^下載/, "")
    const eff = /(\d{2,3})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日/.exec(text)
    items.set(m[1]!, {
      id: m[1]!,
      title: /\([a-z]+$/i.test(text) ? `${text})` : text,
      date: eff ? rocDate(eff[1]!, eff[2]!, eff[3]!) : null,
      url: `https://www.bli.gov.tw/Files/${m[1]}`,
    })
  }
  const list = [...items.values()]
  if (!list.some((i) => pattern.test(i.title))) throw new LawParseError("找不到預期的附件")
  return { mode: "additive", amendedOn: latest(list.map((i) => i.date)), items: list }
}

function parseMinimumWage(html: string, source: LawSource): ListSnapshot {
  const at = html.indexOf('<section class="cp">')
  if (at < 0) throw new LawParseError("找不到內文區塊")
  const text = compact(html.slice(at, html.indexOf("</section>", at)))
  const items: LawItem[] = []
  for (const m of text.matchAll(/民國(\d+)年(\d+)月(\d+)日(?:發布|公告)[,，]自\d+年\d+月\d+日起(?:實施|生效)[^。]{0,120}每月(?:最低|基本)工資(?:調整)?為?[\d,]+元[^。]{0,60}/g)) {
    items.push({ id: sha(m[0]), title: m[0].slice(0, MAX_TITLE), date: rocDate(m[1]!, m[2]!, m[3]!), url: source.url })
  }
  if (items.length === 0) throw new LawParseError("找不到最低工資公告文字")
  return { mode: "additive", amendedOn: latest(items.map((i) => i.date)), items }
}

function parseGazette(html: string, include: RegExp[]): ListSnapshot {
  const total = /共\s*(\d+)\s*筆資料/.exec(plainText(html))?.[1]
  if (!total) throw new LawParseError("找不到查詢筆數")
  const rows = html.split('<div class="List_Item">').slice(1)
  const items: LawItem[] = []
  let parsed = 0
  for (const row of rows) {
    const link = /<a\b[^>]*title="([^"]*)"[^>]*href="detail\.do\?metaid=(\d+)/.exec(row)
    const date = /<h4>\s*(\d{4}-\d{2}-\d{2})/.exec(row)?.[1]
    if (!link || !date) throw new LawParseError("公報清單格式改變")
    parsed++
    const text = title(link[1]!)
    if (!include.some((re) => re.test(text))) continue
    items.push({
      id: link[2]!,
      title: text,
      date,
      url: `https://gazette.nat.gov.tw/egFront/detail.do?metaid=${link[2]}`,
      ...(/預告/.test(text) ? { draft: true } : {}),
    })
  }
  // 兩個查詢都一定有歷史公告；0 筆代表查詢壞了，不是「沒有變動」。
  if (Number(total) === 0 || parsed === 0) throw new LawParseError("公報查詢沒有回傳任何公告")
  return { mode: "additive", amendedOn: latest(items.map((i) => i.date)), items }
}

/** 公報「最新一期」開放資料。當期沒有相關公告是正常的；一筆紀錄都讀不到才是失敗。 */
function parseGazetteFeed(xml: string, include: RegExp[]): ListSnapshot {
  if (!/<\/Gazette>\s*$/.test(xml)) throw new LawParseError("公報資料不完整")
  const field = (record: string, tag: string) =>
    new RegExp(`<${tag}>\\s*(?:<!\\[CDATA\\[)?([\\s\\S]*?)(?:\\]\\]>)?\\s*</${tag}>`).exec(record)?.[1]?.trim() ?? ""
  const records = xml.split("<Record>").slice(1)
  if (records.length === 0) throw new LawParseError("公報資料沒有任何公告")
  const items: LawItem[] = []
  for (const record of records) {
    const id = field(record, "MetaId")
    const text = field(record, "Title").replace(/\s+/g, " ").slice(0, MAX_TITLE)
    const roc = /(\d+)年(\d+)月(\d+)日/.exec(field(record, "Date_Published"))
    if (!/^\d+$/.test(id) || !text || !roc) throw new LawParseError("公報資料格式改變")
    if (!include.some((re) => re.test(text))) continue
    items.push({
      id,
      title: text,
      date: rocDate(roc[1]!, roc[2]!, roc[3]!),
      url: `https://gazette.nat.gov.tw/egFront/detail.do?metaid=${id}`,
      ...(/預告/.test(text) ? { draft: true } : {}),
    })
  }
  return { mode: "additive", amendedOn: latest(items.map((i) => i.date)), items }
}

export function parseSource(html: string, source: LawSource): LawSnapshot {
  const p = source.parser
  switch (p.kind) {
    case "law":
      return parseLaw(html, p.lawName, p.minArticles)
    case "attachments":
      return parseAttachments(html, p.titlePattern)
    case "minimum_wage":
      return parseMinimumWage(html, source)
    case "gazette_feed":
      return parseGazetteFeed(html, p.include)
    case "gazette":
      return parseGazette(html, p.include)
  }
}

const articleOrder = (a: string, b: string) => {
  const [x = 0, xs = 0] = a.split("-").map(Number)
  const [y = 0, ys = 0] = b.split("-").map(Number)
  return x - y || xs - ys
}

/** 與上次結果比；沒有變動回 null。官網回傳比上次舊的版本視為異常（丟 LawParseError）。 */
export function diffSnapshots(prev: LawSnapshot, next: LawSnapshot): LawDiff | null {
  if (prev.mode === "law" && next.mode === "law") {
    if (next.amendedOn < prev.amendedOn) throw new LawParseError(`官網回傳的版本（${next.amendedOn}）比上次（${prev.amendedOn}）舊`)
    const parts: string[] = []
    if (next.amendedOn !== prev.amendedOn || next.dateLabel !== prev.dateLabel) parts.push(`${next.dateLabel} ${prev.amendedOn} → ${next.amendedOn}`)
    const changed = [...new Set([...Object.keys(prev.articles), ...Object.keys(next.articles)])]
      .filter((no) => prev.articles[no] !== next.articles[no])
      .sort(articleOrder)
    if (changed.length > 0) {
      const shown = changed.slice(0, 15).map((no) => `第${no}條`).join("、")
      parts.push(`條文變動：${shown}${changed.length > 15 ? ` 等 ${changed.length} 條` : ""}`)
    }
    if (prev.attachments.join("|") !== next.attachments.join("|")) parts.push("附件清單變動")
    if (prev.effectiveNote !== next.effectiveNote) parts.push(next.effectiveNote ? `施行狀態：${next.effectiveNote}` : "已無「尚未生效」註記")
    if (parts.length === 0) return null
    return {
      amendedOn: next.amendedOn,
      summary: parts.join("；"),
      items: [],
      fingerprint: sha(JSON.stringify([next.amendedOn, next.dateLabel, Object.entries(next.articles).sort(), next.attachments, next.effectiveNote])),
    }
  }
  if (prev.mode === "additive" && next.mode === "additive") {
    const seen = new Set(prev.items.map((i) => i.id))
    const fresh = next.items.filter((i) => !seen.has(i.id))
    if (fresh.length === 0) return null
    const titles = [...new Set(fresh.map((i) => (i.draft ? `（草案預告）${i.title}` : i.title)))]
    return {
      amendedOn: latest(fresh.map((i) => i.date)),
      summary: `新增：${titles.slice(0, 3).join("；")}${titles.length > 3 ? ` 等 ${titles.length} 項` : ""}`,
      items: fresh.slice(0, 20),
      fingerprint: sha(fresh.map((i) => i.id).sort().join("|")),
    }
  }
  throw new LawParseError("上次結果的格式不符")
}

/** 存回去的基準：清單型要把看過的項目累積起來（新的在前）。 */
export function mergeSnapshot(prev: LawSnapshot | null, next: LawSnapshot): LawSnapshot {
  if (prev?.mode !== "additive" || next.mode !== "additive") return next
  const ids = new Set(next.items.map((i) => i.id))
  return {
    mode: "additive",
    amendedOn: latest([prev.amendedOn, next.amendedOn]),
    items: [...next.items, ...prev.items.filter((i) => !ids.has(i.id))].slice(0, MAX_STORED_ITEMS),
  }
}

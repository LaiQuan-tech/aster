import { createHash } from "node:crypto"
import type { LawSource } from "./sources.js"

/**
 * 官方頁面 → 可比對的快照（純函式）。解析不到就丟 LawParseError：呼叫端要記成「檢查失敗」，不可當成沒有變動。
 *
 *   law       整頁條文：每條各自雜湊，任何一條、修正日期、附件或施行狀態不同＝變動。
 *   additive  清單頁（下載附件、公報、歷年最低工資）：出現以前沒看過的項目，或舊項目的日期、數字、草案狀態改了才算變動；
 *             舊項目只有文字小修另由 textEdits 留紀錄、不通知。被擠到下一頁或下架不算，因此 items 會累積（見 mergeSnapshot）。
 */
export class LawParseError extends Error {}

export interface LawItem {
  id: string
  title: string
  /** YYYY-MM-DD；沒有就 null。 */
  date: string | null
  url: string | null
  /** 標題或公告文字寫明的適用／實施日（用來和內建版本的生效日比）。 */
  effectiveFrom?: string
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
  /** 行政規則以「點」計；省略＝條。 */
  unit?: "點"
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
  // 新制定的法律，資料庫會在名稱後加註「（112.12.27制定）」。
  if (compact(name).replace(/\(\d+\.\d+\.\d+制定\)$/, "") !== lawName) throw new LawParseError(`法規名稱不符：${title(name)}`)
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

/** 勞動部勞動法令查詢系統（行政規則）「所有條文」頁：一點一列，內容在 <pre>。 */
function parseMolRule(html: string, ruleName: string, minPoints: number): LawPageSnapshot {
  if (!/<\/html>/i.test(html)) throw new LawParseError("頁面不完整")
  const head = /LNNAME" href="[^"]*">([^<]+)<\/a>\s*\(\s*民國\s*(\d+)\s*年\s*(\d+)\s*月\s*(\d+)\s*日\s*([^)\s]{1,6})\s*\)/.exec(html)
  if (!head) throw new LawParseError("找不到規定名稱或日期")
  if (compact(head[1]!) !== ruleName) throw new LawParseError(`規定名稱不符：${title(head[1]!)}`)
  const amendedOn = rocDate(head[2]!, head[3]!, head[4]!)
  if (!amendedOn) throw new LawParseError("找不到修正日期")
  const articles: Record<string, string> = {}
  const rows = html.split(/<div class="col-no">/).slice(1)
  for (const row of rows) {
    const no = /flno=([\d-]+)"/.exec(row)?.[1]
    const text = compact(/<pre>([\s\S]*?)<\/pre>/.exec(row)?.[1] ?? "")
    if (!no || !text) throw new LawParseError("規定內容格式改變")
    articles[no] = sha(text)
  }
  const count = Object.keys(articles).length
  if (count !== rows.length || count < minPoints) throw new LawParseError(`點數異常（讀到 ${count} 點，至少應有 ${minPoints} 點）`)
  return { mode: "law", amendedOn, dateLabel: `${head[5]}日期`, articles, attachments: [], effectiveNote: "", unit: "點" }
}

/** 清單型頁面：頁面上看得到的候選筆數與實際讀到的不同＝有項目讀不懂，記失敗而不是默默漏掉。 */
function assertCount(read: number, candidates: number, what: string): void {
  if (read !== candidates) throw new LawParseError(`${what}筆數對不上（頁面 ${candidates} 筆、讀到 ${read} 筆）`)
}

/** 所有 <a …> 開頭標籤；屬性值裡可以有「>」（勞保局的 title 內含 <br>）。 */
const anchors = (html: string): string[] => html.match(/<a\b(?:"[^"]*"|'[^']*'|[^'">])*>/g) ?? []

/** 屬性順序不影響。 */
const attr = (tag: string, name: string): string | undefined => {
  const m = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, "i").exec(tag)
  return m?.[1] ?? m?.[2]
}

function parseAttachments(html: string, pattern: RegExp): ListSnapshot {
  const items = new Map<string, LawItem>()
  const candidates = new Set([...html.matchAll(/\/Files\/(\d+)/g)].map((m) => m[1]!))
  for (const tag of anchors(html)) {
    const id = /^(?:https:\/\/www\.bli\.gov\.tw)?\/Files\/(\d+)$/.exec(attr(tag, "href") ?? "")?.[1]
    // title 內含一層 <br> 的實體；先解實體再去標籤。
    const text = title(decodeEntities(attr(tag, "title") ?? "")).replace(/^下載/, "")
    if (!id || !text) continue
    const eff = /(\d{2,3})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日/.exec(text)
    const date = eff ? rocDate(eff[1]!, eff[2]!, eff[3]!) : null
    items.set(id, {
      id,
      title: /\([a-z]+$/i.test(text) ? `${text})` : text,
      date,
      ...(date ? { effectiveFrom: date } : {}),
      url: `https://www.bli.gov.tw/Files/${id}`,
    })
  }
  const list = [...items.values()]
  if (!list.some((i) => pattern.test(i.title))) throw new LawParseError("找不到預期的附件")
  assertCount(list.length, candidates.size, "附件")
  return { mode: "additive", amendedOn: latest(list.map((i) => i.date)), items: list }
}

/** 民國 67 年以後的公告才有固定的「○年○月○日發布，自…起實施」句型；更早的沿革文字不列入。 */
const WAGE_FIRST_ROC_YEAR = 67

function parseMinimumWage(html: string, source: LawSource): ListSnapshot {
  const at = html.indexOf('<section class="cp">')
  if (at < 0) throw new LawParseError("找不到內文區塊")
  // 每個段落（或段落內的 ♦、句號後接日期）算一則；「116.10.15」「116/10/15」先統一成年月日。
  const section = html.slice(at, html.indexOf("</section>", at)).replace(/<(?:p|li|br|div|tr|h\d)\b[^>]*>/gi, "♦")
  const lines = compact(section)
    .replace(/(?<![\d.])(\d{2,3})([./-])(\d{1,2})\2(\d{1,2})(?![\d.])日?/g, "$1年$3月$4日")
    .split(/[♦◆]|(?<=。)(?=(?:中華)?民國|\d{2,4}年)/)
  const items = new Map<string, LawItem>()
  let candidates = 0
  for (const line of lines) {
    // 提到工資又有數字的都算候選；只有寫明民國 67 年以前的沿革文字除外。讀不懂的會讓筆數對不上＝失敗。
    if (!/工資/.test(line) || !/\d|[一二三四五六七八九十百千萬]+元/.test(line)) continue
    const year = /^\D*民國(\d{1,3})年/.exec(line)?.[1]
    if (year && Number(year) < WAGE_FIRST_ROC_YEAR) continue
    candidates++
    const m = /(?:(?:中華)?民國)?(?<!\d)(\d{2,3})年(\d+)月(\d+)日(?:發布|公告)[,，]?自(?:民國)?(?:(\d+)年)?(\d+)月(\d+)日起?(?:實施|生效|施行|適用)/.exec(line)
    // 每個金額都要看得懂是月薪、日薪或時薪，否則整頁記失敗。
    const read = line.match(/每(?:月|日|小時)(?:(?:最低|基本)工資)?(?:調整)?為?[\d,.]+元/g)?.length ?? 0
    const amount = read > 0 && read === line.match(/元/g)!.length
    const date = m && rocDate(m[1]!, m[2]!, m[3]!)
    const effectiveFrom = m && rocDate(m[4] ?? m[1]!, m[5]!, m[6]!)
    if (!m || !amount || !date || !effectiveFrom) continue
    // 以發布日＋實施日辨識同一則公告；文字小修不會變成新的一則。
    let id = `${date}|${effectiveFrom}`
    for (let n = 2; items.has(id); n++) id = `${date}|${effectiveFrom}|${n}`
    items.set(id, { id, title: line.slice(m.index).slice(0, MAX_TITLE), date, effectiveFrom, url: source.url })
  }
  if (items.size === 0) throw new LawParseError("找不到最低工資公告文字")
  assertCount(items.size, candidates, "最低工資公告")
  return { mode: "additive", amendedOn: latest([...items.values()].map((i) => i.date)), items: [...items.values()] }
}

const PAGE_SIZE = 10

function parseGazette(html: string, include: RegExp[]): ListSnapshot {
  const total = /共\s*(\d+)\s*筆資料/.exec(plainText(html))?.[1]
  if (!total) throw new LawParseError("找不到查詢筆數")
  const rows = html.split('<div class="List_Item">').slice(1)
  const items: LawItem[] = []
  for (const row of rows) {
    const tag = anchors(row).find((a) => /detail\.do\?metaid=\d+/.test(a))
    const id = tag && /metaid=(\d+)/.exec(tag)?.[1]
    const text = title(decodeEntities((tag && attr(tag, "title")) ?? ""))
    const date = /<h4>\s*(\d{4}-\d{2}-\d{2})/.exec(row)?.[1]
    if (!id || !text || !date) throw new LawParseError("公報清單格式改變")
    if (!include.some((re) => re.test(text))) continue
    items.push({
      id,
      title: text,
      date,
      url: `https://gazette.nat.gov.tw/egFront/detail.do?metaid=${id}`,
      ...(/預告/.test(text) ? { draft: true } : {}),
    })
  }
  // 每個查詢都一定有歷史公告；0 筆代表查詢壞了，不是「沒有變動」。
  if (Number(total) === 0 || rows.length === 0) throw new LawParseError("公報查詢沒有回傳任何公告")
  assertCount(rows.length, Math.min(PAGE_SIZE, Number(total)), "公報")
  return { mode: "additive", amendedOn: latest(items.map((i) => i.date)), items }
}

/** 財政部賦稅署「重要措施及公告」站內搜尋結果（每頁 10 筆，新到舊）；有些公告直接連到行政院公報。 */
function parseDotList(html: string, include: RegExp): ListSnapshot {
  const total = /共\s*\d+\s*頁[,，]\s*(\d+)\s*筆資料/.exec(plainText(html))?.[1]
  if (!total) throw new LawParseError("找不到公告筆數")
  const rows = html.split('<td data-title="序號：">').slice(1)
  const items: LawItem[] = []
  for (const row of rows) {
    const tag = anchors(row).find((a) => /[?&](?:cntId=[0-9a-f]{32}|metaid=\d+)/.test(a))
    const id = tag && /[?&](?:cntId|metaid)=([0-9a-f]+)/.exec(tag)?.[1]
    const text = title(decodeEntities((tag && attr(tag, "title")) ?? "")).replace(/\(另開視窗\)$/, "")
    const d = /data-title="發布日期：">\s*<span>\s*(\d+)-(\d+)-(\d+)/.exec(row)
    const date = d && rocDate(d[1]!, d[2]!, d[3]!)
    if (!id || !text || !date) throw new LawParseError("公告清單格式改變")
    const url = tag.includes("cntId=") ? `https://www.dot.gov.tw/singlehtml/ch_313?cntId=${id}` : `https://gazette.nat.gov.tw/egFront/detail.do?metaid=${id}`
    items.push({ id, title: text, date, url })
  }
  if (items.length === 0) throw new LawParseError("找不到預期的公告")
  // 搜尋條件失效會回全部公告，新表可能被擠到第 2 頁：寧可記失敗。
  if (!items.every((i) => include.test(i.title))) throw new LawParseError("站內搜尋沒有生效，列出了不相關的公告")
  assertCount(rows.length, Math.min(PAGE_SIZE, Number(total)), "公告")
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
    case "mol_rule":
      return parseMolRule(html, p.ruleName, p.minPoints)
    case "dot_list":
      return parseDotList(html, p.include)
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

const digitsOf = (item: LawItem) => `${(item.title.normalize("NFKC").match(/\d+/g) ?? []).join(".")}${item.draft ? "|draft" : ""}`
const sameText = (a: LawItem, b: LawItem) => a.title.normalize("NFKC").replace(/\s+/g, "") === b.title.normalize("NFKC").replace(/\s+/g, "")
const titleOf = (i: LawItem) => (i.draft ? `（草案預告）${i.title}` : i.title)

/** 清單型：舊項目只改了文字（日期、金額等數字與草案狀態都沒變）→ 留紀錄用；沒有就 null。 */
export function textEdits(prev: LawSnapshot, next: LawSnapshot): LawDiff | null {
  if (prev.mode !== "additive" || next.mode !== "additive") return null
  const before = new Map(prev.items.map((i) => [i.id, i]))
  const edited = next.items.filter((i) => {
    const old = before.get(i.id)
    return old && !sameText(old, i) && digitsOf(old) === digitsOf(i)
  })
  if (edited.length === 0) return null
  return {
    amendedOn: latest(edited.map((i) => i.date)),
    summary: `舊項目文字修訂：${edited.slice(0, 3).map((i) => `「${before.get(i.id)!.title}」→「${i.title}」`).join("；")}${edited.length > 3 ? ` 等 ${edited.length} 項` : ""}`,
    items: edited.slice(0, 20),
    fingerprint: sha(`edit|${edited.map((i) => `${i.id}:${i.title}`).sort().join("|")}`),
  }
}

/**
 * 與上次結果比；沒有變動回 null。官網回傳比上次舊的版本視為異常（丟 LawParseError）。
 * seenElsewhere：其他來源已經看過的項目 id，不再算新。
 */
export function diffSnapshots(prev: LawSnapshot, next: LawSnapshot, seenElsewhere: ReadonlySet<string> = new Set()): LawDiff | null {
  if (prev.mode === "law" && next.mode === "law") {
    if (next.amendedOn < prev.amendedOn) throw new LawParseError(`官網回傳的版本（${next.amendedOn}）比上次（${prev.amendedOn}）舊`)
    const parts: string[] = []
    const unit = next.unit ?? "條"
    if (next.amendedOn !== prev.amendedOn || next.dateLabel !== prev.dateLabel) parts.push(`${next.dateLabel} ${prev.amendedOn} → ${next.amendedOn}`)
    const changed = [...new Set([...Object.keys(prev.articles), ...Object.keys(next.articles)])]
      .filter((no) => prev.articles[no] !== next.articles[no])
      .sort(articleOrder)
    if (changed.length > 0) {
      const shown = changed.slice(0, 15).map((no) => `第${no}${unit}`).join("、")
      parts.push(`${unit === "條" ? "條文" : "規定"}變動：${shown}${changed.length > 15 ? ` 等 ${changed.length} ${unit}` : ""}`)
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
    const before = new Map(prev.items.map((i) => [i.id, i]))
    const fresh = next.items.filter((i) => !before.has(i.id) && !seenElsewhere.has(i.id))
    const changed = next.items.filter((i) => before.has(i.id) && digitsOf(before.get(i.id)!) !== digitsOf(i))
    if (fresh.length + changed.length === 0) return null
    const list = (items: LawItem[], label: string) => {
      const titles = [...new Set(items.map(titleOf))]
      return titles.length === 0 ? [] : [`${label}：${titles.slice(0, 3).join("；")}${titles.length > 3 ? ` 等 ${titles.length} 項` : ""}`]
    }
    const items = [...fresh, ...changed]
    return {
      amendedOn: latest(items.map((i) => i.date)),
      summary: [...list(fresh, "新增"), ...list(changed, "既有公告內容改變")].join("；"),
      items: items.slice(0, 20),
      fingerprint: sha([...fresh.map((i) => i.id), ...changed.map((i) => `${i.id}:${digitsOf(i)}`)].sort().join("|")),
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

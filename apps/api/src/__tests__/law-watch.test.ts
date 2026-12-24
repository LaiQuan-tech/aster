import { readFileSync } from "node:fs"
import type { Server } from "node:http"
import request from "supertest"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"

// 純測試：supabase 換成記憶體版、官方網站換成存檔片段（fixtures/law-watch，官方公開頁面），不連任何外部服務、不寄信。
vi.mock("../lib/supabase.js", async () => (await import("./helpers/fake-supabase.js")).fakeSupabaseModule())
vi.mock("../middleware/auth.js", () => ({
  requireAuth: (req: { auth?: unknown; headers: Record<string, unknown> }, _res: unknown, next: () => void) => {
    req.auth = { userId: req.headers["x-test-user"] ?? "none", appMetadata: { tenant_id: "11111111-1111-4111-8111-111111111111" } }
    next()
  },
}))

import express from "express"
import { resetColumnProbeCache } from "../lib/schema-compat.js"
import { lawWatchRouter } from "../routes/law-watch.js"
import { builtinStatutoryInfo, createBuiltinProvider } from "../services/law-watch/builtin-provider.js"
import { setStatutoryVersionProvider } from "../services/law-watch/builtin.js"
import { awaitedYear, isOverdue, lawWatchNotice, resetLawWatchNoticeCache } from "../services/law-watch/health.js"
import { assertAllowedUrl, fetchOfficialPage, type FetchLike } from "../services/law-watch/fetch.js"
import { diffSnapshots, mergeSnapshot, nhiPremiumBasis, parseSource, textEdits, type LawPageSnapshot, type ListSnapshot } from "../services/law-watch/parse.js"
import { annualGap, isDue, runLawWatch, taipeiDate, type LawWatchRun, type SourceRow } from "../services/law-watch/run.js"
import { LAW_SOURCE_BY_KEY, LAW_SOURCES, LAW_WATCH_HOSTS } from "../services/law-watch/sources.js"
import { fake, OTHER_TENANT_ID, TENANT_ID } from "./helpers/fake-supabase.js"

const fx = (name: string) => readFileSync(new URL(`./fixtures/law-watch/${name}`, import.meta.url), "utf8")
const MOJ = fx("moj-N0030006.html")
const BLI = fx("bli-0005475.html")
const MOL = fx("mol-minimum-wage.html")
const NHI_BRACKETS = fx("nhi-brackets.json")
const NHI_BRACKETS_DATAGOV = fx("nhi-brackets-datagov.json")
const NHI_PREMIUMS = fx("nhi-premiums.json")
const NHI_CSV = fx("nhi-premium-115.csv")
const BLI_NEWS = fx("bli-news.html")
const MOL_NEWS = fx("mol-news.html")
const RULE = fx("mol-rule-FL049533.html")
const DOT = fx("dot-withholding.html")
const src = (key: string) => LAW_SOURCE_BY_KEY.get(key)!
const LEAVE = src("moj_N0030006")

/** 用請假規則的真實頁面改名、補足條數，當成其他法規的頁面。 */
function lawPage(key: string): string {
  const p = src(key).parser
  if (p.kind !== "law") throw new Error("not a law")
  const extra = Array.from(
    { length: p.minArticles },
    (_, i) => `<div class="row"><div class="col-no"> <a href="#" name="${i + 900}">第 ${i + 900} 條</a></div><div class="col-data"><div class="law-article">\n<div class="line-0000">測試條文${i}</div></div>\n</div></div>`,
  ).join("\n")
  return MOJ.replace(/(id="hlLawName"[^>]*>)[^<]+/, `$1${p.lawName}`).replace("<footer", `${extra}<footer`)
}
const PREMIUM = BLI.replace(/勞工保險投保薪資分級表/g, "就業保險費分擔金額表").replace(/就業保險費/g, "就業保險保險費")
const PENSION = BLI.replace(/勞工保險投保薪資分級表/g, "勞工退休金月提繳分級表")

type Reply = string | number | "timeout" | { redirect: string }
const PAGES: Record<string, string> = {
  [LEAVE.key]: MOJ,
  mol_minimum_wage: MOL,
  bli_labor_brackets: BLI,
  bli_labor_premiums: PREMIUM,
  bli_pension_brackets: PENSION,
  mol_disaster_attendance: RULE,
  dot_withholding_table: DOT,
  nhi_bracket_table: NHI_BRACKETS,
  nhi_premium_table: NHI_PREMIUMS,
  bli_news: BLI_NEWS,
  mol_news: MOL_NEWS,
}
/** 開放資料目錄加一期 116 年的表。 */
const withNext = (json: string) => {
  const d = JSON.parse(json) as { distribution: Array<Record<string, string>> }
  const last = d.distribution.at(-1)!
  d.distribution.push({ ...last, resourceID: `${last.resourceID!.slice(0, -1)}Z`, resourceDescription: last.resourceDescription!.replace("115年", "116年"), resourceModified: "2026-12-24 10:00:00" })
  return JSON.stringify(d)
}

/** 假官網：overrides 以來源 key 指定回應；備援網址用「key:fallback」、負擔金額表檔案用「csv」。 */
function site(overrides: Record<string, Reply> = {}) {
  const calls: Array<{ url: string; init: RequestInit }> = []
  const impl: FetchLike = async (url, init) => {
    calls.push({ url, init })
    const s = LAW_SOURCES.find((x) => x.url === url)
    const other = LAW_SOURCES.find((x) => x.fallbackUrl === url)
    const id = s?.key ?? (other ? `${other.key}:fallback` : url.includes("/iode0000s01/Dataset?rId=A21030000I-B10006-") ? "csv" : null)
    if (!id) return new Response("", { status: 404 })
    const reply: Reply =
      overrides[id] ??
      (id === "csv" ? NHI_CSV : s ? (PAGES[s.key] ?? lawPage(s.key)) : 404)
    if (reply === "timeout") {
      return new Promise((_, reject) => init.signal!.addEventListener("abort", () => reject(new DOMException("timeout", "TimeoutError"))))
    }
    if (typeof reply === "number") return new Response("denied", { status: reply })
    if (typeof reply === "object") return new Response(null, { status: 302, headers: { location: reply.redirect } })
    return new Response(reply, { status: 200 })
  }
  return { impl, calls }
}

const PLATFORM = "c1000000-0000-4000-8000-000000000001"
const HR = "c1000000-0000-4000-8000-000000000002"
const STAFF = "c1000000-0000-4000-8000-000000000003"
const ACCOUNTANT = "c1000000-0000-4000-8000-000000000004"
const GONE_HR = "c1000000-0000-4000-8000-000000000005"
const OTHER_HR = "c1000000-0000-4000-8000-000000000006"
const emp = (id: string, tenant_id: string, role: string, status = "active") => ({ id, tenant_id, user_id: `u-${id}`, name: `測試${role}`, role, status, dept_id: null, employment_type: null })

const outcomeOf = (r: LawWatchRun, key: string) => (r.state === "done" ? r.sources.find((s) => s.key === key)?.outcome : r.state)
const notes = (type: string) => (fake.db.notifications ?? []).filter((n) => n.type === type)
const row = (key: string) => fake.db.law_watch_sources!.find((r) => r.id === key)!

// 2026-12-24 06:00 台北（週四）
const T0 = new Date("2026-12-23T22:00:00Z")
const later = (days: number, minutes = 0) => new Date(T0.getTime() + days * 86_400_000 + minutes * 60_000)
/** 測比對與通知用：讓已查過的來源再次到期（頻率另外測），不必每一步都跨月。 */
const dueAgain = (now: Date) => {
  for (const r of fake.db.law_watch_sources ?? []) if (!r.last_attempt_at || Date.parse(r.last_attempt_at as string) < now.getTime()) r.last_attempt_at = null
}
const cronRun = (now: Date, overrides: Record<string, Reply> = {}) => {
  dueAgain(now)
  return runLawWatch({ trigger: "cron", now, fetchImpl: site(overrides).impl })
}
const COMPLETE = () => ({ connected: true, bySource: {}, coveredYears: [2026, 2027], pending: [] })

beforeEach(() => {
  fake.reset()
  resetColumnProbeCache()
  resetLawWatchNoticeCache()
  process.env.ENABLE_INTERNAL_JOBS = "true"
  setStatutoryVersionProvider(COMPLETE)
  Object.assign(fake.uniques, { law_watch_sources: [["id"]], law_watch_changes: [["source_id", "fingerprint"]], law_watch_locks: [["id"]] })
  fake.db.tenants = [
    { id: TENANT_ID, status: "active" },
    { id: OTHER_TENANT_ID, status: "active" },
    { id: "33333333-3333-4333-8333-333333333333", status: "suspended" },
  ]
  fake.db.employees = [
    emp(PLATFORM, TENANT_ID, "platform_admin"),
    emp(HR, TENANT_ID, "hr_admin"),
    emp(STAFF, TENANT_ID, "employee"),
    emp(ACCOUNTANT, TENANT_ID, "accountant"),
    emp(GONE_HR, TENANT_ID, "hr_admin", "terminated"),
    emp(OTHER_HR, OTHER_TENANT_ID, "hr_admin"),
  ]
})
afterEach(() => {
  setStatutoryVersionProvider(null)
  vi.unstubAllGlobals()
  delete process.env.CRON_SECRET
  delete process.env.ENABLE_INTERNAL_JOBS
  delete process.env.NOTIFICATION_DEFAULT_CHANNELS
})

describe("解析與比對（官方頁面片段）", () => {
  it("全國法規資料庫：修正日期、條文數；整編截止日、空白、全形半形、導覽列不影響比對", () => {
    const a = parseSource(MOJ, LEAVE) as LawPageSnapshot
    expect(a).toMatchObject({ mode: "law", amendedOn: "2026-09-30", dateLabel: "修正日期" })
    expect(Object.keys(a.articles).length).toBeGreaterThanOrEqual(9)
    const noisy = MOJ.replace("115 年 12 月 11 日", "115 年 12 月 18 日")
      .replace("最新訊息", "最新消息（3）")
      .replace(/（以下簡稱本法）/, "( 以下簡稱本法 )")
      .replace(/<div class="line-0000">/g, '\n  <div class="line-0000">')
    expect(noisy).not.toBe(MOJ)
    expect(diffSnapshots(a, parseSource(noisy, LEAVE))).toBeNull()
  })

  it("條文或修正日改了 → 列出哪一條；同一內容的指紋固定", () => {
    const a = parseSource(MOJ, LEAVE)
    const changed = MOJ.replace("婚假十四日", "婚假十六日").replace("115 年 09 月 30 日", "116 年 01 月 05 日")
    const d = diffSnapshots(a, parseSource(changed, LEAVE))!
    expect(d.amendedOn).toBe("2027-01-05")
    expect(d.summary).toContain("2026-09-30 → 2027-01-05")
    expect(d.summary).toContain("第2條")
    expect(d.summary).not.toContain("第3條")
    expect(diffSnapshots(a, parseSource(changed, LEAVE))!.fingerprint).toBe(d.fingerprint)
    // 修正日沒動、只有條文動也抓得到
    expect(diffSnapshots(a, parseSource(MOJ.replace("婚假十四日", "婚假十六日"), LEAVE))?.summary).toBe("條文變動：第2條")
  })

  it("版面改變、錯頁、半頁、舊版本 → 丟錯，不當成沒有變動", () => {
    expect(() => parseSource(MOJ.replace(/law-article/g, "article-v2"), LEAVE)).toThrow("格式改變")
    expect(() => parseSource(MOJ.replace(/line-/g, "ln-"), LEAVE)).toThrow("讀不到內容")
    expect(() => parseSource(MOJ.replace("修正日期", "異動"), LEAVE)).toThrow("修正日期")
    expect(() => parseSource(MOJ, src("moj_N0030001"))).toThrow("法規名稱不符")
    expect(() => parseSource(MOJ.slice(0, 3000), LEAVE)).toThrow("頁面不完整")
    expect(() => parseSource("<html><body>系統維護中</body></html>", LEAVE)).toThrow("找不到法規名稱")
    const old = parseSource(MOJ.replace("115 年 09 月 30 日", "114 年 12 月 09 日"), LEAVE)
    expect(() => diffSnapshots(parseSource(MOJ, LEAVE), old)).toThrow("舊")
  })

  it("勞保局附件：下載次數變動不算、換檔才算；沒有預期附件 → 丟錯", () => {
    const s = src("bli_labor_brackets")
    const a = parseSource(BLI, s) as ListSnapshot
    expect(a.items[0]).toMatchObject({ id: "26684", title: "勞工保險投保薪資分級表(116年1月1日起適用)(pdf)", date: "2027-01-01" })
    expect(diffSnapshots(a, parseSource(BLI.replace("115237", "115999"), s))).toBeNull()
    expect(diffSnapshots(a, parseSource(BLI.replace(/26684/g, "27001"), s))?.items.map((i) => i.id)).toEqual(["27001"])
    expect(() => parseSource(BLI, src("bli_pension_brackets"))).toThrow("找不到預期的附件")
  })

  it("最低工資：讀到每月金額公告；新的一年出現才算變動", () => {
    const s = src("mol_minimum_wage")
    const a = parseSource(MOL, s) as ListSnapshot
    expect(a.amendedOn).toBe("2026-10-16")
    expect(a.items.at(-1)!.title).toContain("30,900元")
    const next = MOL.replace("</section>", "<p>♦民國116年10月15日發布，自117年1月1日起實施，訂定每月最低工資為32,000元，每小時最低工資為212元。</p></section>")
    expect(diffSnapshots(a, parseSource(next.replace("2026-10-29", "2027-10-20"), s))).toMatchObject({ amendedOn: "2027-10-15" })
    expect(diffSnapshots(a, parseSource(MOL.replace("2026-10-29", "2026-11-30"), s))).toBeNull()
    expect(() => parseSource(MOL.replace(/每月/g, "月"), s)).toThrow()
  })
})

describe("健保署開放資料與最新消息", () => {
  const brackets = src("nhi_bracket_table")
  const premiums = src("nhi_premium_table")
  const list = (html: string, key: string, now = T0) => parseSource(html, src(key), now) as ListSnapshot

  it("分級表：最新一期在前、有上架日與適用日；出現 116 年才算變動；備援目錄讀到的是同一批檔案", () => {
    const a = list(NHI_BRACKETS, brackets.key)
    expect(a.items[0]).toMatchObject({ id: "A21030000I-B1000A-00G", title: "115年1月全民健康保險投保金額分級表", date: "2025-12-22", effectiveFrom: "2026-01-01" })
    expect(a.items).toHaveLength(16)
    expect(list(JSON.stringify(NHI_BRACKETS), brackets.key)).toEqual(a) // 官方服務實際回傳的是包成字串的 JSON
    expect(diffSnapshots(a, list(NHI_BRACKETS_DATAGOV, brackets.key))).toBeNull()
    expect(diffSnapshots(a, list(withNext(NHI_BRACKETS), brackets.key))?.summary).toBe("新增：116年1月全民健康保險投保金額分級表")
  })

  it("目錄換了資料集、少了檔案、欄位或檔名改變、不是 JSON → 失敗，不當成沒有變動", () => {
    const edit = (fn: (d: { identifier: string; distribution: Array<Record<string, string>> }) => void) => {
      const d = JSON.parse(NHI_BRACKETS)
      fn(d)
      return JSON.stringify(d)
    }
    expect(() => list("<html>維護中</html>", brackets.key)).toThrow("格式")
    expect(() => list("null", brackets.key)).toThrow("資料集不符")
    expect(() => list(NHI_PREMIUMS, brackets.key)).toThrow("資料集不符")
    expect(() => list(edit((d) => d.distribution.splice(5)), brackets.key)).toThrow("檔案數異常")
    expect(() => list(edit((d) => (d.distribution[0]!.resourceDescription = "說明文件")), brackets.key)).toThrow("格式改變")
    expect(() => list(edit((d) => delete d.distribution[0]!.resourceID), brackets.key)).toThrow("格式改變")
    expect(() => list(edit((d) => (d.distribution[0]!.resourceID = d.distribution[1]!.resourceID!)), brackets.key)).toThrow("筆數對不上")
  })

  it("負擔金額表：推算出費率與平均眷口數；費率或眷口數改了就是變動；對不上就明講；讀不懂＝失敗", () => {
    const table = list(NHI_PREMIUMS, premiums.key).items[0]!
    const basis = (csv: string) => nhiPremiumBasis(csv, table)
    expect(basis(NHI_CSV)).toMatchObject({ id: "A21030000I-B10006-00V:basis", title: "依115年1月負擔金額表推算：健保費率 5.17%、平均眷口數 0.56 人" })
    const remake = (rate: number, dependents: number) =>
      NHI_CSV.split(/\r?\n/)
        .map((line) => {
          const c = line.split(",")
          if (!/^\d+$/.test(c[0]!)) return line
          const wage = Number(c[1])
          c[2] = String(Math.round(wage * rate * 0.3))
          c[6] = String(Math.round(wage * rate * 0.6 * (1 + dependents)))
          return c.join(",")
        })
        .join("\n")
    expect(basis(remake(0.0545, 0.55)).title).toContain("健保費率 5.45%、平均眷口數 0.55 人")
    const lines = remake(0.0517, 0.56).split("\n")
    lines[3] = lines[3]!.replace(/^(\d+,\d+),\d+/, "$1,9")
    expect(basis(lines.join("\n")).title).toContain("請人工核對")
    expect(basis(`${NHI_CSV.trimEnd()}\n備註：自115年1月1日起,,,,,,,`).title).toContain("5.17%")
    expect(() => basis(NHI_CSV.replace("負擔比率60%", "負擔比率70%"))).toThrow("格式改變")
    expect(() => basis(lines.slice(0, 10).join("\n"))).toThrow("格式改變")
    expect(() => basis("查無資料")).toThrow("格式改變")
  })

  it("最新消息：只留相關標題、標出草案；筆數不足、版面改變、太久沒有新消息＝失敗", () => {
    const bli = list(BLI_NEWS, "bli_news")
    expect(bli.items.map((i) => i.id)).toEqual(expect.arrayContaining(["0110324", "0110345", "0110350"]))
    expect(bli.items[0]).toMatchObject({ date: "2026-12-22", url: "https://www.bli.gov.tw/0110345.html" })
    expect(bli.items.some((i) => i.title.includes("農保被保險人"))).toBe(false)
    const mol = list(MOL_NEWS, "mol_news")
    expect(mol.items.find((i) => i.title.includes("2027年勞動新制上路"))).toMatchObject({ id: "102791", date: "2026-12-23" })
    expect(mol.items.find((i) => i.title.includes("子法修正草案"))).toMatchObject({ draft: true })
    expect(mol.items.some((i) => i.title.includes("裁處罰鍰"))).toBe(false)
    // 舊消息被擠到下一頁不算變動；一則相關的都沒有也是正常的
    const none = list(BLI_NEWS.replace(/分級表|費率|分[擔攤]金額表|職業災害保險及保護法/g, "其他"), "bli_news")
    expect(none).toMatchObject({ amendedOn: null, items: [] })
    expect(diffSnapshots(bli, none)).toBeNull()
    expect(diffSnapshots(mergeSnapshot(bli, none), bli)).toBeNull() // 之後又回到清單上也不會誤報
    for (const [html, key] of [[BLI_NEWS, "bli_news"], [MOL_NEWS, "mol_news"]] as const) {
      expect(() => list(html, key, later(60))).toThrow("不再更新")
      expect(() => list(html.replace(/news-list-date|發布日期/g, "x"), key)).toThrow("格式改變")
      expect(() => list("<html><body>維護中</body></html>", key)).toThrow("筆數異常")
    }
  })

  it("主網址連不上改讀備援；兩個都不行＝失敗並寫出兩邊原因", async () => {
    const run = (d: number, overrides: Record<string, Reply>) => cronRun(later(d), overrides)
    await run(0, {})
    expect(outcomeOf(await run(1, { nhi_bracket_table: 403, "nhi_bracket_table:fallback": NHI_BRACKETS_DATAGOV }), "nhi_bracket_table")).toBe("unchanged")
    expect(outcomeOf(await run(2, { nhi_bracket_table: 403, "nhi_bracket_table:fallback": 500 }), "nhi_bracket_table")).toBe("failed")
    expect(row("nhi_bracket_table").last_error).toBe("HTTP 403（網站拒絕自動存取）；備援網址也讀不到：HTTP 500")
    // 負擔金額表的檔案讀不到＝這個來源失敗
    expect(outcomeOf(await run(3, { csv: 500 }), "nhi_premium_table")).toBe("failed")
  })

  it("116 年負擔金額表上架 → 列為變動，同時寫出推算的費率與平均眷口數", async () => {
    await runLawWatch({ trigger: "cron", now: T0, fetchImpl: site().impl })
    expect(fake.db.law_watch_changes ?? []).toEqual([])
    await cronRun(later(1), { nhi_premium_table: withNext(NHI_PREMIUMS) })
    expect(fake.db.law_watch_changes!.map((c) => [c.source_id, c.summary])).toEqual([
      ["nhi_premium_table", "新增：依116年1月負擔金額表推算：健保費率 5.17%、平均眷口數 0.56 人；116年1月有一定雇主受僱者健保費負擔金額表"],
    ])
  })

  it("12/20 起還沒有 116 年的表＝待確認（不顯示綠色）；上架後解除", () => {
    for (const [s, json] of [[brackets, NHI_BRACKETS], [premiums, NHI_PREMIUMS]] as const) {
      expect(awaitedYear(s, list(json, s.key), T0)).toBe(2027)
      expect(awaitedYear(s, list(withNext(json), s.key), T0)).toBeNull()
    }
  })
})

describe("抓取限制", () => {
  it("來源都在允許網域、key 不重複；其他網域、http、帶埠或帳號一律拒絕", () => {
    expect(new Set(LAW_SOURCES.map((s) => s.key)).size).toBe(LAW_SOURCES.length)
    for (const s of LAW_SOURCES) for (const url of [s.url, s.fallbackUrl ?? s.url]) expect(LAW_WATCH_HOSTS.has(assertAllowedUrl(url).hostname)).toBe(true)
    // 拒絕自動存取的網站不在清單內，不會天天去撞。
    for (const host of ["gazette.nat.gov.tw", "www.nhi.gov.tw", "mohwlaw.mohw.gov.tw"]) expect(LAW_WATCH_HOSTS.has(host)).toBe(false)
    for (const bad of ["http://law.moj.gov.tw/", "https://law.moj.gov.tw.example.com/", "https://127.0.0.1/", "https://law.moj.gov.tw:8443/", "https://u@law.moj.gov.tw/"]) {
      expect(() => assertAllowedUrl(bad)).toThrow()
    }
  })

  it("轉址：清單內跟、清單外不連；403 與逾時有明確原因；請求不帶任何公司資訊", async () => {
    const seen: string[] = []
    const impl: FetchLike = async (url) => {
      seen.push(url)
      if (url.endsWith("/a")) return new Response(null, { status: 302, headers: { location: "/b" } })
      if (url.endsWith("/out")) return new Response(null, { status: 302, headers: { location: "https://example.com/x" } })
      return new Response("ok", { status: 200 })
    }
    await expect(fetchOfficialPage("https://law.moj.gov.tw/a", 1000, impl)).resolves.toBe("ok")
    await expect(fetchOfficialPage("https://law.moj.gov.tw/out", 1000, impl)).rejects.toThrow("清單以外")
    expect(seen).not.toContain("https://example.com/x")
    const s = site({ [LEAVE.key]: 403 })
    await expect(fetchOfficialPage(LEAVE.url, 1000, s.impl)).rejects.toThrow("403")
    expect(s.calls[0]!.init.headers).toEqual({ "user-agent": "statute-monitor/1.0", accept: "text/html, application/json, text/csv" })
    expect(s.calls[0]!.init.redirect).toBe("manual")
    await expect(fetchOfficialPage(LEAVE.url, 20, site({ [LEAVE.key]: "timeout" }).impl)).rejects.toThrow("逾時")
  })
})

describe("執行：基準、變動、失敗、去重", () => {
  const run = cronRun
  const CHANGED = MOJ.replace("婚假十四日", "婚假十六日").replace("115 年 09 月 30 日", "116 年 01 月 05 日")

  it("首次只建基準、不通知；隔天沒變也不通知", async () => {
    const first = await run(T0)
    expect(first.state === "done" && first.sources.map((s) => s.outcome)).toEqual(LAW_SOURCES.map(() => "baseline"))
    const second = await run(later(1))
    expect(second.state === "done" && new Set(second.sources.map((s) => s.outcome))).toEqual(new Set(["unchanged"]))
    expect(fake.db.law_watch_changes ?? []).toEqual([])
    expect(fake.db.notifications ?? []).toEqual([])
  })

  it("有變動：各租戶在職 HR／平台管理員各一則站內通知（不寄信），重跑不重發", async () => {
    process.env.NOTIFICATION_DEFAULT_CHANNELS = "email,line"
    await run(T0)
    expect(outcomeOf(await run(later(1), { [LEAVE.key]: CHANGED }), LEAVE.key)).toBe("changed")
    expect(fake.db.law_watch_changes).toHaveLength(1)
    const sent = notes("law_watch_change")
    expect(sent.map((n) => n.employee_id).sort()).toEqual([PLATFORM, HR, OTHER_HR].sort())
    expect(sent[0]).toMatchObject({ channel: "inapp", title: "法規有更新：勞工請假規則" })
    expect(sent[0]!.payload.channels).toEqual([])
    for (const text of ["2027-01-05", LEAVE.url, "假別天數", "不會自動更改"]) expect(sent[0]!.body).toContain(text)
    await run(later(2), { [LEAVE.key]: CHANGED })
    // 官網快取來回跳：同一份內容不再建第二筆
    row(LEAVE.key).snapshot = parseSource(MOJ, LEAVE)
    await run(later(3), { [LEAVE.key]: CHANGED })
    expect(fake.db.law_watch_changes).toHaveLength(1)
    expect(notes("law_watch_change")).toHaveLength(3)
  })

  it("通知寫入失敗 → 下次只補還沒收到的人", async () => {
    await run(T0)
    fake.injectError({ table: "notifications", action: "insert", error: { message: "boom" } })
    await run(later(1), { [LEAVE.key]: CHANGED })
    expect(notes("law_watch_change").map((n) => n.employee_id)).toEqual([OTHER_HR])
    expect(fake.db.law_watch_changes![0]!.notified_at ?? null).toBeNull()
    await run(later(2), { [LEAVE.key]: CHANGED })
    expect(notes("law_watch_change")).toHaveLength(3)
    expect(fake.db.law_watch_changes![0]!.notified_at).toBeTruthy()
  })

  it("403／版面改變記失敗並保留基準；同一天多次只算一次；連續 3 天才通知一次，恢復後歸零", async () => {
    await run(T0)
    const base = structuredClone(row(LEAVE.key).snapshot)
    const bad = { [LEAVE.key]: 403, moj_N0030001: "<html><body>改版了</body></html>" }
    expect(outcomeOf(await run(later(1), bad), LEAVE.key)).toBe("failed")
    await run(later(1, 10), bad)
    expect(row(LEAVE.key)).toMatchObject({ status: "failed", consecutive_failures: 1, snapshot: base })
    expect(row(LEAVE.key).last_error).toContain("403")
    await run(later(2), bad)
    expect(notes("law_watch_failed")).toHaveLength(0)
    await run(later(3), bad)
    const alerts = notes("law_watch_failed")
    expect(alerts).toHaveLength(3)
    expect(alerts[0]!.body).toContain("勞工請假規則")
    expect(alerts[0]!.body).toContain("勞動基準法")
    await run(later(4), bad)
    expect(notes("law_watch_failed")).toHaveLength(3)
    // 失敗期間發生的變動，恢復後照樣抓得到
    expect(outcomeOf(await run(later(5), { [LEAVE.key]: CHANGED }), LEAVE.key)).toBe("changed")
    expect(row(LEAVE.key)).toMatchObject({ status: "ok", consecutive_failures: 0, failure_alerted_at: null })
  })

  it("時間不夠：慢的留待下一批、不算失敗，下一批只補沒完成的", async () => {
    // 最低工資頁卡住，同一網站的新聞稿就沒有時間開始
    const slow = site({ mol_minimum_wage: "timeout" })
    const r = await runLawWatch({ trigger: "cron", now: T0, fetchImpl: slow.impl, fetchDeadlineMs: 3_300 })
    expect(outcomeOf(r, "mol_minimum_wage")).toBe("failed")
    expect(outcomeOf(r, "mol_news")).toBe("deferred")
    expect(row("mol_news")).toMatchObject({ status: "pending", created_at: T0.toISOString() })
    expect(row("mol_news").last_success_at ?? null).toBeNull()
    const next = site()
    await runLawWatch({ trigger: "cron", now: later(0, 10), fetchImpl: next.impl })
    expect(next.calls.map((c) => LAW_SOURCES.find((s) => s.url === c.url)!.key)).toEqual(["mol_news", "mol_minimum_wage"])
  })

  it("租約鎖：同時跑兩次只有一次真的執行；過期的鎖可以接手", async () => {
    const [a, b] = await Promise.all([run(T0), run(T0)])
    expect([a.state, b.state].sort()).toEqual(["busy", "done"])
    fake.db.law_watch_locks = [{ id: "run", holder: "dead", locked_until: later(0, 1).toISOString() }]
    expect((await run(T0)).state).toBe("busy")
    expect((await run(later(0, 2))).state).toBe("done")
  })

  it("資料表還沒建立：不抓、不寫、不報錯", async () => {
    fake.injectError({ table: "law_watch_sources", action: "select", error: { message: "missing", code: "PGRST205" } })
    const s = site()
    expect(await runLawWatch({ trigger: "cron", now: T0, fetchImpl: s.impl })).toEqual({ state: "not_migrated" })
    expect(s.calls).toEqual([])
    expect(fake.writes).toEqual([])
  })

  it("連續失敗：同一天較晚滿 3 天的來源另外通知；之後約每月再提醒一次；恢復後重新計算", async () => {
    await run(T0)
    const both = { [LEAVE.key]: 403, moj_N0030001: 500 }
    for (const d of [1, 2]) await run(later(d), both)
    // 第 3 天第一批只有請假規則失敗，第二批才輪到勞基法失敗
    Object.assign(row("moj_N0030001"), { status: "ok", last_attempt_at: later(3).toISOString() })
    await run(later(3), { [LEAVE.key]: 403 })
    Object.assign(row("moj_N0030001"), { status: "failed", last_attempt_at: null })
    await run(later(3, 10), both)
    expect(notes("law_watch_failed").map((n) => n.payload.sourceKeys)).toEqual([...Array(3).fill([LEAVE.key]), ...Array(3).fill(["moj_N0030001"])])
    for (const d of [4, 5, 10, 30]) await run(later(d), both)
    expect(notes("law_watch_failed")).toHaveLength(6)
    await run(later(31), both)
    expect(notes("law_watch_failed")).toHaveLength(9)
    expect(notes("law_watch_failed").at(-1)!.payload.sourceKeys).toEqual(["moj_N0030001", LEAVE.key].sort())
    await run(later(32)) // 恢復
    for (const d of [33, 34]) await run(later(d), both)
    expect(notes("law_watch_failed")).toHaveLength(9)
    await run(later(35), both)
    expect(notes("law_watch_failed")).toHaveLength(12)
  })

  it("舊項目文字小修：留紀錄（系統結案）、不通知；同一修訂只記一次", async () => {
    await run(T0)
    const edited = MOL.replace("每小時基本工資調整為168元", "每小時基本工資為168元")
    expect(outcomeOf(await run(later(1), { mol_minimum_wage: edited }), "mol_minimum_wage")).toBe("unchanged")
    await run(later(2), { mol_minimum_wage: edited })
    expect(fake.db.law_watch_changes).toHaveLength(1)
    expect(fake.db.law_watch_changes![0]).toMatchObject({ source_id: "mol_minimum_wage", status: "resolved", resolved_at: later(1).toISOString() })
    expect(fake.db.law_watch_changes![0]!.summary).toContain("文字修訂")
    expect(fake.db.notifications ?? []).toEqual([])
  })

  it("首次建基準：官方比內建版本新的直接列為待處理並通知；內建已涵蓋的不列", async () => {
    setStatutoryVersionProvider(createBuiltinProvider(RULES_2026))
    const r = await run(T0)
    for (const key of ["bli_labor_brackets", "mol_minimum_wage", LEAVE.key]) expect(outcomeOf(r, key)).toBe("changed")
    for (const key of ["moj_N0030001", "dot_withholding_table"]) expect(outcomeOf(r, key)).toBe("baseline")
    const wage = fake.db.law_watch_changes!.find((c) => c.source_id === "mol_minimum_wage")!
    expect(wage).toMatchObject({ status: "open", amended_on: "2026-10-16" })
    expect(wage.summary).toContain("30,900元")
    expect(wage.summary).not.toContain("29,500元")
    expect(notes("law_watch_change").length).toBeGreaterThan(0)
    const before = fake.db.law_watch_changes!.length
    await run(later(1))
    expect(fake.db.law_watch_changes).toHaveLength(before)
  })

  it("只寫監測的表與通知，不碰費率或計薪資料", async () => {
    await run(T0)
    await run(later(1), { [LEAVE.key]: CHANGED })
    expect(new Set(fake.writes.map((w) => w.table))).toEqual(new Set(["law_watch_locks", "law_watch_sources", "law_watch_changes", "law_watch_runs", "notifications"]))
  })
})

describe("頻率與年度提醒", () => {
  const at = (iso: string, status: "ok" | "failed" = "ok", failures = 0) => ({ last_attempt_at: iso, last_success_at: iso, status, consecutive_failures: failures, last_failed_on: status === "failed" ? taipeiDate(new Date(iso)) : null }) as SourceRow
  it("每月一次：同月查過就不再查，跨月（台北日期）才查；失敗補查到滿 3 天為止", () => {
    expect(isDue(undefined, T0)).toBe(true)
    expect(isDue({ last_attempt_at: null, status: "pending" } as SourceRow, T0)).toBe(true)
    const done = at("2026-12-01T22:00:00Z")
    for (const now of ["2026-12-02T22:00:00Z", "2026-12-23T22:00:00Z", "2026-12-31T15:59:00Z"]) expect(isDue(done, new Date(now))).toBe(false)
    expect(isDue(done, new Date("2026-12-31T22:00:00Z"))).toBe(true) // 台北 1/1 06:00
    // 月中手動查失敗：補到連續 3 天，之後等下個月
    expect(isDue(at("2026-12-20T22:00:00Z", "failed", 2), new Date("2026-12-21T22:00:00Z"))).toBe(true)
    expect(isDue(at("2026-12-21T22:00:00Z", "failed", 3), new Date("2026-12-22T22:00:00Z"))).toBe(false)
    // 第 3 天當天的後幾批照試；下個月重新來過
    const stuck = at("2027-01-02T22:00:00Z", "failed", 3)
    expect(isDue(stuck, new Date("2027-01-02T23:00:00Z"))).toBe(true)
    expect(isDue(stuck, new Date("2027-01-03T22:00:00Z"))).toBe(false)
    expect(isDue(stuck, new Date("2027-01-31T22:00:00Z"))).toBe(true)
  })

  it("一個月的排程：1 日查全部，之後每天醒來都不連網站；一直失敗的只試 3 天，紀錄也只留有查的日子", async () => {
    const start = Date.parse("2026-12-31T22:00:00Z") // 台北 1/1 06:00
    const hits: number[] = []
    for (let d = 0; d <= 31; d++) {
      const s = site({ [LEAVE.key]: 403 })
      for (const hour of [0, 1]) await runLawWatch({ trigger: "cron", now: new Date(start + d * 86_400_000 + hour * 3_600_000), fetchImpl: s.impl })
      if (s.calls.length > 0) hits.push(d + 1)
      if (d === 1) expect(s.calls.map((c) => c.url)).toEqual([LEAVE.url, LEAVE.url])
    }
    expect(hits).toEqual([1, 2, 3, 32]) // 32＝2/1
    expect(fake.db.law_watch_runs).toHaveLength(8)
  })

  it("一直失敗：每月只在第 3 天提醒一次；月初排程停過幾天，補查一樣試滿 3 天", async () => {
    const day = (iso: string) => runLawWatch({ trigger: "cron", now: new Date(`${iso}T22:00:00Z`), fetchImpl: site({ [LEAVE.key]: 403 }).impl })
    const sent: string[] = []
    const seen = () => notes("law_watch_failed").length
    for (let t = Date.parse("2026-12-31"); t <= Date.parse("2027-02-28"); t += 86_400_000) {
      const iso = new Date(t).toISOString().slice(0, 10)
      if (iso >= "2027-01-31" && iso <= "2027-02-03") continue // 台北 2/1～2/4 停擺
      const before = seen()
      await day(iso)
      if (seen() > before) sent.push(iso)
    }
    expect(sent).toEqual(["2027-01-02", "2027-02-06"]) // 台北 1/3、2/7
    expect(notes("law_watch_failed").at(-1)!.body).toContain("連續 3 天")
  })

  it("12/1 起看次年：沒內建或有待公告項目 → 每週一則；齊備就不提醒", async () => {
    setStatutoryVersionProvider(() => ({ connected: true, bySource: {}, coveredYears: [2026], pending: [] }))
    expect(annualGap(new Date("2026-11-30T15:00:00Z"))).toBeNull() // 台北 11/30 23:00
    expect(annualGap(new Date("2026-11-30T16:00:00Z"))).toMatchObject({ year: 2027 }) // 台北 12/1 00:00
    setStatutoryVersionProvider(() => ({ connected: true, bySource: {}, coveredYears: [2026, 2027], pending: [{ year: 2027, label: "健保費率" }] }))
    const run = (d: number) => runLawWatch({ trigger: "cron", now: later(d), fetchImpl: site().impl })
    await run(0) // 12/24（四）
    await run(1)
    expect(notes("law_watch_annual")).toHaveLength(3)
    expect(notes("law_watch_annual")[0]!.body).toContain("健保費率")
    await run(4) // 12/28（一）新的一週
    expect(notes("law_watch_annual")).toHaveLength(6)
    setStatutoryVersionProvider(COMPLETE)
    expect(annualGap(T0)).toBeNull()
    await run(11) // 補齊後停
    expect(notes("law_watch_annual")).toHaveLength(6)
  })

  it("內建版本還沒接上：頁面有提示，但不發年度提醒", async () => {
    setStatutoryVersionProvider(null)
    expect(annualGap(T0)?.reasons[0]).toContain("尚未接上")
    for (const d of [0, 1, 7]) await runLawWatch({ trigger: "cron", now: later(d), fetchImpl: site().impl })
    expect(fake.db.notifications ?? []).toEqual([])
  })
})

/** 與 @hr/rules 的 STATUTORY_TW、DEFAULT_PENSION_WAGE_BRACKETS、STATUTORY_LEAVES 同形狀的假資料。 */
const RULES_2026 = {
  insurance: [{ effectiveFrom: "2026-01-01", pending: [] }],
  pension: [{ effectiveFrom: "2025-01-01" }, { effectiveFrom: "2026-01-01" }],
  leaves: [
    { kind: "annual", law: "勞動基準法 §38", versions: [{ from: "1900-01-01" }] },
    { kind: "marriage", law: "勞工請假規則 §2", versions: [{ from: "1900-01-01" }, { from: "2026-01-01" }] },
    { kind: "paternity", law: "性別平等工作法 §15、施行細則 §7", versions: [{ from: "2027-01-01" }] },
    { kind: "parental", law: "性別平等工作法 §16", versions: [{ from: "2026-01-01" }] },
  ],
}

describe("內建版本 provider（依 @hr/rules 匯出的形狀）", () => {
  const RULES_2027 = {
    ...RULES_2026,
    insurance: [...RULES_2026.insurance, { effectiveFrom: "2027-01-01", pending: ["健保費率（暫用現行 5.17%）", "就業保險投保薪資分級表（暫用預告草案）"] }],
    pension: [...RULES_2026.pension, { effectiveFrom: "2027-01-01" }],
  }

  it("產生來源版本、已涵蓋年度與待公告項目；勞退分級表缺年度就不算齊備", () => {
    const info = builtinStatutoryInfo(RULES_2027)
    expect(info).toMatchObject({ connected: true, coveredYears: [2026, 2027] })
    expect(info.pending.map(({ year, label }) => ({ year, label }))).toEqual([
      { year: 2027, label: "健保費率（暫用現行 5.17%）" },
      { year: 2027, label: "就業保險投保薪資分級表（暫用預告草案）" },
    ])
    expect(info.bySource.bli_pension_brackets).toEqual({ label: "2027-01-01 起適用", effectiveFrom: "2027-01-01" })
    expect(info.bySource.moj_N0030014).toMatchObject({ amendedOn: "2027-01-01" })
    expect(info.bySource.moj_N0030015).toMatchObject({ amendedOn: "2027-01-01" })
    expect(info.bySource.moj_N0030018).toMatchObject({ amendedOn: "2026-01-01" })
    expect(info.bySource.moj_N0030001!.amendedOn).toBeUndefined()
    for (const key of Object.keys(info.bySource)) expect(LAW_SOURCE_BY_KEY.has(key)).toBe(true)
    expect(builtinStatutoryInfo({ ...RULES_2027, pension: RULES_2026.pension }).coveredYears).toEqual([2026])
  })

  it("等正式公告的項目：草案不算、去年度的不算，正式公告才列為待處理", async () => {
    setStatutoryVersionProvider(createBuiltinProvider(RULES_2027))
    await runLawWatch({ trigger: "cron", now: T0, fetchImpl: site().impl })
    const awaiting = ["nhi_bracket_table", "nhi_premium_table", "bli_labor_brackets", "bli_news", "mol_news"]
    expect((fake.db.law_watch_changes ?? []).filter((c) => awaiting.includes(c.source_id))).toEqual([])
    const news = (title: string) => BLI_NEWS.replaceAll("務農致病也有保！農民罹患職業病可申請農職保給付", title)
    for (const [title, outcome] of [["勞動部預告「就業保險投保薪資分級表」草案", "baseline"], ["勞動部訂定「就業保險投保薪資分級表」，自116年1月1日施行", "changed"]] as const) {
      fake.db.law_watch_sources = []
      fake.db.law_watch_changes = []
      const r = await runLawWatch({ trigger: "cron", now: later(1), fetchImpl: site({ bli_news: news(title), nhi_premium_table: withNext(NHI_PREMIUMS) }).impl })
      expect(outcomeOf(r, "bli_news")).toBe(outcome)
      // 健保費率：116 年負擔金額表上架才算；115 年的不算
      expect(outcomeOf(r, "nhi_premium_table")).toBe("changed")
      expect(outcomeOf(r, "nhi_bracket_table")).toBe("baseline")
    }
  })

  it("待公告項目：年度提醒逐項寫明需人工確認與官方網址", async () => {
    setStatutoryVersionProvider(createBuiltinProvider(RULES_2027))
    const reasons = annualGap(T0)!.reasons
    expect(reasons).toHaveLength(3)
    expect(reasons[1]).toMatch(/^需人工確認－健保費率與平均眷口數：.*https:\/\/www\.nhi\.gov\.tw\//)
    expect(reasons[2]).toMatch(/^需人工確認－就業保險投保薪資分級表：.*https:\/\/www\.bli\.gov\.tw\//)
    await runLawWatch({ trigger: "cron", now: T0, fetchImpl: site().impl })
    expect(notes("law_watch_annual")[0]!.body).toContain("https://www.nhi.gov.tw/")
  })

  it("兩批合併後 app.ts 要接上（@hr/rules 有 STATUTORY_TW 就不能還是註解）", async () => {
    const rules = (await import("@hr/rules")) as Record<string, unknown>
    const appSource = readFileSync(new URL("../app.ts", import.meta.url), "utf8")
    const merged = "STATUTORY_TW" in rules && "STATUTORY_LEAVES" in rules
    expect(/^setStatutoryVersionProvider\(/m.test(appSource)).toBe(merged)
  })
})

describe("停擺與逾期", () => {
  const seen = (iso: string) => ({ last_success_at: iso, created_at: "2026-01-01T00:00:00Z" })

  it("超過 35 天沒成功＝逾期；從沒成功過的，加入清單超過 3 天就算", () => {
    expect(isOverdue(undefined, T0)).toBe(false)
    expect(isOverdue(seen(T0.toISOString()), later(35))).toBe(false)
    expect(isOverdue(seen(T0.toISOString()), later(35, 1))).toBe(true)
    const never = { last_success_at: null, created_at: T0.toISOString() }
    expect(isOverdue(never, later(3))).toBe(false)
    expect(isOverdue(never, later(4))).toBe(true)
  })

  it("一直因時間不足被延後的來源也算逾期", async () => {
    await runLawWatch({ trigger: "cron", now: T0, fetchImpl: site().impl, fetchDeadlineMs: 2_000 })
    expect(row("mol_news")).toMatchObject({ status: "pending" })
    await runLawWatch({ trigger: "cron", now: later(4), fetchImpl: site().impl })
    Object.assign(row("mol_news"), { status: "pending", last_success_at: null })
    expect(isOverdue(row("mol_news") as SourceRow, later(4))).toBe(true)
    expect(isOverdue(row(LEAVE.key) as SourceRow, later(4))).toBe(false)
    expect(await lawWatchNotice(later(4))).toContain("1 個法規來源逾期未檢查")
  })

  it("首頁提示：正常沒有、停擺才有；10 分鐘內不重查；關閉與從未執行寫清楚；讀不到不影響首頁", async () => {
    expect(await lawWatchNotice(T0)).toContain("尚未執行過")
    resetLawWatchNoticeCache()
    await runLawWatch({ trigger: "cron", now: T0, fetchImpl: site().impl })
    expect(await lawWatchNotice(later(1))).toBeNull()
    const reads = fake.reads.length
    expect(await lawWatchNotice(later(1, 9))).toBeNull()
    expect(fake.reads.length).toBe(reads)
    expect(await lawWatchNotice(later(4))).toBe("法規自動檢查已停擺，請確認排程設定")
    expect(await lawWatchNotice(later(36))).toMatch(/已停擺，\d+ 個法規來源逾期未檢查/)
    process.env.ENABLE_INTERNAL_JOBS = "false"
    expect(await lawWatchNotice(later(37))).toContain("自動檢查已關閉")
    fake.injectError({ table: "law_watch_sources", action: "select", error: { message: "boom" } })
    await expect(lawWatchNotice(later(38))).resolves.toBeDefined()
  })

  it("首頁提示逾時：先回沒有、一分鐘內不再等；查詢晚點完成就用它的結果", async () => {
    await runLawWatch({ trigger: "cron", now: T0, fetchImpl: site().impl })
    const real = fake.from
    let release = () => {}
    const gate = new Promise<void>((resolve) => (release = resolve))
    const spy = vi.spyOn(fake, "from").mockImplementation(((table: string) => {
      const query = real(table)
      const run = query.then.bind(query)
      query.then = ((ok: never, bad: never) => gate.then(() => run(ok, bad))) as typeof query.then
      return query
    }) as typeof fake.from)
    const started = Date.now()
    expect(await lawWatchNotice(later(5), 30)).toBeNull()
    expect(Date.now() - started).toBeLessThan(1000)
    const calls = spy.mock.calls.length
    expect(await lawWatchNotice(later(5), 30)).toBeNull()
    expect(spy.mock.calls.length).toBe(calls)
    spy.mockRestore()
    release()
    await vi.waitFor(async () => expect(await lawWatchNotice(later(5), 30)).toContain("已停擺"))
  })

  it("排程從沒執行過：手動檢查過、當天就提示，不等 3 天", async () => {
    await runLawWatch({ trigger: "manual", now: T0, fetchImpl: site().impl })
    expect(await lawWatchNotice(later(0, 1))).toBe("法規自動檢查尚未執行過，請確認排程設定")
    await runLawWatch({ trigger: "cron", now: later(0, 5), fetchImpl: site().impl })
    resetLawWatchNoticeCache()
    expect(await lawWatchNotice(later(0, 6))).toBeNull()
  })

  it("只靠手動檢查時來源不逾期，但仍提示排程停擺", async () => {
    await runLawWatch({ trigger: "cron", now: T0, fetchImpl: site().impl })
    await runLawWatch({ trigger: "manual", now: later(5), fetchImpl: site().impl })
    const notice = await lawWatchNotice(later(5))
    expect(notice).toContain("已停擺")
    expect(notice).not.toContain("逾期")
  })
})

describe("清單筆數、標題與最低工資句型", () => {
  const wage = src("mol_minimum_wage")
  const add = (text: string) => MOL.replace("</section>", `<p>♦${text}</p></section>`)
  const diffWage = (text: string) => diffSnapshots(parseSource(MOL, wage), parseSource(add(text), wage))

  it("最低工資三種寫法都讀得到；讀不懂的一則＝失敗", () => {
    expect(diffWage("民國116年3月15日發布，自116年4月1日起實施，每小時最低工資調整為215元。")).toMatchObject({ amendedOn: "2027-03-15", items: [{ effectiveFrom: "2027-04-01" }] })
    expect(diffWage("民國116年10月15日發布，自117年1月1日生效，每月最低工資為32,000元。")).toMatchObject({ items: [{ effectiveFrom: "2028-01-01" }] })
    expect(diffWage("民國116年10月15日發布，自117年1月1日起實施，調整最低工資為每月32,000元，每小時212元。")).toMatchObject({ items: [{ effectiveFrom: "2028-01-01" }] })
    expect(() => parseSource(add("民國116年10月15日核定，最低工資調為32,000元。"), wage)).toThrow("筆數對不上")
    // 同一段接著寫第二則也要算到
    expect(() => parseSource(MOL.replace("每小時最低工資為205元。", "每小時最低工資為205元。民國116年10月15日核定，最低工資調為32,000元。"), wage)).toThrow("筆數對不上")
  })

  it("金額改變＝變動；純文字小修＝只留紀錄", () => {
    const a = parseSource(MOL, wage)
    const fixed = parseSource(MOL.replace("30,900元", "30,950元"), wage)
    expect(diffSnapshots(a, fixed)?.summary).toContain("既有公告內容改變")
    expect(textEdits(a, fixed)).toBeNull()
    const wording = parseSource(MOL.replace("每小時基本工資調整為168元", "每小時基本工資為168元"), wage)
    expect(diffSnapshots(a, wording)).toBeNull()
    expect(textEdits(a, wording)?.items).toHaveLength(1)
  })

  it("勞保局附件：同檔號改適用日＝變動；屬性順序不同也讀得到；讀不到標題＝失敗", () => {
    const s = src("bli_labor_brackets")
    const a = parseSource(BLI, s)
    expect(diffSnapshots(a, parseSource(BLI.replaceAll("116年1月1日", "116年3月1日"), s))?.summary).toContain("既有公告內容改變")
    const link = '<a class="download-filebase" title="下載勞工保險投保薪資分級表(117年1月1日起適用)(pdf" href="/Files/27777">x</a></body>'
    expect(diffSnapshots(a, parseSource(BLI.replace("</body>", link), s))?.items.map((i) => i.id)).toEqual(["27777"])
    const br = link.replace("適用)(pdf", "適用)<br>(pdf").replace("27777", "27778")
    expect(diffSnapshots(a, parseSource(BLI.replace("</body>", br), s))?.items.map((i) => i.id)).toEqual(["27778"])
    expect(() => parseSource(BLI.replace("</body>", '<a href="/Files/27777">新表</a></body>'), s)).toThrow("筆數對不上")
  })

  it("勞動部要點：以點計、改一點就抓到；賦稅署：新年度出現才算；版面改變＝失敗", () => {
    const r = src("mol_disaster_attendance")
    const a = parseSource(RULE, r) as LawPageSnapshot
    expect(a).toMatchObject({ amendedOn: "2025-09-19", dateLabel: "修正日期" })
    expect(Object.keys(a.articles).sort()).toEqual(["1", "2", "3", "4", "5", "6", "6-1", "7", "8", "9"])
    expect(diffSnapshots(a, parseSource(RULE.replace("宜不扣發工資", "不得扣發工資"), r))?.summary).toBe("規定變動：第7點")
    expect(() => parseSource(RULE.replace(/<pre>/g, "<div>"), r)).toThrow("格式改變")
    const d = src("dot_withholding_table")
    const b = parseSource(DOT, d) as ListSnapshot
    expect(b.items).toHaveLength(10)
    expect(b.amendedOn).toBe("2026-12-09")
    expect(b.items[0]).toMatchObject({ title: "116年度薪資所得扣繳稅額表", date: "2026-12-09", url: "https://www.dot.gov.tw/singlehtml/ch_313?cntId=e0b58bf8365b46069b38672f16e99d41" })
    expect(diffSnapshots(b, parseSource(DOT, d))).toBeNull()
    expect(diffSnapshots(b, parseSource(DOT.replaceAll("e0b58bf8365b46069b38672f16e99d41", "a".repeat(32)).replaceAll("116年度薪資所得扣繳稅額表", "117年度薪資所得扣繳稅額表"), d))?.summary).toContain("117年度")
    expect(() => parseSource(DOT.replace(/發布日期：/g, "日期"), d)).toThrow("格式改變")
    expect(() => parseSource(DOT.replace("12 筆資料", "0 筆資料"), d)).toThrow("筆數對不上")
    // 搜尋條件失效、列出全部公告 → 失敗，不當成沒有變動
    expect(() => parseSource(DOT.replaceAll("113年度薪資所得扣繳稅額表", "115年11月份重要措施"), d)).toThrow("搜尋沒有生效")
  })

  it("最低工資：點號與斜線日期讀得到；其他寫法讀不懂＝失敗，不當成沒有變動", () => {
    const hit = { amendedOn: "2027-10-15", items: [{ date: "2027-10-15", effectiveFrom: "2028-01-01" }] }
    for (const text of [
      "116.10.15發布，自117.1.1起實施，訂定每月最低工資為32,000元，每小時最低工資為212元。",
      "民國116.10.15發布，自117.01.01起實施，每月最低工資為32,000元。",
      "116/10/15公告，自117/1/1生效，每小時最低工資調整為212.5元。",
      "１１６．１０．１５發布，自１１７．１．１起實施，每月最低工資為３２，０００元。",
    ]) expect(diffWage(text), text).toMatchObject(hit)
    for (const text of [
      "2027年10月15日發布，自2028年1月1日起實施，每月最低工資為32,000元。",
      "一百十六年十月十五日發布，每月最低工資為三萬二千元。",
      "116.10.15發布，自117.1.1起實施，最低工資每月新臺幣32,000元。",
      "116.13.15發布，自117.1.1起實施，每月最低工資為32,000元。",
    ]) expect(() => parseSource(add(text), wage), text).toThrow("筆數對不上")
    // 67 年以前的沿革文字不列入
    expect(diffWage("民國53年調整基本工資為每月450元。")).toBeNull()
  })

  it("扣繳稅額表新鮮度：12/20 起沒有次年度的表＝待確認；年中看當年度", () => {
    const d = src("dot_withholding_table")
    const a = parseSource(DOT, d)
    const without = parseSource(DOT.replaceAll("116年度薪資", "105年度薪資"), d)
    const at = (day: string) => new Date(`${day}T04:00:00Z`)
    expect(awaitedYear(d, a, at("2026-12-24"))).toBeNull()
    expect(awaitedYear(d, without, at("2026-12-19"))).toBeNull()
    expect(awaitedYear(d, without, at("2026-12-20"))).toBe(2027)
    expect(awaitedYear(d, without, at("2027-02-01"))).toBe(2027)
    expect(awaitedYear(d, a, at("2027-12-20"))).toBe(2028)
    expect(awaitedYear(LEAVE, a, at("2027-12-20"))).toBeNull()
    expect(awaitedYear(d, null, at("2027-12-20"))).toBeNull()
  })

  it("新制定法律名稱後的「（112.12.27制定）」註記不影響比對", () => {
    const page = lawPage("moj_N0030028").replace(/(id="hlLawName"[^>]*>)[^<]+/, "$1最低工資法（112.12.27制定）")
    expect(parseSource(page, src("moj_N0030028"))).toMatchObject({ mode: "law" })
  })
})

describe("端點", () => {
  const app = express()
  app.use(express.json())
  app.use(lawWatchRouter)
  let server: Server
  beforeAll(async () => {
    server = await new Promise<Server>((resolve) => {
      const s = app.listen(0, "127.0.0.1", () => resolve(s))
    })
  })
  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })
  const as = (id: string) => ({ "x-test-user": `u-${id}` })
  const cron = (auth?: string) => {
    const r = request(server).get("/internal/cron/law-watch")
    return auth ? r.set("authorization", auth) : r
  }

  it("cron：未設密鑰 503；沒帶或帶錯 401；正確才執行", async () => {
    const s = site()
    vi.stubGlobal("fetch", s.impl)
    expect((await cron("Bearer undefined")).status).toBe(503)
    process.env.CRON_SECRET = "test-cron-secret"
    expect((await cron()).status).toBe(401)
    expect((await cron("Bearer wrong")).status).toBe(401)
    expect((await cron("test-cron-secret")).status).toBe(401)
    expect(s.calls).toEqual([])
    process.env.ENABLE_INTERNAL_JOBS = "false"
    expect(await cron("Bearer test-cron-secret")).toMatchObject({ status: 409, body: { error: "internal_jobs_paused" } })
    expect(s.calls).toEqual([])
    expect((await request(server).get("/law-watch").set(as(HR))).body.cron).toEqual({ enabled: false, lastRunAt: null, stale: false })
    process.env.ENABLE_INTERNAL_JOBS = "true"
    const ok = await cron("Bearer test-cron-secret")
    expect(ok.status).toBe(200)
    expect(ok.body.state).toBe("done")
    const view = (await request(server).get("/law-watch").set(as(HR))).body
    expect(view.cron).toMatchObject({ enabled: true, stale: false })
    expect(view.cron.lastRunAt).toBeTruthy()
    // 排程停了：來源轉為逾期、頁首標停擺
    for (const r of fake.db.law_watch_sources!) r.last_success_at = "2026-01-01T00:00:00Z"
    fake.db.law_watch_locks!.find((l) => l.id === "cron")!.updated_at = "2026-01-01T00:00:00Z"
    const stopped = (await request(server).get("/law-watch").set(as(HR))).body
    expect(stopped.cron.stale).toBe(true)
    expect(stopped.sources.every((x: { overdue: boolean }) => x.overdue)).toBe(true)
  })

  it("GET：一般員工、會計、離職 HR 403；HR 可看但不能操作", async () => {
    for (const id of [STAFF, ACCOUNTANT, GONE_HR]) expect((await request(server).get("/law-watch").set(as(id))).status).toBe(403)
    const res = await request(server).get("/law-watch").set(as(HR))
    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({ ready: true, canManage: false })
    expect(res.body.sources).toHaveLength(LAW_SOURCES.length)
    expect(res.body.sources[0]).toMatchObject({ status: "never", amendedOn: null })
    for (const path of ["/law-watch/check", "/law-watch/changes/c3000000-0000-4000-8000-000000000001/resolve"]) {
      for (const id of [STAFF, HR, ACCOUNTANT]) expect((await request(server).post(path).set(as(id)).send({})).status).toBe(403)
    }
  })

  it("立即檢查：平台管理員可用，10 分鐘內再按 429；內建版本與官網修正日比新舊", async () => {
    vi.stubGlobal("fetch", site().impl)
    setStatutoryVersionProvider(() => ({ ...COMPLETE(), bySource: { [LEAVE.key]: { label: "2026-01-01 起適用", amendedOn: "2025-12-09" } } }))
    expect((await request(server).post("/law-watch/check").set(as(PLATFORM)).send({})).status).toBe(200)
    const again = await request(server).post("/law-watch/check").set(as(PLATFORM)).send({})
    expect(again.status).toBe(429)
    expect(Number(again.headers["retry-after"])).toBeGreaterThan(500)
    const view = await request(server).get("/law-watch").set(as(PLATFORM))
    expect(view.body.canManage).toBe(true)
    const leave = view.body.sources.find((s: { key: string }) => s.key === LEAVE.key)
    expect(leave).toMatchObject({ status: "ok", amendedOn: "2026-09-30", builtinLabel: "2026-01-01 起適用", officialNewer: true })
  })

  it("查詢紀錄：自動與手動各留一筆，細節含每個來源讀到的資料；姓名只給同公司；一般員工看不到", async () => {
    vi.stubGlobal("fetch", site({ [LEAVE.key]: 403 }).impl)
    await runLawWatch({ trigger: "cron", now: T0, fetchImpl: site({ [LEAVE.key]: 403 }).impl })
    expect((await request(server).post("/law-watch/check").set(as(PLATFORM)).send({})).status).toBe(200)
    const list = (await request(server).get("/law-watch/runs").set(as(HR))).body
    expect(list.hasMore).toBe(false)
    expect(list.runs).toHaveLength(2)
    const manual = list.runs.find((r: { trigger: string }) => r.trigger === "manual")
    const auto = list.runs.find((r: { trigger: string }) => r.trigger === "cron")
    expect(manual.actor).toBe("測試platform_admin")
    expect(auto).toMatchObject({ actor: null, counts: { failed: 1, baseline: LAW_SOURCES.length - 1, changed: 0 } })
    expect(auto).not.toHaveProperty("sources")

    const detail = (await request(server).get(`/law-watch/runs/${auto.id}`).set(as(HR))).body
    expect(detail.sources).toHaveLength(LAW_SOURCES.length)
    const of = (key: string) => detail.sources.find((s: { key: string }) => s.key === key)
    expect(of(LEAVE.key)).toMatchObject({ name: LEAVE.name, url: LEAVE.url, outcome: "failed", read: null })
    expect(of(LEAVE.key).error).toContain("403")
    expect(of("nhi_premium_table").read.items[0].title).toContain("健保費率 5.17%")
    expect(of("mol_disaster_attendance").read).toMatchObject({ amendedOn: "2025-09-19", dateLabel: "修正日期", count: 10, unit: "點" })

    fake.db.law_watch_runs!.find((r) => r.trigger === "manual")!.actor_tenant_id = OTHER_TENANT_ID
    expect((await request(server).get(`/law-watch/runs/${manual.id}`).set(as(HR))).body.actor).toBe("平台管理員")
    for (const path of ["/law-watch/runs", `/law-watch/runs/${auto.id}`]) {
      for (const id of [STAFF, ACCOUNTANT, GONE_HR]) expect((await request(server).get(path).set(as(id))).status).toBe(403)
    }
    expect((await request(server).get("/law-watch/runs/abc").set(as(HR))).status).toBe(400)
    expect((await request(server).get("/law-watch/runs?before=abc").set(as(HR))).status).toBe(400)
    expect((await request(server).get("/law-watch/runs/c3000000-0000-4000-8000-000000000009").set(as(HR))).status).toBe(404)
  })

  it("查詢紀錄分頁：每頁 20 筆，往前翻不重複", async () => {
    fake.db.law_watch_runs = Array.from({ length: 25 }, (_, i) => ({ id: `c4000000-0000-4000-8000-0000000000${String(i).padStart(2, "0")}`, trigger: "cron", started_at: later(i).toISOString(), finished_at: later(i).toISOString(), actor_tenant_id: null, actor_emp_id: null, counts: {}, results: [] }))
    const first = (await request(server).get("/law-watch/runs").set(as(HR))).body
    expect([first.runs.length, first.hasMore, first.runs[0].startedAt]).toEqual([20, true, later(24).toISOString()])
    const second = (await request(server).get("/law-watch/runs").query({ before: first.runs.at(-1).startedAt }).set(as(HR))).body
    expect([second.runs.length, second.hasMore, second.runs.at(-1).startedAt]).toEqual([5, false, later(0).toISOString()])
  })

  it("查到一半資料庫出錯：已查完的仍留紀錄，錯誤照樣往外丟", async () => {
    await runLawWatch({ trigger: "cron", now: T0, fetchImpl: site().impl })
    dueAgain(later(1))
    fake.injectError({ table: "law_watch_changes", action: "insert", error: { message: "boom" } })
    await expect(runLawWatch({ trigger: "cron", now: later(1), fetchImpl: site({ [LEAVE.key]: MOJ.replace("婚假十四日", "婚假十六日") }).impl })).rejects.toThrow("boom")
    expect(fake.db.law_watch_runs).toHaveLength(2)
    expect((fake.db.law_watch_runs![1]!.results as unknown[]).length).toBe(LAW_SOURCES.length - 1)
  })

  it("查詢紀錄寫不進去：檢查結果與通知照常", async () => {
    fake.injectError({ table: "law_watch_runs", action: "insert", error: { message: "boom" } })
    const r = await runLawWatch({ trigger: "cron", now: T0, fetchImpl: site().impl })
    expect(r.state).toBe("done")
    expect(row(LEAVE.key).status).toBe("ok")
  })

  it("標為已處理：留處理人、時間、備註與稽核；重複按 409；別家公司看不到姓名與備註", async () => {
    const id = "c3000000-0000-4000-8000-000000000001"
    fake.db.law_watch_changes = [
      { id, source_id: LEAVE.key, fingerprint: "x", amended_on: "2027-01-05", previous_amended_on: "2026-09-30", summary: "條文變動：第2條", items: [], official_url: LEAVE.url, detected_at: T0.toISOString(), notified_at: null, status: "open", resolved_at: null, resolved_by_tenant_id: null, resolved_by_emp_id: null, resolve_note: null },
    ]
    const post = (body: object) => request(server).post(`/law-watch/changes/${id}/resolve`).set(as(PLATFORM)).send(body)
    expect((await post({ note: "x".repeat(501) })).status).toBe(400)
    expect((await post({ note: "已核對" })).status).toBe(200)
    expect((await post({ note: "再按一次" })).status).toBe(409)
    expect(fake.db.law_watch_changes[0]).toMatchObject({ status: "resolved", resolved_by_emp_id: PLATFORM, resolve_note: "已核對" })
    expect(fake.db.audit_logs).toHaveLength(1)
    const mine = await request(server).get("/law-watch").set(as(HR))
    expect(mine.body.changes[0]).toMatchObject({ resolvedBy: "測試platform_admin", resolveNote: "已核對" })
    fake.db.law_watch_changes[0]!.resolved_by_tenant_id = OTHER_TENANT_ID
    const other = await request(server).get("/law-watch").set(as(HR))
    expect(other.body.changes[0]).toMatchObject({ resolvedBy: "平台管理員", resolveNote: null })
  })

  it("資料表還沒建立：頁面照樣打得開、操作回 503", async () => {
    fake.injectError({ table: "law_watch_sources", action: "select", error: { message: "missing", code: "PGRST205" } })
    const res = await request(server).get("/law-watch").set(as(PLATFORM))
    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({ ready: false, changes: [] })
    expect((await request(server).post("/law-watch/check").set(as(PLATFORM)).send({})).status).toBe(503)
  })

  it("vercel.json 的 cron 指到這支端點", () => {
    const cfg = JSON.parse(readFileSync(new URL("../../vercel.json", import.meta.url), "utf8")) as { crons: Array<{ path: string; schedule: string }> }
    const slots = cfg.crons.filter((c) => c.path.startsWith("/internal/cron/law-watch"))
    expect(slots.length).toBeGreaterThanOrEqual(2) // 一批跑不完，下一批接著跑
    // Vercel 免費方案：每個排程一天只能一次，否則整個部署會失敗。
    for (const c of cfg.crons) expect(c.schedule).toMatch(/^\d+ \d+ \* \* \*$/)
  })
})

describe("AI 代操作的限制", () => {
  it("標為已處理要本人到後台確認；立即檢查、補登事件、LINE 綁定碼要二段確認", async () => {
    const { dangerOf } = await import("../services/mcp/danger.js")
    const id = "aaaaaaaa-0000-4000-8000-000000000001"
    expect(dangerOf("POST", `/law-watch/changes/${id}/resolve`, {})?.tier).toBe("high")
    expect(dangerOf("POST", "/law-watch/check", {})?.tier).toBe("medium")
    expect(dangerOf("PATCH", `/requests/${id}/statutory-event`, {})?.tier).toBe("medium")
    expect(dangerOf("POST", "/me/line-binding/code", {})?.tier).toBe("medium")
  })
})

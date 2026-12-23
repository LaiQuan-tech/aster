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
import { setStatutoryVersionProvider } from "../services/law-watch/builtin.js"
import { assertAllowedUrl, fetchOfficialPage, type FetchLike } from "../services/law-watch/fetch.js"
import { diffSnapshots, mergeSnapshot, parseSource, type LawPageSnapshot, type ListSnapshot } from "../services/law-watch/parse.js"
import { annualGap, isDue, runLawWatch, type LawWatchRun, type SourceRow } from "../services/law-watch/run.js"
import { LAW_SOURCE_BY_KEY, LAW_SOURCES, LAW_WATCH_HOSTS } from "../services/law-watch/sources.js"
import { fake, OTHER_TENANT_ID, TENANT_ID } from "./helpers/fake-supabase.js"

const fx = (name: string) => readFileSync(new URL(`./fixtures/law-watch/${name}`, import.meta.url), "utf8")
const MOJ = fx("moj-N0030006.html")
const BLI = fx("bli-0005475.html")
const MOL = fx("mol-minimum-wage.html")
const GAZETTE = fx("gazette-tables.html")
const FEED = fx("gazette-latest.xml")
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
const RATE = GAZETTE.replace(/全民健康保險投保金額分級表/g, "全民健康保險費率")
const PREMIUM = BLI.replace(/勞工保險投保薪資分級表/g, "就業保險費分擔金額表").replace(/就業保險費/g, "就業保險保險費")
const PENSION = BLI.replace(/勞工保險投保薪資分級表/g, "勞工退休金月提繳分級表")

type Reply = string | number | "timeout" | { redirect: string }
/** 假官網：overrides 以來源 key 指定回應。 */
function site(overrides: Record<string, Reply> = {}) {
  const calls: Array<{ url: string; init: RequestInit }> = []
  const impl: FetchLike = async (url, init) => {
    calls.push({ url, init })
    const s = LAW_SOURCES.find((x) => x.url === url)
    if (!s) return new Response("", { status: 404 })
    const reply: Reply =
      overrides[s.key] ??
      (s.group === "moj" ? (s.key === LEAVE.key ? MOJ : lawPage(s.key)) : s.key === "mol_minimum_wage" ? MOL : s.key === "bli_labor_brackets" ? BLI : s.key === "bli_labor_premiums" ? PREMIUM : s.key === "bli_pension_brackets" ? PENSION : s.key === "gazette_nhi_rate" ? RATE : s.key === "gazette_latest" ? FEED : GAZETTE)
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
const COMPLETE = () => ({ connected: true, bySource: {}, coveredYears: [2026, 2027], pending: [] })

beforeEach(() => {
  fake.reset()
  resetColumnProbeCache()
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

  it("公報：只留相關公告、標出草案；舊公告被擠掉不算變動；0 筆視為失敗", () => {
    const s = src("gazette_tables")
    const a = parseSource(GAZETTE, s) as ListSnapshot
    expect(a.items.map((i) => i.id)).toContain("169851")
    expect(a.items.find((i) => i.id === "169851")).toMatchObject({ draft: true, date: "2026-12-01" })
    const fewer = parseSource(GAZETTE.split('<div class="List_Item">').slice(0, 3).join('<div class="List_Item">'), s)
    expect(diffSnapshots(a, fewer)).toBeNull()
    // 累積看過的項目：之後舊公告又回到第一頁也不會誤報
    expect(diffSnapshots(mergeSnapshot(a, fewer), a)).toBeNull()
    const fresh = GAZETTE.replaceAll("169851", "171234").replaceAll("預告「全民健康保險投保金額分級表」修正草案", "修正「全民健康保險投保金額分級表」")
    expect(diffSnapshots(a, parseSource(fresh, s))?.items.map((i) => [i.id, i.draft ?? false])).toEqual([["171234", false]])
    expect(() => parseSource(GAZETTE.replace(/共\d+筆資料/, "共0筆資料"), s)).toThrow("沒有回傳任何公告")
    expect(() => parseSource("<html><body>查詢失敗</body></html>", s)).toThrow("查詢筆數")
  })
})

describe("公報最新一期（開放資料 XML）", () => {
  const s = src("gazette_latest")
  const withNew = FEED.replace("</Gazette>", "<Record>\n<MetaId><![CDATA[171500]]></MetaId>\n<Date_Published><![CDATA[中華民國115年12月24日]]></Date_Published>\n<Title><![CDATA[衛生福利部公告：修正「全民健康保險費率」，自116年1月1日生效]]></Title>\n</Record>\n</Gazette>")

  it("當期沒有相關公告＝正常；有才列出；空檔、截斷、欄位改名＝失敗", () => {
    const a = parseSource(FEED, s) as ListSnapshot
    expect(a.items).toEqual([])
    expect(diffSnapshots(a, parseSource(withNew, s))).toMatchObject({ amendedOn: "2026-12-24", items: [{ id: "171500" }] })
    expect(() => parseSource("<Gazette>\n</Gazette>", s)).toThrow("沒有任何公告")
    expect(() => parseSource(FEED.slice(0, -40), s)).toThrow("不完整")
    expect(() => parseSource(FEED.replace(/MetaId/g, "Id"), s)).toThrow("格式改變")
  })

  it("每日與每週查詢看到同一則公告只算一次", async () => {
    await runLawWatch({ trigger: "cron", now: T0, fetchImpl: site().impl })
    const search = RATE.replace(/169851/g, "171500")
    await runLawWatch({ trigger: "manual", now: later(1), fetchImpl: site({ gazette_latest: withNew, gazette_nhi_rate: search }).impl })
    expect(fake.db.law_watch_changes!.map((c) => [c.source_id, c.official_url])).toEqual([["gazette_latest", "https://gazette.nat.gov.tw/egFront/detail.do?metaid=171500"]])
  })
})

describe("抓取限制", () => {
  it("來源都在允許網域、key 不重複；其他網域、http、帶埠或帳號一律拒絕", () => {
    expect(new Set(LAW_SOURCES.map((s) => s.key)).size).toBe(LAW_SOURCES.length)
    for (const s of LAW_SOURCES) expect(LAW_WATCH_HOSTS.has(assertAllowedUrl(s.url).hostname)).toBe(true)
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
    expect(s.calls[0]!.init.headers).toEqual({ "user-agent": "statute-monitor/1.0", accept: "text/html, application/xml" })
    expect(s.calls[0]!.init.redirect).toBe("manual")
    await expect(fetchOfficialPage(LEAVE.url, 20, site({ [LEAVE.key]: "timeout" }).impl)).rejects.toThrow("逾時")
  })
})

describe("執行：基準、變動、失敗、去重", () => {
  const run = (now: Date, overrides: Record<string, Reply> = {}, trigger: "cron" | "manual" = "cron") => runLawWatch({ trigger, now, fetchImpl: site(overrides).impl })
  const CHANGED = MOJ.replace("婚假十四日", "婚假十六日").replace("115 年 09 月 30 日", "116 年 01 月 05 日")

  it("首次只建基準、不通知；隔天沒變也不通知", async () => {
    const first = await run(T0)
    expect(first.state === "done" && first.sources.map((s) => s.outcome)).toEqual(LAW_SOURCES.map(() => "baseline"))
    const second = await run(later(1))
    expect(second.state === "done" && new Set(second.sources.map((s) => s.outcome))).toEqual(new Set(["unchanged"]))
    expect(second.state === "done" && second.sources.map((s) => s.key)).not.toContain("gazette_tables") // 每週一次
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
    const r = await runLawWatch({ trigger: "cron", now: T0, fetchImpl: site().impl, fetchDeadlineMs: 20_000 })
    expect(outcomeOf(r, "gazette_nhi_rate")).toBe("deferred")
    expect(fake.db.law_watch_sources!.some((s) => s.id === "gazette_nhi_rate")).toBe(false)
    const next = site()
    await runLawWatch({ trigger: "cron", now: later(0, 10), fetchImpl: next.impl })
    expect(next.calls.map((c) => LAW_SOURCES.find((s) => s.url === c.url)!.key)).toEqual(["gazette_tables", "gazette_nhi_rate"])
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

  it("只寫監測三張表與通知，不碰費率或計薪資料", async () => {
    await run(T0)
    await run(later(1), { [LEAVE.key]: CHANGED })
    expect(new Set(fake.writes.map((w) => w.table))).toEqual(new Set(["law_watch_locks", "law_watch_sources", "law_watch_changes", "notifications"]))
  })
})

describe("頻率與年度提醒", () => {
  const ok = (iso: string, status: "ok" | "failed" = "ok") => ({ last_success_at: iso, status }) as SourceRow
  it("10 月到 1 月每天；其餘每週一，失敗或超過 7 天會補查；同一天成功過就不再查", () => {
    expect(isDue(undefined, T0)).toBe(true)
    expect(isDue(ok("2026-12-22T22:00:00Z"), T0)).toBe(true)
    expect(isDue(ok("2026-12-23T22:00:00Z"), later(0, 20))).toBe(false)
    const wed = new Date("2027-05-04T22:00:00Z") // 台北 5/5（三）
    expect(isDue(ok("2027-05-02T22:00:00Z"), wed)).toBe(false)
    expect(isDue(ok("2027-05-02T22:00:00Z", "failed"), wed)).toBe(true)
    expect(isDue(ok("2027-04-27T21:00:00Z"), wed)).toBe(true)
    expect(isDue(ok("2027-05-02T22:00:00Z"), new Date("2027-05-09T22:00:00Z"))).toBe(true) // 台北 5/10（一）
    expect(isDue(ok("2027-05-03T22:00:00Z"), wed, "daily")).toBe(true)
    expect(isDue(ok("2026-12-22T22:00:00Z"), T0, "weekly")).toBe(false)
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
    setStatutoryVersionProvider(null)
    expect(annualGap(T0)).toMatchObject({ year: 2027 })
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
    const ok = await cron("Bearer test-cron-secret")
    expect(ok.status).toBe(200)
    expect(ok.body.state).toBe("done")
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
    expect(cfg.crons).toEqual([{ path: "/internal/cron/law-watch", schedule: "0,10,20,30,40 22 * * *" }])
  })
})

import express, { type NextFunction, type Request, type Response } from "express"
import request from "supertest"
import { beforeEach, describe, expect, it, vi } from "vitest"

/**
 * I-1（2026-12-27）獎金趴數只給老闆＋算獎金的人。算獎金的人＝老闆授權「可看集團財務」的 hr_admin，
 * 或權限總覽把 HR 的「專案分潤」調到可看以上。經理、主辦、會計、一般 HR、成員（含自己的趴數）API 都不回。
 * fake-supabase，不連 DB；全部假資料。
 */
vi.mock("../lib/supabase.js", async () => (await import("./helpers/fake-supabase.js")).fakeSupabaseModule())
vi.mock("../services/project-bonus-recompute.js", () => ({ recomputeDraftRunsAfterWrite: async () => {} }))

import { buildBonusRunWorkbook } from "../lib/xlsx/bonus-runs.js"
import { bonusRunsRouter, maskProfit } from "../routes/bonus-runs.js"
import { projectBackupsRouter } from "../routes/project-backups.js"
import { projectsRouter } from "../routes/projects.js"
import { computeAuditDiff, hideSharePctInDiff, SHARE_PCT_HIDDEN } from "../services/audit-labels.js"
import { resetBillingBonusQuarterProbe } from "../services/billing-bonus.js"
import { loadSharePctAccess } from "../services/financial-visibility.js"
import { buildNotebook, type NotebookInput } from "../services/project-notebook.js"
import { EMP, PID, seedBonusGaps, TOKEN } from "./helpers/bonus-gap-fixtures.js"
import { fake, TENANT_ID, type Row } from "./helpers/fake-supabase.js"

const app = express()
app.use(express.json())
for (const r of [bonusRunsRouter, projectBackupsRouter, projectsRouter]) app.use(r)
app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  res.status(500).json({ error: err instanceof Error ? err.message : String(err) })
})
const get = (path: string, token: string) => request(app).get(path).set("Authorization", `Bearer ${token}`)
const send = (method: "post" | "put" | "patch", path: string, token: string, body: object) =>
  request(app)[method](path).set("Authorization", `Bearer ${token}`).send(body)

const employee = (id: string) => (fake.db.employees as Row[]).find((e) => e.id === id) as Row
const openMatrix = (level: string) => {
  const t = fake.db.tenants![0]!
  t.features = { ...t.features, permissionMatrix: { "projects.profitShare": { hr_admin: level } } }
}
const grantHr = () => {
  employee(EMP.hr).features = { seeGroupFinancials: true }
}
/** 回應任何一層都不能出現有值的趴數鍵（access.sharePct 是「看不看得到」的布林旗標，不算）。 */
const pctKeys = ["sharePct", "sharePctByRole", "defaultSharePctByRole", "unallocatedPct"]
function leaked(value: unknown, path = ""): string[] {
  if (Array.isArray(value)) return value.flatMap((v, i) => leaked(v, `${path}[${i}]`))
  if (!value || typeof value !== "object") return []
  return Object.entries(value as Row).flatMap(([k, v]) => (pctKeys.includes(k) && v !== null && typeof v !== "boolean" ? [`${path}.${k}`] : leaked(v, `${path}.${k}`)))
}

beforeEach(() => {
  resetBillingBonusQuarterProbe()
  seedBonusGaps()
  // 測試主管是 OK 案的專案經理（看得到分潤名單，但不該看到趴數）。
  fake.db.project_members!.push({ id: "m-mgr", tenant_id: TENANT_ID, project_id: PID.UNDER, employee_id: EMP.mgr, role_in_project: "manager", share_pct: "5", share_amount: null })
  fake.db.projects!.find((p) => p.id === PID.UNDER)!.share_pct_by_role = { manager: 25, lead: 15, support: 5, member: 2 }
  fake.db.project_settings = [{ tenant_id: TENANT_ID, disciplines: ["電機"], default_share_pct_by_role: { manager: 12, lead: 8, support: 3, member: 1 } }]
})

describe("loadSharePctAccess", () => {
  const can = (id: string) => loadSharePctAccess(TENANT_ID, employee(id) as never)
  it("預設：只有老闆與 platform_admin；一般 HR、會計、主管、員工都不行", async () => {
    expect(await can(EMP.boss)).toBe(true)
    expect(await can(EMP.pa)).toBe(true)
    for (const id of [EMP.hr, EMP.acct, EMP.mgr, EMP.a]) expect(await can(id), id).toBe(false)
  })
  it("HR 被授權可看集團財務 → 可以", async () => {
    grantHr()
    expect(await can(EMP.hr)).toBe(true)
  })
  it("權限總覽開到可看／可改 → HR 可以；不可看 → 不行；主管與會計不因此看到", async () => {
    for (const level of ["view", "edit"]) {
      openMatrix(level)
      expect(await can(EMP.hr), level).toBe(true)
      for (const id of [EMP.acct, EMP.mgr, EMP.a]) expect(await can(id), id).toBe(false)
    }
    openMatrix("none")
    expect(await can(EMP.hr)).toBe(false)
  })
})

describe("專案端 API", () => {
  const paths = [`/projects/${PID.UNDER}`, `/projects/${PID.UNDER}/members`, "/my/project-shares", "/my/bonus-history"]

  it("老闆看得到成員趴數與本案各角色趴數", async () => {
    const members = await get(`/projects/${PID.UNDER}/members`, TOKEN.boss)
    expect(members.body.canSeeSharePct).toBe(true)
    expect((members.body.members as Row[]).map((m) => m.sharePct).sort()).toEqual([30, 5, 50].sort())
    expect((await get(`/projects/${PID.UNDER}`, TOKEN.boss)).body.project.sharePctByRole).toEqual({ manager: 25, lead: 15, support: 5, member: 2 })
  })

  it.each([["經理", TOKEN.mgr], ["一般成員", TOKEN.staff], ["會計", TOKEN.acct], ["一般 HR", TOKEN.hr]])("%s：每支 API 都沒有趴數", async (_label, token) => {
    for (const path of paths) {
      const res = await get(path, token)
      expect(res.status, `${path} ${JSON.stringify(res.body)}`).toBeLessThan(404)
      expect(leaked(res.body), path).toEqual([])
    }
  })

  it("角色預設趴數：一般 HR 的設定頁沒有這個鍵；老闆與算獎金的 HR 有", async () => {
    const plain = await get("/project-settings", TOKEN.hr)
    expect(plain.status).toBe(200)
    expect(plain.body.canSeeSharePct).toBe(false)
    expect(plain.body.settings).not.toHaveProperty("defaultSharePctByRole")
    expect((await get("/project-settings", TOKEN.boss)).body.settings.defaultSharePctByRole).toMatchObject({ manager: 12 })
    grantHr()
    expect((await get("/project-settings", TOKEN.hr)).body.settings.defaultSharePctByRole).toMatchObject({ manager: 12 })
  })

  it("看不到的人不能用「送原值」試猜：對的、錯的趴數得到同樣的 403，且沒寫入", async () => {
    const id = (fake.db.project_members as Row[]).find((m) => m.project_id === PID.UNDER && m.employee_id === EMP.a)!.id as string
    const tries = await Promise.all([50, 49].map((sharePct) => send("patch", `/projects/${PID.UNDER}/members/${id}`, TOKEN.mgr, { sharePct })))
    expect(tries.map((r) => [r.status, r.body.error])).toEqual([[403, "bonus_edit_boss_only"], [403, "bonus_edit_boss_only"]])
    expect((fake.db.project_members as Row[]).find((m) => m.id === id)!.share_pct).toBe("50")
  })
})

describe("獎金批次（算獎金頁）與 Excel", () => {
  const preview = (token: string) => send("post", "/bonus-runs/preview", token, { asOf: "2026-12-31", label: "2026-Q4" })

  it("一般 HR 試算：金額照給，趴數與未分配 % 全是 null；算獎金的 HR 看得到", async () => {
    const plain = await preview(TOKEN.hr)
    expect(plain.status, JSON.stringify(plain.body)).toBe(200)
    expect(plain.body).toMatchObject({ canSeeSharePct: false, canSeeProfit: false })
    expect(leaked(plain.body)).toEqual([])
    expect((plain.body.items as Row[]).some((i) => i.amount > 0)).toBe(true)
    openMatrix("view")
    const opened = await preview(TOKEN.hr)
    expect(opened.body).toMatchObject({ canSeeSharePct: true, canSeeProfit: false })
    expect((opened.body.items as Row[]).some((i) => i.sharePct === 50)).toBe(true)
    // 毛利類仍遮
    expect((opened.body.items as Row[]).every((i) => i.bonusPool === null && i.bonusRatePct === null)).toBe(true)
  })

  it("maskProfit：看得到毛利但看不到趴數、或反過來，各遮各的；snapshot 巢狀也遮", () => {
    const detail = {
      items: [{ sharePct: 40, unallocatedPct: 60, bonusPool: 1000, amount: 5 }] as never,
      snapshot: { projects: [{ bonusPool: 1000, members: [{ sharePct: 40, amount: 5 }] }] },
    }
    const hiddenPct = maskProfit(detail, true, false)
    expect(leaked(hiddenPct)).toEqual([])
    expect(hiddenPct.items[0]).toMatchObject({ bonusPool: 1000, amount: 5 })
    const hiddenProfit = maskProfit(detail, false, true)
    expect(hiddenProfit.items[0]).toMatchObject({ sharePct: 40, bonusPool: null, amount: 5 })
  })

  it("Excel：showSharePct=false 沒有任何 % 分配欄；姓名、本次獎金、備註都在", async () => {
    const item = (id: string, name: string, role: string, sharePct: number, amount: number) => ({
      id, runId: "r", projectId: "p", projectCode: "T-1", projectName: "測試案", employeeId: id, employeeName: name, empNo: null, roleInProject: role,
      shareMode: "pool_pct", sharePct, shareAmount: null, bonusRatePct: 0.5, bonusPool: 50_000, contractTotal: 1_000_000, previousReceived: 0, previousReceivedPct: 0,
      currentReceived: 600_000, currentReceivedPct: 0.6, receivedTotal: 600_000, receivedPct: 0.6, entitledCumulative: amount, paidBefore: 0, amount,
      unallocatedPct: 23, projectNote: "測試備註", overpaid: false, overpaidBy: 0,
    })
    const run = { id: "r", label: "115 7-9", asOf: "2026-09-30", status: "draft", kind: "regular", totals: { total: 9_000 }, note: null } as never
    // 7 位組員：放不下的會寫進備註「其他分配」。
    const items = [item("e0", "測試經理", "manager", 11, 3_000), ...[1, 2, 3, 4, 5, 6].map((i) => item(`e${i}`, `測試員${i}`, "member", 11, 1_000))] as never
    const wb = await buildBonusRunWorkbook(run, items, { showProfit: false, showSharePct: false })
    const ws = wb.worksheets[0]!
    expect(ws.columnCount).toBe(18)
    const cells: unknown[] = []
    ws.eachRow((row) => row.eachCell({ includeEmpty: false }, (c) => cells.push(c.value)))
    expect(cells).toEqual(expect.arrayContaining(["測試經理", "測試員1", "經理", "支援", "備註", 9_000]))
    expect(cells).not.toContain("尚未分配")
    for (const secret of [0.11, 0.23]) expect(cells).not.toContain(secret)
    const text = cells.filter((c): c is string => typeof c === "string").join("\n")
    expect(text).toContain("其他分配：")
    expect(text).not.toContain("11%")
    const full = await buildBonusRunWorkbook(run, items)
    expect(full.worksheets[0]!.columnCount).toBe(27)
  })
})

describe("旁路：稽核、筆記本、備份檔", () => {
  it("稽核 diff：趴數換成說明文字，其他欄位照舊；分潤調整表依 field 判斷", () => {
    const rowBefore = { share_pct: "10", role_in_project: "member" }
    const rowAfter = { share_pct: "20", role_in_project: "lead" }
    const diff = hideSharePctInDiff("project_members", computeAuditDiff("UPDATE", rowBefore, rowAfter), rowBefore, rowAfter)
    expect(diff.find((d) => d.field === "share_pct")).toMatchObject({ before: SHARE_PCT_HIDDEN, after: SHARE_PCT_HIDDEN })
    expect(diff.find((d) => d.field === "role_in_project")).toMatchObject({ before: "member", after: "lead" })
    const adjust = (field: string) => {
      const row = { field, old_value: "10", new_value: "20" }
      return JSON.stringify(hideSharePctInDiff("project_share_adjustments", computeAuditDiff("INSERT", null, row), null, row))
    }
    for (const field of ["pct", "member_add", "member_remove"]) expect(adjust(field), field).not.toContain('"20"')
    expect(adjust("amount")).toContain('"20"')
  })

  it("筆記本時間軸：沒有 canSharePct 看不到趴數異動；角色異動照舊", () => {
    const adj = (id: string, field: string): Row => ({ id, employee_id: "e1", field, old_value: "10", new_value: "15", reason: null, changed_by_emp_id: null, created_at: "2026-02-15T02:00:00Z" })
    const input = (over: Partial<NotebookInput>): NotebookInput => ({
      project: { status: "active" }, contracts: [], billings: [], disbursements: [], subcontracts: [], subcontractPayments: [],
      shareAdjustments: [adj("s1", "pct"), adj("s2", "role"), adj("s3", "bonus_rate")], notes: [], documents: [], employeeNames: new Map(), canBonus: true, canSeeContractDocs: false, ...over,
    })
    const count = (over: Partial<NotebookInput>) => buildNotebook(input(over)).events.filter((e) => e.kind === "share").length
    expect(count({})).toBe(1)
    expect(count({ canSharePct: true })).toBe(2)
    expect(count({ canSharePct: true, canProfit: true })).toBe(3)
    expect(count({ canSharePct: true, canProfit: true, canBonus: false })).toBe(0)
  })

  it("備份 JSON（資料表全列，含趴數）：一般 HR 403 share_pct_restricted", async () => {
    const id = "abababab-0000-4000-8000-000000000001"
    fake.db.project_backup_records = [{
      id, tenant_id: TENANT_ID, period: "2026-12", trigger: "manual", status: "complete", project_count: 1, total_rows: 1, created_at: "2026-12-01T00:00:00Z",
      files: [{ name: "projects.json", path: "x/projects.json", kind: "json", bytes: 1, sha256: "x" }],
    }]
    const res = await get(`/project-backups/${id}/files/projects.json/url`, TOKEN.hr)
    expect([res.status, res.body.error]).toEqual([403, "share_pct_restricted"])
  })
})

import type { Server } from "node:http"
import express, { type NextFunction, type Request, type Response } from "express"
import request from "supertest"
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"

/**
 * 員工列表的個資欄位（idNumber／registeredAddress／birthday／bankCode／bankName／
 * bankAccount／accountHolder）與匯款帳號寫入（2026-10-07）。
 *
 *   GET /employees?include=profile
 *     • HR／平台管理員／會計拿得到七個欄位（每人一組，沒資料＝null）。
 *     • HR／平台管理員另有第二、三證號 idNumber2／idNumber3（薪資作業頁的證號搜尋用）；會計沒有
 *       這兩個鍵，employee_profiles 的 select 也不讀這兩欄（單人 profile 端點本來就只給本人或 HR）。
 *     • 不帶 include＝回應與以前完全一樣（後台約 30 個頁面、ESS 人員挑選都只拿來對照姓名）。
 *     • 一般員工／主管：路由層 requireFinance 直接 403；就算日後路由被放寬，handler 內
 *       的 isFinanceRole 判斷仍讓他們拿不到任何個資鍵，而且根本不去查 employee_profiles。
 *     • 批次：一批 100 人一次查詢，不是每人一查。
 *   PUT /employees/:empId/profile：接受匯款四欄；既有「非 HR 改資料需審核」邏輯對新區塊同樣成立。
 *
 * lib/supabase.js 換成記憶體假 PostgREST，**不碰任何 DB**；requireAuth／requireTenant／
 * requireRole 照跑（Bearer token 直接當 user id）。所有識別碼、姓名、證號、帳號都是明顯的假值。
 */

const h = vi.hoisted(() => {
  type Row = Record<string, any>
  type Op = "select" | "insert" | "upsert" | "update"
  type Filter = { kind: "eq" | "in"; col: string; val: unknown }
  const TENANT = "11111111-1111-4111-8111-111111111111"
  const OTHER_TENANT = "99999999-9999-4999-8999-999999999999"
  const ids = {
    hr: "aaaaaaaa-1111-4111-8111-aaaaaaaa0001",
    platform: "aaaaaaaa-1111-4111-8111-aaaaaaaa0002",
    accountant: "aaaaaaaa-1111-4111-8111-aaaaaaaa0003",
    manager: "aaaaaaaa-1111-4111-8111-aaaaaaaa0004",
    staff: "aaaaaaaa-1111-4111-8111-aaaaaaaa0005",
    other: "aaaaaaaa-1111-4111-8111-aaaaaaaa0006",
  }
  const db: Record<string, Row[]> = {}
  const calls: Array<{ table: string; op: Op; cols: string; filters: Filter[]; payload?: unknown }> = []
  const enqueued: Array<Record<string, any>> = []
  // true＝模擬「有人把 GET /employees 的路由層守門放寬成任何登入員工都能列」。
  const guard = { relaxFinance: false }
  let seq = 0

  function fakeFrom(table: string) {
    let op: Op = "select"
    let cols = "*"
    let payload: unknown
    let conflict: string[] = []
    const filters: Filter[] = []
    const preds: Array<(r: Row) => boolean> = []
    const matching = () => (db[table] ?? []).filter((r) => preds.every((p) => p(r)))
    // 仿 PostgREST：select 只回要的欄位（沒值＝null）；「*」回整列複本。
    const pick = (r: Row): Row =>
      cols === "*"
        ? { ...r }
        : Object.fromEntries(
            cols
              .split(",")
              .map((c) => c.trim())
              .filter(Boolean)
              .map((c) => [c, r[c] ?? null]),
          )

    function run(): { data: Row[]; error: null } {
      calls.push({ table, op, cols, filters: [...filters], payload })
      const rows = (db[table] ??= [])
      if (op === "select") return { data: matching().map(pick), error: null }
      if (op === "insert") {
        const created = ((Array.isArray(payload) ? payload : [payload]) as Row[]).map((r) => ({ id: `gen-${++seq}`, ...r }))
        rows.push(...created)
        return { data: created.map(pick), error: null }
      }
      if (op === "upsert") {
        const row = payload as Row
        const existing = rows.find((r) => conflict.every((c) => r[c] === row[c]))
        if (existing) {
          Object.assign(existing, row)
          return { data: [pick(existing)], error: null }
        }
        const created = { id: `gen-${++seq}`, ...row }
        rows.push(created)
        return { data: [pick(created)], error: null }
      }
      const hit = matching()
      for (const r of hit) Object.assign(r, payload)
      return { data: hit.map(pick), error: null }
    }

    const builder: any = {
      select: (c = "*") => ((cols = c), builder),
      insert: (p: unknown) => ((op = "insert"), (payload = p), builder),
      upsert: (p: unknown, opts?: { onConflict?: string }) => (
        (op = "upsert"),
        (payload = p),
        (conflict = String(opts?.onConflict ?? "id").split(",").map((s) => s.trim())),
        builder
      ),
      update: (p: unknown) => ((op = "update"), (payload = p), builder),
      eq: (col: string, val: unknown) => (filters.push({ kind: "eq", col, val }), preds.push((r) => r[col] === val), builder),
      in: (col: string, vals: unknown[]) => (filters.push({ kind: "in", col, val: vals }), preds.push((r) => vals.includes(r[col])), builder),
      order: () => builder,
      limit: () => builder,
      maybeSingle: async () => ({ data: run().data[0] ?? null, error: null }),
      single: async () => {
        const first = run().data[0]
        return first ? { data: first, error: null } : { data: null, error: { message: "no rows", code: "PGRST116" } }
      },
      then: (resolve: any, reject: any) => Promise.resolve(run()).then(resolve, reject),
    }
    return builder
  }

  return { TENANT, OTHER_TENANT, ids, db, calls, enqueued, guard, fakeFrom }
})

vi.mock("../lib/supabase.js", () => ({
  supabaseAdmin: { from: (table: string) => h.fakeFrom(table) },
  getUserFromToken: async (token: string) =>
    token ? { userId: token, email: null, appMetadata: { tenant_id: h.TENANT } } : null,
}))

// email 在 auth.users：這個測試只關心個資欄位，換成確定性的假 email。
vi.mock("../services/employee-emails.js", () => ({
  emailsByUserId: async (userIds: string[] | Promise<string[]>) => new Map((await userIds).map((id) => [id, `${id}@example.test`])),
}))

vi.mock("../services/notify.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../services/notify.js")>()),
  enqueue: async (input: Record<string, any>) => {
    h.enqueued.push(input)
    return 1
  },
}))

vi.mock("../middleware/role.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../middleware/role.js")>()
  return {
    ...actual,
    requireFinance: (req: Request, res: Response, next: NextFunction) =>
      h.guard.relaxFinance ? next() : actual.requireFinance(req, res, next),
  }
})

// 清單的路由守門已改成權限矩陣（requireCapability）；放寬時同樣直接放行，用來驗 handler 內的第二道判斷。
vi.mock("../middleware/capability.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../middleware/capability.js")>()
  return {
    ...actual,
    requireCapability: (...args: Parameters<typeof actual.requireCapability>) => {
      const guard = actual.requireCapability(...args)
      return (req: Request, res: Response, next: NextFunction) => (h.guard.relaxFinance ? next() : guard(req, res, next))
    },
  }
})

import { employeesRouter } from "../routes/employees.js"
import { employeeProfileRouter } from "../routes/employee-profile.js"

const { ids } = h

const app = express()
app.use(express.json())
app.use(employeesRouter, employeeProfileRouter)
app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  res.status(500).json({ error: err instanceof Error ? err.message : String(err) })
})

// supertest 對「還沒 listen 的 app」會自己 listen(0)；macOS 上偶發被別的程式接走同 port 的請求，
// 所以自己先綁 127.0.0.1（同 ess-scope-mine.test.ts）。
let server: Server
beforeAll(async () => {
  server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s))
  })
})
afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
})

const PERSONAL_KEYS = ["idNumber", "registeredAddress", "birthday", "bankCode", "bankName", "bankAccount", "accountHolder"] as const
/** 會計最小權限（2026-12-27）：只給付款要用的匯款四欄，不給身分證／戶籍地／生日。 */
const BANK_KEYS = ["bankCode", "bankName", "bankAccount", "accountHolder"] as const
const IDENTITY_KEYS = ["idNumber", "registeredAddress", "birthday"] as const
// 這些假值若出現在不該出現的回應裡，就是外洩。
const SECRET_STRINGS = ["A123456789", "0000000000", "測試市測試區測試路1號", "測試銀行", "測試戶名"]
// 只有 HR／平台管理員拿得到的第二、三證號：鍵與種子假值（會計的回應裡一個都不能有）。
const HR_EXTRA_KEYS = ["idNumber2", "idNumber3"] as const
const HR_ONLY_SECRETS = ["A100000002", "A100000003"]

function get(path: string, userId: string) {
  return request(server).get(path).set("Authorization", `Bearer ${userId}`)
}
function put(path: string, userId: string, body: unknown) {
  return request(server).put(path).set("Authorization", `Bearer ${userId}`).send(body as object)
}
const profileReads = () => h.calls.filter((c) => c.table === "employee_profiles" && c.op === "select")
const profileWrites = () => h.calls.filter((c) => c.table === "employee_profiles" && c.op !== "select")
const row = (list: any[], id: string) => list.find((e) => e.id === id)

beforeEach(() => {
  const t = h.TENANT
  const emp = (id: string, userId: string, role: string, name: string) => ({
    id,
    tenant_id: t,
    user_id: userId,
    role,
    name,
    dept_id: null,
    emp_no: null,
    employment_type: "regular",
    hire_date: null,
    terminated_at: null,
    status: "active",
    created_at: "2026-01-01T00:00:00Z",
  })
  h.db.employees = [
    emp(ids.hr, "user-hr", "hr_admin", "測試HR"),
    emp(ids.platform, "user-platform", "platform_admin", "測試平台"),
    emp(ids.accountant, "user-accountant", "accountant", "測試會計"),
    emp(ids.manager, "user-manager", "manager", "測試主管"),
    emp(ids.staff, "user-staff", "employee", "測試員工甲"),
    emp(ids.other, "user-other", "employee", "測試員工乙"),
  ]
  h.db.employee_profiles = [
    {
      id: "prof-staff",
      tenant_id: t,
      employee_id: ids.staff,
      id_number: "A123456789",
      id_number2: "A100000002", // 第二、三證號：只有 HR／平台管理員拿得到
      id_number3: "A100000003",
      registered_address: "測試市測試區測試路1號",
      birthday: "2000-01-01",
      bank_code: "000",
      bank_name: "測試銀行",
      bank_account: "0000000000",
      account_holder: "測試戶名",
      phone: "0900000000", // 不在清單的欄位，不得出現在 GET /employees
    },
    // 只填了生日（其餘為 null／空字串；id_number3 整欄沒值）。
    { id: "prof-hr", tenant_id: t, employee_id: ids.hr, birthday: "1990-05-05", id_number: "", id_number2: "", bank_account: null },
    // 別租戶、同一個 employee_id 的列：租戶條件擋不住就會把這組值帶出來。
    {
      id: "prof-other-tenant",
      tenant_id: h.OTHER_TENANT,
      employee_id: ids.staff,
      id_number: "Z999999999",
      id_number2: "Z999999992",
      bank_account: "9999999999",
    },
  ]
  h.db.tenants = [{ id: t, features: {} }]
  h.db.employee_profile_change_requests = []
  h.calls.length = 0
  h.enqueued.length = 0
  h.guard.relaxFinance = false
})

describe("GET /employees?include=profile — 個資欄位只給 HR／財會", () => {
  it.each([
    ["HR", "user-hr"],
    ["平台管理員", "user-platform"],
  ])("%s：每位員工都帶七個共用個資欄位（有資料的帶值，沒有的為 null）", async (_label, caller) => {
    const res = await get("/employees?include=profile", caller)
    expect(res.status, JSON.stringify(res.body)).toBe(200)
    const list = res.body.employees as any[]
    expect(list).toHaveLength(6)
    for (const e of list) for (const key of PERSONAL_KEYS) expect(e, `${e.name} 缺 ${key}`).toHaveProperty(key)

    // 帶了個資的回應不准被快取落地；沒帶個資的清單維持原樣（見下方「不帶 include」案例）。
    expect(res.headers["cache-control"]).toBe("no-store")

    expect(row(list, ids.staff)).toMatchObject({
      idNumber: "A123456789",
      registeredAddress: "測試市測試區測試路1號",
      birthday: "2000-01-01",
      bankCode: "000",
      bankName: "測試銀行",
      bankAccount: "0000000000",
      accountHolder: "測試戶名",
    })
    // 只有生日；空字串、null 一律回 null。
    expect(row(list, ids.hr)).toMatchObject({
      birthday: "1990-05-05",
      idNumber: null,
      bankAccount: null,
      registeredAddress: null,
    })
    // 沒有 employee_profiles 列的員工：七個鍵都在、都是 null。
    for (const key of PERSONAL_KEYS) expect(row(list, ids.other)[key]).toBeNull()
  })

  it("原本的欄位不受影響（email 仍在）；不在清單的 profile 欄位（phone）不會跟著出現", async () => {
    const res = await get("/employees?include=profile", "user-hr")
    const staff = row(res.body.employees, ids.staff)
    expect(staff.email).toBe("user-staff@example.test")
    expect(staff.name).toBe("測試員工甲")
    expect(staff).not.toHaveProperty("phone")
    expect(JSON.stringify(res.body)).not.toContain("0900000000")
  })

  it("租戶條件：別租戶同 employee_id 的 profile 列不會被帶出", async () => {
    const res = await get("/employees?include=profile", "user-hr")
    const text = JSON.stringify(res.body)
    expect(text).not.toContain("Z999999999")
    expect(text).not.toContain("9999999999")
    const read = profileReads()[0]
    expect(read.filters).toContainEqual({ kind: "eq", col: "tenant_id", val: h.TENANT })
  })

  it("不帶 include：回應與以前一樣，任何個資鍵都不存在、也不查 employee_profiles", async () => {
    const res = await get("/employees", "user-hr")
    expect(res.status).toBe(200)
    for (const e of res.body.employees) for (const key of PERSONAL_KEYS) expect(e).not.toHaveProperty(key)
    for (const secret of SECRET_STRINGS) expect(JSON.stringify(res.body)).not.toContain(secret)
    expect(profileReads()).toHaveLength(0)
    expect(res.headers["cache-control"]).toBeUndefined()
  })

  it("include 的值不是 profile（或亂帶）：等同沒帶；include=a,profile 才算", async () => {
    const none = await get("/employees?include=salary", "user-hr")
    expect(none.body.employees[0]).not.toHaveProperty("idNumber")
    const multi = await get("/employees?include=foo,profile", "user-hr")
    expect(row(multi.body.employees, ids.staff).idNumber).toBe("A123456789")
  })
})

describe("GET /employees?include=profile — 第二、三證號只給 HR／平台管理員（權限比照單人 profile）", () => {
  /** 同一位呼叫者不帶 include 時每列的鍵（員工欄位＋email）＝「原本的鍵」基準。 */
  async function plainKeys(caller: string): Promise<string[]> {
    const res = await get("/employees", caller)
    expect(res.status).toBe(200)
    return Object.keys(res.body.employees[0])
  }

  it.each([
    ["HR", "user-hr"],
    ["平台管理員", "user-platform"],
  ])("%s：每位員工多 idNumber2／idNumber3（有值照帶；空字串、沒值、沒有 profile 列＝null）", async (_label, caller) => {
    const plain = await plainKeys(caller)
    h.calls.length = 0
    const res = await get("/employees?include=profile", caller)
    expect(res.status, JSON.stringify(res.body)).toBe(200)
    const list = res.body.employees as any[]
    // 鍵集合正好是：原本的鍵＋共用七欄＋第二、三證號。
    const expected = [...plain, ...PERSONAL_KEYS, ...HR_EXTRA_KEYS].sort()
    for (const e of list) expect(Object.keys(e).sort(), e.name).toEqual(expected)

    expect(row(list, ids.staff)).toMatchObject({ idNumber: "A123456789", idNumber2: "A100000002", idNumber3: "A100000003" })
    // prof-hr：id_number2 是空字串、id_number3 整欄沒值。
    expect(row(list, ids.hr)).toMatchObject({ idNumber2: null, idNumber3: null })
    // 沒有 employee_profiles 列的員工。
    expect(row(list, ids.other)).toMatchObject({ idNumber2: null, idNumber3: null })
    expect(res.headers["cache-control"]).toBe("no-store")

    // 仍是同一次批次查詢（不是另外再查一輪）：select 多這兩欄，租戶條件照舊。
    const reads = profileReads()
    expect(reads).toHaveLength(1)
    expect(reads[0].cols).toContain("id_number2")
    expect(reads[0].cols).toContain("id_number3")
    expect(reads[0].filters).toContainEqual({ kind: "eq", col: "tenant_id", val: h.TENANT })
    expect(JSON.stringify(res.body)).not.toContain("Z999999992")
  })

  it("會計：只有匯款四欄（沒有身分證、戶籍地、生日、第二三證號），employee_profiles 的 select 也不讀這些欄", async () => {
    const plain = await plainKeys("user-accountant")
    h.calls.length = 0
    const res = await get("/employees?include=profile", "user-accountant")
    expect(res.status, JSON.stringify(res.body)).toBe(200)
    const list = res.body.employees as any[]
    const expected = [...plain, ...BANK_KEYS].sort()
    for (const e of list) {
      expect(Object.keys(e).sort(), e.name).toEqual(expected)
      for (const key of [...IDENTITY_KEYS, ...HR_EXTRA_KEYS]) expect(e, e.name).not.toHaveProperty(key)
    }
    expect(row(list, ids.staff)).toMatchObject({ bankCode: "000", bankAccount: "0000000000", accountHolder: "測試戶名" })
    for (const secret of ["A123456789", "測試市測試區測試路1號", ...HR_ONLY_SECRETS]) expect(JSON.stringify(res.body)).not.toContain(secret)

    const reads = profileReads()
    expect(reads).toHaveLength(1)
    expect(reads[0].cols).not.toContain("id_number2")
    expect(reads[0].cols).not.toContain("id_number3")
    expect(reads[0].cols.split(",").map((c) => c.trim()).sort()).toEqual(
      ["employee_id", "bank_code", "bank_name", "bank_account", "account_holder"].sort(),
    )
  })

  it("HR 不帶 include、或路由放寬時非財務層帶 include：都沒有 idNumber2／idNumber3", async () => {
    const plain = await get("/employees", "user-hr")
    for (const e of plain.body.employees) for (const key of HR_EXTRA_KEYS) expect(e).not.toHaveProperty(key)
    h.guard.relaxFinance = true
    for (const caller of ["user-staff", "user-manager"]) {
      const res = await get("/employees?include=profile", caller)
      expect(res.status, caller).toBe(200)
      for (const e of res.body.employees) for (const key of HR_EXTRA_KEYS) expect(e, caller).not.toHaveProperty(key)
      for (const secret of HR_ONLY_SECRETS) expect(JSON.stringify(res.body), caller).not.toContain(secret)
    }
  })
})

describe("GET /employees — 非 HR／財會拿不到個資", () => {
  it("一般員工：路由層權限矩陣直接 403，回應不含任何個資", async () => {
    for (const path of ["/employees", "/employees?include=profile"]) {
      const res = await get(path, "user-staff")
      expect(res.status, path).toBe(403)
      expect(res.body).toEqual({ error: "forbidden", capability: "hr.employees", message: expect.any(String) })
    }
    expect(profileReads()).toHaveLength(0)
  })

  it("主管：權限矩陣預設可看名冊，但帶 include=profile 也拿不到任何個資", async () => {
    for (const path of ["/employees", "/employees?include=profile"]) {
      const res = await get(path, "user-manager")
      expect(res.status, path).toBe(200)
      for (const e of res.body.employees) for (const key of [...PERSONAL_KEYS, ...HR_EXTRA_KEYS]) expect(e, path).not.toHaveProperty(key)
      for (const secret of [...SECRET_STRINGS, ...HR_ONLY_SECRETS]) expect(JSON.stringify(res.body), path).not.toContain(secret)
    }
    expect(profileReads()).toHaveLength(0)
  })

  it("縱深防禦：就算路由層被放寬成任何員工都能列，非財務層帶 include=profile 仍拿不到個資、也不會去查 employee_profiles", async () => {
    h.guard.relaxFinance = true
    for (const caller of ["user-staff", "user-manager"]) {
      h.calls.length = 0
      const res = await get("/employees?include=profile", caller)
      expect(res.status, caller).toBe(200)
      expect(res.body.employees.length).toBeGreaterThan(0)
      for (const e of res.body.employees) for (const key of PERSONAL_KEYS) expect(e, caller).not.toHaveProperty(key)
      for (const secret of SECRET_STRINGS) expect(JSON.stringify(res.body), caller).not.toContain(secret)
      expect(profileReads(), caller).toHaveLength(0)
    }
    // 同樣放寬下，財務層照常拿得到（證明上面是 handler 的角色判斷在擋，不是 include 解析壞掉）。
    const hr = await get("/employees?include=profile", "user-hr")
    expect(row(hr.body.employees, ids.staff).idNumber).toBe("A123456789")
  })

  it("沒有對應員工列的帳號（幽靈使用者）：403", async () => {
    const res = await get("/employees?include=profile", "user-ghost")
    expect(res.status).toBe(403)
  })
})

describe("GET /employees?include=profile — 批次查詢（不是 N+1）", () => {
  it("一般人數：整份清單只查一次 employee_profiles，用 tenant_id＋employee_id in (...)", async () => {
    const res = await get("/employees?include=profile", "user-hr")
    expect(res.status).toBe(200)
    const reads = profileReads()
    expect(reads).toHaveLength(1)
    const inFilter = reads[0].filters.find((f) => f.kind === "in" && f.col === "employee_id")
    expect([...((inFilter?.val as string[]) ?? [])].sort()).toEqual(Object.values(ids).sort())
  })

  it("超過 100 人：每 100 人一批（250 人＝3 次查詢），仍不是每人一查", async () => {
    for (let i = 0; i < 244; i++) {
      h.db.employees.push({
        id: `bbbbbbbb-1111-4111-8111-bbbb${String(i).padStart(8, "0")}`,
        tenant_id: h.TENANT,
        user_id: null,
        role: "employee",
        name: `測試員工${i}`,
        dept_id: null,
        emp_no: null,
        employment_type: "regular",
        hire_date: null,
        terminated_at: null,
        status: "active",
        created_at: "2026-02-01T00:00:00Z",
      })
    }
    const res = await get("/employees?include=profile", "user-hr")
    expect(res.status).toBe(200)
    expect(res.body.employees).toHaveLength(250)
    const reads = profileReads()
    expect(reads).toHaveLength(3)
    const sizes = reads.map((r) => (r.filters.find((f) => f.kind === "in")?.val as string[]).length).sort((a, b) => b - a)
    expect(sizes).toEqual([100, 100, 50])
    // 分批後值仍對得上人。
    expect(row(res.body.employees, ids.staff).bankAccount).toBe("0000000000")
  })
})

describe("GET /employees/:id — 單筆與清單同一份權限、租戶、遮蔽規則", () => {
  const CALLERS = ["user-hr", "user-platform", "user-accountant", "user-manager", "user-staff", "user-ghost"]

  it.each(CALLERS)("%s：帶不帶 include=profile，狀態碼與內容都和清單裡的那一列完全相同", async (caller) => {
    const staffRow = h.db.employees.find((e) => e.id === ids.staff)!
    staffRow.features = { wfhPunch: true, employerPaysInsurance: true, noNightPremium: true }
    for (const qs of ["", "?include=profile"]) {
      const list = await get(`/employees${qs}`, caller)
      const one = await get(`/employees/${ids.staff}${qs}`, caller)
      expect(one.status, qs).toBe(list.status)
      expect(one.headers["cache-control"], qs).toBe(list.headers["cache-control"])
      if (list.status === 200) expect(one.body, qs).toEqual({ employee: row(list.body.employees, ids.staff) })
      else expect(one.body, qs).toEqual(list.body)
    }
  })

  it("一般員工連自己也不行：403，不查員工個資", async () => {
    const res = await get(`/employees/${ids.staff}?include=profile`, "user-staff")
    expect(res.status).toBe(403)
    expect(res.body).toMatchObject({ error: "forbidden", capability: "hr.employees" })
    expect(profileReads()).toHaveLength(0)
  })

  it("會計只有匯款四欄；主管沒有任何個資（路由放寬也一樣）", async () => {
    const acc = await get(`/employees/${ids.staff}?include=profile`, "user-accountant")
    expect(acc.body.employee).toMatchObject({ bankAccount: "0000000000", accountHolder: "測試戶名" })
    for (const key of [...IDENTITY_KEYS, ...HR_EXTRA_KEYS]) expect(acc.body.employee).not.toHaveProperty(key)
    h.guard.relaxFinance = true
    for (const caller of ["user-manager", "user-staff"]) {
      h.calls.length = 0
      const res = await get(`/employees/${ids.staff}?include=profile`, caller)
      expect(res.status, caller).toBe(200)
      for (const secret of [...SECRET_STRINGS, ...HR_ONLY_SECRETS]) expect(JSON.stringify(res.body), caller).not.toContain(secret)
      expect(profileReads(), caller).toHaveLength(0)
    }
  })

  it("只查這一個人：員工列與個資都帶租戶條件＋這個 id", async () => {
    await get(`/employees/${ids.staff}?include=profile`, "user-hr")
    const main = h.calls.filter((c) => c.table === "employees" && c.cols.includes("terminated_at") && c.cols.includes("created_at"))
    expect(main).toHaveLength(1)
    expect(main[0].filters).toEqual([
      { kind: "eq", col: "tenant_id", val: h.TENANT },
      { kind: "eq", col: "id", val: ids.staff },
    ])
    expect(profileReads()).toHaveLength(1)
    expect(profileReads()[0].filters).toContainEqual({ kind: "in", col: "employee_id", val: [ids.staff] })
  })

  it("別租戶的員工、不存在、不是 uuid → 404 not_found，不帶任何資料", async () => {
    const foreign = "cccccccc-1111-4111-8111-cccccccccccc"
    h.db.employees.push({ ...h.db.employees[4], id: foreign, tenant_id: h.OTHER_TENANT, user_id: "user-foreign", name: "別家員工" })
    for (const id of [foreign, "dddddddd-1111-4111-8111-dddddddddddd", "nope"]) {
      const res = await get(`/employees/${id}?include=profile`, "user-hr")
      expect(res.status, id).toBe(404)
      expect(res.body, id).toEqual({ error: "not_found" })
    }
  })
})

describe("PUT /employees/:empId/profile — 匯款四欄", () => {
  const BANK_BODY = { bankCode: "000", bankName: "測試銀行", bankAccount: "0000000000", accountHolder: "測試戶名" }

  it("HR 可寫：upsert 帶 bank_code／bank_name／bank_account／account_holder，只動有帶的欄位", async () => {
    const res = await put(`/employees/${ids.other}/profile`, "user-hr", BANK_BODY)
    expect(res.status, JSON.stringify(res.body)).toBe(200)
    const writes = profileWrites()
    expect(writes).toHaveLength(1)
    expect(writes[0].op).toBe("upsert")
    expect(writes[0].payload).toMatchObject({
      tenant_id: h.TENANT,
      employee_id: ids.other,
      bank_code: "000",
      bank_name: "測試銀行",
      bank_account: "0000000000",
      account_holder: "測試戶名",
    })
    // partial 語意：沒帶的欄位（身分證、生日…）不在 payload，不會被洗掉。
    for (const col of ["id_number", "birthday", "registered_address", "phone"]) {
      expect(writes[0].payload).not.toHaveProperty(col)
    }
    // 真的寫進該員工的列。
    const stored = h.db.employee_profiles.find((r) => r.employee_id === ids.other && r.tenant_id === h.TENANT)
    expect(stored).toMatchObject({ bank_code: "000", bank_account: "0000000000" })
  })

  it("只改一個欄位（帳號）：payload 只有那一欄；前後空白會被 trim", async () => {
    await put(`/employees/${ids.staff}/profile`, "user-hr", { bankAccount: "  1111111111  " })
    const payload = profileWrites()[0].payload as Record<string, unknown>
    expect(payload.bank_account).toBe("1111111111")
    for (const col of ["bank_code", "bank_name", "account_holder"]) expect(payload).not.toHaveProperty(col)
  })

  it("空字串與 null 都是「清空」：存成 null（不是空字串）", async () => {
    const res = await put(`/employees/${ids.staff}/profile`, "user-hr", { bankCode: "", bankName: null, bankAccount: "   " })
    expect(res.status).toBe(200)
    const payload = profileWrites()[0].payload as Record<string, unknown>
    expect(payload).toMatchObject({ bank_code: null, bank_name: null, bank_account: null })
    expect(payload).not.toHaveProperty("account_holder")
  })

  it("長度上限（比照 vendors）：帳號 60、代碼 20、銀行名稱／戶名 120；超過回 400 且不寫入", async () => {
    for (const body of [
      { bankAccount: "1".repeat(61) },
      { bankCode: "1".repeat(21) },
      { bankName: "行".repeat(121) },
      { accountHolder: "戶".repeat(121) },
    ]) {
      const res = await put(`/employees/${ids.staff}/profile`, "user-hr", body)
      expect(res.status, JSON.stringify(body).slice(0, 40)).toBe(400)
      expect(res.body.error).toBe("invalid_body")
    }
    expect(profileWrites()).toHaveLength(0)
    // 剛好在上限內可以。
    const ok = await put(`/employees/${ids.staff}/profile`, "user-hr", { bankAccount: "1".repeat(60) })
    expect(ok.status).toBe(200)
  })

  it("不做格式驗證：外幣／郵局／帶連字號的帳號都收", async () => {
    const res = await put(`/employees/${ids.staff}/profile`, "user-hr", { bankAccount: "0000-000-0000000", bankCode: "700" })
    expect(res.status).toBe(200)
  })

  it("別人不能改：一般員工 PUT 他人 profile → 403，沒有任何寫入", async () => {
    const res = await put(`/employees/${ids.other}/profile`, "user-staff", BANK_BODY)
    expect(res.status).toBe(403)
    expect(profileWrites()).toHaveLength(0)
  })

  it("會計不能寫（沿用既有：只有本人或 HR）→ 403", async () => {
    const res = await put(`/employees/${ids.staff}/profile`, "user-accountant", BANK_BODY)
    expect(res.status).toBe(403)
    expect(profileWrites()).toHaveLength(0)
  })

  describe("非 HR 本人改自己 ＋ 租戶開了「資料異動需審核」：bank 區塊照既有審核邏輯走", () => {
    it("editableFields 只開 contact：改匯款帳號被擋 403 field_not_editable，profile 不動、不建審核單", async () => {
      h.db.tenants = [{ id: h.TENANT, features: { formParameters: { myDataRequiresApproval: true, editableFields: ["contact"] } } }]
      const res = await put(`/employees/${ids.staff}/profile`, "user-staff", { bankAccount: "1111111111" })
      expect(res.status).toBe(403)
      expect(res.body.error).toBe("field_not_editable")
      expect(res.body.fields).toEqual(["bank_account"])
      expect(res.body.message).toContain("匯款帳號")
      expect(profileWrites()).toHaveLength(0)
      expect(h.db.employee_profile_change_requests).toHaveLength(0)
    })

    it("editableFields 勾了 bank：改成待審單 202（diff 只含真的有變的欄位），profile 本身不動，並通知 HR", async () => {
      h.db.tenants = [{ id: h.TENANT, features: { formParameters: { myDataRequiresApproval: true, editableFields: ["bank"] } } }]
      const res = await put(`/employees/${ids.staff}/profile`, "user-staff", {
        bankCode: "000", // 與現值相同＝不算變
        bankAccount: "1111111111",
        accountHolder: "測試戶名乙",
      })
      expect(res.status, JSON.stringify(res.body)).toBe(202)
      expect([...res.body.fields].sort()).toEqual(["account_holder", "bank_account"])
      expect(profileWrites()).toHaveLength(0)
      expect(h.db.employee_profile_change_requests).toHaveLength(1)
      expect(h.db.employee_profile_change_requests[0]).toMatchObject({
        employee_id: ids.staff,
        status: "pending",
        changes: {
          bank_account: { from: "0000000000", to: "1111111111" },
          account_holder: { from: "測試戶名", to: "測試戶名乙" },
        },
      })
      expect(h.enqueued).toHaveLength(1)
      expect(h.enqueued[0].body).toContain("匯款帳號")
      expect(h.enqueued[0].body).toContain("戶名")
      // 審核通過前，正式資料維持原值。
      expect(h.db.employee_profiles.find((r) => r.id === "prof-staff")?.bank_account).toBe("0000000000")
    })

    it("沒設過 editableFields＝全部可改（含 bank）：照樣送審 202", async () => {
      h.db.tenants = [{ id: h.TENANT, features: { formParameters: { myDataRequiresApproval: true } } }]
      const res = await put(`/employees/${ids.staff}/profile`, "user-staff", { bankName: "測試銀行乙" })
      expect(res.status, JSON.stringify(res.body)).toBe(202)
      expect(res.body.fields).toEqual(["bank_name"])
    })

    it("HR 自己改（含代員工改）不受審核影響：直接寫入 200", async () => {
      h.db.tenants = [{ id: h.TENANT, features: { formParameters: { myDataRequiresApproval: true, editableFields: [] } } }]
      const res = await put(`/employees/${ids.staff}/profile`, "user-hr", { bankAccount: "2222222222" })
      expect(res.status).toBe(200)
      expect(h.db.employee_profiles.find((r) => r.id === "prof-staff")?.bank_account).toBe("2222222222")
      expect(h.db.employee_profile_change_requests).toHaveLength(0)
    })
  })

  /**
   * 審核**關閉**時 PUT 一直是整包直接落庫、完全不看 editableFields：正式租戶（審核關、editableFields
   * 已設且不含 bank）的員工只要直接打 API 送 `{"bankAccount": …}` 就能把自己的薪轉帳號改掉（獨立複查發現）。
   * 匯款帳號預設由 HR 維護：非 HR 要改，editableFields 必須「明確」勾 bank。
   *
   * 範圍刻意只到 bank：ESS「我的資料」頁不讀 editableFields（基本／通訊兩個分頁的欄位一律可編輯，
   * 也從不送匯款四欄），所以 bank 以外的欄位在審核關閉時維持「直接寫入、不受白名單限制」。
   */
  describe("非 HR 本人改自己 ＋ 審核關閉：匯款帳號預設由 HR 維護（editableFields 須明確勾 bank）", () => {
    const setForm = (formParameters?: Record<string, unknown>) => {
      h.db.tenants = [{ id: h.TENANT, features: formParameters ? { formParameters } : {} }]
    }
    const storedStaff = () => h.db.employee_profiles.find((r) => r.id === "prof-staff")
    const BANK_COLS = ["bank_code", "bank_name", "bank_account", "account_holder"]

    const notExplicitlyBank: Array<[string, Record<string, unknown> | undefined]> = [
      ["正式租戶的設定（只開 basic／contact，沒勾 bank）", { myDataRequiresApproval: false, editableFields: ["basic", "contact"] }],
      ["只開 contact（沒帶審核開關）", { editableFields: ["contact"] }],
      ["沒設過 editableFields（預設）", { myDataRequiresApproval: false }],
      ["editableFields 是空陣列", { myDataRequiresApproval: false, editableFields: [] }],
      ["租戶完全沒設 formParameters", undefined],
    ]

    it.each(notExplicitlyBank)("%s：改匯款帳號 → 403 field_not_editable，profile 不動、不建審核單", async (_label, form) => {
      setForm(form)
      const res = await put(`/employees/${ids.staff}/profile`, "user-staff", { bankAccount: "1111111111" })
      expect(res.status, JSON.stringify(res.body)).toBe(403)
      expect(res.body.error).toBe("field_not_editable")
      expect(res.body.fields).toEqual(["bank_account"])
      expect(res.body.message).toContain("匯款帳號")
      expect(profileWrites()).toHaveLength(0)
      expect(storedStaff()?.bank_account).toBe("0000000000")
      expect(h.db.employee_profile_change_requests).toHaveLength(0)
      expect(h.enqueued).toHaveLength(0)
    })

    it("四個匯款欄任何一欄有變都擋（只回有變的欄位）", async () => {
      setForm({ myDataRequiresApproval: false, editableFields: ["basic", "contact"] })
      const res = await put(`/employees/${ids.staff}/profile`, "user-staff", {
        bankCode: "700",
        bankName: "測試銀行乙",
        bankAccount: "0000000000", // 與現值相同＝沒變，不該出現在 fields
        accountHolder: "測試戶名乙",
      })
      expect(res.status, JSON.stringify(res.body)).toBe(403)
      expect([...res.body.fields].sort()).toEqual(["account_holder", "bank_code", "bank_name"])
      expect(profileWrites()).toHaveLength(0)
    })

    it("同一個請求混了別的欄位：整包拒絕，連合法的欄位也不寫（不會半套）", async () => {
      setForm({ myDataRequiresApproval: false, editableFields: ["contact"] })
      const res = await put(`/employees/${ids.staff}/profile`, "user-staff", { phone: "0911111111", bankAccount: "1111111111" })
      expect(res.status).toBe(403)
      expect(res.body.fields).toEqual(["bank_account"])
      expect(profileWrites()).toHaveLength(0)
      expect(storedStaff()?.phone).toBe("0900000000")
      expect(storedStaff()?.bank_account).toBe("0000000000")
    })

    it.each([
      ["null", null],
      ["空字串", ""],
    ])("把匯款帳號清空（%s）也是變更：現值有帳號時被擋", async (_label, cleared) => {
      setForm({ myDataRequiresApproval: false, editableFields: ["contact"] })
      const res = await put(`/employees/${ids.staff}/profile`, "user-staff", { bankAccount: cleared })
      expect(res.status, JSON.stringify(res.body)).toBe(403)
      expect(res.body.fields).toEqual(["bank_account"])
      expect(storedStaff()?.bank_account).toBe("0000000000")
    })

    it("整份表單把匯款欄原值送回來（沒變）：不算變更，200；合法欄位照寫，匯款欄不進 payload", async () => {
      setForm({ myDataRequiresApproval: false, editableFields: ["contact"] })
      const res = await put(`/employees/${ids.staff}/profile`, "user-staff", {
        phone: "0922222222",
        bankCode: "000",
        bankName: "測試銀行",
        bankAccount: "0000000000",
        accountHolder: "測試戶名",
      })
      expect(res.status, JSON.stringify(res.body)).toBe(200)
      const writes = profileWrites()
      expect(writes).toHaveLength(1)
      expect(writes[0].payload).toMatchObject({ phone: "0922222222" })
      for (const col of BANK_COLS) expect(writes[0].payload, `不該寫 ${col}`).not.toHaveProperty(col)
      expect(storedStaff()).toMatchObject({ phone: "0922222222", bank_account: "0000000000", account_holder: "測試戶名" })
    })

    it("還沒有 profile 列的員工：送空的匯款欄＝沒變（200，且不寫匯款欄）；送真的值才擋", async () => {
      setForm({ myDataRequiresApproval: false, editableFields: ["contact"] })
      const empty = await put(`/employees/${ids.other}/profile`, "user-other", { bankAccount: "", bankCode: null, phone: "0933333333" })
      expect(empty.status, JSON.stringify(empty.body)).toBe(200)
      const created = h.db.employee_profiles.find((r) => r.employee_id === ids.other && r.tenant_id === h.TENANT)
      expect(created).toMatchObject({ phone: "0933333333" })
      for (const col of BANK_COLS) expect(created, `不該寫 ${col}`).not.toHaveProperty(col)

      const real = await put(`/employees/${ids.other}/profile`, "user-other", { bankAccount: "1111111111" })
      expect(real.status).toBe(403)
      expect(created?.bank_account).toBeUndefined()
    })

    it("editableFields 明確勾了 bank：直接寫入 200，沒有審核單、不通知 HR", async () => {
      setForm({ myDataRequiresApproval: false, editableFields: ["bank"] })
      const res = await put(`/employees/${ids.staff}/profile`, "user-staff", { bankAccount: "1111111111", bankName: "測試銀行乙" })
      expect(res.status, JSON.stringify(res.body)).toBe(200)
      expect(storedStaff()).toMatchObject({ bank_account: "1111111111", bank_name: "測試銀行乙", bank_code: "000" })
      expect(h.db.employee_profile_change_requests).toHaveLength(0)
      expect(h.enqueued).toHaveLength(0)
    })

    it("勾了 contact＋bank：同一個請求的通訊欄位與匯款欄位都寫入", async () => {
      setForm({ myDataRequiresApproval: false, editableFields: ["contact", "bank"] })
      const res = await put(`/employees/${ids.staff}/profile`, "user-staff", { phone: "0944444444", bankAccount: "3333333333" })
      expect(res.status, JSON.stringify(res.body)).toBe(200)
      expect(storedStaff()).toMatchObject({ phone: "0944444444", bank_account: "3333333333" })
    })

    it("bank 以外的欄位維持既有行為：審核關閉時不受 editableFields 限制（ESS 我的資料頁不讀白名單）", async () => {
      setForm({ myDataRequiresApproval: false, editableFields: ["contact"] })
      // gender／nationality 屬 basic 區塊，白名單只開 contact——審核關閉時仍直接寫入（與改動前一致）。
      const res = await put(`/employees/${ids.staff}/profile`, "user-staff", { gender: "female", nationality: "測試國", phone: "0955555555" })
      expect(res.status, JSON.stringify(res.body)).toBe(200)
      expect(storedStaff()).toMatchObject({ gender: "female", nationality: "測試國", phone: "0955555555" })
    })

    it.each([
      ["HR", "user-hr", ids.staff],
      ["平台管理員", "user-platform", ids.staff],
      ["HR 改自己", "user-hr", ids.hr],
    ])("%s 不受影響：editableFields 不含 bank 照樣直接寫入 200", async (_label, caller, target) => {
      setForm({ myDataRequiresApproval: false, editableFields: ["contact"] })
      const res = await put(`/employees/${target}/profile`, caller, { bankAccount: "2222222222", accountHolder: "測試戶名丙" })
      expect(res.status, JSON.stringify(res.body)).toBe(200)
      const stored = h.db.employee_profiles.find((r) => r.employee_id === target && r.tenant_id === h.TENANT)
      expect(stored).toMatchObject({ bank_account: "2222222222", account_holder: "測試戶名丙" })
      expect(h.db.employee_profile_change_requests).toHaveLength(0)
    })

    it("LINE ID 只能由綁定寫入：員工自填忽略（其他欄位照存、開審核也不進待審單），HR 照舊可改", async () => {
      storedStaff()!.line_user_id = "Ufake-bound"
      setForm({ myDataRequiresApproval: false })
      expect((await put(`/employees/${ids.staff}/profile`, "user-staff", { lineUserId: "Ufake-typed", phone: "0911111111" })).status).toBe(200)
      expect((await put(`/employees/${ids.staff}/profile`, "user-staff", { lineUserId: null })).status).toBe(200)
      expect(storedStaff()).toMatchObject({ line_user_id: "Ufake-bound", phone: "0911111111" })
      setForm({ myDataRequiresApproval: true })
      const res = await put(`/employees/${ids.staff}/profile`, "user-staff", { lineUserId: "Ufake-typed", phone: "0922222222" })
      expect(res.status, JSON.stringify(res.body)).toBe(202)
      expect(res.body.fields).toEqual(["phone"])
      expect((await put(`/employees/${ids.staff}/profile`, "user-hr", { lineUserId: "Ufake-hr" })).status).toBe(200)
      expect(storedStaff()!.line_user_id).toBe("Ufake-hr")
    })

    it("姓、名以人資維護為準：舊畫面帶來的忽略、不報錯、已存的不動（開不開審核都一樣）；HR 仍可改", async () => {
      Object.assign(storedStaff()!, { last_name: "原姓", first_name: "原名" })
      setForm({ myDataRequiresApproval: false })
      const old = { lastName: "新姓", firstName: null, phone: "0911111111" }
      expect((await put(`/employees/${ids.staff}/profile`, "user-staff", old)).status).toBe(200)
      expect(storedStaff()).toMatchObject({ last_name: "原姓", first_name: "原名", phone: "0911111111" })
      setForm({ myDataRequiresApproval: true })
      const pending = await put(`/employees/${ids.staff}/profile`, "user-staff", { ...old, phone: "0922222222" })
      expect(pending.status, JSON.stringify(pending.body)).toBe(202)
      expect(pending.body.fields).toEqual(["phone"])
      expect((await put(`/employees/${ids.staff}/profile`, "user-staff", { lastName: "新姓" })).status).toBe(200)
      expect(storedStaff()).toMatchObject({ last_name: "原姓", first_name: "原名" })
      expect((await put(`/employees/${ids.staff}/profile`, "user-hr", { lastName: "人資改" })).status).toBe(200)
      expect(storedStaff()!.last_name).toBe("人資改")
    })

    it("別人的 profile 仍是 403 forbidden（不因這次改動變成 field_not_editable）", async () => {
      setForm({ myDataRequiresApproval: false, editableFields: ["bank"] })
      const res = await put(`/employees/${ids.other}/profile`, "user-staff", { bankAccount: "1111111111" })
      expect(res.status).toBe(403)
      expect(res.body.error).toBe("forbidden")
      expect(profileWrites()).toHaveLength(0)
    })
  })
})

describe("GET /employees/:empId/profile — 匯款四欄隨「我的資料」一起回", () => {
  it("select 清單含四個匯款欄；HR 與本人拿得到值，別的員工 403", async () => {
    const hr = await get(`/employees/${ids.staff}/profile`, "user-hr")
    expect(hr.status, JSON.stringify(hr.body)).toBe(200)
    expect(hr.body.profile).toMatchObject({
      bank_code: "000",
      bank_name: "測試銀行",
      bank_account: "0000000000",
      account_holder: "測試戶名",
    })
    const select = profileReads().find((c) => c.cols !== "*")
    for (const col of ["bank_code", "bank_name", "bank_account", "account_holder"]) expect(select?.cols).toContain(col)

    const self = await get(`/employees/${ids.staff}/profile`, "user-staff")
    expect(self.status).toBe(200)
    expect(self.body.profile.bank_account).toBe("0000000000")

    const peer = await get(`/employees/${ids.staff}/profile`, "user-other")
    expect(peer.status).toBe(403)
    expect(JSON.stringify(peer.body)).not.toContain("0000000000")
  })
})

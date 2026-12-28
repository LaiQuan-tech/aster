import { Router, type Request, type Response, type NextFunction } from "express"
import { z } from "zod"
import { requireAuth } from "../middleware/auth.js"
import { requireTenant } from "../middleware/tenant.js"
import { resolveSelf } from "../middleware/scope.js"
import { supabaseAdmin } from "../lib/supabase.js"
import { writeAuditLog } from "../services/audit.js"
import { columnsExist, isMissingTableError, warnSchemaGapOnce } from "../lib/schema-compat.js"
import { isBossOrPlatformAdmin, loadConfiguredBossEmpId } from "../lib/boss.js"
import { getTenantTimezone } from "../lib/tenant-tz.js"
import { todayKey } from "../lib/tz.js"
import { isInactiveOn, payFestivalRows, planFestivalPay, type FestivalPerson, type NamedEmployee } from "../services/festival-bonus-pay.js"
import { FESTIVALS, FESTIVAL_BASES, computeFestivalSuggestion, festivalLabel, halfMonthBaseOf } from "../services/festival-bonus.js"
import { salarySelectCols, type SalaryRow } from "../services/payroll-inputs.js"
import { applySalaryRaises } from "../services/salary-raises.js"
import {
  festivalBonusFilename,
  festivalBonusWorkbookBuffer,
  type FestivalBonusXlsxRow,
} from "../lib/xlsx/festival-bonuses.js"

/**
 * 三節／節慶 Cash 獎金（festival_bonuses；M6，2026-09-23）。
 *
 * 流程＝**產生 → 逐人加減 → 一次發放**：
 *   POST /festival-bonuses/prepare {festival, year, referenceDate, baseAmount?}
 *        對全體在職員工 upsert 一列 draft。建議金額由純函式算（basis 預設半個月本薪，
 *        也可選去年同節；到職未滿一年按整月數折算），
 *        已經 paid 的列**不動**並列在 skipped。同一組參數重跑是冪等的
 *        （unique (tenant, employee, festival, year)）。
 *   GET   /festival-bonuses?festival=&year=        清單（含姓名／工號／到職日）
 *   PATCH /festival-bonuses/:id {finalAmount?, note?}   只能改 draft
 *   POST  /festival-bonuses/pay {festival, year, paidOn, includeInactive?, skipEmpty?}  該節 draft → paid，全成全敗
 *        （services/festival-bonus-pay.ts）。只有老闆或 platform_admin 能按；租戶沒設定老闆才由 HR 發。
 *        已離職／停用的人不發並列在 skippedInactive（要發得在 includeInactive 帶員工 id）；
 *        實發金額空白或 0 → 409 empty_amounts 列出姓名（確認要先發其他人再帶 skipEmpty）。
 *   GET   /festival-bonuses/export.xlsx?festival=&year=
 *
 * 名單與金額：HR 或老闆（`requireHrOrBoss`）——現金給付只有老闆與 HR 看得到，會計角色看不到
 * （與 overtime_settlements 同一條線）。paid 後整列由 DB trigger
 * `forbid_paid_row_mutation` 凍結，API 這邊的 409 只是先把話講清楚。
 *
 * 路由順序：`/prepare`、`/pay`、`/export.xlsx` 這些靜態路徑先註冊，`/:id` 在後，
 * 且 `:id` 不是 uuid 時 `next()`——同 routes/bonus-runs.ts。
 */
export const festivalBonusesRouter = Router()

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const dateRe = /^\d{4}-\d{2}-\d{2}$/

function isCalendarDate(s: string): boolean {
  if (!dateRe.test(s)) return false
  const [y, m, d] = s.split("-").map(Number)
  const dt = new Date(Date.UTC(y, m - 1, d))
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d
}
const dateKey = z.string().refine(isCalendarDate, "須為 YYYY-MM-DD 的有效日期")
const festivalSchema = z.enum(FESTIVALS)
const yearSchema = z.number().int().min(1900).max(2999)

const prepareBody = z.object({
  festival: festivalSchema,
  year: yearSchema,
  referenceDate: dateKey,
  /** 全員共用的基準金額；只在 basis 的優先來源都沒有值時用到。 */
  baseAmount: z.number().nonnegative().optional(),
  /** 建議值基準：半個月本薪（預設）或去年同節；見 services/festival-bonus.ts。 */
  basis: z.enum(FESTIVAL_BASES).default("half_month"),
})
const patchBody = z
  .object({
    finalAmount: z.number().nonnegative().nullable().optional(),
    note: z.string().trim().max(2000).nullish(),
  })
  .refine((b) => b.finalAmount !== undefined || b.note !== undefined, "至少要有一個欄位")
const payBody = z.object({
  festival: festivalSchema,
  year: yearSchema,
  paidOn: dateKey,
  /** 已離職／停用但仍要發的員工 id（HR／老闆明確勾選）。 */
  includeInactive: z.array(z.string().uuid()).max(500).default([]),
  /** 確認先跳過金額空白或 0 的人、只發其他人（那幾列留在草稿）。 */
  skipEmpty: z.boolean().default(false),
})
const listQuery = z.object({
  festival: festivalSchema.optional(),
  year: z.coerce.number().int().min(1900).max(2999).optional(),
  status: z.enum(["draft", "paid"]).optional(),
})

const BASE_COLS =
  "id, tenant_id, employee_id, festival, year, reference_date, suggested_amount, prorate_months, final_amount, status, paid_on, note, created_by_emp_id, paid_by_emp_id, created_at, updated_at"

/** 「金額有手動改過」的旗標（sql/0228）；還沒套用就不帶，退回用金額比對判斷。 */
const EDITED_COL = "final_amount_edited"
const hasEditedFlag = () => columnsExist("festival_bonuses", EDITED_COL)
const selectCols = async () => ((await hasEditedFlag()) ? `${BASE_COLS}, ${EDITED_COL}` : BASE_COLS)

const HR_ROLES = ["hr_admin", "platform_admin"]

interface Caller {
  id: string | null
  isHr: boolean
  /** 能不能按「發放」：老闆或 platform_admin；租戶沒設定老闆 → HR。 */
  canPay: boolean
}

async function loadCaller(tenantId: string, req: Request): Promise<Caller> {
  const self = req.auth?.userId ? await resolveSelf(tenantId, req.auth.userId) : null
  if (!self) return { id: null, isHr: false, canPay: false }
  const boss = await loadConfiguredBossEmpId(tenantId)
  const isHr = HR_ROLES.includes(self.role)
  return { id: self.id, isHr, canPay: isBossOrPlatformAdmin(boss, self) || (!boss && isHr) }
}

async function requireHrOrBoss(req: Request, res: Response, next: NextFunction) {
  try {
    const caller = await loadCaller(res.locals.tenantId as string, req)
    if (!caller.isHr && !caller.canPay) {
      res.status(403).json({ error: "forbidden" })
      return
    }
    res.locals.festivalCaller = caller
    next()
  } catch (err) {
    next(err)
  }
}

const guards = [requireAuth, requireTenant, requireHrOrBoss] as const

interface BonusRow {
  id: string
  employee_id: string
  festival: string
  year: number
  reference_date: string | null
  suggested_amount: string | number | null
  prorate_months: number | null
  final_amount: string | number | null
  final_amount_edited?: boolean | null
  status: string
  paid_on: string | null
  note: string | null
}

interface EmployeeLite {
  id: string
  name: string | null
  emp_no: string | null
  hire_date: string | null
  status?: string | null
  terminated_at?: string | null
}

/** numeric 欄位由 PostgREST 回字串；一律轉 number|null（空字串當 null）。 */
function num(v: string | number | null | undefined): number | null {
  if (v === null || v === undefined || v === "") return null
  const x = typeof v === "number" ? v : Number(v)
  return Number.isFinite(x) ? x : null
}

/** 表還沒套遷移（正式庫在全部 WP commit 後才套）→ 503，不要回 500 讓人以為是壞掉。 */
function notMigrated(res: Response, err: unknown): boolean {
  if (!isMissingTableError(err as { code?: string })) return false
  warnSchemaGapOnce("festival_bonuses", err as { code?: string; message?: string })
  res.status(503).json({ error: "not_migrated", message: "festival_bonuses 尚未套用（migration 0050）" })
  return true
}

async function actorEmpId(tenantId: string, req: Request): Promise<string | null> {
  const userId = req.auth?.userId
  const self = userId ? await resolveSelf(tenantId, userId) : null
  return self?.id ?? null
}

/** 在職員工（含到職日）——產生名單與清單顯示共用。 */
async function loadActiveEmployees(tenantId: string): Promise<EmployeeLite[]> {
  const { data, error } = await supabaseAdmin
    .from("employees")
    .select("id, name, emp_no, hire_date")
    .eq("tenant_id", tenantId)
    .eq("status", "active")
  if (error) throw new Error(`festival-bonuses (employees): ${error.message}`)
  return (data ?? []) as EmployeeLite[]
}

/** 這個租戶全部員工（含離職）的顯示欄位——清單要能顯示已離職者的既有獎金列。 */
async function loadEmployeeMap(tenantId: string): Promise<Map<string, EmployeeLite>> {
  const { data, error } = await supabaseAdmin
    .from("employees")
    .select("id, name, emp_no, hire_date, status, terminated_at")
    .eq("tenant_id", tenantId)
  if (error) throw new Error(`festival-bonuses (employee map): ${error.message}`)
  const map = new Map<string, EmployeeLite>()
  for (const e of (data ?? []) as EmployeeLite[]) map.set(e.id, e)
  return map
}

type LastYearAmounts = Map<string, number>
const lastYearKey = (employeeId: string, festival: string, year: number) => `${employeeId}|${festival}|${year}`

/** 這些列各自「去年同一個節日」的實發金額；只看已發放的（草稿沒發出去，不算去年給過）。 */
async function loadLastYearAmounts(tenantId: string, rows: BonusRow[]): Promise<LastYearAmounts> {
  const out: LastYearAmounts = new Map()
  const years = [...new Set(rows.map((r) => r.year - 1))]
  for (const year of years) {
    const { data, error } = await supabaseAdmin
      .from("festival_bonuses")
      .select("employee_id, festival, year, final_amount")
      .eq("tenant_id", tenantId)
      .eq("year", year)
      .eq("status", "paid")
    if (error) throw Object.assign(new Error(`festival-bonuses (last year): ${error.message}`), { code: error.code })
    for (const r of (data ?? []) as Array<Pick<BonusRow, "employee_id" | "festival" | "year" | "final_amount">>) {
      const amount = num(r.final_amount)
      if (amount !== null) out.set(lastYearKey(r.employee_id, r.festival, r.year), amount)
    }
  }
  return out
}

function withEmployee(row: BonusRow, emp: EmployeeLite | undefined, lastYear: LastYearAmounts, today: string) {
  return {
    ...row,
    suggested_amount: num(row.suggested_amount),
    final_amount: num(row.final_amount),
    /** 去年同一個節日的實發金額（並列對照）；null＝去年沒有紀錄，多半是還沒到職。 */
    last_year_amount: lastYear.get(lastYearKey(row.employee_id, row.festival, row.year - 1)) ?? null,
    employee_name: emp?.name ?? null,
    emp_no: emp?.emp_no ?? null,
    hire_date: emp?.hire_date ?? null,
    /** 今天已離職或停用：發放時預設不發。 */
    employee_inactive: isInactiveOn(emp, today),
  }
}

/** 各員工的半個月本薪（該月適用的本薪，含調薪中；時薪／日薪制沒有）。 */
async function loadHalfMonthBases(tenantId: string, period: string): Promise<Map<string, number>> {
  const { data, error } = await supabaseAdmin.from("salary_structures").select(await salarySelectCols()).eq("tenant_id", tenantId)
  if (error) throw new Error(`festival-bonuses (salary): ${error.message}`)
  const byEmployee = new Map<string, SalaryRow>()
  for (const r of (data ?? []) as unknown as SalaryRow[]) byEmployee.set(r.employee_id, r)
  await applySalaryRaises(tenantId, period, byEmployee)
  const out = new Map<string, number>()
  for (const [id, row] of byEmployee) {
    const half = halfMonthBaseOf(row)
    if (half !== null) out.set(id, half)
  }
  return out
}

// ── POST /festival-bonuses/prepare — 對在職員工 upsert draft ──────────────
festivalBonusesRouter.post(
  "/festival-bonuses/prepare",
  ...guards,
  async (req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    const parsed = prepareBody.safeParse(req.body ?? {})
    if (!parsed.success) {
      res.status(400).json({ error: "invalid_body", details: parsed.error.flatten() })
      return
    }
    const { festival, year, referenceDate, baseAmount, basis } = parsed.data

    try {
      const actor = await actorEmpId(tenantId, req)
      const employees = await loadActiveEmployees(tenantId)
      if (employees.length === 0) {
        res.status(200).json({ created: 0, updated: 0, skipped: [], bonuses: [] })
        return
      }

      // 本節既有的列（決定 insert／update／skip）與去年同節的實發金額。
      const existing = await supabaseAdmin
        .from("festival_bonuses")
        .select(await selectCols())
        .eq("tenant_id", tenantId)
        .eq("festival", festival)
        .eq("year", year)
      if (existing.error) {
        if (notMigrated(res, existing.error)) return
        next(new Error(`POST /festival-bonuses/prepare (existing): ${existing.error.message}`))
        return
      }
      const byEmployee = new Map<string, BonusRow>()
      for (const r of (existing.data ?? []) as unknown as BonusRow[]) {
        // 萬一已有重複列：以已發放的那列為準，才不會再替他多準備一份。
        if (byEmployee.get(r.employee_id)?.status !== "paid") byEmployee.set(r.employee_id, r)
      }

      const lastYear = await supabaseAdmin
        .from("festival_bonuses")
        .select("employee_id, final_amount")
        .eq("tenant_id", tenantId)
        .eq("festival", festival)
        .eq("year", year - 1)
        .eq("status", "paid")
      if (lastYear.error && !isMissingTableError(lastYear.error)) {
        next(new Error(`POST /festival-bonuses/prepare (last year): ${lastYear.error.message}`))
        return
      }
      const lastYearByEmployee = new Map<string, number | null>()
      for (const r of (lastYear.data ?? []) as Array<{ employee_id: string; final_amount: string | number | null }>) {
        lastYearByEmployee.set(r.employee_id, num(r.final_amount))
      }

      const halfMonth = await loadHalfMonthBases(tenantId, referenceDate.slice(0, 7))

      const skipped: Array<{ employeeId: string; reason: string }> = []
      const inserts: Array<Record<string, unknown>> = []
      const updates: Array<{ id: string; patch: Record<string, unknown> }> = []
      const now = new Date().toISOString()
      const edited = await hasEditedFlag()

      for (const emp of employees) {
        const prev = byEmployee.get(emp.id)
        if (prev?.status === "paid") {
          skipped.push({ employeeId: emp.id, reason: "paid" })
          continue
        }
        const { prorateMonths, suggested } = computeFestivalSuggestion({
          basis,
          halfMonthBase: halfMonth.get(emp.id) ?? null,
          lastYearFinal: lastYearByEmployee.get(emp.id) ?? null,
          baseAmount: baseAmount ?? null,
          hireDate: emp.hire_date,
          referenceDate,
        })
        if (prev) {
          const prevFinal = num(prev.final_amount)
          // 手動改過的不覆蓋，看明確旗標（改成剛好等於建議值也算改過）；旗標欄還沒套用才退回比金額。
          const untouched = edited ? prev.final_amount_edited !== true : prevFinal === null || prevFinal === num(prev.suggested_amount)
          updates.push({
            id: prev.id,
            patch: {
              reference_date: referenceDate,
              suggested_amount: suggested,
              prorate_months: prorateMonths,
              ...(untouched ? { final_amount: suggested } : {}),
              updated_at: now,
            },
          })
        } else {
          inserts.push({
            tenant_id: tenantId,
            employee_id: emp.id,
            festival,
            year,
            reference_date: referenceDate,
            suggested_amount: suggested,
            prorate_months: prorateMonths,
            final_amount: suggested,
            ...(edited ? { [EDITED_COL]: false } : {}),
            status: "draft",
            created_by_emp_id: actor,
            updated_at: now,
          })
        }
      }

      // 同租戶＋年度＋節日＋員工只有一列：兩個人同時按「產生」時，後到的那次略過已有的列。
      let created = 0
      if (inserts.length > 0) {
        let result = await supabaseAdmin
          .from("festival_bonuses")
          .upsert(inserts, { onConflict: "tenant_id,employee_id,festival,year", ignoreDuplicates: true })
          .select("id")
        if (result.error?.code === "42P10") {
          // 唯一鍵不存在（庫裡有重複資料，sql/0228 只提示不建）：上面已濾掉既有的人，直接新增。
          result = await supabaseAdmin.from("festival_bonuses").insert(inserts).select("id")
        }
        if (result.error) {
          if (notMigrated(res, result.error)) return
          next(new Error(`POST /festival-bonuses/prepare (insert): ${result.error.message}`))
          return
        }
        created = (result.data ?? []).length
      }
      let updated = 0
      for (const u of updates) {
        // 只動草稿：讀到之後剛被發放的列不改。準備期間剛好有人手動改了金額 → 旗標已變，也不覆蓋。
        let query = supabaseAdmin.from("festival_bonuses").update(u.patch).eq("tenant_id", tenantId).eq("id", u.id).eq("status", "draft")
        if (edited && "final_amount" in u.patch) query = query.eq(EDITED_COL, false)
        const { data, error } = await query.select("id")
        if (error) {
          next(new Error(`POST /festival-bonuses/prepare (update ${u.id}): ${error.message}`))
          return
        }
        updated += (data ?? []).length
      }

      await writeAuditLog({
        tenantId,
        tableName: "festival_bonuses",
        action: "INSERT",
        newRow: { festival, year, referenceDate, basis, baseAmount: baseAmount ?? null, created, updated, skipped: skipped.length },
        actorEmpId: actor,
        context: `POST /festival-bonuses/prepare — 產生 ${year} ${festivalLabel(festival)} 獎金草稿`,
      })

      const listed = await listBonuses(tenantId, { festival, year })
      res.status(200).json({ created, updated, skipped, bonuses: listed })
    } catch (err) {
      next(err)
    }
  },
)

const namesOf = (list: readonly NamedEmployee[]) => list.map((e) => e.name).join("、")

// ── POST /festival-bonuses/pay — 該節 draft → paid（全成全敗；老闆／platform_admin）──
festivalBonusesRouter.post(
  "/festival-bonuses/pay",
  ...guards,
  async (req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    const caller = res.locals.festivalCaller as Caller
    if (!caller.canPay) {
      res.status(403).json({ error: "boss_only", message: "三節獎金要由老闆或平台管理員發放。名單和金額可以先準備好，再請老闆按發放。" })
      return
    }
    const parsed = payBody.safeParse(req.body ?? {})
    if (!parsed.success) {
      res.status(400).json({ error: "invalid_body", details: parsed.error.flatten() })
      return
    }
    const { festival, year, paidOn, includeInactive, skipEmpty } = parsed.data
    try {
      const current = await supabaseAdmin
        .from("festival_bonuses")
        .select("id, employee_id, final_amount, status")
        .eq("tenant_id", tenantId)
        .eq("festival", festival)
        .eq("year", year)
      if (current.error) {
        if (notMigrated(res, current.error)) return
        next(new Error(`POST /festival-bonuses/pay (select): ${current.error.message}`))
        return
      }
      const all = (current.data ?? []) as Array<{ id: string; employee_id: string; final_amount: string | number | null; status: string }>
      const drafts = all.filter((r) => r.status === "draft")
      if (drafts.length === 0) {
        res.status(409).json({ error: "no_draft", message: "這個節日年度沒有可發放的草稿" })
        return
      }

      const people: Map<string, FestivalPerson> = await loadEmployeeMap(tenantId)
      const named = (employeeId: string): NamedEmployee => ({ employeeId, name: people.get(employeeId)?.name?.trim() || employeeId.slice(0, 8) })
      // 同一個人兩列（唯一鍵沒建成的舊庫）：發下去就會重複付，先擋。
      const seen = new Set<string>()
      const duplicated = new Set<string>()
      for (const r of all) (seen.has(r.employee_id) ? duplicated : seen).add(r.employee_id)
      const duplicates = drafts.filter((r) => duplicated.has(r.employee_id)).map((r) => named(r.employee_id))
      if (duplicates.length > 0) {
        res.status(409).json({ error: "duplicate_rows", employees: duplicates, message: `這幾位在同一個節日有兩筆以上的獎金，發放會重複付款，這次沒有發放，請先請管理員清掉重複的：${[...new Set(duplicates.map((e) => e.name))].join("、")}` })
        return
      }

      const today = todayKey(await getTenantTimezone(tenantId))
      // 今天或發放日任一天已離職／停用都算（發放日可能填過去或未來）。
      const plan = planFestivalPay(drafts, people, paidOn > today ? paidOn : today, new Set(includeInactive))
      if (plan.empty.length > 0 && !skipEmpty) {
        res.status(409).json({
          error: "empty_amounts",
          employees: plan.empty,
          message: `這幾位的實發金額是空白或 0，這次一筆都沒有發放，請先填好金額：${namesOf(plan.empty)}`,
        })
        return
      }
      if (plan.payable.length === 0) {
        res.status(409).json({
          error: "nothing_to_pay",
          skippedInactive: plan.inactive,
          skippedEmpty: plan.empty,
          message: `沒有可以發放的人${plan.inactive.length > 0 ? `；已離職或停用：${namesOf(plan.inactive)}` : ""}${plan.empty.length > 0 ? `；金額空白或 0：${namesOf(plan.empty)}` : ""}`,
        })
        return
      }

      const outcome = await payFestivalRows(tenantId, plan.payable, { paidOn, actorEmpId: caller.id, includeInactive })
      if (outcome.kind === "changed") {
        res.status(409).json({ error: "rows_changed", message: "名單、金額或在職狀態剛被改過，這次一筆都沒有發放，請重新整理後再按一次。" })
        return
      }
      const paidIds = outcome.kind === "paid" ? outcome.ids : outcome.paidIds
      if (paidIds.length > 0) {
        await writeAuditLog({
          tenantId,
          tableName: "festival_bonuses",
          action: "UPDATE",
          oldRow: { status: "draft", count: drafts.length },
          newRow: {
            status: "paid",
            paid_on: paidOn,
            count: paidIds.length,
            festival,
            year,
            include_inactive: includeInactive,
            skipped_inactive: plan.inactive.map((e) => e.employeeId),
            skipped_empty: plan.empty.map((e) => e.employeeId),
            ...(outcome.kind === "partial" ? { partial: true, cause: outcome.cause } : {}),
          },
          actorEmpId: caller.id,
          context: `POST /festival-bonuses/pay — 發放並凍結 ${year} ${festivalLabel(festival)} 獎金`,
        })
      }
      if (outcome.kind === "partial") {
        const done = new Set(paidIds)
        const paidPeople = plan.payable.filter((r) => done.has(r.id)).map((r) => named(r.employee_id))
        const unpaidPeople = plan.payable.filter((r) => !done.has(r.id)).map((r) => named(r.employee_id))
        res.status(409).json({
          error: "partial_paid",
          paidEmployees: paidPeople,
          unpaidEmployees: unpaidPeople,
          message: `發放到一半停下來了。已發放：${namesOf(paidPeople) || "沒有"}；還沒發放：${namesOf(unpaidPeople)}。請重新整理確認後，再按一次發放補完。`,
        })
        return
      }

      const listed = await listBonuses(tenantId, { festival, year })
      res.status(200).json({ paid: paidIds.length, paidOn, skippedInactive: plan.inactive, skippedEmpty: plan.empty, bonuses: listed })
    } catch (err) {
      next(err)
    }
  },
)

// ── GET /festival-bonuses/export.xlsx?festival=&year= ─────────────────────
festivalBonusesRouter.get(
  "/festival-bonuses/export.xlsx",
  ...guards,
  async (req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    const parsed = listQuery.safeParse(req.query)
    if (!parsed.success || !parsed.data.festival || parsed.data.year === undefined) {
      res.status(400).json({ error: "invalid_query", message: "festival 與 year 必填" })
      return
    }
    const { festival, year } = parsed.data
    try {
      const bonuses = await listBonuses(tenantId, { festival, year })
      const rows: FestivalBonusXlsxRow[] = bonuses.map((b) => ({
        empNo: b.emp_no,
        employeeName: b.employee_name,
        hireDate: b.hire_date,
        prorateMonths: b.prorate_months,
        lastYearAmount: b.last_year_amount,
        suggestedAmount: b.suggested_amount,
        finalAmount: b.final_amount,
        status: b.status,
        paidOn: b.paid_on,
        note: b.note,
      }))
      const meta = { festival, year, referenceDate: bonuses[0]?.reference_date ?? null }
      const buffer = await festivalBonusWorkbookBuffer(meta, rows)
      res
        .status(200)
        .type("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")
        .setHeader("Content-Disposition", `attachment; filename*=UTF-8''${encodeURIComponent(festivalBonusFilename(meta))}`)
      res.send(buffer)
    } catch (err) {
      if (isMissingTableError(err as { code?: string })) {
        res.status(503).json({ error: "not_migrated" })
        return
      }
      next(err)
    }
  },
)

// ── GET /festival-bonuses?festival=&year=&status= ─────────────────────────
festivalBonusesRouter.get(
  "/festival-bonuses",
  ...guards,
  async (req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    const parsed = listQuery.safeParse(req.query)
    if (!parsed.success) {
      res.status(400).json({ error: "invalid_query", details: parsed.error.flatten() })
      return
    }
    try {
      const bonuses = await listBonuses(tenantId, parsed.data)
      res.status(200).json({ bonuses, canPay: (res.locals.festivalCaller as Caller).canPay })
    } catch (err) {
      if (isMissingTableError(err as { code?: string })) {
        warnSchemaGapOnce("festival_bonuses", err as { code?: string })
        res.status(503).json({ error: "not_migrated" })
        return
      }
      next(err)
    }
  },
)

// ── PATCH /festival-bonuses/:id {finalAmount?, note?} — 只能改 draft ──────
festivalBonusesRouter.patch(
  "/festival-bonuses/:id",
  ...guards,
  async (req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    const id = req.params.id as string
    if (!UUID_RE.test(id)) {
      next()
      return
    }
    const parsed = patchBody.safeParse(req.body ?? {})
    if (!parsed.success) {
      res.status(400).json({ error: "invalid_body", details: parsed.error.flatten() })
      return
    }
    try {
      const existing = await supabaseAdmin
        .from("festival_bonuses")
        .select("id, status, final_amount, note")
        .eq("tenant_id", tenantId)
        .eq("id", id)
        .maybeSingle()
      if (existing.error) {
        if (notMigrated(res, existing.error)) return
        next(new Error(`PATCH /festival-bonuses/${id} (select): ${existing.error.message}`))
        return
      }
      if (!existing.data) {
        res.status(404).json({ error: "not_found" })
        return
      }
      if (existing.data.status === "paid") {
        res.status(409).json({ error: "already_paid", message: "已發放的獎金列已凍結" })
        return
      }

      const patch: Record<string, unknown> = { updated_at: new Date().toISOString() }
      if (parsed.data.finalAmount !== undefined) {
        patch.final_amount = parsed.data.finalAmount
        // 清空＝放棄手動金額，下次「產生」可以重新帶建議值。
        if (await hasEditedFlag()) patch[EDITED_COL] = parsed.data.finalAmount !== null
      }
      if (parsed.data.note !== undefined) patch.note = parsed.data.note ?? null

      const { data, error } = await supabaseAdmin
        .from("festival_bonuses")
        .update(patch)
        .eq("tenant_id", tenantId)
        .eq("id", id)
        .eq("status", "draft")
        .select(await selectCols())
        .maybeSingle()
      if (error) {
        next(new Error(`PATCH /festival-bonuses/${id}: ${error.message}`))
        return
      }
      if (!data) {
        // draft → paid 的競態（或 DB trigger 擋下）。
        res.status(409).json({ error: "already_paid" })
        return
      }
      const row = data as unknown as BonusRow
      await writeAuditLog({
        tenantId,
        tableName: "festival_bonuses",
        recordId: id,
        action: "UPDATE",
        oldRow: { final_amount: num(existing.data.final_amount as string | number | null), note: existing.data.note },
        newRow: { final_amount: num(row.final_amount), note: row.note },
        actorEmpId: await actorEmpId(tenantId, req),
        context: "PATCH /festival-bonuses/:id — 老闆調整實發金額／備註",
      })
      res.status(200).json({ bonus: withEmployee(row, (await loadEmployeeMap(tenantId)).get(row.employee_id), await loadLastYearAmounts(tenantId, [row]), todayKey(await getTenantTimezone(tenantId))) })
    } catch (err) {
      next(err)
    }
  },
)

/** 清單（含姓名／工號／到職日），依工號→姓名排序。 */
async function listBonuses(
  tenantId: string,
  filter: { festival?: string; year?: number; status?: string },
): Promise<Array<ReturnType<typeof withEmployee>>> {
  let query = supabaseAdmin.from("festival_bonuses").select(await selectCols()).eq("tenant_id", tenantId)
  if (filter.festival) query = query.eq("festival", filter.festival)
  if (filter.year !== undefined) query = query.eq("year", filter.year)
  if (filter.status) query = query.eq("status", filter.status)
  const { data, error } = await query
  if (error) throw Object.assign(new Error(`festival-bonuses list: ${error.message}`), { code: error.code })

  const rows = (data ?? []) as unknown as BonusRow[]
  const [employees, lastYear, tz] = await Promise.all([loadEmployeeMap(tenantId), loadLastYearAmounts(tenantId, rows), getTenantTimezone(tenantId)])
  const today = todayKey(tz)
  return rows
    .map((r) => withEmployee(r, employees.get(r.employee_id), lastYear, today))
    .sort((a, b) => (a.emp_no ?? "").localeCompare(b.emp_no ?? "") || (a.employee_name ?? "").localeCompare(b.employee_name ?? ""))
}

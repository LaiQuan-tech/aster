import { Router, type Request, type Response, type NextFunction } from "express"
import { z } from "zod"
import { requireAuth } from "../middleware/auth.js"
import { requireTenant } from "../middleware/tenant.js"
import { requireHrAdmin } from "../middleware/role.js"
import { supabaseAdmin } from "../lib/supabase.js"
import { chunk, fetchAllPages } from "../lib/select-all-pages.js"
import { toCsv, type CsvColumn } from "../lib/csv.js"
import { getTenantTimezone } from "../lib/tenant-tz.js"
import { dayWindowUtc } from "../lib/tz.js"
import { companyEmployeeIds, readCompanyScope } from "../services/company-scope.js"
import { loadUnapprovedOvertimeReport } from "../services/unapproved-overtime-report.js"

export const reportsRouter = Router()

// "YYYY-MM-DD" (a calendar date) / "YYYY-MM" (a payroll period).
const dateRe = /^\d{4}-\d{2}-\d{2}$/
const periodRe = /^\d{4}-\d{2}$/

/**
 * All report routes are HR-admin-only and tenant-scoped. The tenant filter on
 * every query (`.eq("tenant_id", res.locals.tenantId)`) is the load-bearing
 * guard — supabaseAdmin bypasses RLS, so a report can only ever read THIS
 * tenant's rows. Every route supports `?format=csv` (UTF-8 BOM + CRLF, so Excel
 * opens CJK correctly); the default is JSON.
 */

// Send either JSON or a CSV download depending on ?format=csv.
function respond(
  req: Request,
  res: Response,
  json: Record<string, unknown>,
  csv: { filename: string; columns: CsvColumn[]; rows: Array<Record<string, unknown>> },
): void {
  if (String(req.query.format).toLowerCase() === "csv") {
    res
      .status(200)
      .type("text/csv; charset=utf-8")
      .setHeader("Content-Disposition", `attachment; filename="${csv.filename}"`)
    res.send(toCsv(csv.rows, csv.columns))
    return
  }
  res.status(200).json(json)
}

// --- /reports/attendance -----------------------------------------------------

const attendanceQuery = z.object({
  from: z.string().regex(dateRe, "from must be YYYY-MM-DD"),
  to: z.string().regex(dateRe, "to must be YYYY-MM-DD"),
  deptId: z.string().uuid().optional(),
  format: z.string().optional(),
})

interface AttendanceDayRow {
  employee_id: string
  worked_minutes: number
  late_minutes: number
  overtime_minutes: number
  night_minutes: number
}

/**
 * 出勤報表的每日列：全公司 × 區間很容易超過 PostgREST max-rows（1000）而被靜默截斷 → 分頁讀全；
 * `empIds` 非 null 時 .in() 每批 ≤100 位員工（URL 長度）。依 (work_date, employee_id, id) 穩定排序；
 * 呼叫端只做加總、最後再依姓名排序，輸出順序不受影響。@internal 匯出供分頁測試用。
 */
export async function loadAttendanceReportDays(
  tenantId: string,
  from: string,
  to: string,
  empIds: string[] | null,
): Promise<{ days: AttendanceDayRow[]; error: { message: string } | null }> {
  const fetchDays = (ids: string[] | null) =>
    fetchAllPages<AttendanceDayRow>((rFrom, rTo) => {
      let q = supabaseAdmin
        .from("attendance_days")
        .select("id, employee_id, worked_minutes, late_minutes, overtime_minutes, night_minutes")
        .eq("tenant_id", tenantId)
        .gte("work_date", from)
        .lte("work_date", to)
      if (ids) q = q.in("employee_id", ids)
      return q
        .order("work_date", { ascending: true })
        .order("employee_id", { ascending: true })
        .order("id", { ascending: true })
        .range(rFrom, rTo)
    }, "GET /reports/attendance (days)")
  const days: AttendanceDayRow[] = []
  for (const ids of empIds ? chunk(empIds, 100) : [null]) {
    const r = await fetchDays(ids)
    if (r.error) return { days: [], error: r.error }
    days.push(...r.data)
  }
  return { days, error: null }
}

interface AttendanceAgg {
  employeeId: string
  employeeName: string
  workedMinutes: number
  lateDays: number
  lateMinutes: number
  overtimeMinutes: number
  nightMinutes: number
  presentDays: number
}

/**
 * GET /reports/attendance?from=&to=&deptId= — per-employee attendance rollup for
 * work_date in [from, to] (inclusive). Optional deptId narrows to employees in
 * that department. Aggregated in Node (small data): worked/late/overtime/night
 * minute sums, late-day count (days with late_minutes>0) and present-day count.
 */
reportsRouter.get(
  "/reports/attendance",
  requireAuth,
  requireTenant,
  requireHrAdmin,
  async (req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    const parsed = attendanceQuery.safeParse(req.query)
    if (!parsed.success) {
      res.status(400).json({ error: "invalid_query", details: parsed.error.flatten() })
      return
    }
    const { from, to, deptId } = parsed.data

    try {
      // Employee roster (id → name), optionally filtered by department. This both
      // resolves names and constrains the aggregation to the dept's employees.
      // PostgREST max-rows＝1000 會靜默截斷 → 分頁讀全（穩定排序以 id 收尾）。
      const { data: emps, error: empErr } = await fetchAllPages<{ id: string; name: string | null }>((rFrom, rTo) => {
        let q = supabaseAdmin.from("employees").select("id, name, dept_id").eq("tenant_id", tenantId)
        if (deptId) q = q.eq("dept_id", deptId)
        return q.order("id", { ascending: true }).range(rFrom, rTo)
      }, "GET /reports/attendance (employees)")
      if (empErr) {
        next(new Error(`GET /reports/attendance (employees): ${empErr.message}`))
        return
      }
      const nameById = new Map<string, string>()
      for (const e of emps ?? []) nameById.set(e.id as string, (e.name as string) ?? "")
      const allowedIds = new Set(nameById.keys())

      // 全公司 × 區間的每日出勤很容易超過 1000 列 → 分頁讀全（見 loadAttendanceReportDays）。
      const { days, error: adErr } = await loadAttendanceReportDays(tenantId, from, to, deptId ? Array.from(allowedIds) : null)
      if (adErr) {
        next(new Error(`GET /reports/attendance (days): ${adErr.message}`))
        return
      }

      const aggById = new Map<string, AttendanceAgg>()
      const getAgg = (employeeId: string): AttendanceAgg => {
        let a = aggById.get(employeeId)
        if (!a) {
          a = {
            employeeId,
            employeeName: nameById.get(employeeId) ?? "",
            workedMinutes: 0,
            lateDays: 0,
            lateMinutes: 0,
            overtimeMinutes: 0,
            nightMinutes: 0,
            presentDays: 0,
          }
          aggById.set(employeeId, a)
        }
        return a
      }

      for (const row of (days ?? []) as AttendanceDayRow[]) {
        // With deptId we already filtered in SQL; without it, every row's
        // employee belongs to this tenant so it is in-scope.
        if (deptId && !allowedIds.has(row.employee_id)) continue
        const a = getAgg(row.employee_id)
        a.workedMinutes += row.worked_minutes ?? 0
        a.lateMinutes += row.late_minutes ?? 0
        a.overtimeMinutes += row.overtime_minutes ?? 0
        a.nightMinutes += row.night_minutes ?? 0
        a.presentDays += 1
        if ((row.late_minutes ?? 0) > 0) a.lateDays += 1
      }

      const rows = Array.from(aggById.values()).sort((x, y) =>
        x.employeeName.localeCompare(y.employeeName),
      )

      respond(req, res, { rows }, {
        filename: `attendance_${from}_${to}.csv`,
        columns: [
          { key: "employeeId", label: "employeeId" },
          { key: "employeeName", label: "姓名" },
          { key: "workedMinutes", label: "工作分鐘" },
          { key: "presentDays", label: "出勤天數" },
          { key: "lateDays", label: "遲到次數" },
          { key: "lateMinutes", label: "遲到分鐘" },
          { key: "overtimeMinutes", label: "加班分鐘" },
          { key: "nightMinutes", label: "夜間分鐘" },
        ],
        rows: rows as unknown as Array<Record<string, unknown>>,
      })
    } catch (err) {
      next(err)
    }
  },
)

// --- /reports/payroll --------------------------------------------------------

const payrollQuery = z.object({
  period: z.string().regex(periodRe, "period must be YYYY-MM"),
  format: z.string().optional(),
})

interface PayslipRow {
  employee_id: string
  base: string | number
  overtime_pay: string | number
  night_pay: string | number
  attendance_bonus: string | number
  gross: string | number
  status: string
  /** 引擎的 PayslipResult 整包；扣項與實發只存在這裡（payslips 表只有應發側欄位）。 */
  breakdown: Record<string, unknown> | null
}

const bdNum = (bd: Record<string, unknown> | null, key: string) =>
  bd && typeof bd[key] === "number" && Number.isFinite(bd[key] as number) ? (bd[key] as number) : 0

/**
 * 一次性加減項的扣回裡，追回的是「已課稅所得」的部分（工資清冊分欄用，年度申報要知道全年應發合計裡有多少是已收回的）。
 * 引擎新版直接存 adjustmentDeductionsTaxable；沒有這個欄位的薪資單（例如更早算出來的）從內嵌的每一筆回推：
 * 負的金額且 taxable 不是 false 的加總。
 */
const taxableDeductionsOf = (bd: Record<string, unknown> | null): number => {
  if (bd && typeof bd.adjustmentDeductionsTaxable === "number" && Number.isFinite(bd.adjustmentDeductionsTaxable)) {
    return bd.adjustmentDeductionsTaxable
  }
  const list = bd && Array.isArray(bd.adjustments) ? (bd.adjustments as Array<{ amount?: unknown; taxable?: unknown }>) : []
  const sum = list.reduce((acc, a) => (typeof a?.amount === "number" && a.amount < 0 && a.taxable !== false ? acc - a.amount : acc), 0)
  return Math.round(sum * 100) / 100
}

/**
 * GET /reports/payroll?period= — per-employee payslip lines for the period plus
 * totals. Numeric columns come back from PostgREST as strings, so they are
 * coerced to numbers for the sums (and the JSON rows expose numbers).
 * `companyId=`（選填，後台公司切換）：只列這家公司的人；沒帶＝全員。
 *
 * 2026-09-14 補扣項側：工資清冊（勞基法 §23 II）要記到「工資各項目計算方式明細」，
 * 只有應發側不算清冊。扣項與實發從 breakdown（引擎 PayslipResult）取，
 * 舊薪資單沒有 breakdown 的欄位一律以 0 呈現。
 */
reportsRouter.get(
  "/reports/payroll",
  requireAuth,
  requireTenant,
  requireHrAdmin,
  async (req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    const parsed = payrollQuery.safeParse(req.query)
    if (!parsed.success) {
      res.status(400).json({ error: "invalid_query", details: parsed.error.flatten() })
      return
    }
    const { period } = parsed.data

    try {
      const company = await readCompanyScope(tenantId, req.query.companyId)
      if (!company.ok) {
        res.status(400).json({ error: "invalid_company" })
        return
      }
      const staff = company.scope ? await companyEmployeeIds(tenantId, company.scope.companyId) : null
      const { data: emps, error: empErr } = await supabaseAdmin
        .from("employees")
        .select("id, name")
        .eq("tenant_id", tenantId)
      if (empErr) {
        next(new Error(`GET /reports/payroll (employees): ${empErr.message}`))
        return
      }
      const nameById = new Map<string, string>()
      for (const e of emps ?? []) nameById.set(e.id as string, (e.name as string) ?? "")

      const { data: slips, error: psErr } = await supabaseAdmin
        .from("payslips")
        .select("employee_id, base, overtime_pay, night_pay, attendance_bonus, gross, status, breakdown")
        .eq("tenant_id", tenantId)
        .eq("period", period)
      if (psErr) {
        next(new Error(`GET /reports/payroll (payslips): ${psErr.message}`))
        return
      }

      const rows = ((slips ?? []) as PayslipRow[]).filter((s) => !staff || staff.has(s.employee_id)).map((s) => ({
        employeeId: s.employee_id,
        employeeName: nameById.get(s.employee_id) ?? "",
        base: Number(s.base),
        overtimePay: Number(s.overtime_pay),
        nightPay: Number(s.night_pay),
        attendanceBonus: Number(s.attendance_bonus),
        allowances: bdNum(s.breakdown, "allowances"),
        // 一次性加減項（前期更正；沒有加減項的薪資單這三欄是 0）：課稅補發已含在應發合計、扣回已含在應扣合計、
        // 不課稅補發只加在實發——列出來工資清冊的欄位才對得起來。
        adjustmentEarnings: bdNum(s.breakdown, "adjustmentEarnings"),
        // 員工固定津貼（2026-11-08；沒有津貼／舊薪資單是 0）：應稅部分已含在應發合計；伙食費 2,400 內免稅只加在實發。
        fixedAllowancesTaxable: bdNum(s.breakdown, "fixedAllowancesTaxable"),
        gross: Number(s.gross),
        laborInsurance: bdNum(s.breakdown, "laborInsurance"),
        healthInsurance: bdNum(s.breakdown, "healthInsurance"),
        pensionVoluntary: bdNum(s.breakdown, "pensionVoluntary"),
        advance: bdNum(s.breakdown, "advance"),
        adjustmentDeductions: bdNum(s.breakdown, "adjustmentDeductions"),
        // 扣回拆兩欄：追回的是已課稅所得（全年應發合計裡有多少是已收回的，年度申報用）／追回的是不課稅的給付。
        adjustmentDeductionsTaxable: taxableDeductionsOf(s.breakdown),
        adjustmentDeductionsNonTaxable:
          Math.round((bdNum(s.breakdown, "adjustmentDeductions") - taxableDeductionsOf(s.breakdown)) * 100) / 100,
        totalDeductions: bdNum(s.breakdown, "totalDeductions"),
        expenses: bdNum(s.breakdown, "expenses"),
        adjustmentNonTaxable: bdNum(s.breakdown, "adjustmentNonTaxable"),
        fixedAllowancesTaxFree: bdNum(s.breakdown, "fixedAllowancesTaxFree"),
        net: s.breakdown && typeof s.breakdown.net === "number" ? (s.breakdown.net as number) : Number(s.gross),
        // 公司負擔（2026-11-08）：雇主勞退提撥，不從實發扣；舊薪資單沒有這個欄位 → 0（不回溯補算）。
        employerPension: bdNum(s.breakdown, "employerPension"),
        // 人事成本合計 = 應發合計 ＋ 固定津貼免稅部分 ＋ 雇主勞退提撥（雇主勞健保負擔系統未計算，不含）。
        laborCost: Math.round((Number(s.gross) + bdNum(s.breakdown, "fixedAllowancesTaxFree") + bdNum(s.breakdown, "employerPension")) * 100) / 100,
        status: s.status,
      }))
      rows.sort((x, y) => x.employeeName.localeCompare(y.employeeName))

      const sum = (key: keyof (typeof rows)[number]) =>
        rows.reduce((acc, r) => acc + (typeof r[key] === "number" ? (r[key] as number) : 0), 0)
      const total = {
        gross: sum("gross"),
        totalDeductions: sum("totalDeductions"),
        expenses: sum("expenses"),
        net: sum("net"),
        employerPension: sum("employerPension"),
        laborCost: sum("laborCost"),
      }

      // CSV gets the per-employee rows plus an appended total row.
      const csvRows: Array<Record<string, unknown>> = [
        ...(rows as unknown as Array<Record<string, unknown>>),
        {
          employeeId: "",
          employeeName: "合計",
          base: sum("base"),
          overtimePay: sum("overtimePay"),
          nightPay: sum("nightPay"),
          attendanceBonus: sum("attendanceBonus"),
          allowances: sum("allowances"),
          adjustmentEarnings: sum("adjustmentEarnings"),
          fixedAllowancesTaxable: sum("fixedAllowancesTaxable"),
          gross: total.gross,
          laborInsurance: sum("laborInsurance"),
          healthInsurance: sum("healthInsurance"),
          pensionVoluntary: sum("pensionVoluntary"),
          advance: sum("advance"),
          adjustmentDeductions: sum("adjustmentDeductions"),
          adjustmentDeductionsTaxable: sum("adjustmentDeductionsTaxable"),
          adjustmentDeductionsNonTaxable: sum("adjustmentDeductionsNonTaxable"),
          totalDeductions: total.totalDeductions,
          expenses: total.expenses,
          adjustmentNonTaxable: sum("adjustmentNonTaxable"),
          fixedAllowancesTaxFree: sum("fixedAllowancesTaxFree"),
          net: total.net,
          employerPension: total.employerPension,
          laborCost: total.laborCost,
          status: "",
        },
      ]

      respond(req, res, { rows, total }, {
        filename: `payroll_${period}.csv`,
        columns: [
          { key: "employeeId", label: "employeeId" },
          { key: "employeeName", label: "姓名" },
          { key: "base", label: "本俸" },
          { key: "overtimePay", label: "加班費" },
          { key: "nightPay", label: "夜間加給" },
          { key: "attendanceBonus", label: "全勤獎金" },
          { key: "allowances", label: "定額補貼" },
          { key: "adjustmentEarnings", label: "加減項補發(前期更正)" },
          { key: "fixedAllowancesTaxable", label: "固定津貼(應稅)" },
          { key: "gross", label: "應發合計" },
          { key: "laborInsurance", label: "勞保自付" },
          { key: "healthInsurance", label: "健保自付" },
          { key: "pensionVoluntary", label: "勞退自提" },
          { key: "advance", label: "預支扣回" },
          { key: "adjustmentDeductionsTaxable", label: "加減項扣回-追回課稅所得(前期更正)" },
          { key: "adjustmentDeductionsNonTaxable", label: "加減項扣回-追回非課稅(前期更正)" },
          { key: "totalDeductions", label: "應扣合計" },
          { key: "expenses", label: "代墊支出" },
          { key: "adjustmentNonTaxable", label: "加減項不課稅補發(前期更正)" },
          { key: "fixedAllowancesTaxFree", label: "固定津貼(伙食費免稅)" },
          { key: "net", label: "實發金額" },
          { key: "employerPension", label: "雇主勞退提撥(公司負擔)" },
          { key: "laborCost", label: "人事成本合計(應發+免稅津貼+雇主勞退)" },
          { key: "status", label: "狀態" },
        ],
        rows: csvRows,
      })
    } catch (err) {
      next(err)
    }
  },
)

// --- /reports/leave ----------------------------------------------------------

const leaveQuery = z.object({
  from: z.string().regex(dateRe, "from must be YYYY-MM-DD"),
  to: z.string().regex(dateRe, "to must be YYYY-MM-DD"),
  format: z.string().optional(),
})

interface LeaveRow {
  employee_id: string
  kind: string
  status: string
  hours: string | number | null
  created_at: string
  start_at: string
  end_at: string
}

/**
 * GET /reports/leave?from=&to= — leave_requests rollup for the window. A request
 * is in-scope if it was created in [from, to] OR its start/end overlaps it. The
 * summary counts by kind × status with summed hours; `details` carries the
 * per-employee matching rows.
 */
reportsRouter.get(
  "/reports/leave",
  requireAuth,
  requireTenant,
  requireHrAdmin,
  async (req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    const parsed = leaveQuery.safeParse(req.query)
    if (!parsed.success) {
      res.status(400).json({ error: "invalid_query", details: parsed.error.flatten() })
      return
    }
    const { from, to } = parsed.data

    try {
      // Window as instants on the tenant's clock: [from 00:00, to 24:00) for
      // the created/overlap tests below (compared as epoch ms, not strings —
      // PostgREST renders timestamptz with "+00:00", not "Z").
      const tz = await getTenantTimezone(tenantId)
      const fromMs = new Date(dayWindowUtc(from, tz).startIso).getTime()
      const toMsExclusive = new Date(dayWindowUtc(to, tz).endIso).getTime()

      // 2026-12：條件推到 DB 端、分頁讀完。以前撈全租戶所有假單（沒有日期條件、沒有分頁）再在記憶體篩，
      // 假單總數超過 1000 筆後報表就漏資料。兩個條件（窗內建立／期間重疊）各查一次、以 id 去重；
      // 下面記憶體篩選保留不動，語意與以前完全相同。
      const fromIso = new Date(fromMs).toISOString()
      const toIso = new Date(toMsExclusive).toISOString()
      const leaveCols = "id, employee_id, kind, status, hours, created_at, start_at, end_at"
      const [empRes, createdRes, overlapRes] = await Promise.all([
        fetchAllPages<{ id: string; name: string | null }>(
          (f, t) => supabaseAdmin.from("employees").select("id, name").eq("tenant_id", tenantId).order("id", { ascending: true }).range(f, t),
          "GET /reports/leave (employees)",
        ),
        fetchAllPages<LeaveRow & { id: string }>(
          (f, t) =>
            supabaseAdmin
              .from("leave_requests")
              .select(leaveCols)
              .eq("tenant_id", tenantId)
              .gte("created_at", fromIso)
              .lt("created_at", toIso)
              .order("created_at", { ascending: true })
              .order("id", { ascending: true })
              .range(f, t),
          "GET /reports/leave (requests created)",
        ),
        fetchAllPages<LeaveRow & { id: string }>(
          (f, t) =>
            supabaseAdmin
              .from("leave_requests")
              .select(leaveCols)
              .eq("tenant_id", tenantId)
              .lt("start_at", toIso)
              .gte("end_at", fromIso)
              .order("created_at", { ascending: true })
              .order("id", { ascending: true })
              .range(f, t),
          "GET /reports/leave (requests overlapping)",
        ),
      ])
      if (empRes.error) {
        next(new Error(`GET /reports/leave (employees): ${empRes.error.message}`))
        return
      }
      const nameById = new Map<string, string>()
      for (const e of empRes.data) nameById.set(e.id, e.name ?? "")

      const lrErr = createdRes.error ?? overlapRes.error
      if (lrErr) {
        next(new Error(`GET /reports/leave (requests): ${lrErr.message}`))
        return
      }
      const byId = new Map<string, LeaveRow & { id: string }>()
      for (const r of [...(createdRes.data ?? []), ...(overlapRes.data ?? [])]) byId.set(r.id, r)
      const reqs = [...byId.values()].sort(
        (x, y) => new Date(x.created_at).getTime() - new Date(y.created_at).getTime() || (x.id < y.id ? -1 : x.id > y.id ? 1 : 0),
      )

      // Keep rows created in-window OR whose [start,end] overlaps the window.
      const inWindow = (reqs as LeaveRow[]).filter((r) => {
        const created = new Date(r.created_at).getTime()
        const start = new Date(r.start_at).getTime()
        const end = new Date(r.end_at).getTime()
        const createdIn = created >= fromMs && created < toMsExclusive
        const overlaps = start < toMsExclusive && end >= fromMs
        return createdIn || overlaps
      })

      // Aggregate by kind × status.
      const aggKey = (k: string, s: string) => `${k}\u0000${s}`
      const aggMap = new Map<string, { kind: string; status: string; count: number; hours: number }>()
      for (const r of inWindow) {
        const key = aggKey(r.kind, r.status)
        let a = aggMap.get(key)
        if (!a) {
          a = { kind: r.kind, status: r.status, count: 0, hours: 0 }
          aggMap.set(key, a)
        }
        a.count += 1
        a.hours += r.hours != null ? Number(r.hours) : 0
      }
      const rows = Array.from(aggMap.values()).sort(
        (x, y) => x.kind.localeCompare(y.kind) || x.status.localeCompare(y.status),
      )

      const details = inWindow.map((r) => ({
        employeeId: r.employee_id,
        employeeName: nameById.get(r.employee_id) ?? "",
        kind: r.kind,
        status: r.status,
        hours: r.hours != null ? Number(r.hours) : 0,
        startAt: r.start_at,
        endAt: r.end_at,
      }))

      respond(req, res, { rows, details }, {
        filename: `leave_${from}_${to}.csv`,
        columns: [
          { key: "kind", label: "類別" },
          { key: "status", label: "狀態" },
          { key: "count", label: "件數" },
          { key: "hours", label: "總時數" },
        ],
        rows: rows as unknown as Array<Record<string, unknown>>,
      })
    } catch (err) {
      next(err)
    }
  },
)

// --- /reports/headcount ------------------------------------------------------

const headcountQuery = z.object({ format: z.string().optional() })

interface EmployeeRow {
  id: string
  status: string
  role: string
  dept_id: string | null
}

/**
 * GET /reports/headcount — workforce snapshot for this tenant: total employees
 * plus counts by status, by department (dept_id, null bucketed), and by role.
 */
reportsRouter.get(
  "/reports/headcount",
  requireAuth,
  requireTenant,
  requireHrAdmin,
  async (req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    const parsed = headcountQuery.safeParse(req.query)
    if (!parsed.success) {
      res.status(400).json({ error: "invalid_query", details: parsed.error.flatten() })
      return
    }

    try {
      const { data: emps, error: empErr } = await supabaseAdmin
        .from("employees")
        .select("id, status, role, dept_id")
        .eq("tenant_id", tenantId)
      if (empErr) {
        next(new Error(`GET /reports/headcount: ${empErr.message}`))
        return
      }

      const byStatus: Record<string, number> = {}
      const byRole: Record<string, number> = {}
      const byDeptMap = new Map<string | null, number>()
      for (const e of (emps ?? []) as EmployeeRow[]) {
        byStatus[e.status] = (byStatus[e.status] ?? 0) + 1
        byRole[e.role] = (byRole[e.role] ?? 0) + 1
        byDeptMap.set(e.dept_id, (byDeptMap.get(e.dept_id) ?? 0) + 1)
      }
      const total = (emps ?? []).length
      const byDept = Array.from(byDeptMap.entries()).map(([deptId, count]) => ({ deptId, count }))

      // CSV flattens the three breakdowns into labelled rows.
      const csvRows: Array<Record<string, unknown>> = [
        { dimension: "total", key: "", count: total },
        ...Object.entries(byStatus).map(([k, c]) => ({ dimension: "status", key: k, count: c })),
        ...Object.entries(byRole).map(([k, c]) => ({ dimension: "role", key: k, count: c })),
        ...byDept.map((d) => ({ dimension: "dept", key: d.deptId ?? "(none)", count: d.count })),
      ]

      respond(req, res, { total, byStatus, byRole, byDept }, {
        filename: `headcount.csv`,
        columns: [
          { key: "dimension", label: "維度" },
          { key: "key", label: "項目" },
          { key: "count", label: "人數" },
        ],
        rows: csvRows,
      })
    } catch (err) {
      next(err)
    }
  },
)

// --- /reports/unapproved-overtime --------------------------------------------

const unapprovedOvertimeQuery = z.object({
  // 月份必須是 01–12（2026-13、2026-00 → 400 invalid_query）。
  period: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, "period must be YYYY-MM (month 01–12)"),
  format: z.string().optional(),
})

/**
 * GET /reports/unapproved-overtime?period=YYYY-MM — 加班事前核准制（2026-11-01）月報：當月每位員工
 * 「沒有已核准加班單」的加班日（休息日／例假／國定假日出勤＝當天工時；平日＝延長工時），依 totalMinutes 降冪。
 * 權限同其他 HR 報表（hr_admin／platform_admin、租戶綁定）。回
 * `{ period, rows: [{ employeeId, employeeName, employeeNo, days: [{ workDate, dayType, minutes }], totalMinutes }] }`；
 * `?format=csv` 每個加班日一列。分頁讀全（services/overtime-approval.ts loadUnapprovedOvertimeReport）。
 */
reportsRouter.get(
  "/reports/unapproved-overtime",
  requireAuth,
  requireTenant,
  requireHrAdmin,
  async (req: Request, res: Response, next: NextFunction) => {
    const tenantId = res.locals.tenantId as string
    const parsed = unapprovedOvertimeQuery.safeParse(req.query)
    if (!parsed.success) {
      res.status(400).json({ error: "invalid_query", details: parsed.error.flatten() })
      return
    }
    try {
      const report = await loadUnapprovedOvertimeReport(tenantId, parsed.data.period)
      respond(req, res, { period: report.period, rows: report.rows }, {
        filename: `unapproved-overtime-${report.period}.csv`,
        columns: [
          { key: "employeeNo", label: "員工編號" },
          { key: "employeeName", label: "姓名" },
          { key: "workDate", label: "日期" },
          { key: "dayType", label: "日別" },
          { key: "minutes", label: "未核准加班分鐘" },
          { key: "totalMinutes", label: "當月合計分鐘" },
        ],
        rows: report.rows.flatMap((r) =>
          r.days.map((d) => ({ employeeNo: r.employeeNo ?? "", employeeName: r.employeeName, workDate: d.workDate, dayType: d.dayType, minutes: d.minutes, totalMinutes: r.totalMinutes })),
        ),
      })
    } catch (err) {
      next(err)
    }
  },
)

/**
 * 公司自訂假別（2026-12-27，sql/0204）：額度／適用對象／行事曆顏色／說明。
 *
 * 純判斷在 @hr/rules custom-leave.ts（前後端共用）；本檔負責 IO：
 *   • 欄位探測（0204 未套 → 清單照常回預設值、寫入新欄位回 409 migration_required）
 *   • 送單檢查：適用對象（leave_type_not_applicable）、額度
 *     （custom_leave_quota_exceeded；已核准＋簽核中＋本單，逐日切進額度期間）
 * 給薪比例沿用 deduct_rate，薪資引擎照舊（月薪扣款／時薪加發），不在這裡另算。
 */
import {
  customLeaveQuota,
  customLeaveQuotaLabel,
  customLeaveQuotaViolation,
  isCustomLeaveType,
  leaveTypeAppliesToEmployee,
  type CustomLeaveAppliesTo,
  type CustomLeaveQuotaPeriod,
} from "@hr/rules"
import { columnsExist } from "../lib/schema-compat.js"
import { supabaseAdmin } from "../lib/supabase.js"
import { getTenantTimezone } from "../lib/tenant-tz.js"
import { loadDailyRegularHours } from "./daily-regular-hours.js"
import { spreadLeaveHours } from "./leave-hours-by-date.js"
import { leaveTypeColsWithKind } from "./menstrual-leave.js"

export const CUSTOM_LEAVE_COLS = "quota_period, quota_days, applies_to, department_ids, employee_ids, color, note"

/** leave_types 的 sql/0204 欄位是否已套用。 */
export function leaveTypesHaveCustomLeave(): Promise<boolean> {
  return columnsExist("leave_types", CUSTOM_LEAVE_COLS)
}

/** 0204 未套時寫入新欄位的統一回應（比照 0200–0203 的 migration_required 慣例）。 */
export const CUSTOM_LEAVE_MIGRATION_REQUIRED = {
  error: "migration_required",
  migration: "0204",
  message: "公司自訂假別的額度／適用對象欄位尚未套用（sql/0204），請先套用遷移再設定",
} as const

export interface CustomLeaveFields {
  quotaPeriod: CustomLeaveQuotaPeriod | null
  quotaDays: number | null
  appliesTo: CustomLeaveAppliesTo
  departmentIds: string[]
  employeeIds: string[]
  color: string | null
  note: string | null
  /** 是不是公司自訂假別（認不出法定種類）；前端據此標「公司假別／法定假別」。 */
  isCustom: boolean
}

const idsOf = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && !!x) : [])

/** DB 列 → API 欄位；欄位未套（列上沒有）→ 預設值（不限額、全公司、無顏色說明）。 */
export function customLeaveFieldsOf(row: Record<string, unknown>): CustomLeaveFields {
  // 期間與天數分開保留原值：「只填一半」要讓設定完整性檢查擋得下來，
  // 不能在這裡先正規化成不限額（執行額度檢查的 customLeaveQuota 仍要求兩邊齊全）。
  const periodRaw = row.quota_period
  const daysRaw = Number(row.quota_days ?? NaN)
  const appliesToRaw = row.applies_to
  return {
    quotaPeriod: periodRaw === "month" || periodRaw === "year" ? periodRaw : null,
    quotaDays: Number.isFinite(daysRaw) ? daysRaw : null,
    appliesTo: appliesToRaw === "departments" || appliesToRaw === "employees" ? appliesToRaw : "all",
    departmentIds: idsOf(row.department_ids),
    employeeIds: idsOf(row.employee_ids),
    color: typeof row.color === "string" && /^#[0-9a-fA-F]{6}$/.test(row.color) ? row.color : null,
    note: typeof row.note === "string" && row.note.trim() ? row.note : null,
    isCustom: isCustomLeaveType(row as Parameters<typeof isCustomLeaveType>[0]),
  }
}

/** API 輸入（camelCase，欄位都可缺）→ DB 欄位；只帶有給的欄位。 */
export interface CustomLeaveInput {
  quotaPeriod?: CustomLeaveQuotaPeriod | null
  quotaDays?: number | null
  appliesTo?: CustomLeaveAppliesTo
  departmentIds?: string[]
  employeeIds?: string[]
  color?: string | null
  note?: string | null
}

export function customLeavePatchOf(input: CustomLeaveInput): Record<string, unknown> {
  const patch: Record<string, unknown> = {}
  if (input.quotaPeriod !== undefined) patch.quota_period = input.quotaPeriod
  if (input.quotaDays !== undefined) patch.quota_days = input.quotaDays
  if (input.appliesTo !== undefined) patch.applies_to = input.appliesTo
  if (input.departmentIds !== undefined) patch.department_ids = input.departmentIds
  if (input.employeeIds !== undefined) patch.employee_ids = input.employeeIds
  if (input.color !== undefined) patch.color = input.color
  if (input.note !== undefined) patch.note = input.note?.trim() ? input.note.trim() : null
  return patch
}

/** 輸入有沒有真的要設定新欄位（全是預設值＝0204 未套也能照常建立舊式假別）。 */
export function customLeaveInputIsDefault(input: CustomLeaveInput): boolean {
  return (
    (input.quotaPeriod ?? null) === null &&
    (input.quotaDays ?? null) === null &&
    (input.appliesTo ?? "all") === "all" &&
    (input.departmentIds ?? []).length === 0 &&
    (input.employeeIds ?? []).length === 0 &&
    (input.color ?? null) === null &&
    !(input.note ?? "").trim()
  )
}

/**
 * 設定完整性檢查（建立／編輯共用；回錯誤內容或 null）：
 *   • 額度期間與天數同進同出；天數 > 0
 *   • 指定部門／員工時名單不可空
 *   • 法定假別不可設額度／適用對象（法定權利不能縮小；顏色與說明可以）
 * `merged` 是「改完之後」的完整樣子（編輯時由呼叫端先合併現值）。
 */
export function customLeaveSettingProblem(
  merged: CustomLeaveFields & { name?: string | null; code?: string | null; statutoryKind?: string | null; statutory_kind?: string | null },
): { error: string; message: string } | null {
  if ((merged.quotaPeriod === null) !== (merged.quotaDays === null)) {
    return { error: "custom_leave_quota_incomplete", message: "額度要同時設定期間（每月／每年）與天數；不限額請兩邊都清空" }
  }
  if (merged.quotaDays !== null && !(merged.quotaDays > 0)) {
    return { error: "custom_leave_quota_incomplete", message: "額度天數要大於 0；不限額請清空期間與天數" }
  }
  if (merged.appliesTo === "departments" && merged.departmentIds.length === 0) {
    return { error: "custom_leave_applies_empty", message: "適用對象選「指定部門」時，至少要勾一個部門" }
  }
  if (merged.appliesTo === "employees" && merged.employeeIds.length === 0) {
    return { error: "custom_leave_applies_empty", message: "適用對象選「指定員工」時，至少要勾一位員工" }
  }
  if (!merged.isCustom && (merged.quotaPeriod !== null || merged.appliesTo !== "all")) {
    return {
      error: "custom_leave_statutory_locked",
      message: `「${merged.name ?? ""}」是法定假別，額度與適用對象照法規，不能用公司設定縮小；公司自己給的假請不要指定法定假別`,
    }
  }
  return null
}

export const LEAVE_TYPE_NOT_APPLICABLE = "leave_type_not_applicable"
export const CUSTOM_LEAVE_QUOTA_EXCEEDED = "custom_leave_quota_exceeded"

interface LeaveTypeRow extends Record<string, unknown> {
  id: string
  code: string
  name: string
}

/**
 * 送單檢查（POST /requests kind='leave'）：適用對象＋額度。
 * 回錯誤回應內容（400）或 null（可送）。0204 未套／假別查不到 → null
 * （退回舊行為：不限額、全公司；停用檢查在呼叫端另做）。
 * 檢查本身出錯丟例外，呼叫端回 503 讓員工重試，不默默放行（比照額度桶檢查）。
 */
export async function checkCustomLeaveForCreate(input: {
  tenantId: string
  employeeId: string
  deptId: string | null
  leaveTypeId: string
  startAt: string
  endAt: string
  hours: number | null
  segments: unknown
}): Promise<{ error: string; message: string; [k: string]: unknown } | null> {
  if (!(await leaveTypesHaveCustomLeave())) return null
  const cols = await leaveTypeColsWithKind(`id, code, name, ${CUSTOM_LEAVE_COLS}`)
  const { data, error } = await supabaseAdmin
    .from("leave_types")
    .select(cols)
    .eq("tenant_id", input.tenantId)
    .eq("id", input.leaveTypeId)
    .maybeSingle()
  if (error) throw new Error(`custom leave check (leave type): ${error.message}`)
  if (!data) return null
  const row = data as unknown as LeaveTypeRow
  const fields = customLeaveFieldsOf(row)
  if (!fields.isCustom) return null

  if (!leaveTypeAppliesToEmployee(row, { id: input.employeeId, deptId: input.deptId })) {
    return {
      error: LEAVE_TYPE_NOT_APPLICABLE,
      message: `「${row.name}」不是你適用的假別（適用對象由公司設定），請改選其他假別或洽人資`,
    }
  }

  const quota = customLeaveQuota(row)
  if (!quota) return null
  const [tz, hoursPerDay] = await Promise.all([getTenantTimezone(input.tenantId), loadDailyRegularHours(input.tenantId)])
  const requestedByDate = spreadLeaveHours(
    { hours: input.hours, start_at: input.startAt, end_at: input.endAt, segments: input.segments },
    tz,
    hoursPerDay,
  )
  if (requestedByDate.size === 0) return null

  // 已用＝同員工、同假別、已核准＋簽核中（不含已刪除）。只查本單期間涵蓋的
  // 額度期間：用起迄年份粗篩，逐日切分在純函式裡精算。
  const years = [...requestedByDate.keys()].map((d) => Number(d.slice(0, 4)))
  const fromYear = Math.min(...years)
  const toYear = Math.max(...years)
  const { data: reqData, error: reqErr } = await supabaseAdmin
    .from("leave_requests")
    .select("hours, start_at, end_at, segments")
    .eq("tenant_id", input.tenantId)
    .eq("employee_id", input.employeeId)
    .eq("kind", "leave")
    .eq("leave_type_id", input.leaveTypeId)
    .in("status", ["approved", "pending"])
    .is("deleted_at", null)
    .gte("end_at", `${fromYear}-01-01T00:00:00+08:00`)
    .lt("start_at", `${toYear + 1}-01-01T00:00:00+08:00`)
  if (reqErr) throw new Error(`custom leave check (requests): ${reqErr.message}`)
  const usedByDate = new Map<string, number>()
  for (const r of (reqData ?? []) as Array<{ hours: string | number | null; start_at: string; end_at: string; segments?: unknown }>) {
    for (const [date, hours] of spreadLeaveHours(r, tz, hoursPerDay)) {
      usedByDate.set(date, Math.round(((usedByDate.get(date) ?? 0) + hours) * 100) / 100)
    }
  }
  const violation = customLeaveQuotaViolation({ quota, hoursPerDay, usedByDate, requestedByDate })
  if (!violation) return null
  const daysText = (hours: number) => {
    const days = Math.round((hours / hoursPerDay) * 100) / 100
    return `${days} 天`
  }
  return {
    error: CUSTOM_LEAVE_QUOTA_EXCEEDED,
    message:
      `「${row.name}」${customLeaveQuotaLabel(row)}，${violation.periodKey} 已用（含簽核中）${daysText(violation.usedHours)}、` +
      `本單 ${daysText(violation.requestedHours)}，超過額度無法送出`,
    leaveTypeId: input.leaveTypeId,
    periodKey: violation.periodKey,
    quotaDays: violation.quotaDays,
    usedHours: violation.usedHours,
    requestedHours: violation.requestedHours,
  }
}

/** 薪資執行異常提醒用：假別 code → 公司額度（只收自訂假別；0204 未套 → 空 Map）。 */
export async function loadCustomLeaveQuotaByCode(
  tenantId: string,
): Promise<Map<string, { period: CustomLeaveQuotaPeriod; days: number; name: string }>> {
  const out = new Map<string, { period: CustomLeaveQuotaPeriod; days: number; name: string }>()
  if (!(await leaveTypesHaveCustomLeave())) return out
  const { data, error } = await supabaseAdmin
    .from("leave_types")
    .select(await leaveTypeColsWithKind("code, name, quota_period, quota_days"))
    .eq("tenant_id", tenantId)
    .not("quota_period", "is", null)
  if (error) throw new Error(`loadCustomLeaveQuotaByCode: ${error.message}`)
  for (const row of (data ?? []) as unknown as Array<Record<string, unknown>>) {
    const quota = customLeaveQuota(row)
    if (quota && isCustomLeaveType(row) && typeof row.code === "string") {
      out.set(row.code, { ...quota, name: String(row.name ?? row.code) })
    }
  }
  return out
}

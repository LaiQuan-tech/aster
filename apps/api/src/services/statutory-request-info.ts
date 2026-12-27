/**
 * 請假單列表的法定假資訊（2026-12-24）：事件日期、與往生者關係、會不會拆成事假、員工確認了沒、要簽核人確認的事。
 * 簽核中的單以「已核准的其他假單」現算（與按下核准時同一個判斷）；已核准的單讀單上的紀錄。
 * 附加在 enrichRequestRows 之後；讀不到只記 warn、不附，不讓清單失敗。
 */
import { bereavementRelation, statutoryEventLabel } from "@hr/rules"
import { formatLeaveDuration } from "../lib/leave-duration.js"
import { logger } from "../lib/logger.js"
import { mapLimit } from "../lib/map-limit.js"
import { early } from "../lib/parallel.js"
import type { LeaveBalanceSummary, LeaveTypeBalanceEntry } from "./leave-balance-summary.js"
import { loadDailyRegularHours } from "./daily-regular-hours.js"
import { loadStatutoryTypeRows, needsApproverConsent, planAppliesTo, planStatutoryLeave, splitConfirmed, statutoryPlanMessage } from "./statutory-leave-split.js"
import { parseSplitMeta, parseStatutorySplit } from "./statutory-split-record.js"

export interface StatutoryRequestInfo {
  /** 結婚登記日／往生日期／預產期或分娩日；這種假不用填 → null。 */
  eventLabel: string | null
  eventDate: string | null
  relation: string | null
  relationLabel: string | null
  /** 簽核中：會怎麼拆、要確認什麼；已核准：實際怎麼拆。沒有 → null。 */
  message: string | null
  /** 改以事假計的時數；0＝不拆。 */
  splitHours: number
  /** 簽核中且要拆：員工是否已確認這個拆法。不用拆 → null。 */
  employeeConfirmed: boolean | null
  /** 核准時要簽核人明確同意。 */
  needsConsent: boolean
  /** 視為另一次事件等說明。 */
  infos: string[]
}

interface Row {
  id: string
  kind?: string | null
  status: string
  employee_id: string
  leave_type_id: string | null
  start_at: string
  end_at: string
  hours?: string | number | null
  segments?: unknown
  statutory_split?: unknown
  statutory_event_date?: string | null
  leaveBalance?: LeaveBalanceSummary
  leaveBalancesByType?: LeaveTypeBalanceEntry[]
}

/** 每張簽核中的單各自現算；同時算這麼多張（多半只有幾張，一輪就讀完）。 */
const PLAN_CONCURRENCY = 20
const round2 = (n: number) => Math.round(n * 100) / 100

/** loadStatutoryInfo 的結果：每張單的資訊，與事件型假別「這次事件」的已請與額度。 */
export interface StatutoryInfoLookup {
  infoById: Map<string, StatutoryRequestInfo>
  eventById: Map<string, { usedHours: number; capHours: number }>
}

/** 讀每張請假單的法定假資訊（不改列）；讀不到只記 warn，已算好的照附。 */
export async function loadStatutoryInfo(tenantId: string, input: readonly object[]): Promise<StatutoryInfoLookup> {
  const infoById: StatutoryInfoLookup["infoById"] = new Map()
  const eventById: StatutoryInfoLookup["eventById"] = new Map()
  const targets = (input as readonly Row[]).filter((r) => r.kind === "leave" && r.leave_type_id && (r.status === "pending" || r.status === "approved"))
  try {
    if (targets.length > 0) {
      const hpdP = early(() => loadDailyRegularHours(tenantId))
      const types = await loadStatutoryTypeRows(tenantId)
      const byId = new Map(types.map((t) => [t.id, t]))
      const hpd = (await hpdP) || 8
      await mapLimit(targets, PLAN_CONCURRENCY, async (r) => {
        const type = byId.get(r.leave_type_id as string)
        if (!type || !planAppliesTo(type.kind)) return
        const meta = parseSplitMeta(r.statutory_split)
        const relation = bereavementRelation(meta.relation)
        const info: StatutoryRequestInfo = {
          eventLabel: statutoryEventLabel(type.kind),
          eventDate: r.statutory_event_date?.slice(0, 10) ?? null,
          relation: relation?.value ?? null,
          relationLabel: relation?.label ?? null,
          message: null,
          splitHours: 0,
          employeeConfirmed: null,
          needsConsent: false,
          infos: [],
        }
        if (r.status === "pending") {
          const plan = await planStatutoryLeave(
            { tenantId, employeeId: r.employee_id, leaveTypeId: type.id, startAt: r.start_at, endAt: r.end_at, hours: r.hours ?? null, segments: r.segments, eventDate: info.eventDate, relation: meta.relation, requestId: r.id },
            { statuses: ["approved"], types },
          )
          if (plan) {
            info.message = statutoryPlanMessage(plan) || null
            info.splitHours = plan.split?.hours ?? 0
            info.employeeConfirmed = plan.split ? splitConfirmed(plan, meta) : null
            info.needsConsent = needsApproverConsent(plan)
            info.infos = plan.infos
            if (plan.event) eventById.set(r.id, plan.event)
          }
        } else {
          const done = parseStatutorySplit(r.statutory_split)
          if (done && done.hours > 0) {
            info.splitHours = done.hours
            info.message = `要確認：超過法定額度的 ${formatLeaveDuration(done.hours, hpd)}改以「${byId.get(done.toLeaveTypeId)?.name ?? "事假"}」計。`
          }
        }
        infoById.set(r.id, info)
      })
    }
  } catch (err) {
    logger.warn({ err, tenantId }, "attachStatutoryInfo failed — 清單不附法定假資訊")
  }
  return { infoById, eventById }
}

/** 每列附 statutory_info；原始 statutory_split（含餘額桶 id）不外流。純函式。 */
export function mergeStatutoryInfo<T extends object>(input: T[], { infoById, eventById }: StatutoryInfoLookup): Array<Omit<T, "statutory_split"> & { statutory_info?: StatutoryRequestInfo | null }> {
  return (input as unknown as Array<Row & T>).map((row) => {
    const { statutory_split: _raw, ...rest } = row
    const event = eventById.get(row.id)
    return {
      ...rest,
      ...(event ? eventBalance(row, event) : {}),
      ...(row.kind === "leave" ? { statutory_info: infoById.get(row.id) ?? null } : {}),
    }
  }) as unknown as Array<Omit<T, "statutory_split"> & { statutory_info?: StatutoryRequestInfo | null }>
}

/** 婚、喪、產檢、陪產的額度是「每次事件」：剩餘假改用同一次事件的已請計算，不是整年合計。 */
function eventBalance(r: Row, event: { usedHours: number; capHours: number }): Pick<Row, "leaveBalance" | "leaveBalancesByType"> {
  const fix = <S extends Pick<LeaveBalanceSummary, "source" | "usedHours" | "remainingHours" | "statutory">>(s: S): S =>
    s.source === "statutory" && s.statutory
      ? { ...s, usedHours: event.usedHours, remainingHours: round2(event.capHours - event.usedHours), statutory: { ...s.statutory, capHours: event.capHours } }
      : s
  return {
    ...(r.leaveBalance ? { leaveBalance: fix(r.leaveBalance) } : {}),
    ...(r.leaveBalancesByType ? { leaveBalancesByType: r.leaveBalancesByType.map((e) => (e.current ? fix(e) : e)) } : {}),
  }
}

/**
 * 公司自訂假別（2026-12-27）：公司自己新增、不是法定假別的假（例：生日假、志工假、寵物喪假）。
 *
 * 判斷口徑只有一份：`statutoryLeaveKindOf` 認不出法定種類 ＝ 公司自訂假別。
 * HR 指定了 statutory_kind、或名稱／代碼精確對上法定假別，就算法定假別，
 * 額度與給薪照法規（statutory-leave-tw.ts），本檔的額度／適用對象不套用——
 * 法定假別不能用「只給某部門」或「一年 2 天」把法定權利縮小。
 *
 * 本檔只放純函式：適用對象、額度期間切分、超額判斷。給薪比例沿用既有
 * leave_types.deduct_rate（0 全薪／0.5 半薪／1 無薪／自訂），薪資引擎照舊計算，
 * 不另開一條計薪路徑。
 */
import { statutoryLeaveKindOf } from "./statutory-leave-tw.js";

/** 額度期間：每月／每年（曆月／曆年）；null＝不限額。 */
export type CustomLeaveQuotaPeriod = "month" | "year";

/** 適用對象：全公司／指定部門／指定員工（比照特殊假日 special_leave_days 的 scope）。 */
export type CustomLeaveAppliesTo = "all" | "departments" | "employees";

export interface CustomLeaveTypeLike {
  code?: string | null;
  name?: string | null;
  statutory_kind?: string | null;
  statutoryKind?: string | null;
  /** DB 欄位（snake_case）與 API 欄位（camelCase）都認，讀點不必先轉換。 */
  quota_period?: string | null;
  quotaPeriod?: string | null;
  quota_days?: string | number | null;
  quotaDays?: string | number | null;
  applies_to?: string | null;
  appliesTo?: string | null;
  department_ids?: readonly string[] | null;
  departmentIds?: readonly string[] | null;
  employee_ids?: readonly string[] | null;
  employeeIds?: readonly string[] | null;
}

/** 是不是公司自訂假別（認不出法定種類）。 */
export function isCustomLeaveType(type: CustomLeaveTypeLike | null | undefined): boolean {
  return !!type && statutoryLeaveKindOf(type) === null;
}

/** 額度設定（正規化後）；沒設或設得不完整（只有期間沒天數等）→ null＝不限額。 */
export function customLeaveQuota(
  type: CustomLeaveTypeLike | null | undefined,
): { period: CustomLeaveQuotaPeriod; days: number } | null {
  if (!type) return null;
  const period = type.quota_period ?? type.quotaPeriod ?? null;
  const days = Number(type.quota_days ?? type.quotaDays ?? NaN);
  if ((period !== "month" && period !== "year") || !Number.isFinite(days) || days <= 0) return null;
  return { period, days };
}

/** 適用對象設定（正規化後）；舊資料／欄位未套 → 全公司。 */
export function customLeaveAppliesTo(type: CustomLeaveTypeLike | null | undefined): {
  appliesTo: CustomLeaveAppliesTo;
  departmentIds: string[];
  employeeIds: string[];
} {
  const raw = type?.applies_to ?? type?.appliesTo ?? null;
  const appliesTo: CustomLeaveAppliesTo = raw === "departments" || raw === "employees" ? raw : "all";
  const ids = (v: readonly string[] | null | undefined) => (Array.isArray(v) ? v.filter((x) => typeof x === "string" && x) : []);
  return {
    appliesTo,
    departmentIds: ids(type?.department_ids ?? type?.departmentIds),
    employeeIds: ids(type?.employee_ids ?? type?.employeeIds),
  };
}

/**
 * 這位員工能不能請這個假別。法定假別一律 true（適用對象設定不套用，見檔頭）；
 * 自訂假別依 applies_to：全公司／員工在指定部門／員工在指定名單。
 * 指定部門但員工沒部門、或名單是空的 → false（設定不完整時寧可擋下並提示 HR，
 * 不要默默變成全公司都能請）。
 */
export function leaveTypeAppliesToEmployee(
  type: CustomLeaveTypeLike | null | undefined,
  employee: { id: string; deptId?: string | null },
): boolean {
  if (!type) return false;
  if (!isCustomLeaveType(type)) return true;
  const { appliesTo, departmentIds, employeeIds } = customLeaveAppliesTo(type);
  if (appliesTo === "all") return true;
  if (appliesTo === "departments") return !!employee.deptId && departmentIds.includes(employee.deptId);
  return employeeIds.includes(employee.id);
}

/** 額度期間的鍵：year → '2027'、month → '2027-03'（dateKey 是 'YYYY-MM-DD'）。 */
export function customLeaveQuotaPeriodKey(period: CustomLeaveQuotaPeriod, dateKey: string): string {
  return period === "year" ? dateKey.slice(0, 4) : dateKey.slice(0, 7);
}

const round2 = (n: number) => Math.round(n * 100) / 100;
const EPS = 0.001;

export interface CustomLeaveQuotaViolation {
  /** 超額的那個期間鍵（'2027' 或 '2027-03'）。 */
  periodKey: string;
  period: CustomLeaveQuotaPeriod;
  quotaDays: number;
  /** 該期間已用（含簽核中）小時。 */
  usedHours: number;
  /** 本單落在該期間的小時。 */
  requestedHours: number;
  /** 該期間額度小時（quotaDays × hoursPerDay）。 */
  quotaHours: number;
}

/**
 * 額度檢查（純函式）：把「已用（已核准＋簽核中）」與「本單」都依日期切進額度期間，
 * 任一期間合計超過額度 → 回第一個超額期間；沒超 → null。
 * 跨月／跨年的單逐日切（呼叫端給 dateKey → 小時），不會整張算在起日那期。
 */
export function customLeaveQuotaViolation(input: {
  quota: { period: CustomLeaveQuotaPeriod; days: number };
  hoursPerDay: number;
  usedByDate: ReadonlyMap<string, number>;
  requestedByDate: ReadonlyMap<string, number>;
}): CustomLeaveQuotaViolation | null {
  const { quota } = input;
  const hoursPerDay = input.hoursPerDay > 0 ? input.hoursPerDay : 8;
  const quotaHours = round2(quota.days * hoursPerDay);
  const sumByPeriod = (byDate: ReadonlyMap<string, number>) => {
    const out = new Map<string, number>();
    for (const [date, hours] of byDate) {
      if (!(hours > 0)) continue;
      const key = customLeaveQuotaPeriodKey(quota.period, date);
      out.set(key, round2((out.get(key) ?? 0) + hours));
    }
    return out;
  };
  const used = sumByPeriod(input.usedByDate);
  const requested = sumByPeriod(input.requestedByDate);
  for (const periodKey of [...requested.keys()].sort()) {
    const usedHours = used.get(periodKey) ?? 0;
    const requestedHours = requested.get(periodKey) ?? 0;
    if (usedHours + requestedHours > quotaHours + EPS) {
      return { periodKey, period: quota.period, quotaDays: quota.days, usedHours, requestedHours, quotaHours };
    }
  }
  return null;
}

/** 額度的人話說明（管理頁／ESS 共用）：「每年 3 天」／「每月 1 天」／「不限額」。 */
export function customLeaveQuotaLabel(type: CustomLeaveTypeLike | null | undefined): string {
  const quota = customLeaveQuota(type);
  if (!quota) return "不限額";
  const days = Number.isInteger(quota.days) ? String(quota.days) : String(round2(quota.days));
  return quota.period === "year" ? `每年 ${days} 天` : `每月 ${days} 天`;
}

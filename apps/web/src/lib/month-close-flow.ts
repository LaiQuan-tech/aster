/**
 * 月結一條龍（2026-12-27）：出勤確認 → 待確認處理 → 送出／核准 → 補薪資設定 →
 * 執行薪資 → 定案 → 寄送 → 鎖定。兩頁共用的步驟定義與純邏輯（不 import React）。
 * 所有類別都可勾選批次填說明；加班類預設全勾，其餘預設不勾、說明必填。
 */

export type MonthCloseStepKey = "sheets" | "anomalies" | "approve" | "salary" | "payroll" | "lock";

export interface MonthCloseStep {
  key: MonthCloseStepKey;
  label: string;
  href: (period: string) => string;
}

export const MONTH_CLOSE_STEPS: MonthCloseStep[] = [
  { key: "sheets", label: "產生月表", href: (p) => `/admin/attendance-statements?period=${p}` },
  { key: "anomalies", label: "待確認處理", href: (p) => `/admin/attendance-statements?period=${p}#batch-anomalies` },
  { key: "approve", label: "送出／核准", href: (p) => `/admin/attendance-statements?period=${p}` },
  { key: "salary", label: "補薪資設定", href: (p) => `/admin/payroll?period=${p}#salary-gap-batch` },
  { key: "payroll", label: "執行・定案・寄送", href: (p) => `/admin/payroll?period=${p}` },
  { key: "lock", label: "鎖定", href: (p) => `/admin/payroll?period=${p}#payroll-lock-card` },
];

/** 待確認代碼的白話名稱（分組標題用；沒列到的用後端訊息）。 */
export const ANOMALY_CODE_LABEL: Record<string, string> = {
  overtime_unapproved: "有加班但沒有已核准加班單",
  overtime_beyond_cap_unapproved: "加班超過月上限且沒有已核准加班單",
  monthly_ot_threshold: "本月加班累計已達警戒門檻",
  missing_in: "缺上班卡",
  missing_out: "缺下班卡",
  unpaired_punch: "打卡無法配對",
  absent_scheduled: "有排班但無打卡（疑似曠職）",
  leave_overlap_work: "請假與出勤重疊",
  seven_day_rule: "連續出勤超過 6 天",
  regular_leave_work: "例假出勤",
  daily_over_12h: "單日工時超過 12 小時",
  monthly_ot_over_46h: "月加班超過 46 小時",
};

/**
 * 批次填說明的預設句（管理員可改；確認視窗會再唸一次範圍）。
 * 2026-12-28：所有類別都預填常用理由，勾選後按鈕直接可用，
 * 不再因說明空白被鎖住（使用者回報「勾起來但不能處理」）。
 */
export const DEFAULT_BATCH_ACK: Record<string, string> = {
  overtime_unapproved: "加班屬實，批次確認（未事先送加班單）",
  overtime_beyond_cap_unapproved: "超上限加班屬實，批次確認，超額另行給付",
  monthly_ot_threshold: "已知悉本月加班累計，批次確認",
  missing_in: "已核對，忘打上班卡，批次確認",
  missing_out: "已核對，忘打下班卡，批次確認",
  unpaired_punch: "已核對打卡紀錄，批次確認",
  absent_scheduled: "已核對當日狀況，批次確認",
  leave_overlap_work: "已核對請假與出勤，批次確認",
  seven_day_rule: "已知悉連續出勤，批次確認，安排補休",
  regular_leave_work: "例假出勤屬實，批次確認，另給補休",
  daily_over_12h: "已知悉單日工時超過 12 小時，批次確認",
  monthly_ot_over_46h: "已知悉月加班超過 46 小時，批次確認",
};

/** 沒列到的代碼用的通用預填句。 */
export const FALLBACK_BATCH_ACK = "已核對，批次確認";

/** 預設全勾的代碼（加班類）；其餘類別預設不勾，管理員勾了才處理。 */
export const DEFAULT_CHECKED_CODES = new Set([
  "overtime_unapproved",
  "overtime_beyond_cap_unapproved",
  "monthly_ot_threshold",
]);

/* ------------------------------------------------- 薪資設定批次補齊：貼上匯入 --- */

export interface SalaryPasteRow {
  /** 工號或姓名（與清單比對）。 */
  key: string;
  amount: number;
}

/**
 * 貼上匯入解析：一行一人，「工號或姓名, 金額」（逗號／Tab／空白分隔皆可，
 * 金額可帶千分位與 $／元）。看不懂的行回傳在 bad，不猜。
 */
export function parseSalaryPaste(text: string): { rows: SalaryPasteRow[]; bad: string[] } {
  const rows: SalaryPasteRow[] = [];
  const bad: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    // 金額在行尾（可帶千分位逗號），前面的都是工號／姓名——逗號不能先切，否則 30,000 會被切碎。
    const m = /^(.*?)[\s\t,，;；]+(\$?[\d,]+元?)$/.exec(line);
    if (!m) {
      bad.push(line);
      continue;
    }
    const amount = Number(m[2].replace(/[$,，元]/g, ""));
    const key = m[1].trim();
    if (!key || !Number.isFinite(amount) || amount <= 0) {
      bad.push(line);
      continue;
    }
    rows.push({ key, amount });
  }
  return { rows, bad };
}

/** 貼上列 → 清單員工（工號優先，其次姓名；同名多人不猜，回 ambiguous）。 */
export function matchSalaryPaste<T extends { employeeId: string; employeeName: string; empNo: string | null }>(
  people: readonly T[],
  rows: readonly SalaryPasteRow[],
): { matched: Map<string, number>; unmatched: string[] } {
  const matched = new Map<string, number>();
  const unmatched: string[] = [];
  for (const r of rows) {
    const byNo = people.filter((p) => p.empNo && p.empNo.toLowerCase() === r.key.toLowerCase());
    const found = byNo.length === 1 ? byNo : people.filter((p) => p.employeeName === r.key);
    if (found.length === 1) matched.set(found[0].employeeId, r.amount);
    else unmatched.push(r.key);
  }
  return { matched, unmatched };
}

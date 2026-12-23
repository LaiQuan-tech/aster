/**
 * 薪資作業的勞健保顯示文字與定案確認（2026-12-24）。純函式，不 import React。
 * 後端：apps/api/src/routes/payroll.ts、services/payslip-finalize-checks.ts、lib/insurance-days.ts。
 */
const yuan = (n: number) => n.toLocaleString("zh-TW");

/** 月中到職／離職的說明：接在「勞保自付」「健保自付」後面；整月在保或舊薪資單＝空字串。 */
export function insuranceDaysNote(p: { laborInsuranceDays?: number; healthInsuranceExempt?: boolean }): { labor: string; health: string } {
  return {
    labor: p.laborInsuranceDays !== undefined ? `（計費 ${p.laborInsuranceDays} 日）` : "",
    health: p.healthInsuranceExempt ? "（本月免繳）" : "",
  };
}

/** 薪資單 breakdown.insuredSalary → 同上。 */
export function payslipInsuranceNote(insured: { laborDays?: number; healthCharged?: boolean } | undefined): { labor: string; health: string } {
  return insuranceDaysNote({
    ...(insured?.laborDays !== undefined && insured.laborDays < 30 ? { laborInsuranceDays: insured.laborDays } : {}),
    healthInsuranceExempt: insured?.healthCharged === false,
  });
}

/** 接在「月提繳工資 × 提撥率」後面：月中到職／離職「 × 15/30 日」；整月＝空字串。 */
export function pensionDaysNote(days: number | undefined): string {
  return days === undefined ? "" : ` × ${days}/30 日`;
}

export interface AutoInsuredSalary {
  employeeId: string;
  laborInsuredSalary: number | null;
  healthInsuredSalary: number | null;
  laborInsurance: number;
  healthInsurance: number;
}

/** 薪資執行結果：投保薪資由系統自動對級距的人與扣款；沒有＝空字串。 */
export function autoInsuredText(list: readonly AutoInsuredSalary[] | undefined, nameOf: (employeeId: string) => string): string {
  if (!list || list.length === 0) return "";
  const items = list.map((r) => {
    const parts = [
      r.laborInsuredSalary !== null ? `勞保級距 ${yuan(r.laborInsuredSalary)} 扣 ${yuan(r.laborInsurance)}` : null,
      r.healthInsuredSalary !== null ? `健保級距 ${yuan(r.healthInsuredSalary)} 扣 ${yuan(r.healthInsurance)}` : null,
    ].filter(Boolean);
    return `${nameOf(r.employeeId)} ${parts.join("、")}`;
  });
  return `；投保薪資由系統自動對級距 ${list.length} 人（要改用申報值請到員工內頁的「薪資」分頁填）：${items.join("；")}`;
}

/** 薪資單和月表核准時金額不同（POST /payslips/:id/finalize 的 409 approved_amount_changed）。 */
export interface ApprovedAmountDiff {
  employeeId: string;
  approvedNet: number;
  currentNet: number;
  items: Array<{ label: string; approved: number; current: number }>;
}

/** 日薪制請假重複扣（409 daily_wage_leave_unconfirmed 的 dailyWageLeave）：多扣的金額、本期已補發合計。 */
export interface DailyWageLeave {
  employeeId: string;
  doubleDeducted: number;
  added: number;
}

/** 定案時帶回的確認：HR 看過的內容原樣送出。 */
export interface FinalizeConfirm {
  confirmApprovedDiff?: ApprovedAmountDiff;
  confirmDailyWageLeave?: DailyWageLeave;
}

/** 定案失敗是不是需要 HR 確認（金額和核准時不同、日薪制請假重複扣）；是 → 看過後要帶回的內容，不是 → null。 */
export function finalizeConfirmOf(err: unknown): FinalizeConfirm | null {
  const diff = approvedDiffsOf(err)?.[0];
  if (diff) return { confirmApprovedDiff: diff };
  const e = err as { code?: string; body?: unknown } | null;
  const leave = e?.code === "daily_wage_leave_unconfirmed" ? (e.body as { dailyWageLeave?: DailyWageLeave } | undefined)?.dailyWageLeave : undefined;
  return leave ? { confirmDailyWageLeave: leave } : null;
}

/** 定案失敗是不是「金額和核准時不同、需要確認」；是 → 差異清單，不是 → null。 */
export function approvedDiffsOf(err: unknown): ApprovedAmountDiff[] | null {
  const e = err as { code?: string; body?: unknown } | null;
  if (e?.code !== "approved_amount_changed") return null;
  const list = (e.body as { differences?: unknown } | undefined)?.differences;
  return Array.isArray(list) ? (list as ApprovedAmountDiff[]) : [];
}

/** 定案前的確認文字：誰、核准時金額、現在金額。 */
export function approvedDiffConfirmText(diffs: readonly ApprovedAmountDiff[], nameOf: (employeeId: string) => string): string {
  const lines = diffs.map((d) => {
    const items = d.items.filter((i) => i.label !== "實發").map((i) => `${i.label} ${yuan(i.approved)}→${yuan(i.current)}`);
    return `${nameOf(d.employeeId)}：實發 核准時 ${yuan(d.approvedNet)}、現在 ${yuan(d.currentNet)}${items.length > 0 ? `（${items.join("、")}）` : ""}`;
  });
  return `以下薪資單和出勤月表核准時的金額不同：\n${lines.join("\n")}\n\n確定照現在的金額定案？定案後不可再重算。`;
}

/** 日薪制請假重複扣的定案確認文字。 */
export function dailyWageLeaveConfirmText(list: readonly DailyWageLeave[], nameOf: (employeeId: string) => string): string {
  const lines = list.map((leave) => `${nameOf(leave.employeeId)}：多扣 ${yuan(leave.doubleDeducted)} 元，本期加減項已補發 ${yuan(leave.added)} 元`);
  return `以下日薪制員工的請假已從本俸少算、系統又扣了一次：\n${lines.join("\n")}\n\n還沒補回的請按「取消」，用加減項（前期更正）補回並重新執行薪資。確定照現在的金額定案？定案後不可再重算。`;
}

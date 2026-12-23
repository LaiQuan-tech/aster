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

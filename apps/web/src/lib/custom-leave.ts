/**
 * 公司自訂假別的顯示文字（2026-12-27）：管理頁、行事曆標記、ESS 請假共用。
 * 判斷與額度文字以 @hr/rules 為準，這裡只組畫面要的字串。
 */
import { customLeaveQuotaLabel } from "@hr/rules";

export interface CustomLeaveLike {
  isCustom?: boolean;
  quotaPeriod?: "month" | "year" | null;
  quotaDays?: number | null;
  appliesTo?: "all" | "departments" | "employees";
  departmentIds?: string[];
  employeeIds?: string[];
  color?: string | null;
  note?: string | null;
}

/** 行事曆標記的預設色（公司假別沒設顏色時）；與品牌橘一致，和法定假別的紫色區分。 */
export const CUSTOM_LEAVE_DEFAULT_COLOR = "#ef7d22";
/** 法定假別標記色（管理頁徽章同色系）。 */
export const STATUTORY_LEAVE_COLOR = "#7c3aed";

export function leaveTypeColor(t: CustomLeaveLike): string {
  if (t.color && /^#[0-9a-fA-F]{6}$/.test(t.color)) return t.color;
  return t.isCustom ? CUSTOM_LEAVE_DEFAULT_COLOR : STATUTORY_LEAVE_COLOR;
}

/** 「公司假別」／「法定假別」標籤。 */
export function leaveOriginLabel(t: CustomLeaveLike): string {
  return t.isCustom ? "公司假別" : "法定假別";
}

/** 額度文字：「每年 3 天」／「每月 1 天」／「不限額」。 */
export function quotaLabel(t: CustomLeaveLike): string {
  return customLeaveQuotaLabel({ quotaPeriod: t.quotaPeriod ?? null, quotaDays: t.quotaDays ?? null });
}

/** 適用對象文字（名單人數版；管理頁要名字時自己對照）。 */
export function appliesToLabel(t: CustomLeaveLike): string {
  if (t.appliesTo === "departments") return `指定部門（${t.departmentIds?.length ?? 0} 個）`;
  if (t.appliesTo === "employees") return `指定員工（${t.employeeIds?.length ?? 0} 人）`;
  return "全公司";
}

/** ESS 選項後綴：公司假別標出來，法定假別不加（避免選項太長）。 */
export function essLeaveOptionSuffix(t: CustomLeaveLike & { requiresAttachment?: boolean }): string {
  const parts: string[] = [];
  if (t.isCustom) parts.push("公司假別");
  if (t.requiresAttachment) parts.push("需憑證");
  return parts.length > 0 ? `（${parts.join("・")}）` : "";
}

/** 管理頁表單草稿（字串欄位方便輸入中狀態）。 */
export interface CustomLeaveDraft {
  quotaPeriod: "" | "month" | "year";
  quotaDays: string;
  appliesTo: "all" | "departments" | "employees";
  departmentIds: string[];
  employeeIds: string[];
  color: string;
  note: string;
}

export const EMPTY_CUSTOM_LEAVE_DRAFT: CustomLeaveDraft = {
  quotaPeriod: "",
  quotaDays: "",
  appliesTo: "all",
  departmentIds: [],
  employeeIds: [],
  color: CUSTOM_LEAVE_DEFAULT_COLOR,
  note: "",
};

export function customLeaveDraftOf(t: CustomLeaveLike): CustomLeaveDraft {
  return {
    quotaPeriod: t.quotaPeriod ?? "",
    quotaDays: t.quotaDays != null ? String(t.quotaDays) : "",
    appliesTo: t.appliesTo ?? "all",
    departmentIds: t.departmentIds ?? [],
    employeeIds: t.employeeIds ?? [],
    color: t.color && /^#[0-9a-fA-F]{6}$/.test(t.color) ? t.color : CUSTOM_LEAVE_DEFAULT_COLOR,
    note: t.note ?? "",
  };
}

/** 草稿驗證（與 API 同規則，先在前端講清楚）；沒問題回 null。法定假別不驗額度／適用。 */
export function customLeaveDraftProblem(draft: CustomLeaveDraft, statutory: boolean): string | null {
  if (statutory) return null;
  const hasPeriod = draft.quotaPeriod !== "";
  const hasDays = draft.quotaDays.trim() !== "";
  if (hasPeriod !== hasDays) return "額度要同時選期間（每月／每年）並填天數；不限額請兩邊都留空";
  if (hasDays && !(Number(draft.quotaDays) > 0)) return "額度天數要大於 0（可填 0.5）";
  if (draft.appliesTo === "departments" && draft.departmentIds.length === 0) return "適用對象選「指定部門」時，至少勾一個部門";
  if (draft.appliesTo === "employees" && draft.employeeIds.length === 0) return "適用對象選「指定員工」時，至少勾一位員工";
  return null;
}

/** 草稿 → API body。法定假別：額度與適用對象清空（照法規），只送顏色與說明。 */
export function customLeaveBodyOf(draft: CustomLeaveDraft, statutory: boolean) {
  if (statutory) {
    return {
      quotaPeriod: null,
      quotaDays: null,
      appliesTo: "all" as const,
      departmentIds: [] as string[],
      employeeIds: [] as string[],
      color: draft.color || null,
      note: draft.note.trim() || null,
    };
  }
  return {
    quotaPeriod: draft.quotaPeriod === "" ? null : draft.quotaPeriod,
    quotaDays: draft.quotaDays.trim() === "" ? null : Number(draft.quotaDays),
    appliesTo: draft.appliesTo,
    departmentIds: draft.appliesTo === "departments" ? draft.departmentIds : [],
    employeeIds: draft.appliesTo === "employees" ? draft.employeeIds : [],
    color: draft.color || null,
    note: draft.note.trim() || null,
  };
}

/**
 * 員工自助健保眷屬（ESS「我的資料」；API /my/nhi-dependents，2026-12-27）。
 *
 * 員工新增眷屬（關係／加保日／退保日）後，薪資結算依薪資月份逐月計費：
 * 加保當月起計入健保自付額、退保當月免計（月底最後一日退保照計），
 * 眷口計費上限 3 口（第 4 口起免繳）、費率 5.17% 自付 30%（2027 年費率待公告，
 * 系統沿用現行值並在薪資執行時提醒）。已定案薪資單不追溯、草稿需重跑，
 * 回應的 impacts 給畫面提示。
 * 若 HR 有填「直接輸入人數」，明細不會影響結算（overrideActive），要提醒洽 HR。
 */
import { apiFetch } from "./api-client";
import { nhiSaveNotices, type NhiPeriodImpact } from "./nhi-dependents-count";

export interface MyNhiDependent {
  id: string;
  employee_id: string;
  name: string;
  relationship: string | null;
  id_number: string | null;
  insured: boolean;
  enrolled_from: string | null;
  enrolled_to: string | null;
  /** 備註（migration 0221；未套用＝缺席）。 */
  note?: string | null;
  created_at: string;
}

export interface MyNhiDependentsView {
  dependents: MyNhiDependent[];
  currentPeriod: string;
  /** 本月明細計費口數。 */
  detailCount: number;
  /** HR 直接輸入人數；null＝沒填，依明細。 */
  override: number | null;
  overrideActive: boolean;
  /** 本月計算採用口數。 */
  effective: number;
  /** 實際計費口數（上限 3）。 */
  billable: number;
  enrollmentDatesAvailable: boolean;
  /** 備註欄可不可以存；舊版 API 沒回＝不顯示。 */
  noteAvailable?: boolean;
  impacts: NhiPeriodImpact[];
}

export interface MyNhiDependentDraft {
  name: string;
  relationship: string;
  idNumber: string;
  enrolledFrom: string;
  enrolledTo: string;
  note?: string;
}

/** 表單 → API body；姓名必填、退保日不可早於加保日。 */
export function buildMyNhiDependentBody(
  draft: MyNhiDependentDraft,
): { ok: true; body: Record<string, unknown> } | { ok: false; error: string } {
  const name = draft.name.trim();
  if (!name) return { ok: false, error: "請輸入眷屬姓名" };
  if (draft.enrolledFrom && draft.enrolledTo && draft.enrolledTo < draft.enrolledFrom) {
    return { ok: false, error: "退保日不可早於加保日" };
  }
  return {
    ok: true,
    body: {
      name,
      relationship: draft.relationship.trim() || undefined,
      idNumber: draft.idNumber.trim() || undefined,
      insured: true,
      enrolledFrom: draft.enrolledFrom || undefined,
      enrolledTo: draft.enrolledTo || undefined,
      ...(draft.note?.trim() ? { note: draft.note.trim() } : {}),
    },
  };
}

/** 一行狀態說明：本月幾口計費、是否被直接輸入人數蓋掉。 */
export function myNhiSummary(v: Pick<MyNhiDependentsView, "detailCount" | "effective" | "billable" | "override" | "overrideActive">): string {
  if (v.overrideActive) {
    return `公司目前以人數 ${v.override} 口計算健保費，下方明細暫時不會影響薪資；要改依明細計算，請洽人資清除直接輸入人數。`;
  }
  const cap = v.effective > v.billable ? `（計費上限 3 口，第 4 口起免繳）` : "";
  return `本月依明細計 ${v.detailCount} 口眷屬，健保費計費 ${v.billable} 口${cap}；新增或退保後，下一次薪資結算會自動套用。`;
}

/** 存檔後提示（沿用 HR 端同一份文案規則）。 */
export function myNhiSaveNotices(v: Pick<MyNhiDependentsView, "impacts">): string[] {
  return nhiSaveNotices(v.impacts);
}

/** 眷屬列的日期說明。 */
export function myNhiEnrollmentLabel(d: Pick<MyNhiDependent, "insured" | "enrolled_from" | "enrolled_to">): string {
  if (!d.insured) return "未投保（不計費）";
  const from = d.enrolled_from ? `${d.enrolled_from} 加保` : "加保中";
  const to = d.enrolled_to ? `，${d.enrolled_to} 退保` : "";
  return `${from}${to}`;
}

export function getMyNhiDependents() {
  return apiFetch<MyNhiDependentsView>("/my/nhi-dependents");
}

export function addMyNhiDependent(body: Record<string, unknown>) {
  return apiFetch<MyNhiDependentsView & { id: string }>("/my/nhi-dependents", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export function patchMyNhiDependent(id: string, body: Record<string, unknown>) {
  return apiFetch<MyNhiDependentsView & { id: string }>(`/my/nhi-dependents/${encodeURIComponent(id)}`, {
    method: "PATCH",
    body: JSON.stringify(body),
  });
}

export function deleteMyNhiDependent(id: string) {
  return apiFetch<MyNhiDependentsView & { id: string }>(`/my/nhi-dependents/${encodeURIComponent(id)}`, {
    method: "DELETE",
  });
}

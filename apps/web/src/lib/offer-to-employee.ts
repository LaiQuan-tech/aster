/**
 * 招募「已接受」的錄用單 → 新增員工表單（2026-12-27）。純函式，不碰 API。
 *   • 網址只帶錄用單 id（?fromOffer=），姓名、Email 不放網址；員工頁自己用 id 去讀。
 *   • 只是預填，人資按下建立才會產生員工；核薪不寫進薪資。
 *   • 資料庫沒有「錄用單 ↔ 員工」的欄位，是否轉過用 Email、或姓名＋到職日判斷。
 */
import type { Candidate, Employee, JobRequisition, Offer } from "./admin-api";
import { EMPLOYMENT_TYPES } from "./ess-tabs";

export function offerToEmployeeHref(offerId: string): string {
  return `/admin/employees?fromOffer=${encodeURIComponent(offerId)}`;
}

export interface EmployeeDraft {
  name: string;
  email: string;
  hireDate: string;
  deptId: string;
  employmentType: string;
}

/** 招募的「兼職」代碼是 part_time，員工資料是 parttime。不認得的＝正職。 */
export function employmentTypeFromRequisition(value: string | null | undefined): string {
  const v = value === "part_time" ? "parttime" : (value ?? "");
  return (EMPLOYMENT_TYPES as readonly string[]).includes(v) ? v : "regular";
}

export function draftFromOffer(offer: Offer, candidate: Candidate, requisition: JobRequisition | null | undefined): EmployeeDraft {
  return {
    name: candidate.name.trim(),
    email: candidate.email?.trim() ?? "",
    hireDate: offer.start_date?.slice(0, 10) ?? "",
    deptId: requisition?.dept_id ?? "",
    employmentType: employmentTypeFromRequisition(requisition?.employment_type),
  };
}

type EmployeeKey = Pick<Employee, "id" | "name" | "email" | "hire_date">;
const squash = (v: string | null | undefined) => (v ?? "").replace(/\s+/g, "").toLowerCase();

/** 已經轉過的那位員工：Email 相同，或姓名與到職日都相同；沒有＝null。 */
export function convertedEmployee<T extends EmployeeKey>(
  draft: Pick<EmployeeDraft, "name" | "email" | "hireDate">,
  employees: readonly T[],
): T | null {
  const email = squash(draft.email);
  const name = squash(draft.name);
  return (
    employees.find((e) => email !== "" && squash(e.email) === email) ??
    employees.find((e) => name !== "" && draft.hireDate !== "" && squash(e.name) === name && e.hire_date?.slice(0, 10) === draft.hireDate) ??
    null
  );
}

/** 只有姓名相同（可能是同一人換了 Email，也可能只是同名）→ 提醒人資自己確認。 */
export function sameNameEmployees<T extends EmployeeKey>(name: string, employees: readonly T[]): T[] {
  const key = squash(name);
  return key === "" ? [] : employees.filter((e) => squash(e.name) === key);
}

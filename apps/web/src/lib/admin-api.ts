/**
 * Typed HR-admin (back-office) API calls. Shapes mirror the @hr/api responses
 * exactly (see apps/api/src/routes/{me,departments,employees,shifts,
 * requests,announcements,leave-types,approval-flows}.ts).
 *
 * All calls go through apiFetch, which attaches the current Supabase access
 * token as a Bearer header. Every endpoint here is HR-admin-only on the API
 * (except GET /me, GET /announcements and GET /leave-types, which any tenant
 * member may read) and is tenant-scoped server-side.
 */
import type { StatutoryLeaveKind } from "@hr/rules";
import { apiFetch } from "./api-client";
import { fileToBase64 } from "./files";
import type { AdminModulesConfig } from "./admin-nav";
import type { FinalizeConfirm, AutoInsuredSalary } from "./payroll-insurance";
import { getDepartmentsCached, getDirectoryCached, getEmployeesCached } from "./directory-cache";

/* ------------------------------------------------------------------ me ----- */

/** 會計（accountant，2026-09-23 W4）：可進後台，範圍見 lib/admin-nav.ts roleNavOf。 */
export type Role = "platform_admin" | "hr_admin" | "accountant" | "employee" | string;

export interface Me {
  id: string;
  name: string;
  role: Role;
  deptId: string | null;
  empNo: string | null;
  status: string;
  email: string | null;
  /**
   * 看得到集團財務（專案毛利、獎金批次毛利、獎金分潤；2026-10-26）：老闆／platform_admin／被授權的 HR。
   * 集團總覽與首頁本年收入／毛利率不看這個，看 canSeeGroupOverview。
   * 舊版 API 沒有這個欄位——讀取請走 lib/admin-nav.ts 的 canSeeGroupFinancialsOf（缺席時退回「HR 角色」）。
   */
  canSeeGroupFinancials?: boolean;
  /** 能授權別人「可看集團財務」（老闆／platform_admin）。 */
  canGrantGroupFinancials?: boolean;
  /** 看得到首頁集團總覽與本年收入／毛利率（2026-10-27；只有在職 platform_admin）。舊 API 沒有。 */
  canSeeGroupOverview?: boolean;
  /** 能覆核廠商收款帳戶變更（在職的設定老闆或 platform_admin；2026-11-17）。舊 API 沒有。 */
  canReviewVendorBankChanges?: boolean;
}

export function getMe() {
  return apiFetch<Me>("/me");
}

/* --------------------------------------------------------- departments ----- */

/** 部門的一位主管（`departments.manager_emp_ids` 展開後的員工摘要；label＝「工號 · 姓名」）。 */
export interface DepartmentManager {
  id: string;
  name: string;
  emp_no: string | null;
  label: string;
}

/**
 * 部門列。2026-09-22 多級簽核起主管改成**有序多位**：`manager_emp_ids[0]`＝小主管（第一關），
 * 之後依序往上；`manager_emp_id`／`manager_name`／`manager_emp_no` 保留＝第 1 位（相容舊讀點），
 * `manager_label` 多人時後端用「 → 」串。畫面顯示請走 `lib/manager-order.ts` 的 `managerLabelOf`
 * （舊 API 沒回 `managers` 時會退回 `manager_label`）。
 */
export interface Department {
  id: string;
  tenant_id: string;
  parent_id: string | null;
  code: string;
  name: string;
  manager_emp_id: string | null;
  manager_name: string | null;
  manager_emp_no: string | null;
  manager_label: string | null;
  /** 有序：index 0＝小主管。 */
  manager_emp_ids: string[];
  /** 與 `manager_emp_ids` 同序的員工摘要。 */
  managers: DepartmentManager[];
  created_at: string;
}

/** 走跨頁快取（lib/directory-cache.ts：TTL 60 秒、本分頁任何寫入即失效、登出清空）。 */
export function getDepartments() {
  return getDepartmentsCached();
}

/**
 * 主管欄位：新碼一律送 `managerEmpIds`（有序、去重、皆須為本租戶員工）；
 * `managerEmpId` 只為相容舊呼叫端保留（＝`[id]`，null＝`[]`），兩者都給時後端以 `managerEmpIds` 為準。
 */
export interface DepartmentWriteBody {
  name?: string;
  parentId?: string | null;
  managerEmpIds?: string[];
  /** @deprecated 改用 managerEmpIds。 */
  managerEmpId?: string | null;
}

export function createDepartment(body: DepartmentWriteBody & { name: string }) {
  return apiFetch<{ id: string }>("/departments", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export function updateDepartment(id: string, body: DepartmentWriteBody) {
  return apiFetch<{ id: string }>(`/departments/${id}`, {
    method: "PATCH",
    body: JSON.stringify(body),
  });
}

export function deleteDepartment(id: string) {
  return apiFetch<{ id: string }>(`/departments/${id}`, { method: "DELETE" });
}

/* ----------------------------------------------------------- employees ----- */

export interface Employee {
  id: string;
  tenant_id: string;
  user_id: string;
  name: string;
  role: string;
  dept_id: string | null;
  emp_no: string | null;
  employment_type: string | null;
  hire_date: string | null;
  terminated_at: string | null;
  status: string;
  created_at: string;
  /** 綁定的登入帳號 email（來自 auth.users）；未開通帳號或帳號已刪 → null。 */
  email: string | null;
  /** 個人預設班別（2026-10-13，migration 0068；null＝依公司規則／彈性上班；舊 API 沒有這欄）。 */
  default_shift_id?: string | null;
  /** 個人功能開關（wfhPunch＝允許在家上班打卡、noNightPremium＝不計夜間加給）；舊 API 沒有這欄。 */
  features?: { wfhPunch?: boolean; noNightPremium?: boolean; skipLateReason?: boolean; employerPaysInsurance?: boolean; employmentInsuranceExempt?: boolean } | null;
  /** 所屬公司（2026-10-25，migration 0072；null＝未指派；舊 API／DB 未套時沒有或是 null）。 */
  company_id?: string | null;
  /** 所屬公司名稱（後端依名冊帶出；未指派 null）。 */
  company_name?: string | null;
}

/** 走跨頁快取（lib/directory-cache.ts：TTL 60 秒、本分頁任何寫入即失效、登出清空）。 */
export function getEmployees() {
  return getEmployeesCached();
}

/**
 * 員工列表多帶的個資欄位（來自 employee_profiles）。只有 HR／平台管理員／會計、且請求帶
 * `?include=profile` 時 API 才會回（每位員工的鍵齊全——會計七個、HR／平台管理員多第二、三證號共九個，
 * 沒資料＝null）；其餘情況整組不存在，所以這裡全部是可選。
 */
export interface EmployeePersonalFields {
  /** 身分證／居留證字號（原樣，不驗格式）。 */
  idNumber?: string | null;
  /** 第二、三證號，只有 HR／平台管理員拿得到，會計整組不存在（比照單人 profile 只給本人或 HR）。 */
  idNumber2?: string | null;
  idNumber3?: string | null;
  /** 戶籍地址。 */
  registeredAddress?: string | null;
  /** 生日 YYYY-MM-DD。 */
  birthday?: string | null;
  /** 匯款（薪轉）帳號四欄，欄位比照 vendors。 */
  bankCode?: string | null;
  bankName?: string | null;
  bankAccount?: string | null;
  accountHolder?: string | null;
}

export type EmployeeWithProfile = Employee & EmployeePersonalFields;

/**
 * 員工管理頁（列表與詳情）專用：同 `getEmployees()`，另外帶出每位員工的個資欄位（`?include=profile`）。
 * 其他頁面只是拿清單對照姓名，一律用 `getEmployees()`——不要為了方便改成這支，
 * 全員身分證／匯款帳號不該跟著每個頁面的請求流到瀏覽器。
 */
export function getEmployeesWithProfile() {
  return apiFetch<{ employees: EmployeeWithProfile[] }>("/employees?include=profile");
}

/** 單一員工（員工內頁）：權限與欄位規則同上；查無或別的租戶 → 404。 */
export function getEmployeeWithProfile(id: string) {
  return apiFetch<{ employee: EmployeeWithProfile }>(`/employees/${encodeURIComponent(id)}?include=profile`);
}

/** Invite an employee: creates their Supabase Auth user + employees row. */
/** 自動寫職務經歷的結果；failed＝員工資料已存好，但經歷沒記到、要手動補。 */
export type JobHistoryOutcome = "recorded" | "exists" | "skipped" | "failed";

export function inviteEmployee(body: {
  email: string;
  name: string;
  password: string;
  role?: string;
  deptId?: string | null;
  empNo?: string;
  employmentType?: string;
  hireDate?: string;
  /** 所屬公司；null＝未指派，省略＝後端預設規則。 */
  companyId?: string | null;
}) {
  return apiFetch<{ employeeId: string; userId: string; jobHistory?: JobHistoryOutcome }>("/employees", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export function updateEmployee(
  id: string,
  body: {
    name?: string;
    role?: string;
    status?: string;
    deptId?: string | null;
    /** 單位有變時自動記的「調部門」經歷生效日；省略＝今天。 */
    deptEffectiveDate?: string;
    empNo?: string | null;
    employmentType?: string;
    hireDate?: string | null;
    terminatedAt?: string | null;
    /** 個人預設班別（null＝依公司規則）；DB 未套 0068 → 409 schema_not_ready。 */
    defaultShiftId?: string | null;
    /** 個人功能開關（合併寫入，只改帶來的鍵）。 */
    features?: { wfhPunch?: boolean; noNightPremium?: boolean; skipLateReason?: boolean; employerPaysInsurance?: boolean; employmentInsuranceExempt?: boolean };
    /** 所屬公司（null＝未指派）；DB 未套 0072 → 409 schema_not_ready；別租戶 400 invalid_company；新選停用公司 400 company_inactive。 */
    companyId?: string | null;
  },
) {
  return apiFetch<{ id: string; jobHistory?: JobHistoryOutcome }>(`/employees/${id}`, {
    method: "PATCH",
    body: JSON.stringify(body),
  });
}

/**
 * POST /employees/assign-company — 批次指派所屬公司（HR；companyId null＝改回未指派）。
 * 錯誤：409 schema_not_ready（DB 未套 0072）、400 invalid_company／company_inactive／employee_not_found。
 */
export function assignEmployeesCompany(employeeIds: string[], companyId: string | null) {
  return apiFetch<{ companyId: string | null; updated: number }>("/employees/assign-company", {
    method: "POST",
    body: JSON.stringify({ employeeIds, companyId }),
  });
}

export function deactivateEmployee(id: string, terminatedAt: string) {
  return apiFetch<{ id: string; status: string; terminatedAt: string }>(`/employees/${id}/deactivate`, {
    method: "POST",
    body: JSON.stringify({ terminatedAt }),
  });
}

/**
 * 配發/重設員工登入密碼。不帶 password → 後端產生隨機密碼並在回應回傳一次
 * （供 HR 轉交）；自填 password → 回應不含密碼。尚未綁定帳號的員工回 409。
 */
export function resetEmployeePassword(id: string, password?: string) {
  return apiFetch<{ id: string; password?: string }>(`/employees/${id}/reset-password`, {
    method: "POST",
    body: JSON.stringify(password ? { password } : {}),
  });
}

/* ---------------------------------------------------- employee profile ----- */

export interface EmployeeProfile {
  first_name: string | null;
  last_name: string | null;
  english_name: string | null;
  nationality: string | null;
  id_type: string | null;
  id_number: string | null;
  id_expiry: string | null;
  id_type2: string | null;
  id_number2: string | null;
  id_expiry2: string | null;
  id_type3: string | null;
  id_number3: string | null;
  id_expiry3: string | null;
  entry_date: string | null;
  birthday: string | null;
  gender: string | null;
  marital_status: string | null;
  photo_file_name: string | null;
  photo_storage_path: string | null;
  photo_size_bytes: number | null;
  photo_content_type: string | null;
  photo_url: string | null;
  phone: string | null;
  phone_mobile2: string | null;
  phone_landline: string | null;
  registered_address: string | null;
  address: string | null;
  company_email: string | null;
  personal_email: string | null;
  line_user_id: string | null;
  emergency_contact: string | null;
  emergency_relationship: string | null;
  emergency_phone: string | null;
  note: string | null;
  bank_code: string | null;
  bank_name: string | null;
  bank_account: string | null;
  account_holder: string | null;
}

export interface SaveProfileBody {
  firstName?: string | null;
  lastName?: string | null;
  englishName?: string | null;
  nationality?: string | null;
  idType?: string | null;
  idNumber?: string | null;
  idExpiry?: string | null;
  idType2?: string | null;
  idNumber2?: string | null;
  idExpiry2?: string | null;
  idType3?: string | null;
  idNumber3?: string | null;
  idExpiry3?: string | null;
  entryDate?: string | null;
  birthday?: string | null;
  gender?: string | null;
  maritalStatus?: string | null;
  phone?: string | null;
  phoneMobile2?: string | null;
  phoneLandline?: string | null;
  registeredAddress?: string | null;
  address?: string | null;
  companyEmail?: string | null;
  personalEmail?: string | null;
  lineUserId?: string | null;
  emergencyContact?: string | null;
  emergencyRelationship?: string | null;
  emergencyPhone?: string | null;
  note?: string | null;
  bankCode?: string | null;
  bankName?: string | null;
  bankAccount?: string | null;
  accountHolder?: string | null;
}

export interface Education {
  id: string;
  school: string;
  is_highest: boolean;
  major_category: string | null;
  major: string | null;
  degree: string | null;
  study_type: string | null;
  study_status: string | null;
  region: string | null;
  start_date: string | null;
  end_date: string | null;
  proof_file_name: string | null;
  proof_storage_path: string | null;
  proof_size_bytes: number | null;
  proof_content_type: string | null;
  proof_url: string | null;
}

export interface Certification {
  id: string;
  name: string;
  issuer: string | null;
  issued_date: string | null;
  expiry_date: string | null;
  attachment_file_name: string | null;
  attachment_storage_path: string | null;
  attachment_size_bytes: number | null;
  attachment_content_type: string | null;
  attachment_url: string | null;
}

export interface WorkHistory {
  id: string;
  company: string;
  title: string | null;
  start_date: string | null;
  end_date: string | null;
  description: string | null;
}

export interface JobHistoryEntry {
  id: string;
  effective_date: string;
  action: string;
  dept_id: string | null;
  dept_name: string | null;
  grade: string | null;
  title: string | null;
}

export interface ProfileAggregate {
  basic: {
    id: string;
    name: string;
    emp_no: string | null;
    dept_id: string | null;
    employment_type: string;
    hire_date: string | null;
    role: string;
    status: string;
  };
  profile: EmployeeProfile | null;
  educations: Education[];
  certifications: Certification[];
  workHistory: WorkHistory[];
  jobHistory: JobHistoryEntry[];
  seniorityDays: number | null;
  seniority: {
    internalYears: number | null;
    gradeYears: number | null;
    unitYears: number | null;
  };
}

export function getEmployeeProfile(employeeId: string) {
  return apiFetch<ProfileAggregate>(`/employees/${employeeId}/profile`);
}

export function saveEmployeeProfile(employeeId: string, body: SaveProfileBody) {
  return apiFetch<{ id: string }>(`/employees/${employeeId}/profile`, {
    method: "PUT",
    body: JSON.stringify(body),
  });
}

function uploadBody(file: File, dataBase64: string) {
  return JSON.stringify({
    fileName: file.name,
    contentType: file.type || "application/octet-stream",
    dataBase64,
  });
}

export async function uploadEmployeeProfilePhoto(employeeId: string, file: File) {
  return apiFetch<{ id: string; photoUrl: string | null }>(`/employees/${employeeId}/profile/photo`, {
    method: "POST",
    body: uploadBody(file, await fileToBase64(file)),
  });
}

export function deleteEmployeeProfilePhoto(employeeId: string) {
  return apiFetch<{ id: string }>(`/employees/${employeeId}/profile/photo`, { method: "DELETE" });
}

export function addEmployeeEducation(
  employeeId: string,
  body: {
    school: string;
    isHighest?: boolean;
    majorCategory?: string;
    major?: string;
    degree?: string;
    studyType?: string;
    studyStatus?: string;
    region?: string;
    startDate?: string;
    endDate?: string;
  },
) {
  return apiFetch<{ id: string }>(`/employees/${employeeId}/educations`, {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export async function uploadEmployeeEducationAttachment(id: string, file: File) {
  return apiFetch<{ id: string; proofUrl: string | null }>(`/educations/${id}/attachment`, {
    method: "POST",
    body: uploadBody(file, await fileToBase64(file)),
  });
}

export function deleteEmployeeEducationAttachment(id: string) {
  return apiFetch<{ id: string }>(`/educations/${id}/attachment`, { method: "DELETE" });
}

export function addEmployeeCertification(
  employeeId: string,
  body: { name: string; issuer?: string; issuedDate?: string; expiryDate?: string },
) {
  return apiFetch<{ id: string }>(`/employees/${employeeId}/certifications`, {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export async function uploadEmployeeCertificationAttachment(id: string, file: File) {
  return apiFetch<{ id: string; attachmentUrl: string | null }>(`/certifications/${id}/attachment`, {
    method: "POST",
    body: uploadBody(file, await fileToBase64(file)),
  });
}

export function deleteEmployeeCertificationAttachment(id: string) {
  return apiFetch<{ id: string }>(`/certifications/${id}/attachment`, { method: "DELETE" });
}

export function addEmployeeWorkHistory(
  employeeId: string,
  body: { company: string; title?: string; startDate?: string; endDate?: string; description?: string },
) {
  return apiFetch<{ id: string }>(`/employees/${employeeId}/work-history`, {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export function addEmployeeJobHistory(
  employeeId: string,
  body: {
    effectiveDate: string;
    action: string;
    deptId?: string | null;
    deptName?: string | null;
    grade?: string | null;
    title?: string | null;
  },
) {
  return apiFetch<{ id: string }>(`/employees/${employeeId}/job-history`, {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export function deleteEmployeeEducation(id: string) {
  return apiFetch<{ id: string }>(`/educations/${id}`, { method: "DELETE" });
}

export function deleteEmployeeCertification(id: string) {
  return apiFetch<{ id: string }>(`/certifications/${id}`, { method: "DELETE" });
}

export function deleteEmployeeWorkHistory(id: string) {
  return apiFetch<{ id: string }>(`/work-history/${id}`, { method: "DELETE" });
}

/* -------------------------------------------------------------- shifts ----- */

export interface Shift {
  id: string;
  tenant_id: string;
  name: string;
  start_time: string;
  end_time: string;
  break_minutes: number;
  /** 午休開始 `HH:MM`（shifts.break_start）；null／沒有＝依規則推（涵蓋 12:00 用 12:00，其他沿用舊推算）。 */
  break_start?: string | null;
  is_night_shift: boolean;
  created_at: string;
}

export function getShifts(opts: { fresh?: boolean } = {}) {
  return getDirectoryCached<{ shifts: Shift[] }>("/shifts", opts);
}

export function createShift(body: {
  name: string;
  startTime: string;
  endTime: string;
  breakMinutes?: number;
  /** 午休開始 `HH:MM`；null＝不設（依規則推）。 */
  breakStart?: string | null;
  isNightShift?: boolean;
}) {
  return apiFetch<{ id: string }>("/shifts", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export function updateShift(
  id: string,
  body: {
    name?: string;
    startTime?: string;
    endTime?: string;
    breakMinutes?: number;
    /** 午休開始 `HH:MM`；null＝清掉（改依規則推）。 */
    breakStart?: string | null;
    isNightShift?: boolean;
  },
) {
  return apiFetch<{ id: string }>(`/shifts/${id}`, {
    method: "PATCH",
    body: JSON.stringify(body),
  });
}

export function deleteShift(id: string) {
  return apiFetch<{ id: string }>(`/shifts/${id}`, { method: "DELETE" });
}

/* 班表（/schedules）API 函式 2026-10-11 隨班表功能移除（業主：不需要）；班別（shifts）在上面保留。 */

/* ------------------------------------------------------------ requests ----- */

export type RequestStatus = "pending" | "approved" | "rejected" | "cancelled";
/** `wfh`＝在家工作（M2，2026-09-23）：只用 start_at／end_at／hours／reason。 */
export type RequestKind = "leave" | "ot" | "fix_punch" | "business_trip" | "petty_cash" | "wfh" | "vehicle_booking";

/**
 * 公務車預約（kind `vehicle_booking`，2026-11-05）在 GET /requests、/requests/pending-approvals 列上多帶的摘要
 * （snake_case，沿用該端點慣例）；其他 kind 不帶此鍵或為 null。
 */
export interface RequestVehicleBooking {
  id: string;
  vehicle_id: string;
  plate_no: string;
  model: string;
  destination: string | null;
  passengers: number | null;
  status: "pending" | "approved" | "rejected" | "cancelled" | "completed";
}

/** 加班單超過月上限的標記明細（services/overtime-cap.ts beyondCapCheck）。 */
export interface BeyondCapDetail {
  approvedBeforeMinutes: number;
  requestedMinutes: number;
  capMinutes: number;
  beyondCapMinutes?: number;
}

export interface LeaveRequest {
  id: string;
  /** 簽核中的請假列：剩餘假摘要（API 批次附加；簽核人／HR 才有）。 */
  leaveBalance?: import("./leave-balance-summary").LeaveBalanceSummary | null;
  /** 簽核中的請假列：申請人各假別今年已請／剩餘（API 批次附加；本單假別 current=true）。 */
  leaveBalancesByType?: import("./leave-balance-summary").LeaveTypeBalanceEntry[] | null;
  /** 假別名稱（API enrichRequestRows 帶，租戶假別設定為準；非請假單為 null）。 */
  leave_type_name?: string | null;
  tenant_id: string;
  employee_id: string;
  kind: RequestKind;
  leave_type_id: string | null;
  start_at: string;
  end_at: string;
  hours: number | null;
  reason: string | null;
  agent_name: string | null;
  payout: "pay" | "comp_time" | null;
  trip_type: "outing" | "business_trip" | null;
  /** 出差範圍：local｜domestic_intercity｜overseas；公出與其他種類為 null。 */
  trip_scope?: string | null;
  location: string | null;
  remark: string | null;
  segments: unknown;
  /** 出差／公出、零用金的預估花費（元）；其他種類與沒填＝null。numeric 可能以字串回（"1200.00"）。 */
  estimated_cost?: number | string | null;
  /** 出差／公出、零用金的預支金額（元）；沒預支（自行墊付）＝null 或 0。 */
  advance_requested?: number | string | null;
  /** 預支低於建議門檻時＝門檻金額（I-14）；沒有低於＝缺席或 null。 */
  advance_below_threshold?: number | null;
  /** 公司代刷車票註記（I-14）。 */
  company_paid_ticket?: string | null;
  status: RequestStatus;
  current_step: number;
  /** 目前關卡的第一位候選簽核人（相容欄位）；多人候選請看 `current_candidate_emp_ids`。 */
  current_approver_emp_id: string | null;
  created_at: string;
  /* ── 多級簽核（2026-09-22）新增的 enrich 欄位，皆 optional：舊 API 沒回時退回 current_approver_emp_id ── */
  /** 目前關卡全部候選簽核人（任一人簽即過）；空／缺席＝只有 current_approver_emp_id 一人。 */
  current_candidate_emp_ids?: string[];
  /** 與 `current_candidate_emp_ids` 同序的姓名。 */
  current_approver_names?: string[];
  /** 目前關卡種類：manager｜hr｜list｜fallback｜hr_admin。 */
  current_step_kind?: string;
  /** 現行關卡是老闆關且沒有可簽的老闆／平台管理員 → HR 可代簽（安全驗收 L3）。 */
  boss_step_hr_fallback?: boolean;
  /* ── 月加班上限（M1，2026-09-23）：kind=ot 送單時累計超過上限即標記；舊 API 沒回時缺席 ── */
  beyond_cap?: boolean;
  beyond_cap_detail?: BeyondCapDetail | null;
  /** 公務車預約摘要（kind vehicle_booking 才有；舊 API 缺席）。 */
  vehicle_booking?: RequestVehicleBooking | null;
  /** 附件數（API enrichRequestRows 一次批次查回；舊 API 缺席＝未知）。0＝沒附件，列表不顯示「查看附件」。 */
  attachment_count?: number | null;
  /** 法定假：事件日期、會不會拆成事假、員工確認了沒（請假單才有）。 */
  statutory_info?: import("./statutory-request-info").StatutoryRequestInfo | null;
  /** 整條簽核鏈，每關含簽核意見；`decision_comment`＝決定那一關的意見（駁回理由）。 */
  steps?: import("./ess-api").RequestStepRow[] | null;
  decision_comment?: string | null;
}

/** HR 補登法定假的事件日期與往生者關係（喪假必填）；不重算已核准的單。 */
export function setStatutoryEvent(id: string, body: { eventDate: string; relation?: string }) {
  return apiFetch<{ id: string }>(`/requests/${id}/statutory-event`, { method: "PATCH", body: JSON.stringify(body) });
}

export interface RequestQuery {
  status?: RequestStatus;
  kind?: RequestKind;
  employeeId?: string;
  from?: string;
  to?: string;
}

export function getRequests(params?: RequestStatus | RequestQuery) {
  const query: RequestQuery = typeof params === "string" ? { status: params } : (params ?? {});
  const qs = new URLSearchParams();
  if (query.status) qs.set("status", query.status);
  if (query.kind) qs.set("kind", query.kind);
  if (query.employeeId) qs.set("employeeId", query.employeeId);
  if (query.from) qs.set("from", query.from);
  if (query.to) qs.set("to", query.to);
  return apiFetch<{ requests: LeaveRequest[] }>(
    `/requests${qs.toString() ? `?${qs.toString()}` : ""}`,
  );
}

/** overLimitConsent：事假一年超過 14 日、或法定假期限／資料要確認時，簽核人的明確同意（沒帶會回 409）。 */
export function approveRequest(id: string, comment?: string, overLimitConsent = false) {
  return apiFetch<{ status: RequestStatus; currentStep: number }>(`/requests/${id}/approve`, {
    method: "POST",
    body: JSON.stringify({ ...(comment ? { comment } : {}), ...(overLimitConsent ? { overLimitConsent } : {}) }),
  });
}

export function rejectRequest(id: string, comment?: string) {
  return apiFetch<{ status: RequestStatus; currentStep: number }>(`/requests/${id}/reject`, {
    method: "POST",
    body: JSON.stringify(comment ? { comment } : {}),
  });
}

export function batchDecideRequests(body: {
  ids: string[];
  action: "approve" | "reject";
  comment?: string;
  /** 只在單張時有效。 */
  overLimitConsent?: boolean;
}) {
  return apiFetch<{
    ok: number;
    failed: number;
    results: Array<
      | { ok: true; id: string; status: RequestStatus; currentStep: number }
      // period_closed（這張單碰到已發薪鎖定的月份）時多帶最早已結算月 period；整批仍是 HTTP 200。
      // overtime_cap_exceeded（2026-11）時上限數字在 cap（讀法見 lib/overtime-approval.ts overtimeBatchItemText）。
      | {
          ok: false;
          id: string;
          error: string;
          period?: string;
          cap?: { limit?: "monthly" | "daily"; capHours?: number; currentHours?: number; requestedHours?: number };
        }
    >;
  }>("/requests/batch-decision", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export function remindRequest(id: string) {
  return apiFetch<{ notified: number; employeeId: string }>(`/requests/${id}/remind`, {
    method: "POST",
    body: JSON.stringify({}),
  });
}

export function changeRequestApprover(id: string, approverEmpId: string, comment?: string) {
  return apiFetch<{
    id: string;
    currentStep: number;
    previousApproverEmpId: string;
    approverEmpId: string;
  }>(`/requests/${id}/change-approver`, {
    method: "POST",
    body: JSON.stringify({ approverEmpId, ...(comment ? { comment } : {}) }),
  });
}

/** 註銷表單紀錄（伺服器端為軟刪除，紀錄保留）。reason 為必填。 */
export function deleteRequest(id: string, reason: string) {
  return apiFetch<{ id: string }>(`/requests/${id}`, {
    method: "DELETE",
    body: JSON.stringify({ reason }),
  });
}

/** 列出某張單的附件（signed URL 清單），供簽核主管/HR 檢視與下載。 */
export function getRequestAttachments(requestId: string) {
  return apiFetch<{ attachments: Array<{ id: string; fileName: string; sizeBytes: number; contentType: string; url: string }> }>(
    `/requests/${requestId}/attachments`
  );
}

/* ------------------------------------------------------- announcements ----- */

export function createAnnouncement(body: { title: string; body: string; audience?: string }) {
  return apiFetch<{ id: string }>("/announcements", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export function updateAnnouncement(
  id: string,
  body: { title?: string; body?: string; audience?: string },
) {
  return apiFetch<{ id: string }>(`/announcements/${id}`, {
    method: "PATCH",
    body: JSON.stringify(body),
  });
}

/** 註銷公告（伺服器端為軟刪除，紀錄保留）。reason 為必填。 */
export function deleteAnnouncement(id: string, reason: string) {
  return apiFetch<{ id: string }>(`/announcements/${id}`, {
    method: "DELETE",
    body: JSON.stringify({ reason }),
  });
}

/* --------------------------------------------------------- notifications -- */

export type NotificationStatus = "pending" | "sent" | "failed";

export interface NotificationItem {
  id: string;
  tenant_id: string;
  employee_id: string;
  type: string;
  title: string;
  body: string | null;
  channel: string;
  status: NotificationStatus;
  payload: Record<string, unknown> | null;
  created_at: string;
  sent_at: string | null;
}

/**
 * GET /notifications（HR：全租戶）。一頁最多 1000 則；回應的 `nextOffset` 不是 null 就還有更舊的，
 * 帶 `offset` 讀下一頁（見 lib/notification-paging）。
 */
export function getNotifications(status?: NotificationStatus, offset?: number) {
  const params = new URLSearchParams();
  if (status) params.set("status", status);
  if (offset) params.set("offset", String(offset));
  const qs = params.toString();
  return apiFetch<{ notifications: NotificationItem[]; nextOffset?: number | null }>(`/notifications${qs ? `?${qs}` : ""}`);
}

export function markNotificationRead(id: string) {
  return apiFetch<{ id: string; read: true }>(`/notifications/${id}/read`, {
    method: "POST",
    body: JSON.stringify({}),
  });
}

export function deliverPendingNotifications(limit = 50) {
  return apiFetch<{
    scanned: number;
    delivered: number;
    failed: number;
    skipped: number;
    results: Array<{
      id: string;
      channels: Array<"email" | "line">;
      sent: Array<"email" | "line">;
      failed: Array<{ channel: "email" | "line"; error: string }>;
      skipped?: string;
    }>;
  }>("/notifications/deliver-pending", {
    method: "POST",
    body: JSON.stringify({ limit }),
  });
}

/* --------------------------------------------------------- leave-types ----- */

export interface LeaveType {
  id: string;
  tenant_id: string;
  code: string;
  name: string;
  paid: boolean;
  special: boolean;
  /**
   * 扣薪比例 0–1（PostgREST 對 numeric 欄位回字串）；null = 依 paid 推算
   * （paid=true → 0、paid=false → 1，邏輯與 DB 欄位註解一致）。
   */
  deduct_rate: string | null;
  /** 核准前是否須附憑證（例如病假須附診所收據）。 */
  requiresAttachment: boolean;
  /** HR 指定的法定假別種類；null＝沒指定（系統只認內建代碼與精確名稱）；舊 API 缺席。 */
  statutoryKind?: StatutoryLeaveKind | null;
  /** 停用時間（只有 getLeaveTypes(true) 會回）；null＝使用中。 */
  disabledAt?: string | null;
  /** 公司自訂假別（sql/0204）：額度期間，null＝不限額。舊 API 缺席。 */
  quotaPeriod?: "month" | "year" | null;
  quotaDays?: number | null;
  appliesTo?: "all" | "departments" | "employees";
  departmentIds?: string[];
  employeeIds?: string[];
  /** 行事曆標記顏色 #rrggbb；null＝預設色。 */
  color?: string | null;
  note?: string | null;
  /** true＝公司自訂假別；false＝法定假別。 */
  isCustom?: boolean;
  created_at: string;
}

/** 公司自訂假別的可寫欄位（建立／編輯共用）。 */
export interface CustomLeaveBody {
  quotaPeriod?: "month" | "year" | null;
  quotaDays?: number | null;
  appliesTo?: "all" | "departments" | "employees";
  departmentIds?: string[];
  employeeIds?: string[];
  color?: string | null;
  note?: string | null;
}

/** includeDisabled：假別管理頁才用，連停用的一起回。 */
export function getLeaveTypes(includeDisabled = false, opts: { fresh?: boolean } = {}) {
  return getDirectoryCached<{ leaveTypes: LeaveType[]; customLeaveAvailable?: boolean }>(
    `/leave-types${includeDisabled ? "?includeDisabled=true" : ""}`,
    opts,
  );
}

export function createLeaveType(body: CustomLeaveBody & {
  name: string;
  paid?: boolean;
  special?: boolean;
  deductRate?: number | null;
  requiresAttachment?: boolean;
  statutoryKind?: StatutoryLeaveKind | null;
}) {
  return apiFetch<{ id: string }>("/leave-types", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export function updateLeaveType(
  id: string,
  body: CustomLeaveBody & {
    code?: string;
    name?: string;
    paid?: boolean;
    special?: boolean;
    deductRate?: number | null;
    requiresAttachment?: boolean;
    statutoryKind?: StatutoryLeaveKind | null;
    /** true＝停用（不能再請、不會自動建回）；false＝恢復。 */
    disabled?: boolean;
  },
) {
  return apiFetch<{ id: string }>(`/leave-types/${id}`, {
    method: "PATCH",
    body: JSON.stringify(body),
  });
}

/** 法定假別不會真的刪除，改為停用（回 disabled: true）。 */
export function deleteLeaveType(id: string) {
  return apiFetch<{ id: string; disabled?: boolean }>(`/leave-types/${id}`, { method: "DELETE" });
}

/** 法定假別清單與狀態（唯讀；假別由系統自動建立，API services/statutory-leave-presets.ts）。 */
export interface StatutoryPresetItem {
  code: string;
  name: string;
  deductRate: number;
  paid: boolean;
  special: boolean;
  requiresAttachment: boolean;
  rule: string;
  law: string;
  /** 對應到的公司假別（不覆寫）；null＝下次讀取假別時自動新增。 */
  existing: { id: string; code: string; name: string; disabled?: boolean } | null;
  /** 名稱／代碼相近比對到的既有假別（預覽列「疑似重複」）。 */
  suspectedDuplicate?: boolean;
  /** 預覽附註（例：既有泛用「喪假」保留、不再拆 8/6/3 日）。 */
  note?: string;
}

export interface DeductRateIssue {
  id: string;
  code: string;
  name: string;
  current: number;
  expected: number;
  law: string;
}

export interface StatutoryPresets {
  asOf: string;
  items: StatutoryPresetItem[];
  deductRateIssues: DeductRateIssue[];
  /** 名稱相近、但系統不會自動套法定的公司假別；由 HR 指定種類。 */
  possibleMatches?: Array<{ id: string; code: string; name: string; suggested: StatutoryLeaveKind }>;
}

export function getStatutoryLeavePresets() {
  return apiFetch<StatutoryPresets>(
    "/leave-types/statutory-presets",
  );
}

/* ------------------------------------------------------------- org-chart --- */

export interface OrgNode {
  id: string;
  code: string;
  name: string;
  /** 第 1 位主管（相容舊讀點）；多位主管請看 `managerEmpIds`／`managers`。 */
  managerEmpId: string | null;
  managerName: string | null;
  managerEmpNo: string | null;
  /** 多人時後端用「 → 」串；畫面請走 `lib/manager-order.ts` 的 `orgNodeManagerLabel`。 */
  managerLabel: string | null;
  /** 有序：index 0＝小主管。 */
  managerEmpIds: string[];
  managers: DepartmentManager[];
  children: OrgNode[];
}

export function getOrgChart() {
  return apiFetch<{ tree: OrgNode[] }>("/org-chart");
}

/* ----------------------------------------------------- recruitment (ATS) --- */

export interface JobRequisition {
  id: string;
  tenant_id: string;
  title: string;
  dept_id: string | null;
  headcount: number;
  employment_type: string;
  description: string | null;
  status: "draft" | "pending_approval" | "open" | "closed";
  is_internal: boolean;
  created_at: string;
}

export interface Candidate {
  id: string;
  tenant_id: string;
  requisition_id: string | null;
  name: string;
  email: string | null;
  phone: string | null;
  source: string | null;
  resume_url: string | null;
  status: "new" | "screening" | "interviewing" | "offered" | "hired" | "rejected";
  note: string | null;
  created_at: string;
}

export function getJobRequisitions(params: {
  status?: JobRequisition["status"];
  isInternal?: boolean;
} = {}) {
  const qs = new URLSearchParams();
  if (params.status) qs.set("status", params.status);
  if (params.isInternal !== undefined) qs.set("isInternal", String(params.isInternal));
  return apiFetch<{ "job-requisitions": JobRequisition[] }>(
    `/job-requisitions${qs.toString() ? `?${qs.toString()}` : ""}`,
  );
}

export function createJobRequisition(body: {
  title: string;
  deptId?: string | null;
  headcount?: number;
  employmentType?: string;
  isInternal?: boolean;
  status?: "draft" | "pending_approval" | "open" | "closed";
  description?: string;
}) {
  return apiFetch<{ id: string }>("/job-requisitions", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export function updateJobRequisition(
  id: string,
  body: {
    title?: string;
    deptId?: string | null;
    headcount?: number;
    employmentType?: string | null;
    description?: string | null;
    status?: "draft" | "pending_approval" | "open" | "closed";
    isInternal?: boolean;
  },
) {
  return apiFetch<{ id: string }>(`/job-requisitions/${id}`, {
    method: "PATCH",
    body: JSON.stringify(body),
  });
}

export function deleteJobRequisition(id: string) {
  return apiFetch<{ id: string }>(`/job-requisitions/${id}`, { method: "DELETE" });
}

export function getCandidates(params?: string | { requisitionId?: string; status?: Candidate["status"] }) {
  const filters = typeof params === "string" ? { requisitionId: params } : (params ?? {});
  const qs = new URLSearchParams();
  if (filters.requisitionId) qs.set("requisitionId", filters.requisitionId);
  if (filters.status) qs.set("status", filters.status);
  return apiFetch<{ candidates: Candidate[] }>(`/candidates${qs.toString() ? `?${qs.toString()}` : ""}`);
}

export function createCandidate(body: {
  name: string;
  email?: string;
  phone?: string;
  requisitionId?: string | null;
  source?: string;
  resumeUrl?: string;
  status?: Candidate["status"];
  note?: string;
}) {
  return apiFetch<{ id: string }>("/candidates", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export function updateCandidate(
  id: string,
  body: {
    name?: string;
    requisitionId?: string | null;
    email?: string | null;
    phone?: string | null;
    source?: string | null;
    resumeUrl?: string | null;
    status?: Candidate["status"];
    note?: string | null;
  },
) {
  return apiFetch<{ id: string }>(`/candidates/${id}`, {
    method: "PATCH",
    body: JSON.stringify(body),
  });
}

/* ------------------------------------------------- punch records (HR) --- */

export interface PunchRecord {
  id: string;
  employee_id: string;
  punch_at: string;
  type: "in" | "out" | "break_in" | "break_out" | "outing_in" | "outing_out";
  source: string | null;
  lat: number | null;
  lng: number | null;
  device_id: string | null;
  /** 2026-09-30：只在沒有 lat/lng 時才有值；有座標一律 null。舊資料（欄位新增前）也是 null。 */
  geo_status: "denied" | "unavailable" | "timeout" | "unsupported" | null;
}

export function getPunchRecordsAdmin(filters?: {
  /** 後台公司切換；省略＝全集團。 */
  companyId?: string;
  employeeId?: string;
  deptId?: string;
  type?: PunchRecord["type"];
  source?: "gps" | "web" | "line" | "manual";
  from?: string;
  to?: string;
}) {
  const params = new URLSearchParams();
  if (filters?.employeeId) params.set("employeeId", filters.employeeId);
  if (filters?.companyId) params.set("companyId", filters.companyId);
  if (filters?.deptId) params.set("deptId", filters.deptId);
  if (filters?.type) params.set("type", filters.type);
  if (filters?.source) params.set("source", filters.source);
  if (filters?.from) params.set("from", filters.from);
  if (filters?.to) params.set("to", filters.to);
  // 打卡紀錄要最新的排最上面：伺服器端排序（Supabase 單次最多回 1000 列，若在前端排序，
  // 區間一大最新的資料反而會被截掉），員工端 /ess/punches 靠升冪建每日列不能動，所以由
  // 後台這支呼叫固定帶 desc。
  params.set("order", "desc");
  const qs = params.toString();
  return apiFetch<{ records: PunchRecord[] }>(`/punch${qs ? `?${qs}` : ""}`);
}

export function createManualPunch(body: {
  employeeId: string;
  punchAt: string;
  type: PunchRecord["type"];
}) {
  return apiFetch<{ id: string }>("/punch/manual", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

/* ------------------------------------------------- payroll tax / 法規 --- */

export interface NonEmployeeIncome {
  id: string;
  payee_name: string;
  id_number: string | null;
  income_type: string | null;
  amount: string;
  tax_withheld: string;
  supplementary_premium: string;
  pay_date: string | null;
  note: string | null;
  created_at: string;
  /** 系統算的扣繳稅額／補充保費（最終數字在 tax_withheld／supplementary_premium）。舊版 API 不回＝undefined。 */
  calculated_tax_withheld?: number;
  calculated_supplementary_premium?: number;
  /** 扣繳率（0～1）。 */
  withhold_rate?: number;
  /** 人工改扣繳或補充保費的原因；null＝沒改過。 */
  override_reason?: string | null;
  overridden_at?: string | null;
}

export interface SalaryAdjustment {
  id: string;
  employee_id: string;
  effective_date: string;
  new_salary: string;
  reason: string | null;
  created_at: string;
}

export function getSalaryAdjustments(employeeId?: string) {
  const qs = employeeId ? `?employeeId=${employeeId}` : "";
  return apiFetch<{ "salary-adjustments": SalaryAdjustment[] }>(`/salary-adjustments${qs}`);
}

export function getNonEmployeeIncome() {
  /** editable＝可以修改、可以手改扣繳與補充保費（資料庫更新 0214 已套用）；舊版 API 不回＝不行。 */
  return apiFetch<{ "non-employee-income": NonEmployeeIncome[]; editable?: boolean }>("/non-employee-income");
}

export interface NonEmployeeIncomeBody {
  payeeName: string;
  idNumber?: string | null;
  incomeType?: string | null;
  amount: number;
  withholdRate?: number;
  /** 省略＝用系統算的；數字＝改成這個數（和系統不同要附 overrideReason）；null（只有修改時）＝還原成系統算的。 */
  taxWithheld?: number | null;
  supplementaryPremium?: number | null;
  overrideReason?: string;
  payDate?: string | null;
  note?: string | null;
}

export function createNonEmployeeIncome(body: NonEmployeeIncomeBody) {
  return apiFetch<{ id: string; taxWithheld: number; supplementaryPremium: number; warnings?: string[] }>(
    "/non-employee-income",
    { method: "POST", body: JSON.stringify(body) },
  );
}

/** 修改非員工所得（金額、扣繳稅額、補充保費與原因）；給付日那個月已完成發薪就不能改。 */
export function patchNonEmployeeIncome(id: string, body: Partial<NonEmployeeIncomeBody>) {
  return apiFetch<{ "non-employee-income": NonEmployeeIncome; warnings: string[] }>(`/non-employee-income/${id}`, {
    method: "PATCH",
    body: JSON.stringify(body),
  });
}

export type TaxComputeBody =
  | { kind: "bonus_premium"; monthlyInsuredSalary: number; cumulativeBonusBefore?: number; thisBonus: number; rate?: number }
  | { kind: "nhi_premium"; insuredSalary: number; dependents?: number; rate: number; employeeShareRatio: number }
  | { kind: "withholding"; monthlyPayment: number; rate?: number; threshold?: number };

export function computeTax(body: TaxComputeBody) {
  return apiFetch<{ premium?: number; withholding?: number }>("/payroll/tax/compute", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

/* ------------------------------------------------------ approval-flows ----- */

/**
 * 可設定簽核流程的表單類別（API kindSchema）：RequestKind（含 petty_cash、wfh）之外，
 * 2026-09-23 再加兩個「不是表單種類、但各走自己流程」的 applies_to：
 *   business_trip_intercity — 跨縣市／海外出差（無 flow 時預設鏈＝主管逐關 → 老闆最後一關）
 *   disbursement            — 放款單送簽（主管鏈 → 會計 → 老闆；list 模式照名單）
 */
export type ApprovalFlowKind = RequestKind | "petty_cash" | "business_trip_intercity" | "disbursement";

/**
 * 簽核模式（approval_flows.mode）：
 *   manager    — 直屬主管單關（找不到主管 → tenant features.approval.fallbackApproverEmpId → 第一位 HR）
 *   list       — 固定名單依序多關；名單為空時行為同 manager
 *   manager_hr — 主管逐級簽核（部門 manager_emp_ids 依序、子部門簽完接母部門）→ 最後任一在職 HR 管理員覆核；
 *                沒有任何主管時以備援簽核人（老闆）代替主管關。approver_emp_ids 在此模式不使用。
 */
export type ApprovalFlowMode = "manager" | "list" | "manager_hr";

export interface ApprovalFlow {
  id: string;
  tenant_id: string;
  applies_to: ApprovalFlowKind;
  approver_emp_ids: string[];
  mode: ApprovalFlowMode;
  created_at: string;
}

export function getApprovalFlows(opts: { fresh?: boolean } = {}) {
  return getDirectoryCached<{ flows: ApprovalFlow[] }>("/approval-flows", opts);
}

/** 省略 mode 時後端保留既有列的 mode（新列預設 list）。 */
export function setApprovalFlow(kind: ApprovalFlowKind, approverEmpIds: string[], mode?: ApprovalFlowMode) {
  return apiFetch<{ id: string; appliesTo: ApprovalFlowKind; approverEmpIds: string[]; mode: ApprovalFlowMode }>(
    `/approval-flows/${kind}`,
    { method: "PUT", body: JSON.stringify(mode ? { approverEmpIds, mode } : { approverEmpIds }) },
  );
}

/** tenants.features.approval（簽核退路設定）；讀寫走 getBranding / saveTenantSettings。 */
export interface ApprovalFeatureSettings {
  /** 找不到直屬主管時的簽核者（老闆）；null＝未設定。 */
  fallbackApproverEmpId?: string | null;
}

/**
 * tenants.features.accounts（帳號安全；設定 → 進階功能 → 帳號安全）。
 * allowWeakInitialPassword=true：HR 新增員工帳號時可以用常見密碼當初始密碼（API 改以 bcrypt
 * hash 交給 GoTrue createUser，略過外洩密碼名單檢查）；重設密碼沒有這條路（GoTrue 更新不吃 hash，
 * 請用系統產生的暫時密碼）。員工首次登入仍強制自設新密碼，自設的密碼一樣受檢查。
 * 讀法見 lib/auth-api.ts 的 accountsFeatureOf。
 */
export interface AccountsFeatureSettings {
  allowWeakInitialPassword?: boolean;
}

/**
 * tenants.features.payroll（發薪鎖定；設定 → 進階功能 → 重新開放已結算月份的人）。
 * 老闆（features.approval.fallbackApproverEmpId）本人永遠可以重新開放，不必列在名單裡；
 * HR 不在名單上就不能重新開放。沒設定＝空陣列（讀法見 lib/payroll-periods-api.ts 的 periodUnlockEmpIdsOf）。
 */
export interface PayrollFeatureSettings {
  periodUnlockEmpIds?: string[];
  incomeTax?: { enabled?: boolean; method?: "table" | "flat5" };
  /** 確認發薪後自動寄薪資條；沒設＝開。 */
  autoEmailPayslips?: boolean;
}

/* ------------------------------------------------------------ branding ----- */

export interface Branding {
  primaryColor?: string;
  appName?: string;
  logoUrl?: string;
}

export interface TenantPermission {
  module: string;
  unit: string;
  desc?: string;
  account?: string;
  enabled?: boolean;
}

export interface InternalLink {
  name: string;
  url: string;
  enabled?: boolean;
  sort?: number;
}

export interface TenantFeatures {
  permissions?: TenantPermission[];
  internalLinks?: InternalLink[];
  dashboardWidgets?: string[];
  site?: {
    employeePortalPath?: string;
    adminPortalPath?: string;
  };
  /** 專屬 Email 配發：公司網域、地址命名規則、供應商 */
  mail?: {
    domain?: string;
    rule?: "emp_no" | "manual";
    provider?: "google" | "microsoft" | "other";
  };
  /**
   * 後台導覽的隱藏模組開關（recruitment／kpi／ai／knowledge／dashboard／employeeMail／
   * attendanceSettlement）：true 才列在分頁列與首頁，缺席＝隱藏；直開網址不擋。
   * key 定義與讀法見 lib/admin-nav.ts（ADMIN_MODULES／adminModulesOf）；存檔後呼叫
   * lib/ess-state.ts 的 invalidateBranding() 讓側欄即時更新。
   */
  adminModules?: AdminModulesConfig;
  /** 帳號安全（允許 HR 配發簡單初始密碼）；後端對 accounts 是整鍵覆蓋，存檔時送完整物件。 */
  accounts?: AccountsFeatureSettings;
  /**
   * 發薪鎖定（2026-10-11）：老闆指定「可以重新開放已結算月份」的人。只有老闆（或 platform_admin）能改這份名單，
   * 其他人改了不同的名單 → 403 `not_boss`；名單含非本租戶員工 → 400 `invalid_employee`。
   * 後端對 payroll 是深合併；讀名單與判斷誰能改的純函式在 lib/payroll-periods-api.ts。
   */
  payroll?: PayrollFeatureSettings;
  /**
   * 角色導覽覆蓋：目前只有 accountant（會計）。`sections` 是可見分區 key 清單、
   * `tabs` 是各分區的可見分頁 key 清單；缺席＝用 lib/admin-nav.ts 的 ACCOUNTANT_DEFAULT_NAV。
   * 讀法見 admin-nav.ts 的 roleNavOf()／sectionsForRole()。
   */
  roles?: {
    accountant?: {
      sections?: string[];
      tabs?: Record<string, string[]>;
    };
  };
  [key: string]: unknown;
}

/** `fresh`：存檔前要先讀最新設定再合併的地方用，不拿快取。 */
export function getBranding(opts: { fresh?: boolean } = {}) {
  return getDirectoryCached<{ branding: Branding | null; features: TenantFeatures | null }>(
    "/api/tenant/branding",
    opts,
  );
}

export function saveTenantSettings(body: {
  branding?: Branding;
  features?: TenantFeatures;
}) {
  return apiFetch<{ branding: Branding | null; features: TenantFeatures | null }>(
    "/api/tenant/settings",
    { method: "PUT", body: JSON.stringify(body) },
  );
}

/** 打卡宣導「知道了」的紀錄（新到舊）；只有 HR／平台管理員，其他人 403。 */
export interface PunchNoticeAck {
  employeeId: string;
  employeeName: string | null;
  version: string;
  title: string;
  acknowledgedAt: string;
  /** 按過「不再提示」的時間。 */
  dismissedAt: string | null;
}

export function getPunchNoticeAcks() {
  return apiFetch<{ currentVersion?: string; acks: PunchNoticeAck[] }>("/punch/notice/acks");
}

/** GET /punch-reminders/line-status：未打卡提醒的 LINE 狀態（只有統計與公開的帳號 ID，沒有金鑰）。 */
export interface LineReminderStatus {
  account: "notify" | "files" | "none";
  /** 現在能不能綁定與推播（files 要先打開提醒並勾 LINE、儲存）。 */
  active: boolean;
  accountId: string | null;
  boundCount: number;
  optedOutCount: number;
  unbound: Array<{ id: string; name: string }>;
  quota: { used: number; limit: number | null } | null;
  failures: Record<string, number>;
}

export function getLineReminderStatus() {
  return apiFetch<LineReminderStatus>("/punch-reminders/line-status");
}

/* --------------------------------------------------- payroll (薪資作業) --- */

export interface SalaryStructure {
  id: string;
  employee_id: string;
  method: "monthly" | "by_attendance_days" | "hourly";
  base_salary: string | null;
  daily_wage: string | null;
  hourly_wage: string;
  allowances: Record<string, unknown>;
  labor_insured_salary?: string | null;
  health_insured_salary?: string | null;
  /** 勞退自提比例 (0–0.06)，PostgREST 回字串。 */
  pension_voluntary_rate?: string | null;
  /** 時薪制的約定每週工時（每日應到時數、兼職假別比例用）；PostgREST 回字串，可能為 null。 */
  agreed_hours_per_week?: string | null;
  /** 勞退月提繳工資（migration 0086；null＝依分級表自動算）；舊版 API／未套用時沒有。 */
  pension_wage?: number | string | null;
  /** 適用勞退新制（migration 0086，預設 true）；舊版 API／未套用時沒有。 */
  pension_new_system?: boolean | null;
  /** 手填每月勞保／健保自付額（migration 0221；null＝系統計算、缺席＝未套用）。 */
  labor_premium_override?: number | string | null;
  health_premium_override?: number | string | null;
  premium_override_reason?: string | null;
}

export function getSalaryStructure(employeeId: string) {
  return apiFetch<{ salary: SalaryStructure }>(`/salary/${employeeId}`);
}

export function putSalaryStructure(
  employeeId: string,
  body: {
    method?: "monthly" | "by_attendance_days" | "hourly";
    baseSalary?: number | null;
    dailyWage?: number | null;
    hourlyWage?: number;
    laborInsuredSalary?: number | null;
    healthInsuredSalary?: number | null;
    pensionVoluntaryRate?: number | null;
    agreedHoursPerWeek?: number | null;
    pensionWage?: number | null;
    pensionNewSystem?: boolean;
    /** 手填勞健保自付額；null＝改回系統計算；有手填必附原因。 */
    premiumOverride?: { labor: number | null; health: number | null; reason: string | null };
    /** 2026-11-10 調薪／投保調整歷程：本薪或投保三項有變時那筆紀錄的生效日（預設今天）、調薪原因、投保備註。 */
    change?: { effectiveDate?: string; reason?: string | null; note?: string | null };
  },
) {
  return apiFetch<{
    id: string;
    /** 這次存檔寫了哪些歷程紀錄（沒變＝沒有這個欄位）；warnings＝紀錄寫入失敗或資料表未套用。 */
    history?: { salaryAdjustmentId: string | null; insuredChangeId: string | null; warnings: string[] };
    /** 投保欄位留空（自動）時，目前依法定級距會用的投保薪資；兩欄都有申報值、或算不出基數就沒有。 */
    insuredSuggested?: {
      base: number;
      labor: number;
      health: number;
      effectiveFrom: string;
    } | null;
  }>(`/salary/${employeeId}`, {
    method: "PUT",
    body: JSON.stringify(body),
  });
}

/** 薪資設定不完整的在職員工（2026-11-17；API GET /salary-structures/incomplete，HR／會計；不含金額）。 */
export interface IncompleteSalaryEntry {
  employeeId: string;
  name: string;
  empNo: string | null;
  method: string;
  issue: "base_salary_required" | "hourly_wage_required" | "daily_wage_required" | "wage_basis_required";
  /** 短標籤（月薪制缺本薪…）。 */
  label: string;
  /** 缺本薪或時薪（引擎拒算）→ 執行薪資時會被跳過。 */
  skippedByPayroll: boolean;
}

/** period（YYYY-MM）：只列該月仍在職的人；省略＝當月。 */
export function getIncompleteSalaries(period?: string) {
  const qs = period ? `?period=${encodeURIComponent(period)}` : "";
  return apiFetch<{ period?: string; count: number; employees: IncompleteSalaryEntry[] }>(`/salary-structures/incomplete${qs}`);
}

export interface Payslip {
  id: string;
  employee_id: string;
  period: string;
  base: string;
  overtime_pay: string;
  night_pay: string;
  attendance_bonus: string;
  gross: string;
  status: string;
  /** 列表也帶 breakdown（API SELECT_COLS 含它）；舊資料可能沒有。 */
  breakdown?: PayslipBreakdown | null;
  /**
   * 薪資條 Email 寄出紀錄（migration 0050）；還沒套遷移的庫 API 會退回舊欄位集，
   * 所以兩欄都是 optional，未寄出＝null。
   */
  sent_at?: string | null;
  sent_to?: string | null;
}

export interface PayrollRunWarning {
  employeeId: string;
  /**
   * late_reports_undecided：這人本期有遲到說明老闆還沒決定（視為影響全勤）。
   * negative_net：實發為負數（例如前期更正的扣回比當月薪資還大），薪資單照算，請 HR 確認金額。
   * unknown_leave_type：時薪制有假別代碼查不到的請假（2026-12-11），以不給薪計，請 HR 確認假別。
   * maternity_hire_date_missing：本期有產假但沒有到職日，無法判斷年資未滿 6 個月減半，先照全薪計。
   * insurance_not_covered：依到職日／離職日本月不在保，沒扣勞健保（2026-12-24）。
   * hire_date_missing／active_with_end_date／rehired_in_period：到離職日缺漏、矛盾或同月離職又再任，日數要人工核對（2026-12-24）。
   * approved_amount_changed：和出勤月表核准時的金額不同，定案時要確認（2026-12-24）。
   * daily_wage_leave：日薪制員工本期有請假；整天請假會重複扣，訊息列出多扣的金額，定案時要確認。
   * partial_month_full_base：月薪制月中到職或離職，本薪照發整月，附按日數折算的參考金額（2026-12-24）。
   */
  code:
    | "late_reports_undecided"
    | "negative_net"
    | "unknown_leave_type"
    | "maternity_hire_date_missing"
    | "daily_wage_leave"
    | "insurance_not_covered"
    | "approved_amount_changed"
    | "hire_date_missing"
    | "active_with_end_date"
    | "rehired_in_period"
    | "partial_month_full_base";
  count: number;
  message: string;
}

export function runPayroll(period: string, employeeId?: string) {
  return apiFetch<{
    generated: number;
    skipped: string[];
    /**
     * 略過原因（finalized／hourly_wage_missing＝缺本薪時薪／sheet_not_approved；整批執行時還有
     * anomalies_unacknowledged＝異常未說明／beyond_cap_sheet_not_approved＝超額另計衝突）；舊 API 沒有。
     */
    skippedDetails?: Array<{ employeeId: string; reason: string }>;
    warnings?: PayrollRunWarning[];
    autoInsuredSalary?: AutoInsuredSalary[];
    /** 併進薪資單的一次性加減項筆數。 */
    adjustmentCount?: number;
    /** 適用勞退新制卻算不出提繳工資的人。 */
    missingPensionWage?: string[];
    /** 算不出投保薪資的人。 */
    missingInsuredSalary?: string[];
    /** 底薪＋計入投保的固定津貼高於勞保級距的人（系統不自動改級距）。 */
    insuredSalaryReview?: Array<{ employeeId: string; total: number; laborInsuredSalary: number | null }>;
    /** 法定數值待公告／尚未內建該年度。 */
    statutoryWarnings?: string[];
  }>(`/payroll/run`, {
    method: "POST",
    body: JSON.stringify({ period, employeeId }),
  });
}

export function getPayslips(period?: string) {
  const qs = period ? `?period=${period}` : "";
  return apiFetch<{ payslips: Payslip[] }>(`/payslips${qs}`);
}

/** opts：HR 看過的內容原樣帶回；沒帶、或金額又變了會回 409（approved_amount_changed、daily_wage_leave_unconfirmed）。 */
export function finalizePayslip(id: string, opts?: FinalizeConfirm) {
  return apiFetch<{ id: string; status: string }>(`/payslips/${id}/finalize`, {
    method: "POST",
    ...(opts ? { body: JSON.stringify(opts) } : {}),
  });
}

export interface NhiDependent {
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
}

export function getNhiDependents(employeeId: string) {
  return apiFetch<{ "nhi-dependents": NhiDependent[] }>(
    `/nhi-dependents?employeeId=${employeeId}`,
  );
}

export function addNhiDependent(body: {
  employeeId: string;
  name: string;
  relationship?: string;
  idNumber?: string;
  insured?: boolean;
  enrolledFrom?: string;
  enrolledTo?: string;
  note?: string;
}) {
  return apiFetch<{ id: string }>("/nhi-dependents", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export function updateNhiDependent(id: string, body: { insured?: boolean; note?: string | null }) {
  return apiFetch<{ id: string }>(`/nhi-dependents/${id}`, { method: "PATCH", body: JSON.stringify(body) });
}

export function deleteNhiDependent(id: string) {
  return apiFetch<{ id: string }>(`/nhi-dependents/${id}`, { method: "DELETE" });
}

export interface TaxDependent {
  id: string;
  employee_id: string;
  name: string;
  relationship: string | null;
  id_number: string | null;
  birth_year: number | null;
  support_status: "claimed";
}

export function getTaxDependents(employeeId: string) {
  return apiFetch<{ "income-tax-dependents": TaxDependent[] }>(
    `/income-tax-dependents?employeeId=${employeeId}`,
  );
}

export function addTaxDependent(body: {
  employeeId: string;
  name: string;
  relationship?: string;
  idNumber?: string;
  birthYear?: number;
}) {
  return apiFetch<{ id: string }>("/income-tax-dependents", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export function deleteTaxDependent(id: string) {
  return apiFetch<{ id: string }>(`/income-tax-dependents/${id}`, { method: "DELETE" });
}

/* ------------------------------------------------ recruitment: 面試/錄用 --- */

export interface Interview {
  id: string;
  candidate_id: string;
  interviewer_emp_id: string | null;
  scheduled_at: string | null;
  stage: string | null;
  result: "pending" | "pass" | "fail";
  notes: string | null;
}

export function getInterviews(params?: string | {
  candidateId?: string;
  interviewerEmpId?: string;
  result?: Interview["result"];
}) {
  const filters = typeof params === "string" ? { candidateId: params } : (params ?? {});
  const qs = new URLSearchParams();
  if (filters.candidateId) qs.set("candidateId", filters.candidateId);
  if (filters.interviewerEmpId) qs.set("interviewerEmpId", filters.interviewerEmpId);
  if (filters.result) qs.set("result", filters.result);
  return apiFetch<{ interviews: Interview[] }>(`/interviews${qs.toString() ? `?${qs.toString()}` : ""}`);
}

export function createInterview(body: {
  candidateId: string;
  scheduledAt?: string;
  stage?: string;
  interviewerEmpId?: string | null;
}) {
  return apiFetch<{ id: string }>("/interviews", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export function updateInterview(
  id: string,
  body: {
    interviewerEmpId?: string | null;
    result?: "pending" | "pass" | "fail";
    notes?: string | null;
    scheduledAt?: string | null;
    stage?: string | null;
  },
) {
  return apiFetch<{ id: string }>(`/interviews/${id}`, {
    method: "PATCH",
    body: JSON.stringify(body),
  });
}

export interface Offer {
  id: string;
  candidate_id: string;
  salary: string | null;
  start_date: string | null;
  status: "draft" | "approved" | "sent" | "accepted" | "declined";
  note: string | null;
}

export function getOffers(params: { candidateId?: string; status?: Offer["status"] } = {}) {
  const qs = new URLSearchParams();
  if (params.candidateId) qs.set("candidateId", params.candidateId);
  if (params.status) qs.set("status", params.status);
  return apiFetch<{ offers: Offer[] }>(`/offers${qs.toString() ? `?${qs.toString()}` : ""}`);
}

export function createOffer(body: {
  candidateId: string;
  salary?: number;
  startDate?: string;
  status?: Offer["status"];
  note?: string;
}) {
  return apiFetch<{ id: string }>("/offers", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export function updateOffer(id: string, body: {
  salary?: number | null;
  startDate?: string | null;
  status?: Offer["status"];
  note?: string | null;
}) {
  return apiFetch<{ id: string }>(`/offers/${id}`, {
    method: "PATCH",
    body: JSON.stringify(body),
  });
}

/* ----------------------------------------------------------- dashboard --- */

export interface HeadcountMonth {
  month: string;
  opening: number;
  hires: number;
  exits: number;
  closing: number;
}

export function getHeadcount(params: {
  from: string;
  to: string;
  deptId?: string;
  employmentType?: string;
  jobGroup?: string;
}) {
  const qs = new URLSearchParams({ from: params.from, to: params.to });
  if (params.deptId) qs.set("deptId", params.deptId);
  if (params.employmentType) qs.set("employmentType", params.employmentType);
  if (params.jobGroup) qs.set("jobGroup", params.jobGroup);
  return apiFetch<{
    series: HeadcountMonth[];
    totals: { opening: number; hires: number; exits: number; closing: number };
  }>(`/dashboard/headcount?${qs.toString()}`);
}

export interface UserPreference<T = unknown> {
  id: string | null;
  tenant_id: string;
  employee_id: string;
  key: string;
  value: T | null;
  created_at: string | null;
  updated_at: string | null;
}

export function getPreference<T = unknown>(key: string) {
  return apiFetch<{ preference: UserPreference<T> }>(`/preferences/${encodeURIComponent(key)}`);
}

export function savePreference<T = unknown>(key: string, value: T) {
  return apiFetch<{ preference: UserPreference<T> }>(`/preferences/${encodeURIComponent(key)}`, {
    method: "PUT",
    body: JSON.stringify({ value }),
  });
}

/* --------------------------------------------------------- attendance & rules --- */

export interface AttendanceDay {
  id: string;
  employee_id: string;
  work_date: string;
  worked_minutes: number;
  late_minutes: number;
  overtime_minutes: number;
  night_minutes: number;
  day_type: string | null;
  anomaly: unknown;
  /** 第一次結算的時間（出勤日只由結算寫入）。 */
  created_at?: string | null;
}

export function settleAttendance(body: {
  employeeId?: string;
  from: string;
  to: string;
}) {
  // warnings：特休出勤日補休帳對帳提醒（凍結沒動帳／補休餘額為負；2026-12-15）。沒有就不帶。
  return apiFetch<{ settled: number; warnings?: string[] }>("/attendance/settle", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export function getAttendanceDays(params: {
  employeeId?: string;
  from?: string;
  to?: string;
} = {}) {
  const qs = new URLSearchParams();
  if (params.employeeId) qs.set("employeeId", params.employeeId);
  if (params.from) qs.set("from", params.from);
  if (params.to) qs.set("to", params.to);
  return apiFetch<{ attendanceDays: AttendanceDay[] }>(
    `/attendance-days${qs.toString() ? `?${qs.toString()}` : ""}`,
  );
}

export interface LeaveBalance {
  id: string;
  employee_id: string;
  leave_type_id: string;
  /** ＝period_start 的年；週年制（W1）後保留給舊讀點。 */
  year: number;
  entitled: number | string;
  used: number | string;
  deferred: number | string;
  /* ── 特休週年制（W1，2026-09-23）：餘額桶期間與來源；舊 API 沒回時缺席 ── */
  /** 'YYYY-MM-DD'（含）。 */
  period_start?: string;
  /** 'YYYY-MM-DD'（含）。 */
  period_end?: string;
  /** manual HR 手動｜auto 年度給假｜migrated 由曆年列搬遷。 */
  source?: "manual" | "auto" | "migrated" | string;
  note?: string | null;
}

export function getLeaveBalancesAdmin(params: { employeeId?: string; year?: number } = {}) {
  const qs = new URLSearchParams();
  if (params.employeeId) qs.set("employeeId", params.employeeId);
  if (params.year) qs.set("year", String(params.year));
  // dailyRegularHours：1 天 ＝ 幾小時（規則參數，預設 8），只給畫面把小時顯示成「天＋時」用
  // （lib/leave-duration.ts）；balances 的數字仍是小時。舊版 API 沒有這欄 → 缺席時用 8。
  return apiFetch<{ balances: LeaveBalance[]; dailyRegularHours?: number }>(
    `/leave-balances${qs.toString() ? `?${qs.toString()}` : ""}`,
  );
}

/**
 * RuleConfig — 鏡射 packages/rules/src/rules-schema.ts 的 zod схема（apps/web 不吃
 * @hr/rules，型別在此手動對齊，與 PayslipBreakdown 同一套「前後端各自維護」慣例）。
 * GET /rule-config 保證回傳一個通過 parseRuleConfig 驗證的完整物件（租戶自存的版本，
 * 或後端的 DEFAULT_RULE_CONFIG），故頂層四個必填欄位一定存在；insurance／
 * leave_deduction 在 schema 上整段 optional，可能不存在。
 */
/** regular_leave＝例假出勤（2026-10-17；設定沒有這條時後端採法定預設：做 1 給 8＋需補假一日）。 */
export type OvertimeWhen = "weekday_ot" | "rest_day" | "regular_leave" | "fixed_holiday";

export interface OvertimeTier {
  /** 這一段的累計上限（小時，含）；省略 = 最後一段、無上限。 */
  uptoHours?: number;
  multiplier: number;
}

export interface OvertimeRule {
  when: OvertimeWhen;
  /** 沒有 tiers 時的單一倍率（相容舊設定）；有 tiers 時引擎忽略此值。 */
  multiplier: number;
  tiers?: OvertimeTier[];
  compTime?: boolean;
  /** 做 1 給 8：當日有加班分鐘 (>0) 時，當日加班分鐘至少以此時數（小時）計。 */
  minChargeHours?: number;
}

export type OvertimeRoundingMode = "floor" | "nearest" | "ceil";

export interface OvertimeRounding {
  unitMinutes: number;
  mode: OvertimeRoundingMode;
  minimumMinutes: number;
}

export interface OvertimeMealBreak {
  /** auto＝照時數自動扣（舊設定，省略即 auto）；opt_in＝員工勾選晚餐才扣（2026-10-17 新租戶預設）。 */
  mode?: "auto" | "opt_in";
  afterMinutes: number;
  deductMinutes: number;
}

export interface RuleConfigOvertime {
  rules: OvertimeRule[];
  /** 省略 = 後端預設 {unitMinutes:30, mode:"floor", minimumMinutes:30}。 */
  rounding?: OvertimeRounding;
  /** 省略 = 後端預設 {afterMinutes:180, deductMinutes:30}；null = 不扣。 */
  mealBreak?: OvertimeMealBreak | null;
  /** 單日加班上限（分）；引擎只回傳不裁切，供 API 判異常。省略 = 240。 */
  dailyCapMinutes?: number;
  /** 月累計加班警示門檻（小時，由小到大）；省略 = [30, 36, 40]（2026-11 起的 API 預設）。 */
  monthlyAlertHours?: number[];
}

export interface RuleConfigPayroll {
  method: "monthly" | "by_attendance_days";
  overtimeFlatHourly?: number;
  dailyRegularHours: number;
  /** 時薪除數：時薪 = 本薪 ÷ divisor；省略 = 240。 */
  hourlyWageDivisor?: number;
  /** 結算薪資前是否要求出勤表已核准；省略 = false。 */
  requireApprovedSheet?: boolean;
  /** 結算薪資前是否要求異常已確認；省略 = true。 */
  requireAnomalyAck?: boolean;
}

export interface RuleConfigLeaveDeduction {
  /** true 時扣 (遲到分鐘+早退分鐘)÷60×時薪；省略 = false。 */
  lateEarly?: { enabled: boolean };
}

export interface RuleConfig {
  attendance_bonus: { base: number; tiers: { lateMinutesUpTo: number | null; deduct: number }[] };
  overtime: RuleConfigOvertime;
  night: { window: { from: string; to: string }; multiplier: number };
  payroll: RuleConfigPayroll;
  insurance?: unknown;
  leave_deduction?: RuleConfigLeaveDeduction;
}

export interface RuleConfigResponse {
  config: RuleConfig;
  version: number;
  scope?: string;
  isDefault: boolean;
  /** 這個版本的生效日（'YYYY-MM-DD'）；查無適用版本、退回 DEFAULT_RULE_CONFIG 時為 null。 */
  effectiveFrom: string | null;
}

/**
 * GET /rule-config/versions 的單筆版本紀錄。
 * summary 後端目前沒有資料來源，幾乎必為 undefined——顯示時不要假設一定有值。
 */
export interface RuleConfigVersion {
  version: number;
  /** 後端 rule_configs.effective_from 是 NOT NULL，但路由回應仍用 `?? null` 兜底，型別要如實反映。 */
  effectiveFrom: string | null;
  createdAt: string | null;
  active: boolean;
  summary?: string;
}

export function getRuleConfig() {
  return apiFetch<RuleConfigResponse>("/rule-config");
}

export function getRuleConfigVersions() {
  return apiFetch<RuleConfigVersion[]>("/rule-config/versions");
}

/**
 * 規則版本清單的模組快取（in-flight 去重）。內容與員工無關：出勤統計表逐一點員工時不再每人重抓。
 * saveRuleConfig 成功後清掉；失敗不快取（下次再試）。
 */
let ruleVersionsCache: Promise<RuleConfigVersion[]> | null = null;
export function getRuleConfigVersionsCached(): Promise<RuleConfigVersion[]> {
  if (!ruleVersionsCache) {
    const p = getRuleConfigVersions();
    ruleVersionsCache = p;
    p.catch(() => {
      if (ruleVersionsCache === p) ruleVersionsCache = null;
    });
  }
  return ruleVersionsCache;
}
export function invalidateRuleConfigVersions() {
  ruleVersionsCache = null;
}

/**
 * 拿掉由系統依法規帶入的部分（勞健保費率與級距、勞退分級表）：API 讀出來的規則含這些，但不屬於公司設定，
 * 畫面不給改、存檔也不送（2026-12-24）。純函式。
 */
export function withoutStatutoryRules<T extends object>(config: T): T {
  const { insurance: _insurance, pension, ...rest } = config as Record<string, unknown>;
  if (!pension || typeof pension !== "object") return rest as T;
  const { wageBrackets: _brackets, ...keep } = pension as Record<string, unknown>;
  return (Object.keys(keep).length > 0 ? { ...rest, pension: keep } : rest) as T;
}

/**
 * opts.effectiveFrom："now" = 今天、undefined/不傳 = 後端預設下個月1號、"YYYY-MM-DD" = 指定生效日。
 * opts.baseVersion：畫面載入時的最大版號；寫入時已有更新的版本 → 409 rule_config_changed。
 */
export async function saveRuleConfig(config: RuleConfig, opts?: { effectiveFrom?: string; baseVersion?: number }) {
  try {
    return await apiFetch<{ id: string; version: number; effectiveFrom: string }>("/rule-config", {
      method: "PUT",
      body: JSON.stringify({ ...withoutStatutoryRules(config), effectiveFrom: opts?.effectiveFrom, baseVersion: opts?.baseVersion }),
    });
  } finally {
    // 不論成敗都清（失敗也可能其實已寫入），下次出勤統計表重抓版本清單。
    invalidateRuleConfigVersions();
  }
}

/* ---------------------------------------------------------- 行事曆 / 假日表 --- */

/** regular_leave＝例假、rest_day＝休息日（一例一休，2026-10-17）。 */
export type CalendarDayType = "workday" | "rest_day" | "regular_leave" | "fixed_holiday";

export interface CalendarDay {
  id: string;
  date: string;
  day_type: CalendarDayType;
  label: string | null;
  source: string;
}

/**
 * GET /calendar?year= 的外殼由另一位 agent 同步開發的 API 決定；做防禦性正規化，
 * 容忍對方回傳裸陣列或 { days: [...] } 兩種外殼，頁面一律拿到 { days: CalendarDay[] }。
 * 若實際回應形狀不同（例如欄位是 dayType 而非 day_type），需回頭調整這個函式。
 */
export async function getCalendar(year: number): Promise<{ days: CalendarDay[] }> {
  const res = await apiFetch<{ days: CalendarDay[] } | CalendarDay[]>(`/calendar?year=${year}`);
  return { days: Array.isArray(res) ? res : (res?.days ?? []) };
}

/** HR 專用：覆寫指定日期的 day_type／label（單日或多日一次送）。 */
export function putCalendarDays(
  days: { date: string; dayType: CalendarDayType; label?: string | null }[],
) {
  return apiFetch<unknown>("/calendar/days", {
    method: "PUT",
    body: JSON.stringify({ days }),
  });
}

/** HR 專用：批次產生週末＋國定假日；不帶 holidays 時套用該年度內建清單。 */
export function generateCalendar(body: { year: number; holidays?: { date: string; label: string }[] }) {
  return apiFetch<{ generated: number; imported: number; skipped: number; weekendHolidays?: number }>("/calendar/generate", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export interface HeadcountReport {
  total: number;
  byStatus: Record<string, number>;
  byRole: Record<string, number>;
  byDept: { deptId: string | null; count: number }[];
}

export interface AttendanceReportRow {
  employeeId: string;
  employeeName: string;
  workedMinutes: number;
  lateDays: number;
  lateMinutes: number;
  overtimeMinutes: number;
  nightMinutes: number;
  presentDays: number;
}

export interface AttendanceReport {
  rows: AttendanceReportRow[];
}

export interface PayrollReportRow {
  employeeId: string;
  employeeName: string;
  base: number;
  overtimePay: number;
  nightPay: number;
  attendanceBonus: number;
  allowances: number;
  gross: number;
  laborInsurance: number;
  healthInsurance: number;
  pensionVoluntary: number;
  advance: number;
  totalDeductions: number;
  expenses: number;
  net: number;
  status: string;
}

export interface PayrollReport {
  rows: PayrollReportRow[];
  total: { gross: number; totalDeductions: number; expenses: number; net: number };
}

/** 引擎 PayslipResult 存進 payslips.breakdown 的部分欄位（薪資明細表用）。 */
export interface PayslipBreakdown {
  /** 調薪中（2026-11-17）：本薪列顯示 prevBase，另列調薪差額 diff（base＝新本薪）。 */
  salaryRaise?: { prevBase: number; newBase: number; diff: number; since?: string };
  allowances?: number;
  /** 時薪制給薪假工資（含特休日出勤補足；已含在 gross，2026-12-15）。只有時薪制有才帶。 */
  hourlyLeavePay?: number;
  /** hourlyLeavePay 裡「特休日出勤補足」的部分。 */
  ptoWorkTopUp?: number;
  /** 課稅補發（前期更正，已含在 gross）；本期沒有加減項就不帶。工資清冊「課稅補發」欄用。 */
  adjustmentEarnings?: number;
  laborInsurance?: number;
  healthInsurance?: number;
  /** 法定勞健保的計算依據（2026-12-24）；畫面只用計費日數。 */
  insuredSalary?: { laborDays?: number; healthCharged?: boolean };
  /** 勞退提繳日數（月中到職／離職才有；2026-12-24）。 */
  pensionDays?: number;
  pensionVoluntary?: number;
  advance?: number;
  totalDeductions?: number;
  expenses?: number;
  net?: number;
  attendanceDeduction?: number;
  compTimeMinutes?: number;
  /** 本次計算採用的基準時薪（明示 hourlyWage 或 baseSalary÷除數）；舊資料沒有此欄。 */
  hourlyWage?: number;
  /** 請假扣款（正值） = Σ請假分鐘÷60×時薪×deductRate；舊資料沒有此欄。 */
  leaveDeduction?: number;
  /** 遲到早退扣款（正值）；僅 leave_deduction.lateEarly.enabled 時計，否則 0；舊資料沒有此欄。 */
  lateEarlyDeduction?: number;
  lines?: { label: string; amount: number }[];
  /** 逐假別請假彙總（天數＋扣款／給薪金額；2026-12-27，舊薪資單沒有）。 */
  leaveSummary?: Array<{
    code: string; name?: string; minutes: number; hours: number; days: number;
    deductRates: number[]; deduction: number; paidAmount: number;
  }>;
  overtimeSegments?: { when: string; multiplier: number; hours: number; amount: number }[];
}

export interface LeaveReportSummaryRow {
  kind: string;
  status: string;
  count: number;
  hours: number;
}

export interface LeaveReportDetailRow {
  employeeId: string;
  employeeName: string;
  kind: string;
  status: string;
  hours: number;
  startAt: string;
  endAt: string;
}

export interface LeaveReport {
  rows: LeaveReportSummaryRow[];
  details: LeaveReportDetailRow[];
}

export function getHeadcountReport() {
  return apiFetch<HeadcountReport>("/reports/headcount");
}

export function getAttendanceReport(params: { from: string; to: string; deptId?: string }) {
  const qs = new URLSearchParams({ from: params.from, to: params.to });
  if (params.deptId) qs.set("deptId", params.deptId);
  return apiFetch<AttendanceReport>(`/reports/attendance?${qs.toString()}`);
}

export function getPayrollReport(period: string) {
  return apiFetch<PayrollReport>(`/reports/payroll?period=${encodeURIComponent(period)}`);
}

export function getLeaveReport(params: { from: string; to: string }) {
  const qs = new URLSearchParams({ from: params.from, to: params.to });
  return apiFetch<LeaveReport>(`/reports/leave?${qs.toString()}`);
}

export interface AiReportSummaryResponse {
  summary: string;
  model: string;
  context: unknown;
}

export interface AiAskResponse {
  answer: string;
  model: string;
  scope: "tenant" | "self";
}

export function generateAiReportSummary(body: {
  from: string;
  to: string;
  period: string;
  deptId?: string;
}) {
  return apiFetch<AiReportSummaryResponse>("/ai/report-summary", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export function askAiQuestion(body: { question: string; from: string; to: string; period: string }) {
  return apiFetch<AiAskResponse>("/ai/ask", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

/* ------------------------------------------------------- 報銷（模組三） */

export interface ExpenseCategory {
  id: string;
  code: string;
  name: string;
  /** 'reimbursement' 實報實銷（非所得）／'allowance' 定額補貼（屬薪資所得）。 */
  nature: "reimbursement" | "allowance";
  requires_receipt: boolean;
  cross_check_attendance: boolean;
  /** true = 本類別的報銷必須綁一張已核准的出差單（模組三第 2 條的閘門）。 */
  requires_trip_approval: boolean;
  monthly_cap: string | null;
  active: boolean;
}

export interface ExpenseClaim {
  id: string;
  employee_id: string;
  category_id: string;
  nature: "reimbursement" | "allowance";
  amount: string;
  incurred_on: string;
  period: string;
  note: string | null;
  status: string;
  status_reason: string | null;
  settlement_id: string | null;
  /** 綁定的出差單與預支；`trip`／`advance` 是 API 附的摘要（讀不到＝null，舊 API 缺席）。 */
  trip_request_id?: string | null;
  advance_id?: string | null;
  trip?: import("./advance-view").AdvanceRequestInfo | null;
  advance?: import("./advance-view").AdvanceLike | null;
}

export interface ExpenseReview {
  period: string;
  claimCount: number;
  reimbursementTotal: number;
  allowanceTotal: number;
  issues: {
    missingReceipt: Array<{ claimId: string; employeeId: string; amount: number }>;
    overCap: Array<{ employeeId: string; categoryId: string; total: number; cap: number }>;
    attendanceMismatch: Array<{
      claimId: string;
      employeeId: string;
      incurredOn: string;
      amount: number;
      overtimeMinutes: number | null;
      hint: string;
    }>;
    /** 綁的出差單沒核准（簽核中／駁回／撤回）的憑證（2026-10-16；舊 API 沒有）。 */
    /** 綁的出差單註記了公司代刷車票（I-14；舊 API 沒有）：確認沒有重複報同一張票。 */
    companyPaidTicket?: Array<{ claimId: string; employeeId: string; incurredOn: string; amount: number; tripRequestId: string; ticket: string }>;
    tripNotApproved?: Array<{
      claimId: string;
      employeeId: string;
      incurredOn: string;
      amount: number;
      tripRequestId: string;
      hint: string;
    }>;
  };
}

export interface ExpenseSettlement {
  id: string;
  period: string;
  status: string;
  reimbursement_total: string;
  allowance_total: string;
  claim_count: number;
  note: string | null;
  settled_at: string | null;
}

export function getExpenseCategories() {
  return getDirectoryCached<{ categories: ExpenseCategory[] }>("/expense-categories");
}

export function upsertExpenseCategory(body: {
  id?: string;
  code?: string;
  name: string;
  nature?: "reimbursement" | "allowance";
  requiresReceipt?: boolean;
  crossCheckAttendance?: boolean;
  requiresTripApproval?: boolean;
  monthlyCap?: number;
  active?: boolean;
}) {
  return apiFetch<{ category: { id: string; code: string; nature: string } }>(
    "/expense-categories",
    { method: "PUT", body: JSON.stringify(body) },
  );
}

export function getExpenseClaims(params: { period?: string; employeeId?: string; status?: string } = {}) {
  const q = new URLSearchParams();
  if (params.period) q.set("period", params.period);
  if (params.employeeId) q.set("employeeId", params.employeeId);
  if (params.status) q.set("status", params.status);
  const qs = q.toString();
  return apiFetch<{ claims: ExpenseClaim[] }>(`/expenses${qs ? `?${qs}` : ""}`);
}

/**
 * HR／會計退件（PATCH /expenses/:id，status=rejected＋原因；API 早就支援，2026-11-09 才有按鈕）。
 * 409：already_settled（已月結）／advance_settled（綁的預支已核銷）／period_closed（該期已發薪鎖定）。
 */
export function rejectExpenseClaim(id: string, reason: string) {
  return apiFetch<{ id: string }>(`/expenses/${id}`, {
    method: "PATCH",
    body: JSON.stringify({ status: "rejected", statusReason: reason }),
  });
}

/** 月結前的審視清單：缺憑證、超月限額、報銷 × 出勤不符。 */
export function getExpenseReview(period: string) {
  return apiFetch<ExpenseReview>(`/expense-settlements/${period}/review`);
}

export function settleExpenses(period: string, note?: string) {
  return apiFetch<{
    period: string;
    settlementId: string;
    claimCount: number;
    reimbursementTotal: number;
    allowanceTotal: number;
  }>(`/expense-settlements/${period}/settle`, {
    method: "POST",
    body: JSON.stringify({ note: note ?? null }),
  });
}

export interface ExpenseAttachment {
  id: string;
  fileName: string;
  sizeBytes: number;
  contentType: string | null;
  contentHash: string | null;
  url: string | null;
}

/** 某筆報銷的憑證（含短效期 signed URL）。 */
export function getExpenseAttachments(claimId: string) {
  return apiFetch<{ attachments: ExpenseAttachment[] }>(`/expenses/${claimId}/attachments`);
}

export function getExpenseSettlements(period?: string) {
  return apiFetch<{ settlements: ExpenseSettlement[] }>(
    `/expense-settlements${period ? `?period=${period}` : ""}`,
  );
}

/* --------------------------------------------- 公告版本與簽收（模組二） */

export interface AnnouncementVersion {
  id: string;
  announcement_id: string;
  version_no: number;
  title: string;
  body: string;
  audience: string;
  change_type: "initial" | "amendment" | "annual_rollover";
  change_note: string | null;
  effective_from: string | null;
  effective_to: string | null;
  requires_signature: boolean;
  is_adverse_change: boolean;
  content_hash: string | null;
  created_at: string;
}

export interface AnnouncementAck {
  id: string;
  employee_id: string;
  kind: "consent_to_change" | "accept_on_hire";
  viewed_at: string | null;
  signed_at: string | null;
  signature_sheet_id: string | null;
  note: string | null;
}

export function getAnnouncementVersions(id: string) {
  return apiFetch<{ versions: AnnouncementVersion[] }>(`/announcements/${id}/versions`);
}

/** HR 登錄紙本簽署。signedAt 是實際簽署日，掃描檔上看不出來，必須人工輸入。 */
export function recordPaperSignature(
  versionId: string,
  body: { employeeId: string; kind?: "consent_to_change" | "accept_on_hire"; signedAt?: string; note?: string },
) {
  return apiFetch<{ acknowledgement: AnnouncementAck }>(
    `/announcement-versions/${versionId}/acknowledge`,
    { method: "POST", body: JSON.stringify(body) },
  );
}

export interface SignatureSheet {
  id: string;
  sheetNo: number;
  fileName: string;
  sizeBytes: number;
  contentHash: string | null;
  note: string | null;
  uploadedAt: string;
  url: string | null;
  /** 員工看不看得到這份；null／沒有＝後端未支援。 */
  employeeVisible?: boolean | null;
}

export function getSignatureSheets(versionId: string) {
  return apiFetch<{ sheets: SignatureSheet[] }>(`/announcement-versions/${versionId}/sheets`);
}

/** 補簽後上傳新的掃描檔（加一份，不覆蓋舊的）。 */
export async function uploadSignatureSheet(versionId: string, file: File, note?: string, employeeVisible = false) {
  const dataBase64 = await new Promise<string>((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(",")[1] ?? "");
    r.onerror = () => reject(new Error("讀取檔案失敗"));
    r.readAsDataURL(file);
  });
  return apiFetch<{ id: string; sheetNo: number }>(
    `/announcement-versions/${versionId}/sheets`,
    {
      method: "POST",
      body: JSON.stringify({
        fileName: file.name,
        contentType: file.type || "application/octet-stream",
        dataBase64,
        note: note ?? undefined,
        employeeVisible,
      }),
    },
  );
}

/* ------------------------------------------ 員工預支（模組三第 2、3 條） */

export interface Advance {
  id: string;
  /** 'trip' 出差預支 ｜ 'petty_cash' 零用金預支 —— 同一張表，同一條流程。 */
  kind: "trip" | "petty_cash";
  /** 授權來源的申請單（business_trip 或 petty_cash）。 */
  request_id: string;
  employee_id: string;
  amount: string;
  /** 'requested' 核准未撥款 ｜ 'paid' 已撥款未核銷 ｜ 'settled' ｜ 'cancelled' */
  status: string;
  payout_channel: string | null;
  paid_at: string | null;
  paid_by_emp_id: string | null;
  actual_total: string | null;
  /** actualTotal − amount。正＝公司補給員工；負＝員工應退。核銷時凍結。 */
  balance: string | null;
  balance_handling: string | null;
  recovery_period: string | null;
  settled_at: string | null;
  note: string | null;
  created_at: string;
}

export function getAdvances(params: { status?: string; employeeId?: string } = {}) {
  const q = new URLSearchParams();
  if (params.status) q.set("status", params.status);
  if (params.employeeId) q.set("employeeId", params.employeeId);
  const qs = q.toString();
  return apiFetch<{ advances: Advance[] }>(`/advances${qs ? `?${qs}` : ""}`);
}

/** 已撥款但尚未核銷 —— 公司對員工的未結債權，離職結算要扣回的依據。 */
export function getOutstandingAdvances() {
  return apiFetch<{
    advances: Array<Advance & { daysOutstanding: number | null; overdue: boolean }>;
    count: number;
    total: number;
    /** 逾期天數門檻，取自 expense_settings（預設 30）。 */
    overdueDays: number;
  }>("/advances/outstanding");
}

/** 撥款。payoutChannel 必填 —— 現金撥款尤其要留痕。 */
/** 管理員作廢預支（測試資料／誤開單；必填原因，留稽核）。已撥款的要註明款項是否已收回。 */
export function voidAdvance(id: string, reason: string, moneyRecovered?: boolean) {
  return apiFetch<{ id: string; status: string }>(`/advances/${id}/void`, {
    method: "POST",
    body: JSON.stringify({ reason, ...(moneyRecovered === undefined ? {} : { moneyRecovered }) }),
  });
}

export function payAdvance(
  id: string,
  body: { payoutChannel: "cash" | "transfer"; note?: string },
) {
  return apiFetch<{ id: string; status: string }>(`/advances/${id}/pay`, {
    method: "POST",
    body: JSON.stringify(body),
  });
}


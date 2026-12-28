/**
 * Typed ESS API calls. Shapes mirror the @hr/api responses exactly
 * (see apps/api/src/routes/{tenant,punch,announcements,requests,leave-types}.ts).
 */
import { apiFetch } from "./api-client";
import { getDirectoryCached } from "./directory-cache";
import { prepareUploadFile } from "./upload-prep";
import type { DinnerPrompt } from "./dinner-prompt";
import type { RequestVehicleBooking } from "./admin-api";
import type {
  PlanProjectItem,
  PlanTodo,
  WorkLog,
  WorkLogItem,
  WorkPlan,
  WorklogInterview,
  WorklogProject,
  WorklogPrompt,
  WorklogStatus,
} from "./worklog";

export interface Branding {
  primaryColor?: string;
  appName?: string;
  logoUrl?: string;
}

export interface Me {
  id: string;
  name: string;
  role: string;
  deptId: string | null;
  empNo: string | null;
  status: string;
  email: string | null;
  /** 身分類別（employees.employment_type）；舊版 API 沒有這個欄位，讀取要 optional。 */
  employmentType?: string | null;
  /**
   * 可見的 ESS 分頁 key 清單（tenants.features.essTabs[employment_type]）；
   * null／undefined＝全部可見。過濾邏輯在 lib/ess-tabs.ts。
   */
  essTabs?: string[] | null;
  /** 所屬公司（migration 0072；沒設定或舊 API＝null）。 */
  companyId?: string | null;
  companyName?: string | null;
  /** 是否為任一部門主管（後端可選欄位；沒有時前端改用「待我簽核」筆數判斷）。 */
  isManager?: boolean;
  mustChangePassword?: boolean;
  /** 員工個人功能開關（2026-10-13；舊 API 沒有，讀取要 optional）。wfhPunch＝可勾「在家上班」打卡。 */
  features?: { wfhPunch?: boolean; noNightPremium?: boolean; skipLateReason?: boolean } | null;
  /** 2026-12-24 時薪／兼職人員：月表與打卡紀錄頁預設只列有紀錄的日子。舊 API 沒有＝false。 */
  sparseDays?: boolean;
  /** 個人預設班別（null＝依公司規則／彈性上班）。 */
  defaultShift?: { id: string; name: string; start: string; end: string } | null;
  /** 看得到集團財務（2026-10-26；老闆／platform_admin／授權 HR）。舊 API 沒有。 */
  canSeeGroupFinancials?: boolean;
  /** 能授權別人「可看集團財務」（老闆／platform_admin）。舊 API 沒有。 */
  canGrantGroupFinancials?: boolean;
  /** 看得到首頁集團總覽與本年收入／毛利率（2026-10-27；只有在職 platform_admin）。舊 API 沒有。 */
  canSeeGroupOverview?: boolean;
}

/** The caller's own employee profile; used to detect HR admins in the ESS. */
export function getMe() {
  return apiFetch<Me>("/me");
}

// 角色判定收斂到 lib/roles.ts；此處 re-export 維持既有 import 相容。
export { isAdminRole } from "./roles";

export interface BrandingResponse {
  branding: Branding | null;
  features: Record<string, unknown> | null;
}

export interface PunchRecord {
  id: string;
  tenant_id: string;
  employee_id: string;
  punch_at: string;
  type: "in" | "out";
  source: string | null;
  lat: number | null;
  lng: number | null;
  device_id: string | null;
  /** 在家上班打卡（2026-10-13；DB 未套 0068 時不會有這欄）。 */
  wfh?: boolean;
  /** 2026-10-15：GET /punch/today 併進來的前一天上班卡（跨午夜仍在上班中）；只有那一列有。 */
  carry_over?: boolean;
}

export interface PunchTodayResponse {
  records: PunchRecord[];
  status: "working" | "off";
  /** 2026-10-17 晚餐勾選提示（上班中才有；舊 API 沒有這欄）。見 lib/dinner-prompt.ts。 */
  dinnerPrompt?: DinnerPrompt | null;
  /** 2026-12-07 工作日誌／每週計畫提示（舊 API 沒有這欄）；讀取經 lib/worklog.ts 的 worklogPromptOf。 */
  worklogPrompt?: WorklogPrompt | null;
  /** 依優先序的全部提示（最後機會在前；worklogPrompt＝第一個）。舊 API 沒有；讀取經 worklogPromptsOf。 */
  worklogPrompts?: WorklogPrompt[];
}

export interface PunchResult {
  id: string;
  type: "in" | "out";
  punchAt: string;
  /** 以下為 2026-09 新版 POST /punch 才回的欄位（舊 API 沒有，讀取要 optional）。 */
  source?: string | null;
  lat?: number | null;
  lng?: number | null;
  deviceId?: string | null;
  /** 完整的 punch_records 列，讓首頁可以樂觀更新今日紀錄再對齊 GET /punch/today。 */
  record?: PunchRecord;
  /** 2026-10-11：遲到上班卡附了理由時，伺服器寫下的遲到說明。 */
  lateReport?: { id: string; lateMinutes: number };
  /** 這筆是否記為在家上班（2026-10-13）。 */
  wfh?: boolean;
  /** 下班卡勾的晚餐（2026-10-17；沒問到＝null）。 */
  dinnerTaken?: boolean | null;
  /** 2026-10-26：同一個 clientRequestId 的重送，伺服器回原本那筆（HTTP 200），沒有新增。 */
  deduplicated?: boolean;
  /**
   * 2026-11 加班事前核准制：今天的打卡落在需要核准加班單的日子、卻沒有已核准的加班單（打卡照常成功）。
   * 舊 API 沒有這欄；讀取一律經 lib/overtime-approval.ts 的 overtimeNoticeOf（容忍缺欄位／kind 不認得）。
   */
  overtimeNotice?: { kind: "unapproved_overtime_day" | "regular_leave_day"; dayType: string; message: string };
  /**
   * 2026-12-07 工作日誌／每週計畫提示（打卡已成功才有；舊 API 或計算失敗＝沒這欄）。
   * 讀取一律經 lib/worklog.ts 的 worklogPromptOf（容忍缺欄位／kind 不認得）。
   */
  worklogPrompt?: WorklogPrompt | null;
  /** 依優先序的全部提示（最後機會在前；worklogPrompt＝第一個）。舊 API 沒有；讀取經 worklogPromptsOf。 */
  worklogPrompts?: WorklogPrompt[];
}

/**
 * POST /punch 的 `400 late_reason_required`（2026-10-11）：當天第一張上班卡遲到卻沒帶理由。
 * 伺服器不寫打卡，回遲到分鐘、門檻（彈性 10:00／班別上班時間）、打卡時間（HH:MM）與上班日。
 */
export interface LateReasonRequired {
  lateMinutes: number;
  threshold: string | null;
  punchTime: string;
  workDate: string;
}

/** 從 apiFetch 丟出的錯誤認出 late_reason_required；不是就回 null。 */
export function lateReasonRequiredOf(err: unknown): LateReasonRequired | null {
  if (!(err instanceof Error)) return null;
  const e = err as Error & { status?: number; code?: string; body?: unknown };
  if (e.status !== 400 || e.code !== "late_reason_required") return null;
  const body = (e.body ?? {}) as Record<string, unknown>;
  const lateMinutes = Number(body.lateMinutes);
  return {
    lateMinutes: Number.isFinite(lateMinutes) ? lateMinutes : 0,
    threshold: typeof body.threshold === "string" ? body.threshold : null,
    punchTime: typeof body.punchTime === "string" ? body.punchTime : "",
    workDate: typeof body.workDate === "string" ? body.workDate : "",
  };
}

/**
 * POST /punch 冷卻期內重複打卡 → `409 punch_too_soon`（伺服器端防呆，預設 1 秒）。
 * apiFetch 會把 status 與 error code 收進 Error（`[409] punch_too_soon`），這裡判斷用。
 */
export function isPunchTooSoon(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const status = (err as Error & { status?: number }).status;
  return status === 409 && err.message.includes("punch_too_soon");
}

export interface Announcement {
  id: string;
  tenant_id: string;
  title: string;
  body: string;
  audience: string | null;
  created_by: string | null;
  created_at: string;
  updated_at: string | null;
  /** 現行版指標（用來記錄查閱）。 */
  current_version_id: string | null;
  /** 現行版是否需簽收；只有需簽收的規章才記錄查閱。 */
  requires_signature: boolean;
  version_no: number | null;
  /** 我第一次查閱現行版的時間；null＝尚未查閱。舊 API 沒有這個欄位（undefined＝未知）。 */
  viewed_at?: string | null;
}

/**
 * 記錄自己查閱了某一版公告（只寫 viewed_at，伺服器只保留**第一次**）。
 *
 * 這是**被動的查閱紀錄，不是「勾選同意」**——客戶明確排斥後者。
 * 它證明「已發給且可取得」，滿足勞基法施行細則 §37 的揭示／發給義務。
 * 失敗不影響畫面，故呼叫端一律 catch 掉。
 */
export function recordAnnouncementView(versionId: string) {
  return apiFetch<{ acknowledgement: unknown }>(
    `/announcement-versions/${versionId}/acknowledge`,
    { method: "POST", body: JSON.stringify({}) },
  );
}

export type RequestStatus = "pending" | "approved" | "rejected" | "cancelled";
export type RequestKind =
  | "leave"
  | "ot"
  | "fix_punch"
  | "business_trip"
  /** 零用金預支（模組三第 3 條），走與出差預支相同的簽核管線。 */
  | "petty_cash"
  /** 在家工作（M2，2026-09-23）：只用 startAt／endAt／hours／reason；核准日無打卡以班表淨工時計。 */
  | "wfh"
  /** 公務車預約（2026-11-05）：只在 /ess/vehicles 建立（lib/vehicles-api.ts），請假申請頁的種類列不出現。 */
  | "vehicle_booking";

/**
 * 加班單超過月上限的標記明細（M1；services/overtime-cap.ts beyondCapCheck）。
 * 頂層是**送單時**的判定（累計基準＝已核准＋待簽，2026-09-23 起）；`atApproval` 是最終核准
 * 那一刻以「已核准（排除本單）＋本單」重算的結果（`beyond_cap` 旗標以它為準），舊單沒有。
 */
export interface BeyondCapDetail {
  approvedBeforeMinutes: number;
  /** 送單時本月待簽加班單分鐘；2026-09-23 之前送的單沒有這個欄位。 */
  pendingBeforeMinutes?: number;
  requestedMinutes: number;
  capMinutes: number;
  beyondCap?: boolean;
  beyondCapMinutes?: number;
  atApproval?: {
    approvedBeforeMinutes: number;
    pendingBeforeMinutes: number;
    requestedMinutes: number;
    capMinutes: number;
    beyondCap: boolean;
    beyondCapMinutes: number;
    /** 核准時間（ISO）。 */
    at: string;
  } | null;
}

export interface LeaveRequest {
  id: string;
  tenant_id: string;
  employee_id: string;
  kind: RequestKind;
  leave_type_id: string | null;
  start_at: string;
  end_at: string;
  hours: number | null;
  reason: string | null;
  status: RequestStatus;
  current_step: number;
  created_at: string;
  /* ── 以下皆為 optional：舊 API／舊列缺席時前端要優雅退化 ─────────────── */
  /** 逐日切段（請假多日、補卡 `type`）。 */
  segments?: LeaveSegment[] | null;
  /** 加班給付方式。 */
  payout?: "pay" | "comp_time" | null;
  /** 公出／出差。 */
  trip_type?: "outing" | "business_trip" | null;
  location?: string | null;
  remark?: string | null;
  trip_scope?: "local" | "domestic_intercity" | "overseas" | string | null;
  estimated_cost?: string | number | null;
  advance_requested?: string | number | null;
  agent_name?: string | null;
  /** 公務車預約摘要（kind vehicle_booking 才有；snake_case 沿用 GET /requests 慣例）。 */
  vehicle_booking?: RequestVehicleBooking | null;
  /** GET /requests?scope=mine 的 enrich 欄位（2026-09 新版 API 才有）。 */
  employee_name?: string | null;
  leave_type_name?: string | null;
  requires_attachment?: boolean | null;
  attachment_count?: number | null;
  total_steps?: number | null;
  /** 目前關卡第一位候選簽核人（相容欄位）。 */
  current_approver_emp_id?: string | null;
  /** 相容欄位：多人用「／」串、HR 關前綴「HR 覆核：」；有 `current_approver_names` 時優先用它組字。 */
  current_approver_name?: string | null;
  /* ── 多級簽核（2026-09-22）：同一關可有多位候選（任一人簽即過），舊 API 沒回時退回上面兩欄 ── */
  /** 目前關卡全部候選簽核人。 */
  current_candidate_emp_ids?: string[];
  /** 與 `current_candidate_emp_ids` 同序的姓名。 */
  current_approver_names?: string[];
  /** 目前關卡種類：manager｜hr｜list｜fallback｜hr_admin；`hr` 時畫面加註「（HR 覆核）」。 */
  current_step_kind?: string;
  /** 最後一次簽核決定的意見（駁回理由）與時間。 */
  decision_comment?: string | null;
  decided_at?: string | null;
  /** 整條簽核鏈（依 step_order；GET /requests 與 /requests/pending-approvals 每列都帶，舊 API 沒回 → 缺席）。 */
  steps?: RequestStepRow[] | null;
  /* ── 月加班上限（M1，2026-09-23）：kind=ot 送單時累計超過上限即標記「超過月上限，另行給付」 ── */
  beyond_cap?: boolean;
  beyond_cap_detail?: BeyondCapDetail | null;
  /** 法定假：事件日期、會不會拆成事假、員工確認了沒（請假單才有）。 */
  statutory_info?: import("./statutory-request-info").StatutoryRequestInfo | null;
}

/**
 * 列表列上的一關（API request-enrich.ts 的 EnrichedStep，欄位 snake_case）。
 * 注意：POST /requests 201 回應的 steps（見 CreateRequestResult）是 camelCase 的另一個形狀，別混用。
 */
export interface RequestStepRow {
  step_order: number;
  /** 已簽的關＝實際簽的人；pending 關＝第一位候選。 */
  approver_emp_id: string;
  /** `approver_emp_id` 的姓名；查不到（已刪除員工等）為 null。 */
  approver_name: string | null;
  candidate_emp_ids: string[];
  candidate_names: string[];
  /** 關卡來源：manager｜hr｜list｜fallback｜hr_admin；舊列 null。 */
  kind: string | null;
  /** pending｜approved｜rejected。 */
  decision: string;
  /** 簽核者在這一關加註的意見（核准選填、駁回必填）；沒填 null。 */
  comment: string | null;
  acted_at: string | null;
}

export interface LeaveType {
  id: string;
  tenant_id: string;
  code: string;
  name: string;
  paid: boolean;
  /** 核准前是否須附憑證（例如病假須附診所收據）。舊版 API 沒有這個欄位，讀取要 optional。 */
  requiresAttachment?: boolean;
  /** HR 指定的法定假別種類；null＝沒指定（只認內建代碼與精確名稱）；舊 API 缺席。 */
  statutoryKind?: import("@hr/rules").StatutoryLeaveKind | null;
  /** 扣薪比例 0–1（字串）；null＝依 paid 推算。顯示給薪用。 */
  deduct_rate?: string | null;
  /** 公司自訂假別（sql/0204）；舊 API 缺席。 */
  isCustom?: boolean;
  quotaPeriod?: "month" | "year" | null;
  quotaDays?: number | null;
  color?: string | null;
  note?: string | null;
  created_at: string;
}

/** 補卡段的卡別；與 API routes/requests.ts 的 PUNCH_SEGMENT_TYPES／punch_records.type 同一組值。 */
export type PunchSegmentType = "in" | "out" | "break_in" | "break_out" | "outing_in" | "outing_out";

export interface LeaveSegment {
  date: string;
  startTime: string;
  endTime: string;
  hours: number;
  /**
   * 補卡（fix_punch）用：補的是哪一種卡；其他種類不帶。ESS 表單只送 in／out，
   * 但 API 也收休息／外出對（匯入），顯示端要全部認得。
   */
  type?: PunchSegmentType;
  /** 上班補卡（2026-12-24，API 寫入）：submission＝送出當下的時間；backfill＝事後補卡，員工填寫。舊單沒有。 */
  timeSource?: "submission" | "backfill";
  lateReason?: string;
  lateMinutes?: number;
}

export interface CreateRequestBody {
  kind: RequestKind;
  leaveTypeId?: string;
  /** 婚假、喪假、產檢假、陪產假的事件日期 YYYY-MM-DD（同一天算同一次事件）。 */
  statutoryEventDate?: string;
  /** 往生者與員工的關係（喪假必填；@hr/rules BEREAVEMENT_RELATION_OPTIONS）。 */
  bereavementRelation?: string;
  /** 員工已看過「超過法定額度怎麼拆、扣多少」並確認。 */
  acknowledgeStatutorySplit?: boolean;
  /** 確認時畫面上顯示的拆分時數；跟 API 現在算的不同會再回一次說明。 */
  acknowledgedSplitHours?: number;
  startAt: string;
  endAt: string;
  hours?: number;
  reason?: string;
  segments?: LeaveSegment[];
  // 表單延伸欄位
  agentName?: string;
  /** 上班補卡遲到時的理由（API 判斷需要而沒帶 → 400 late_reason_required）。 */
  lateReason?: string;
  payout?: "pay" | "comp_time";
  tripType?: "outing" | "business_trip";
  location?: string;
  remark?: string;
  // ── 出差申請（模組三第 2 條）────────────────────────────────────────
  /** 出差範圍。用下拉而非讓系統從 location 猜文字。 */
  tripScope?: "local" | "domestic_intercity" | "overseas";
  /** 預估此趟總花費，供簽核者判斷。 */
  estimatedCost?: number;
  /** 申請預支金額。核准後由系統開出一筆預支，HR 撥款後才拿得到錢。 */
  advanceRequested?: number;
  /** 公司代刷車票註記（例「高鐵台北－左營」）。 */
  companyPaidTicket?: string;
}

/* ------------------------------------------------ punches / balances / 班別 */

export interface PunchHistoryRecord {
  id: string;
  punch_at: string;
  type: "in" | "out";
  source: string | null;
}

export function getPunchRecords(from?: string, to?: string) {
  const params = new URLSearchParams();
  if (from) params.set("from", from);
  if (to) params.set("to", to);
  // 修 bug：員工端一律只看自己。API 的 isHr 分支過去只在帶 employeeId 時才過濾，
  // 導致 hr_admin/platform_admin 在這支員工自己的打卡紀錄頁反而看到全公司資料。
  params.set("mine", "1");
  const qs = params.toString();
  return apiFetch<{ records: PunchHistoryRecord[] }>(`/punch${qs ? `?${qs}` : ""}`);
}

export interface LeaveBalance {
  id: string;
  leave_type_id: string;
  /** ＝period_start 的年；週年制（W1）後保留給舊讀點。 */
  year: number;
  entitled: number | string;
  used: number | string;
  deferred: number | string;
  /* ── 特休週年制（W1，2026-09-23）：餘額桶期間與來源；舊 API 沒回時缺席，畫面退回顯示 year ── */
  period_start?: string;
  period_end?: string;
  source?: "manual" | "auto" | "migrated" | string;
  note?: string | null;
}

/**
 * 我的假別額度（ESS 專用；後台用 admin-api 的 getLeaveBalancesAdmin）。一律帶 `scope=mine`：
 * HR／會計帳號在員工端也只拿自己的桶——請假表單的「剩餘時數」才不會拿到別人的額度。
 */
/** 我的補休帳可用時數（GET /comp-time?scope=mine，Σ earned − Σ used；小時）。 */
export function getMyCompTime() {
  return apiFetch<{ balance: number }>("/comp-time?scope=mine");
}

export function getLeaveBalances() {
  // dailyRegularHours：1 天 ＝ 幾小時（規則參數，預設 8），只給畫面把小時顯示成「天＋時」用
  // （lib/leave-duration.ts）；balances 的數字仍是小時。舊版 API 沒有這欄 → 缺席時用 8。
  // menstrualMergedByBucket：生理假超過全年 3 日併入病假的時數（病假桶 id → 小時；已含在該桶 used）。舊 API 缺席。
  return apiFetch<{ balances: LeaveBalance[]; dailyRegularHours?: number; menstrualMergedByBucket?: Record<string, number> }>(
    "/leave-balances?scope=mine",
  );
}

/** 本人生理假用量（GET /leave-balances/menstrual-usage；已核准＋簽核中，小時）。 */
export interface MenstrualUsage {
  month: string;
  /** 年度起迄（到職日週年或曆年）。 */
  yearStart: string;
  yearEnd: string;
  monthUsedHours: number;
  yearUsedHours: number;
  monthCapHours: number;
  yearThresholdHours: number;
  hoursPerDay: number;
}

export function getMenstrualUsage(date: string) {
  return apiFetch<MenstrualUsage>(`/leave-balances/menstrual-usage?date=${encodeURIComponent(date)}`);
}

export interface Shift {
  id: string;
  name: string;
  start_time: string;
  end_time: string;
  /** 休息分鐘數（請假時數計算用）；舊 API 沒有時視為 0。 */
  break_minutes?: number | null;
  /** 午休開始 `HH:MM`（請假時數避開午休用）；null／沒有＝依規則推（涵蓋 12:00 用 12:00）。 */
  break_start?: string | null;
  is_night_shift?: boolean | null;
  created_at?: string;
}

export function getShifts() {
  return getDirectoryCached<{ shifts: Shift[] }>("/shifts");
}

/* ------------------------------------------------- 行事曆（假日表）--- */

/** GET /calendar?year= 的一列：regular_leave（例假）、rest_day（休息日）、fixed_holiday（國定假日）、workday（補班）。 */
export interface CalendarDay {
  date: string;
  day_type: "regular_leave" | "rest_day" | "fixed_holiday" | "workday" | string;
  label: string | null;
}

/** 登入即可讀（非 HR 也可），請假多日切段時用來跳過假日。 */
export function getCalendar(year: number) {
  return apiFetch<{ year: number; days: CalendarDay[] }>(`/calendar?year=${year}`);
}

export function getBranding() {
  return apiFetch<BrandingResponse>("/api/tenant/branding");
}

export function getPunchToday() {
  return apiFetch<PunchTodayResponse>("/punch/today");
}

/**
 * POST /punch。錯誤（apiFetch 丟 Error）：400 `late_reason_required`（見 {@link lateReasonRequiredOf}）、
 * 409 `punch_too_soon`（{@link isPunchTooSoon}）、409 `period_closed`（當下所在的月份已發薪鎖定，
 * 顯示文字走 lib/period-closed.ts 的 describePeriodClosed）。
 */
export function postPunch(body: {
  type?: "in" | "out";
  source?: "gps" | "web";
  lat?: number;
  lng?: number;
  /** 沒有 lat/lng 時，定位失敗的原因（見 apps/api/src/routes/punch.ts querySchema）。 */
  geoStatus?: "denied" | "unavailable" | "timeout" | "unsupported";
  /** 遲到理由（當天第一張上班卡遲到時必填，1–500 字；沒遲到時伺服器不理會）。 */
  lateReason?: string;
  /** 在家上班（只有 me.features.wfhPunch 開通的員工能帶 true；否則 400 wfh_punch_not_enabled）。 */
  wfh?: boolean;
  /** 2026-10-17：下班卡勾的「今天有用公司晚餐」（只有顯示勾選框時才帶，見 lib/dinner-prompt.ts）。 */
  dinnerTaken?: boolean;
  /** 2026-10-26 打卡冪等：每次打卡一個請求 id，逾時重送沿用（同員工同 id 伺服器只寫一筆，重送回 200 原本那筆）。 */
  clientRequestId?: string;
}) {
  return apiFetch<PunchResult>("/punch", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export function getAnnouncements() {
  return apiFetch<{ announcements: Announcement[] }>("/announcements");
}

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

export interface NotificationQuery {
  status?: NotificationStatus;
  /** "mine"：HR 帳號在 ESS 也只看自己的通知（2026-09 新版 API；舊 API 忽略此參數）。 */
  scope?: "mine";
  /** 只要未讀。 */
  unread?: boolean;
  /** 分頁：從第幾則開始（上一頁回應的 nextOffset）。 */
  offset?: number;
}

/**
 * GET /notifications。相容舊呼叫法（只傳 status 字串）；新呼叫法傳物件
 * `{ status?, scope?: "mine", unread?, offset? }`。回應的 `nextOffset` 不是 null 就還有下一頁（一頁最多 1000 則）。
 */
export function getNotifications(opts?: NotificationStatus | NotificationQuery) {
  const query: NotificationQuery = typeof opts === "string" ? { status: opts } : (opts ?? {});
  const params = new URLSearchParams();
  if (query.status) params.set("status", query.status);
  if (query.scope) params.set("scope", query.scope);
  if (query.unread) params.set("unread", "1");
  if (query.offset) params.set("offset", String(query.offset));
  const qs = params.toString();
  // nextOffset：還有更舊的通知時是下一頁的 offset，否則 null（舊後端沒有這個欄位；見 lib/notification-paging）。
  return apiFetch<{ notifications: NotificationItem[]; nextOffset?: number | null }>(`/notifications${qs ? `?${qs}` : ""}`);
}

export function markNotificationRead(id: string) {
  return apiFetch<{ id: string; read: true }>(`/notifications/${id}/read`, {
    method: "POST",
    body: JSON.stringify({}),
  });
}

/**
 * GET /notifications/unread-count → `{ count }`（2026-09 新端點）。
 * 舊 API 回 404：呼叫端要 catch 並當作 0（徽章不顯示），不要擋頁面。
 */
export function getUnreadNotificationCount() {
  return apiFetch<{ count: number }>("/notifications/unread-count");
}

/** POST /notifications/read-all → `{ updated }`（2026-09 新端點；只標自己的）。 */
export function markAllNotificationsRead() {
  return apiFetch<{ updated: number }>("/notifications/read-all", {
    method: "POST",
    body: JSON.stringify({}),
  });
}

export interface RequestQuery {
  status?: RequestStatus;
  kind?: RequestKind;
  /** "mine"：HR 帳號在 ESS 也只看自己的單（2026-09 新版 API；舊 API 忽略此參數）。 */
  scope?: "mine";
}

/**
 * GET /requests。相容舊呼叫法（只傳 status 字串）；新呼叫法傳物件
 * `{ status?, kind?, scope?: "mine" }`。
 */
export function getRequests(opts?: RequestStatus | RequestQuery) {
  const query: RequestQuery = typeof opts === "string" ? { status: opts } : (opts ?? {});
  const params = new URLSearchParams();
  if (query.status) params.set("status", query.status);
  if (query.kind) params.set("kind", query.kind);
  if (query.scope) params.set("scope", query.scope);
  const qs = params.toString();
  return apiFetch<{ requests: LeaveRequest[] }>(`/requests${qs ? `?${qs}` : ""}`);
}

/** 本人待簽核的補卡單（打卡首頁「補卡待核准」用；AuthGate 預抓與首頁現抓共用同一個查詢）。 */
export function getMyPendingFixPunches() {
  return getRequests({ scope: "mine", status: "pending", kind: "fix_punch" });
}

/** POST /requests 的回應；除了 requestId 之外都是 2026-09 新版 API 才有的 optional 欄位。 */
export interface CreateRequestResult {
  requestId: string;
  /** 簽核流程來源（例如 "leave_type" / "department" / "none"），純顯示用。 */
  approvalSource?: string;
  /** 是否已通知第一關簽核者。 */
  notified?: boolean;
  /**
   * 簽核關卡（依 stepOrder 排序）；送出成功畫面用 steps[0] 的候選姓名（`candidateNames`，
   * 舊 API 沒回時退回 `approverName`）。多級簽核起每關可有多位候選（任一人簽即過）。
   */
  steps?: Array<{
    stepOrder: number;
    /** 第一位候選（相容欄位）。 */
    approverEmpId: string;
    approverName?: string | null;
    candidateEmpIds?: string[];
    candidateNames?: string[];
    /** manager｜hr｜list｜fallback｜hr_admin */
    kind?: string;
  }>;
  /**
   * M1：加班單超過月上限的判定（非加班單一律 null）；送出成功畫面可據此提示「超出部分另行給付」。
   * 對照 API routes/requests.ts 的 201 回應（services/overtime-cap.ts 的 BeyondCapResult）。
   */
  beyondCap?: {
    approvedBeforeMinutes: number;
    /** 本月待簽加班單分鐘（2026-09-23 起併入累計基準）。 */
    pendingBeforeMinutes?: number;
    requestedMinutes: number;
    capMinutes: number;
    beyondCap: boolean;
    beyondCapMinutes: number;
  } | null;
}

/** GET /requests/fix-punch-context：補卡表單規則（apps/api services/fix-punch-policy.ts）。 */
export interface FixPunchContext {
  date: string;
  today: string;
  inTimeSource: "submission" | "backfill";
  outDefault: string;
  outDefaultSource: "shift" | "punch_in" | "fallback";
}

export function getFixPunchContext(date: string) {
  return apiFetch<FixPunchContext>(`/requests/fix-punch-context?date=${encodeURIComponent(date)}`);
}

/* 打卡後宣導彈窗（apps/api routes/punch-notice.ts）。 */
export interface PunchNoticeInfo {
  show: boolean;
  title?: string;
  body?: string;
  version?: string;
}

export function getPunchNotice() {
  return apiFetch<PunchNoticeInfo>("/punch/notice");
}

export function ackPunchNotice(version: string, dismiss: boolean) {
  return apiFetch<{ ok: boolean }>("/punch/notice/ack", { method: "POST", body: JSON.stringify({ version, dismiss }) });
}

/* LINE 通知綁定（apps/api routes/line-binding.ts）。available=false＝環境變數沒設，整個功能不顯示。 */
export interface LineBindingStatus {
  available: boolean;
  bound: boolean;
  addFriendUrl: string | null;
  /** 公司有開 LINE 打卡提醒、而且會發給本人（未綁定時首頁提示用）；未開放時沒有這個欄位。 */
  remind?: boolean;
}

export function getLineBinding() {
  return apiFetch<LineBindingStatus>("/me/line-binding");
}

export interface LineBindCode {
  code: string;
  expiresAt: string;
  /** 開 LINE 並預填綁定碼的連結；查不到官方帳號 ID → null（改手動傳）。 */
  openUrl?: string | null;
}

export function createLineBindCode() {
  return apiFetch<LineBindCode>("/me/line-binding/code", { method: "POST", body: "{}" });
}

export function removeLineBinding() {
  return apiFetch<{ ok: boolean }>("/me/line-binding", { method: "DELETE" });
}

export function createRequest(body: CreateRequestBody) {
  return apiFetch<CreateRequestResult>("/requests", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export function cancelRequest(id: string) {
  // expenseClaims：公出／出差單撤回時，API 一併撤回綁定報銷的筆數（2026-10-17；其他單缺席）。
  return apiFetch<{ status: RequestStatus; expenseClaims?: { withdrawn: number; kept: number; failed?: boolean } }>(`/requests/${id}/cancel`, {
    method: "POST",
    body: JSON.stringify({}),
  });
}

/* ------------------------------------------------- 待我簽核（主管 ESS）--- */

/**
 * GET /requests/pending-approvals 的列：leave_requests 欄位＋伺服器附上的申請人／
 * 假別／附件數／關卡進度（非 HR 拿不到 GET /employees，名稱只能由這裡來）。
 */
export interface PendingApproval extends LeaveRequest {
  /** 預支低於建議門檻時＝門檻金額（I-14）。 */
  advance_below_threshold?: number | null;
  /** 公司代刷車票註記（I-14）。 */
  company_paid_ticket?: string | null;
  /** 簽核中的請假列：剩餘假摘要（API 批次附加；簽核人／HR 才有）。 */
  leaveBalance?: import("./leave-balance-summary").LeaveBalanceSummary | null;
  /** 簽核中的請假列：申請人各假別今年已請／剩餘（API 批次附加；本單假別 current=true）。 */
  leaveBalancesByType?: import("./leave-balance-summary").LeaveTypeBalanceEntry[] | null;
  /** 第一位候選（相容欄位）；`current_candidate_emp_ids`／`current_approver_names`／`current_step_kind` 自 LeaveRequest 繼承。 */
  current_approver_emp_id: string | null;
  employee_name: string | null;
  employee_emp_no: string | null;
  department_name: string | null;
  leave_type_name: string | null;
  attachment_count: number;
  total_steps: number;
  segments?: LeaveSegment[] | null;
  payout?: "pay" | "comp_time" | null;
  location?: string | null;
  remark?: string | null;
}

/** 「輪到我簽」的單；任何角色都可呼叫，沒有就是空陣列。 */
export function getPendingApprovals() {
  return apiFetch<{ requests: PendingApproval[] }>("/requests/pending-approvals");
}

/**
 * 「輪到我簽」的筆數（徽章用）：countOnly=1 → API 只回 `{ requests: [], count }`，不撈整批列。
 * web 與 api 分開部署：舊 API 不認得這個參數、照樣回整份清單而沒有 count → 退回 requests.length。
 */
export async function getPendingApprovalsCount(): Promise<number> {
  const res = await apiFetch<{ requests?: unknown[]; count?: number }>("/requests/pending-approvals?countOnly=1");
  return typeof res.count === "number" ? res.count : (res.requests?.length ?? 0);
}

/** 申請人確認待簽核的單怎麼拆；不帶 splitHours → API 回 409 附說明（statutory_split_confirm_required），不會寫入。 */
export function confirmStatutorySplit(id: string, splitHours?: number) {
  return apiFetch<{ confirmed: true; splitHours: number }>(`/requests/${id}/confirm-statutory-split`, {
    method: "POST",
    body: JSON.stringify(splitHours === undefined ? {} : { acknowledgeStatutorySplit: true, acknowledgedSplitHours: splitHours }),
  });
}

/** overLimitConsent：事假一年超過 14 日、或法定假期限／資料要確認時，簽核人的明確同意（沒帶會回 409）。 */
export function approveRequest(id: string, comment?: string, overLimitConsent = false) {
  return apiFetch<{ status: RequestStatus; currentStep: number }>(`/requests/${id}/approve`, {
    method: "POST",
    body: JSON.stringify({ ...(comment ? { comment } : {}), ...(overLimitConsent ? { overLimitConsent } : {}) }),
  });
}

/** 駁回；理由由 UI 強制必填（API 端 comment 仍為 optional，與舊呼叫端相容）。 */
export function rejectRequest(id: string, comment: string) {
  return apiFetch<{ status: RequestStatus; currentStep: number }>(`/requests/${id}/reject`, {
    method: "POST",
    body: JSON.stringify({ comment }),
  });
}

/**
 * Leave types. NOTE: GET /leave-types is HR-admin-only on the API, so a plain
 * employee receives 403 — callers should treat a rejection as "no list
 * available" and fall back to a free-text / optional leave type.
 */
/* ------------------------------------------------------- my data / 履歷 --- */

// DB-shape (snake_case) of the 1:1 profile as returned by GET — 基本+通訊.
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
}

// PUT body (camelCase, partial: absent = untouched, null = clear).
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

export interface JobHistoryEntry {
  id: string;
  effective_date: string;
  action: string;
  dept_id: string | null;
  dept_name: string | null;
  grade: string | null;
  title: string | null;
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

export function getProfile(empId: string) {
  return apiFetch<ProfileAggregate>(`/employees/${empId}/profile`);
}

export function saveProfile(empId: string, body: SaveProfileBody) {
  return apiFetch<{ id: string }>(`/employees/${empId}/profile`, {
    method: "PUT",
    body: JSON.stringify(body),
  });
}

async function fileToBase64(file: File): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(",")[1] ?? "");
    reader.onerror = () => reject(new Error("讀取檔案失敗"));
    reader.readAsDataURL(file);
  });
}

function uploadBody(file: File, dataBase64: string) {
  return JSON.stringify({
    fileName: file.name,
    contentType: file.type || "application/octet-stream",
    dataBase64,
  });
}

export async function uploadProfilePhoto(empId: string, file: File) {
  return apiFetch<{ id: string; photoUrl: string | null }>(`/employees/${empId}/profile/photo`, {
    method: "POST",
    body: uploadBody(file, await fileToBase64(file)),
  });
}

export function deleteProfilePhoto(empId: string) {
  return apiFetch<{ id: string }>(`/employees/${empId}/profile/photo`, { method: "DELETE" });
}

export function addEducation(
  empId: string,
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
  return apiFetch<{ id: string }>(`/employees/${empId}/educations`, {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export async function uploadEducationAttachment(id: string, file: File) {
  return apiFetch<{ id: string; proofUrl: string | null }>(`/educations/${id}/attachment`, {
    method: "POST",
    body: uploadBody(file, await fileToBase64(file)),
  });
}

export function deleteEducationAttachment(id: string) {
  return apiFetch<{ id: string }>(`/educations/${id}/attachment`, { method: "DELETE" });
}

export function addCertification(
  empId: string,
  body: { name: string; issuer?: string; issuedDate?: string; expiryDate?: string },
) {
  return apiFetch<{ id: string }>(`/employees/${empId}/certifications`, {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export async function uploadCertificationAttachment(id: string, file: File) {
  return apiFetch<{ id: string; attachmentUrl: string | null }>(`/certifications/${id}/attachment`, {
    method: "POST",
    body: uploadBody(file, await fileToBase64(file)),
  });
}

export function deleteCertificationAttachment(id: string) {
  return apiFetch<{ id: string }>(`/certifications/${id}/attachment`, { method: "DELETE" });
}

export function addWorkHistory(
  empId: string,
  body: { company: string; title?: string; startDate?: string; endDate?: string; description?: string },
) {
  return apiFetch<{ id: string }>(`/employees/${empId}/work-history`, {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export function deleteEducation(id: string) {
  return apiFetch<{ id: string }>(`/educations/${id}`, { method: "DELETE" });
}

export function deleteCertification(id: string) {
  return apiFetch<{ id: string }>(`/certifications/${id}`, { method: "DELETE" });
}

export function deleteWorkHistory(id: string) {
  return apiFetch<{ id: string }>(`/work-history/${id}`, { method: "DELETE" });
}

/** applicable=true（請假頁）：只回自己適用的假別；額度頁要看全部就不要帶。 */
export function getLeaveTypes(applicable = false) {
  return getDirectoryCached<{ leaveTypes: LeaveType[]; customLeaveAvailable?: boolean }>(
    `/leave-types${applicable ? "?applicable=true" : ""}`,
  );
}

export interface MyPayslip {
  id: string;
  period: string;
  base: string;
  overtime_pay: string;
  night_pay: string;
  attendance_bonus: string;
  gross: string;
  status: string;
  /**
   * 薪資條 Email 寄出紀錄（migration 0050）；API 探測不到欄位會退回舊欄位集，
   * 所以兩欄都是 optional，未寄出＝null。
   */
  sent_at?: string | null;
  sent_to?: string | null;
}

/** 我的薪資單（ESS 專用）。一律帶 `scope=mine`：HR 帳號在員工端不再拿到全公司的薪資單。 */
export function getMyPayslips() {
  return apiFetch<{ payslips: MyPayslip[] }>("/payslips?scope=mine");
}

export interface InternalJob {
  id: string;
  title: string;
  dept_id: string | null;
  headcount: number;
  employment_type: string;
  description: string | null;
  created_at: string;
}

export function getInternalJobs() {
  return apiFetch<{ internalJobs: InternalJob[] }>("/internal-jobs");
}

/**
 * 上傳一個附件到申請單（base64 JSON）。請假送出與「我的申請」補傳都走這裡，所以準備放在這一層：
 * 照片先壓縮（長邊 2000px、JPEG 0.8），準備後超過 3 MB（Vercel 請求上限，見 lib/upload-prep.ts）
 * 就丟 UploadPrepError（中文訊息）、不送請求。
 */
export async function uploadAttachment(requestId: string, file: File): Promise<void> {
  const upload = await prepareUploadFile(file);
  await apiFetch<{ id: string }>(`/requests/${requestId}/attachments`, {
    method: "POST",
    body: JSON.stringify({
      fileName: upload.name,
      contentType: upload.type || "application/octet-stream",
      dataBase64: await fileToBase64(upload),
    }),
  });
}

/** 列出某張單的附件（signed URL 清單），供簽核者/HR 檢視與下載。 */
export function getRequestAttachments(requestId: string) {
  return apiFetch<{ attachments: Array<{ id: string; fileName: string; sizeBytes: number; contentType: string; url: string }> }>(
    `/requests/${requestId}/attachments`
  );
}

/* ------------------------------------------------------- 報銷（模組三） */

export interface MyExpenseCategory {
  id: string;
  code: string;
  name: string;
  nature: "reimbursement" | "allowance";
  requires_receipt: boolean;
  /** true = 本類別的報銷必須綁一張已核准的出差單（模組三第 2 條）。 */
  requires_trip_approval: boolean;
  monthly_cap: string | null;
  active: boolean;
}

export interface MyExpenseClaim {
  id: string;
  category_id: string;
  nature: "reimbursement" | "allowance";
  amount: string;
  incurred_on: string;
  period: string;
  note: string | null;
  status: string;
  /** 綁的出差單（自行墊付的出差憑證靠它對回哪一趟）；舊 API 沒回時缺席。 */
  trip_request_id?: string | null;
  /** 綁的預支。 */
  advance_id?: string | null;
}

export function getMyExpenseCategories() {
  return apiFetch<{ categories: MyExpenseCategory[] }>("/expense-categories");
}

/** 我的報銷（ESS 專用）。一律帶 `scope=mine`：HR／會計在員工端也只看自己的單（「撤回」才不會動到別人的）。 */
export function getMyExpenses(period?: string) {
  const params = new URLSearchParams();
  if (period) params.set("period", period);
  params.set("scope", "mine");
  return apiFetch<{ claims: MyExpenseClaim[] }>(`/expenses?${params.toString()}`);
}

export function fileExpense(body: {
  categoryId: string;
  amount: number;
  incurredOn: string;
  period?: string;
  note?: string;
  /** 出差軌類別必填：綁定的已核准出差單。 */
  tripRequestId?: string;
  /** 這筆費用用哪筆預支的錢付的；出差軌若已有預支，省略時由系統自動綁。 */
  advanceId?: string;
  /** 專案歸屬（支出明細「專案名稱」）。 */
  projectId?: string;
  /** 對應的公務車申請（油資/停車費比對）。 */
  vehicleBookingId?: string;
}) {
  return apiFetch<{ id: string; period: string; nature: string }>("/expenses", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

/** 撤回自己尚未核銷的單（不刪除，狀態改 cancelled 並留理由）。 */
export function cancelExpense(id: string, reason: string) {
  return apiFetch<{ id: string }>(`/expenses/${id}`, {
    method: "PATCH",
    body: JSON.stringify({ status: "cancelled", statusReason: reason }),
  });
}

/**
 * 上傳一張報銷憑證（base64 JSON）。照片先壓縮、準備後超過 3 MB 就丟 UploadPrepError、不送請求（同 uploadAttachment）。
 * 報銷頁在建單前就先準備過（lib/upload-prep.ts createThenUpload），這裡再經過一次不會重壓。
 */
export async function uploadExpenseReceipt(claimId: string, file: File): Promise<void> {
  const upload = await prepareUploadFile(file);
  await apiFetch<{ id: string }>(`/expenses/${claimId}/attachments`, {
    method: "POST",
    body: JSON.stringify({
      fileName: upload.name,
      contentType: upload.type || "application/octet-stream",
      dataBase64: await fileToBase64(upload),
    }),
  });
}

/* --------------------------------------------------- 出差預支（模組三第 2 條） */

export interface MyTrip {
  id: string;
  start_at: string;
  end_at: string;
  location: string | null;
  trip_scope: string | null;
  advance_requested: string | null;
  trip_report: string | null;
  status: string;
  /* 以下 GET /requests 都有回，舊宣告沒寫；optional 讓舊呼叫端不受影響 */
  kind?: string;
  trip_type?: "outing" | "business_trip" | null;
  reason?: string | null;
  /** 公司代刷車票註記；migration 0223 未套用＝缺席。 */
  company_paid_ticket?: string | null;
}

export interface MyAdvance {
  id: string;
  kind: "trip" | "petty_cash";
  request_id: string;
  amount: string;
  status: string;
  payout_channel: string | null;
  paid_at: string | null;
  actual_total: string | null;
  balance: string | null;
  balance_handling: string | null;
  recovery_period: string | null;
  settled_at: string | null;
}

/**
 * 我的公出／出差單（不限狀態，新的在前）——報銷頁「綁定出差單」用：已核准的都能綁；簽核中的只有
 * 「類別沒要求出差核准」的費用能綁（公出表單選自行墊付、當天回來就補報銷，2026-10-16）。畫面自己依狀態過濾。
 */
export function getMyTrips() {
  return apiFetch<{ requests: MyTrip[] }>("/requests?kind=business_trip&scope=mine");
}

/**
 * 我的預支（出差＋零用金）：看得到「核准了但還沒撥款」與「撥了還沒核銷」。
 * 一律帶 `scope=mine`：HR／會計在員工端也只看自己的預支。
 */
export function getMyAdvances() {
  return apiFetch<{ advances: MyAdvance[] }>("/advances?scope=mine");
}

/** 報銷模組設定。ESS 端用 advanceThreshold 顯示「低於建議門檻」提示。 */
export function getExpenseSettingsForMe() {
  return apiFetch<{
    settings: { advanceThreshold: number; advanceOverdueDays: number };
  }>("/expense-settings");
}

/* ------------------------------------------------ 工作日誌（2026-12-07） --- */

/** GET /my/worklog/status：首頁提醒卡用；模組關閉或資料表不存在時 enabled=false。 */
export function getMyWorklogStatus() {
  return apiFetch<WorklogStatus>("/my/worklog/status");
}

/** GET /my/worklogs?from&to：區間內我的日誌＋應寫日（有上班打卡的日子）。 */
export function getMyWorklogs(from: string, to: string) {
  const qs = new URLSearchParams({ from, to });
  return apiFetch<{ logs: WorkLog[]; requiredDates: string[] }>(`/my/worklogs?${qs.toString()}`);
}

/** PUT /my/worklogs/:date：寫／改某天日誌。400 future_date／empty。 */
export function saveMyWorklog(date: string, body: { content: string; items: WorkLogItem[] }) {
  return apiFetch<WorkLog>(`/my/worklogs/${encodeURIComponent(date)}`, { method: "PUT", body: JSON.stringify(body) });
}

/** GET /my/worklog/projects：我參與／負責、進行中的專案（代號＋名稱）。 */
/** GET /expenses/vehicle-match?date= — 該日公務車申請（油資/停車費自動帶入）。 */
export interface VehicleMatchBooking {
  id: string;
  startDate: string;
  endDate: string;
  purpose: string | null;
  destination: string | null;
  status: string;
  tripKm: number | null;
}
export function getVehicleMatch(date: string) {
  return apiFetch<{ date: string; bookings: VehicleMatchBooking[] }>(`/expenses/vehicle-match?date=${encodeURIComponent(date)}`);
}

export function getMyWorklogProjects() {
  return apiFetch<{ projects: WorklogProject[] }>("/my/worklog/projects");
}

/** GET /my/work-plans/:weekStart（週一）。 */
export function getMyWorkPlan(weekStart: string) {
  return apiFetch<{ plan: WorkPlan | null }>(`/my/work-plans/${encodeURIComponent(weekStart)}`);
}

/** PUT /my/work-plans/:weekStart。400 invalid_week_start（不是週一）。 */
export function saveMyWorkPlan(weekStart: string, body: { project_items: PlanProjectItem[]; todos: PlanTodo[] }) {
  return apiFetch<WorkPlan>(`/my/work-plans/${encodeURIComponent(weekStart)}`, { method: "PUT", body: JSON.stringify(body) });
}

/** POST /my/worklog/office-visit：選「明早至主管辦公室填寫」→ 建面談紀錄並通知主管（冪等）。 */
export function postWorklogOfficeVisit(body: { kind: "daily"; dates: string[] } | { kind: "weekly"; weekStart: string }) {
  return apiFetch<{ interview: WorklogInterview }>("/my/worklog/office-visit", { method: "POST", body: JSON.stringify(body) });
}

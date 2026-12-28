/**
 * 請假／申請頁的純函式：表單值 → `POST /requests` body、清單文案、簽核狀態文案。
 * 不碰 React／DOM／API（只用型別）；全部有單元測試。
 *
 * 送出 body 慣例（沿用舊頁面，後端契約 `apps/api/src/routes/requests.ts` createSchema）：
 *   - `startAt`／`endAt` 為 ISO（`toIso`：把本地 `YYYY-MM-DDTHH:mm` 轉 UTC ISO）。
 *   - `reason` 空字串一律省略（zod `min(1)`），最長 250。
 *   - 加班 reason 後綴「給付方式：X」（有休息分鐘才加「休息扣除：N 分鐘」；員工端表單 10/12 起不再提供）、`hours = 差 − 休息`、`payout`。
 *   - 補卡 `segments:[{date,startTime:t,endTime:t,hours:0,type}]`、`startAt = endAt`。
 *   - 公出／出差沿用 `tripType / location / tripScope / estimatedCost / advanceRequested` 欄位名。
 *   - 零用金 `reason`（用途）必填、`startAt = endAt = now`；費用方式（2026-10-11）二選一：
 *     先預支（預設）→ `advanceRequested` 必填；自行墊付 → 不帶 `advanceRequested`，金額改記
 *     `estimatedCost`（簽核者要核的金額），並在 `remark` 註明費用方式（簽核頁的「備註」會顯示）。
 *   - 出差／公出的費用方式同一個二選一：選先預支才帶 `advanceRequested`（`advanceWanted`），
 *     自行墊付就不帶（後端不開預支，憑證之後走月報銷）。
 */
import type { CreateRequestBody, LeaveRequest, LeaveSegment, RequestKind, RequestStatus } from "./ess-api";
import {
  fmtDateShort,
  fmtDateSpan,
  fmtDateTime,
  fmtDateWithWeekday,
  fmtHm,
  fmtHours,
  fmtMoney,
  localDateKey,
  todayKey,
} from "./ess-format";
import { summarizeSegments } from "./ess-notifications";
import { formatLeaveDuration, formatRequestHours } from "./leave-duration";
import { hasWorkdayGap } from "./leave-gaps";
import { DEFAULT_SHIFT, addDaysIfCrossesMidnight, halfDayWindow, normalizeHm, parseHm, type ShiftLike } from "./leave-hours";
import { describePeriodClosed, periodClosedMessage } from "./period-closed";

/* ------------------------------------------------------------ 標籤 --- */

export const KIND_LABEL: Record<RequestKind, string> = {
  leave: "請假",
  fix_punch: "補卡",
  ot: "加班",
  business_trip: "公出／出差",
  petty_cash: "零用金預支",
  wfh: "在家工作",
  vehicle_booking: "公務車預約",
};

/** 種類切換列的短標（手機 390px 五顆要放得下）。 */
export const KIND_SHORT: Record<RequestKind, string> = {
  leave: "請假",
  fix_punch: "補卡",
  ot: "加班",
  business_trip: "公出",
  petty_cash: "預支",
  wfh: "在家",
  vehicle_booking: "用車",
};

/**
 * 種類切換列的順序＝可送出的種類。`wfh`（在家工作／加做申報，M2）排在加班之後：
 * 兩者都是「在正常班表之外的工作」，心智模型接近。
 * 2026-10-12 業主決定：零用金只有公出時才需要，改在公出單選「先預支」；員工端拿掉獨立的「預支」表單。
 * `petty_cash` 仍是合法 kind（舊單的顯示、簽核、核銷照常），只是不再出現在切換列。
 */
// 2026-10-12 業主決定：員工端拿掉「在家工作」表單；`wfh` 仍是合法 kind（舊單顯示、簽核、結算照常）。
export const KIND_ORDER: RequestKind[] = ["leave", "fix_punch", "ot", "business_trip"];

/** 加班單超過月上限時列上的標記（M1；送出即標記，不擋單）。 */
export const BEYOND_CAP_LABEL = "待確認：超過月上限，另行給付";

export function isRequestKind(value: string | null | undefined): value is RequestKind {
  return !!value && (KIND_ORDER as string[]).includes(value);
}

export const STATUS_LABEL: Record<RequestStatus, string> = {
  pending: "待簽核",
  approved: "已核准",
  rejected: "已駁回",
  cancelled: "已撤回",
};

export const STATUS_TONE: Record<RequestStatus, "amber" | "green" | "red" | "gray"> = {
  pending: "amber",
  approved: "green",
  rejected: "red",
  cancelled: "gray",
};

/** 狀態說明（業主原則：狀態滑鼠移過去要看得懂）：「我的申請」的狀態 Pill 用作 title。 */
export const STATUS_HELP: Record<RequestStatus, string> = {
  pending: "已送出，等簽核者處理；還沒核准前可以自己撤回。",
  approved: "已核准，會照這張單計入出勤。",
  rejected: "被駁回，這張單不生效；看駁回理由，需要的話按「重新申請」再送一張。",
  cancelled: "你已撤回，這張單不生效；需要的話可以重新申請。",
};

export const PAYOUT_LABEL: Record<"pay" | "comp_time", string> = {
  pay: "加班費",
  comp_time: "補休",
};

export const PUNCH_TYPE_LABEL: Record<"in" | "out", string> = { in: "上班", out: "下班" };

export const TRIP_TYPE_LABEL: Record<"outing" | "business_trip", string> = { outing: "公出", business_trip: "出差" };

export const TRIP_SCOPE_LABEL: Record<string, string> = {
  local: "市內",
  domestic_intercity: "跨縣市",
  overseas: "海外",
};

/** 「公出」「出差（跨縣市）」：清單、兩邊簽核畫面共用；不是公出出差、或舊單沒記類型 → null。 */
export function tripTypeText(r: { trip_type?: string | null; trip_scope?: string | null }): string | null {
  if (r.trip_type === "outing") return TRIP_TYPE_LABEL.outing;
  if (r.trip_type !== "business_trip") return null;
  const scope = r.trip_scope ? TRIP_SCOPE_LABEL[r.trip_scope] : undefined;
  return `${TRIP_TYPE_LABEL.business_trip}${scope ? `（${scope}）` : ""}`;
}

/**
 * 費用方式（2026-10-11，出差／公出／零用金共用）：員工自選二選一。
 *   advance   先預支：核准後公司先撥款，回來憑單據核銷、多退少補（送單帶 `advanceRequested`）。
 *   self_paid 自行墊付：自己先付，回來憑單據報銷、隨月結給付（送單不帶 `advanceRequested`，不建預支）。
 */
export type ExpenseMethod = "advance" | "self_paid";

export const EXPENSE_METHOD_FIELD_LABEL = "費用方式";

/** 出差／公出表單的選項文字。 */
export const TRIP_EXPENSE_METHOD_LABEL: Record<ExpenseMethod, string> = {
  advance: "先預支（出發前撥款，回來核銷）",
  self_paid: "自行墊付，回來報銷",
};

/** 零用金表單的選項文字（沒有「出發」，同樣的精神）。 */
export const PETTY_EXPENSE_METHOD_LABEL: Record<ExpenseMethod, string> = {
  advance: "先預支（核准後撥款，用完憑單據核銷）",
  self_paid: "自行墊付，之後憑單據報銷",
};

/** 出差、公出一律送主管與老闆簽核（2026-10-11 業主拍板；10-12 起零用金改在公出單選「先預支」）；表單提示文字。 */
export const BOSS_APPROVAL_HINT = "出差、公出都會送主管與老闆簽核";

/**
 * 預支金額欄的顯示值：員工還沒動過它（`touched` 為 false）→ 預設帶「預估花費」（可改）；
 * 一旦改過（含清空）就是員工填的值，不再跟著預估花費走。
 */
export function advanceFieldValue(touched: boolean, advanceRequested: string, estimatedCost: string): string {
  return touched ? advanceRequested : estimatedCost;
}

/** 事由上限（createSchema `reason.max(250)`）。 */
export const REASON_MAX = 250;

/**
 * 附件太大的說法。API（routes/attachments.ts）回 413 `{ error: "file_too_large", maxBytes }`，早期前端認的碼是
 * `payload_too_large`——兩個碼共用，免得畫面露出「[413] file_too_large」。單檔上限依租戶設定（模組設定 → 表單參數
 * → 附件上限 KB，沒設是 3 MB）：回應帶了 `maxBytes` 就照它寫數字（{@link attachmentTooLargeText}），沒帶就用
 * 這句不寫死數字的說法。照片會先壓縮（lib/upload-prep.ts），會走到這裡的多半是 PDF 等不壓縮的檔。
 */
const ATTACHMENT_TOO_LARGE_MESSAGE = "附件超過公司設定的大小上限，請縮小後再傳";

/** 413 回應帶的單檔上限（apiFetch 錯誤的 `.body.maxBytes`）；沒有或不是正數 → null。 */
export function attachmentLimitOf(err: unknown): number | null {
  const body = err !== null && typeof err === "object" ? (err as { body?: unknown }).body : undefined;
  const max = body !== null && typeof body === "object" ? (body as { maxBytes?: unknown }).maxBytes : undefined;
  return typeof max === "number" && Number.isFinite(max) && max > 0 ? max : null;
}

/** 上限寫成「3 MB」「1.5 MB」「500 KB」：無條件捨去到 0.1 MB／1 KB，寫出來的數字不會比實際上限大。 */
export function fmtAttachmentLimit(bytes: number): string {
  const mb = bytes / (1024 * 1024);
  if (mb >= 1) return `${Math.floor(mb * 10) / 10} MB`;
  return `${Math.max(1, Math.floor(bytes / 1024))} KB`;
}

/**
 * 附件太大（413 file_too_large／payload_too_large）的中文：回應帶了上限 →「附件太大，單檔限 1 MB」；
 * 沒帶 → {@link ATTACHMENT_TOO_LARGE_MESSAGE}；不是這兩個碼 → null（ESS 的 describeError 先問它，再查下面的表）。
 */
export function attachmentTooLargeText(err: unknown): string | null {
  const code = requestErrorCode(err);
  if (code !== "file_too_large" && code !== "payload_too_large") return null;
  const limit = attachmentLimitOf(err);
  return limit ? `附件太大，單檔限 ${fmtAttachmentLimit(limit)}` : ATTACHMENT_TOO_LARGE_MESSAGE;
}

/**
 * 假單已建立、但有附件沒傳上去時（成功畫面的提醒）：列出沒傳上的檔名與原因（原因都一樣只寫一次）。
 *   • 全部沒傳上 → 請員工到「我的申請」補傳（待簽核且附件未滿 3 個都有補傳鈕）；
 *   • 只有部分沒傳上 → 說其餘已上傳；列表仍可補傳到 3 個。
 * `failed` 是空的 → null。
 */
export function attachmentUploadWarning(
  failed: readonly { name: string; reason: string }[],
  total: number,
): string | null {
  if (failed.length === 0) return null;
  const reasons = Array.from(new Set(failed.map((f) => f.reason)));
  const which =
    reasons.length === 1
      ? `${failed.map((f) => `「${f.name}」`).join("")}上傳失敗（${reasons[0]}）`
      : `${failed.map((f) => `「${f.name}」（${f.reason}）`).join("、")}上傳失敗`;
  const uploaded = total - failed.length;
  return uploaded > 0
    ? `申請已送出，但附件${which}；其餘 ${uploaded} 個已上傳。可到下方「我的申請」補傳（每單最多 3 個）。`
    : `申請已送出，但附件${which}。可到下方「我的申請」補傳。`;
}

/** API 錯誤碼 → 中文（找不到的碼由呼叫端退回 attendance-sheets-api 的 friendlyError）。 */
export const REQUEST_ERROR_MESSAGES: Record<string, string> = {
  no_approver_available: "找不到可簽核的主管，請聯絡 HR 設定簽核流程",
  // 代為申請功能已移除：API 對「代申請欄位且對象非本人」回 400。新版頁面不會送這個欄位，
  // 這條只是保底（舊版頁面還開著時走的是舊程式碼，看不到這句）。
  filing_on_behalf_removed: "代為申請功能已移除，申請單只能以本人身分送出，請重新整理頁面後再試",
  attachment_required: "此假別需要附上憑證",
  // 2026-12-08 育嬰假以日計（API services/statutory-leave-cap.ts）；表單已先擋，這條是保底。
  parental_leave_whole_days: "育嬰假、育兒假須以日申請；臨時照顧小孩請改請家庭照顧假（可按小時）",
  // 2026-12-24 法定假別依請假日期套用；正常會顯示 API 附的說明，這兩條是保底。
  leave_type_not_effective: "這個假別在你選的日期還沒有生效，請改選其他假別或日期",
  leave_type_disabled: "這個假別已停用，請改選其他假別",
  statutory_event_required: "請填往生日期與往生者跟你的關係",
  statutory_split_confirm_required: "要確認：這張假單已達法定額度，請確認拆分方式後再送出",
  // 2026-11-08 請假時數伺服器端驗證（API services/leave-hours-validate.ts）；表單正常操作不會遇到。
  invalid_leave_range: "請假結束時間必須晚於開始時間",
  invalid_leave_hours: "請假時數不正確（須大於 0、不超過起訖時間，且等於各日時段加總），請重新選擇日期與時段",
  invalid_leave_segments: "請假的各日時段不正確（每段須大於 0、不超過該段起訖、日期不重複），請重新選擇",
  leave_segments_required: "跨日請假必須逐日列出時段，請改用多日模式選擇日期",
  not_pending: "這張申請已不是待簽核狀態",
  not_found: "找不到這張申請",
  invalid_body: "送出的內容格式不正確，請檢查日期與時間",
  file_too_large: ATTACHMENT_TOO_LARGE_MESSAGE,
  payload_too_large: ATTACHMENT_TOO_LARGE_MESSAGE,
  // 發薪鎖定（2026-10-11）：申請單碰到已結算月（送出、撤回都會）。拿得到月份時走 describePeriodClosed 的
  // 「YYYY-MM 已結算，請洽管理者」；這條是只有錯誤碼、沒有月份時的通用說法。
  period_closed: periodClosedMessage(),
  // 生理假（2026-11-17）：通常由 leaveBalanceErrorText 帶數字說明；這兩條是只有錯誤碼時的通用說法。
  // 2026-12-16 加班時段蓋到正常上班時間（API 回應另帶含日期與時段的 message，表單優先顯示那句；這條是保底）。
  ot_overlaps_work_hours: "加班時段與正常上班時間重疊，加班只能申請正常上班時間以外的時段，請調整起訖時間",
  overtime_cap_reason_required: "本月加班累計會超過上限，請填寫超過的原因",
  ot_request_overlap: "加班時段與你另一張加班單重疊，同一段時間只能申請一張加班單，請調整起訖時間或先撤回另一張",
  menstrual_monthly_cap: "生理假每月以 1 日為限",
  menstrual_exceeds_sick_balance: "生理假一年內超過 3 日的部分併入病假計算，病假剩餘不足",
};

/** 從 apiFetch 的錯誤訊息（`[status] code`）取出錯誤碼；不是 Error → null。 */
export function requestErrorCode(err: unknown): string | null {
  if (!(err instanceof Error) || !err.message) return null;
  return err.message.replace(/^\[\d+\]\s*/, "").trim() || null;
}

/**
 * 申請單送出／撤回失敗的中文說明：該月已發薪鎖定（409 period_closed）→「YYYY-MM 已結算，請洽管理者」；
 * 其餘認得的錯誤碼查 {@link REQUEST_ERROR_MESSAGES}；對不上回 null（呼叫端退回 attendance-sheets-api 的 friendlyError）。
 */
export function requestErrorText(err: unknown): string | null {
  const closed = describePeriodClosed(err);
  if (closed) return closed;
  const code = requestErrorCode(err);
  return code && REQUEST_ERROR_MESSAGES[code] ? REQUEST_ERROR_MESSAGES[code] : null;
}

/* --------------------------------------------------------- 表單型別 --- */

interface CommonFormValues {
  reason: string;
}

export interface LeaveFormValues extends CommonFormValues {
  /** 空字串＝不指定（租戶沒有假別清單時）。 */
  leaveTypeId: string;
  segments: LeaveSegment[];
  hours: number;
  /** 婚假、喪假、產檢假、陪產假的事件日期（喪假必填，YYYY-MM-DD）。 */
  statutoryEventDate?: string;
  /** 往生者與員工的關係（喪假必填）。 */
  bereavementRelation?: string;
}

export interface FixPunchFormValues extends CommonFormValues {
  date: string;
  type: "in" | "out";
  /** `HH:mm` */
  time: string;
  /** 上班補卡遲到時的理由（API 認定需要才必填）。 */
  lateReason?: string;
}

export interface OvertimeFormValues extends CommonFormValues {
  date: string;
  startTime: string;
  endTime: string;
  /** 分鐘，字串（來自 input）；空／非數字視為 0。 */
  breakMinutes: string | number;
  payout: "pay" | "comp_time";
}

export interface TripFormValues extends CommonFormValues {
  tripType: "outing" | "business_trip";
  /** 公出：單日＋起訖時間。 */
  date: string;
  startTime: string;
  endTime: string;
  /** 出差：起迄日期（全天）。 */
  startDate: string;
  endDate: string;
  tripScope: "local" | "domestic_intercity" | "overseas";
  location: string;
  estimatedCost: string | number;
  /** 費用方式選「先預支」＝ true；選「自行墊付，回來報銷」＝ false（不送 advanceRequested）。 */
  advanceWanted: boolean;
  advanceRequested: string | number;
  /** 公司代刷車票註記（選填）。 */
  companyPaidTicket?: string;
}

export interface PettyCashFormValues extends CommonFormValues {
  /** 先預支＝預支金額；自行墊付＝預估金額（簽核者要核的金額，不建預支）。 */
  amount: string | number;
  /** 費用方式；沒帶＝先預支（舊行為）。 */
  method?: ExpenseMethod;
}

/** 在家工作／加做申報（M2）：日期區間（全天）＋選填時數＋事由。 */
export interface WfhFormValues extends CommonFormValues {
  startDate: string;
  endDate: string;
  /** 選填總時數；空＝不帶，由出勤引擎以當日正常工時計（班表功能已移除）。 */
  hours: string | number;
}

export interface FormValuesByKind {
  leave: LeaveFormValues;
  fix_punch: FixPunchFormValues;
  ot: OvertimeFormValues;
  business_trip: TripFormValues;
  petty_cash: PettyCashFormValues;
  wfh: WfhFormValues;
}

export type BuildResult = CreateRequestBody | { error: string };

export function isBuildError(result: BuildResult): result is { error: string } {
  return "error" in result && typeof (result as { error?: unknown }).error === "string" && !("kind" in result);
}

/* ------------------------------------------------------------ 工具 --- */

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** 本地 `YYYY-MM-DDTHH:mm`（或 Date）→ API 要的 ISO 字串（沿用舊頁面的 toIso 慣例）。 */
export function toIso(local: string | Date): string {
  return (local instanceof Date ? local : new Date(local)).toISOString();
}

function localIso(date: string, hm: string): string {
  return toIso(`${date}T${normalizeHm(hm)}:00`);
}

function cleanReason(reason: string | null | undefined): string | undefined {
  const r = (reason ?? "").trim();
  return r ? r : undefined;
}

function reasonTooLong(reason: string | undefined): boolean {
  return !!reason && reason.length > REASON_MAX;
}

function toNumber(value: string | number | null | undefined): number | null {
  if (value == null) return null;
  const s = String(value).replace(/,/g, "").trim();
  if (s === "") return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/* ------------------------------------------------------- buildCreateBody --- */

function buildLeave(form: LeaveFormValues): BuildResult {
  // 依日期（同日再依開始時間）排序：startAt／endAt 取首尾段，多日自選日期（2026-10-12）的列可以是任意順序。
  const segments = (form.segments ?? [])
    .map((s) => ({
      date: s.date,
      startTime: normalizeHm(s.startTime),
      endTime: normalizeHm(s.endTime),
      hours: round2(Number(s.hours) || 0),
    }))
    .sort((a, b) => (a.date !== b.date ? (a.date < b.date ? -1 : 1) : a.startTime < b.startTime ? -1 : a.startTime > b.startTime ? 1 : 0));
  if (segments.length === 0) return { error: "請選擇日期" };
  if (segments.some((s) => !DATE_RE.test(s.date) || parseHm(s.startTime) == null || parseHm(s.endTime) == null)) {
    return { error: "日期或時間格式不正確" };
  }
  const reason = cleanReason(form.reason);
  if (reasonTooLong(reason)) return { error: `事由請在 ${REASON_MAX} 字以內` };
  const first = segments[0];
  const last = segments[segments.length - 1];
  const hours = round2(Number(form.hours) || segments.reduce((sum, s) => sum + s.hours, 0));
  const body: CreateRequestBody = {
    kind: "leave",
    startAt: localIso(first.date, first.startTime),
    endAt: localIso(addDaysIfCrossesMidnight(last.date, last.startTime, last.endTime), last.endTime),
    hours,
    segments,
  };
  const leaveTypeId = (form.leaveTypeId ?? "").trim();
  if (leaveTypeId) body.leaveTypeId = leaveTypeId;
  const eventDate = (form.statutoryEventDate ?? "").trim();
  if (eventDate) {
    if (!DATE_RE.test(eventDate)) return { error: "事件日期格式不正確" };
    body.statutoryEventDate = eventDate;
  }
  if (form.bereavementRelation) body.bereavementRelation = form.bereavementRelation;
  if (reason) body.reason = reason;
  return body;
}

function buildFixPunch(form: FixPunchFormValues): BuildResult {
  if (!DATE_RE.test(form.date ?? "")) return { error: "請選擇日期" };
  if (parseHm(form.time) == null) return { error: "請輸入時間" };
  if (form.type !== "in" && form.type !== "out") return { error: "請選擇上班或下班" };
  const reason = cleanReason(form.reason);
  if (!reason) return { error: "請填寫補卡原因" };
  if (reasonTooLong(reason)) return { error: `事由請在 ${REASON_MAX} 字以內` };
  const time = normalizeHm(form.time);
  const at = localIso(form.date, time);
  const body: CreateRequestBody = {
    kind: "fix_punch",
    startAt: at,
    endAt: at,
    reason,
    segments: [{ date: form.date, startTime: time, endTime: time, hours: 0, type: form.type }],
  };
  const lateReason = (form.lateReason ?? "").trim();
  if (lateReason.length > 500) return { error: "遲到原因最多 500 字" };
  if (form.type === "in" && lateReason) body.lateReason = lateReason;
  return body;
}

/** 加班：起訖差（結束不晚於開始視為跨日）− 休息，四捨五入 2 位。 */
export function overtimeHours(startTime: string, endTime: string, breakMinutes: string | number): number | null {
  const a = parseHm(startTime);
  let b = parseHm(endTime);
  if (a == null || b == null) return null;
  if (b <= a) b += 24 * 60;
  const brk = Math.max(0, Math.floor(toNumber(breakMinutes) ?? 0));
  return round2((b - a - brk) / 60);
}

function buildOvertime(form: OvertimeFormValues): BuildResult {
  if (!DATE_RE.test(form.date ?? "")) return { error: "請選擇日期" };
  const a = parseHm(form.startTime);
  const b = parseHm(form.endTime);
  if (a == null || b == null) return { error: "請輸入起訖時間" };
  const brk = Math.max(0, Math.floor(toNumber(form.breakMinutes) ?? 0));
  const hours = overtimeHours(form.startTime, form.endTime, brk);
  if (hours == null) return { error: "請輸入起訖時間" };
  if (hours > 16) return { error: "加班時數超過 16 小時，請確認起訖時間" };
  if (hours <= 0) return { error: "加班時數需大於 0，請確認起訖時間" };
  const payout = form.payout === "comp_time" ? "comp_time" : "pay";
  const free = cleanReason(form.reason);
  // 員工端表單已拿掉「休息扣除」（2026-10-12）；仍帶休息分鐘的呼叫端（舊資料、測試）才加後綴。
  const reason = [free, brk > 0 ? `休息扣除：${brk} 分鐘` : null, `給付方式：${PAYOUT_LABEL[payout]}`].filter(Boolean).join("｜");
  if (reason.length > REASON_MAX) return { error: `事由請在 ${REASON_MAX - (reason.length - (free?.length ?? 0))} 字以內` };
  const endDate = addDaysIfCrossesMidnight(form.date, form.startTime, form.endTime);
  const body: CreateRequestBody = {
    kind: "ot",
    startAt: localIso(form.date, form.startTime),
    endAt: localIso(endDate, form.endTime),
    hours,
    reason,
    payout,
  };
  return body;
}

function buildTrip(form: TripFormValues): BuildResult {
  const tripType = form.tripType === "business_trip" ? "business_trip" : "outing";
  const location = (form.location ?? "").trim();
  if (!location) return { error: "請填寫地點" };
  if (location.length > 250) return { error: "地點請在 250 字以內" };
  const reason = cleanReason(form.reason);
  if (reasonTooLong(reason)) return { error: `事由請在 ${REASON_MAX} 字以內` };

  let startAt: string;
  let endAt: string;
  let hours: number | undefined;
  if (tripType === "outing") {
    if (!DATE_RE.test(form.date ?? "")) return { error: "請選擇日期" };
    const a = parseHm(form.startTime);
    const b = parseHm(form.endTime);
    if (a == null || b == null) return { error: "請輸入起訖時間" };
    if (b <= a) return { error: "結束時間需晚於開始時間" };
    startAt = localIso(form.date, form.startTime);
    endAt = localIso(form.date, form.endTime);
    hours = round2((b - a) / 60);
  } else {
    if (!DATE_RE.test(form.startDate ?? "") || !DATE_RE.test(form.endDate ?? "")) return { error: "請選擇起迄日期" };
    if (form.endDate < form.startDate) return { error: "結束日期不可早於開始日期" };
    startAt = localIso(form.startDate, "00:00");
    endAt = localIso(form.endDate, "23:59");
  }

  const estimatedCost = toNumber(form.estimatedCost);
  if (String(form.estimatedCost ?? "").trim() !== "" && (estimatedCost == null || estimatedCost < 0)) {
    return { error: "預估花費請填正數" };
  }
  let advanceRequested: number | undefined;
  if (form.advanceWanted) {
    const amount = toNumber(form.advanceRequested);
    if (amount == null || amount <= 0) return { error: "請填寫預支金額" };
    advanceRequested = amount;
  }

  const scope =
    form.tripScope === "domestic_intercity" || form.tripScope === "overseas" || form.tripScope === "local"
      ? form.tripScope
      : "local";
  const body: CreateRequestBody = {
    kind: "business_trip",
    startAt,
    endAt,
    tripType,
    location,
    // 公出一律市內；出差依表單。expenses 模組綁出差單時會看 trip_scope，所以兩種都送。
    tripScope: tripType === "outing" ? "local" : scope,
  };
  if (hours != null) body.hours = hours;
  if (reason) body.reason = reason;
  if (estimatedCost != null && estimatedCost >= 0) body.estimatedCost = estimatedCost;
  if (advanceRequested != null) body.advanceRequested = advanceRequested;
  const ticket = form.companyPaidTicket?.trim();
  if (ticket) body.companyPaidTicket = ticket;
  return body;
}

function buildPettyCash(form: PettyCashFormValues, now: Date): BuildResult {
  const method: ExpenseMethod = form.method === "self_paid" ? "self_paid" : "advance";
  const amount = toNumber(form.amount);
  if (amount == null || amount <= 0) return { error: method === "self_paid" ? "請填寫預估金額" : "請填寫預支金額" };
  const reason = cleanReason(form.reason);
  if (!reason) return { error: "請填寫用途" };
  if (reasonTooLong(reason)) return { error: `事由請在 ${REASON_MAX} 字以內` };
  const at = toIso(now);
  if (method === "self_paid") {
    // 自行墊付：不預支（不送 advanceRequested，後端核准時不開 advances）。金額是簽核者要核的，
    // 記在 estimatedCost（結構化，清單顯示用）並寫進 remark（簽核頁「備註」看得到）。
    const body: CreateRequestBody = {
      kind: "petty_cash",
      startAt: at,
      endAt: at,
      reason,
      estimatedCost: amount,
      remark: `費用方式：自行墊付，回來報銷（預估 ${fmtMoney(amount)}）`,
    };
    return body;
  }
  const body: CreateRequestBody = {
    kind: "petty_cash",
    startAt: at,
    endAt: at,
    reason,
    advanceRequested: amount,
  };
  return body;
}

/**
 * 在家工作（M2）：`startAt`＝起日 00:00、`endAt`＝迄日 23:59（全天，與出差同慣例）。
 * 時數選填——沒填時後端與出勤引擎以當日正常工時計（班表功能已移除）；填了代表「加做」的實際時數。
 */
export function buildWfhBody(form: WfhFormValues): BuildResult {
  if (!DATE_RE.test(form.startDate ?? "") || !DATE_RE.test(form.endDate ?? "")) return { error: "請選擇起迄日期" };
  if (form.endDate < form.startDate) return { error: "結束日期不可早於開始日期" };
  const reason = cleanReason(form.reason);
  if (reasonTooLong(reason)) return { error: `事由請在 ${REASON_MAX} 字以內` };
  const rawHours = String(form.hours ?? "").trim();
  let hours: number | undefined;
  if (rawHours !== "") {
    const n = toNumber(rawHours);
    if (n == null || n <= 0) return { error: "時數請填正數，或留空依正常工時計算" };
    if (n > 24 * 31) return { error: "時數超過合理範圍，請確認" };
    hours = round2(n);
  }
  const body: CreateRequestBody = {
    kind: "wfh",
    startAt: localIso(form.startDate, "00:00"),
    endAt: localIso(form.endDate, "23:59"),
  };
  if (hours != null) body.hours = hours;
  if (reason) body.reason = reason;
  return body;
}

/**
 * 表單值 → `POST /requests` body；驗證不過回 `{ error }`。
 * 請假的「必選假別」與「需憑證假別必附檔」由頁面層檢查（這裡不知道假別清單與檔案）。
 */
export function buildCreateBody<K extends keyof FormValuesByKind>(
  kind: K,
  form: FormValuesByKind[K],
  opts: { now?: Date } = {},
): BuildResult {
  switch (kind) {
    case "leave":
      return buildLeave(form as LeaveFormValues);
    case "fix_punch":
      return buildFixPunch(form as FixPunchFormValues);
    case "ot":
      return buildOvertime(form as OvertimeFormValues);
    case "business_trip":
      return buildTrip(form as TripFormValues);
    case "petty_cash":
      return buildPettyCash(form as PettyCashFormValues, opts.now ?? new Date());
    case "wfh":
      return buildWfhBody(form as WfhFormValues);
    default:
      return { error: "未知的申請種類" };
  }
}

/* -------------------------------------------------------- 清單文案 --- */

/** 這一段是不是該日班別的整天（起訖剛好是上班到下班）；沒有班別可比 → false。 */
function isFullDaySegment(seg: LeaveSegment, shift: ShiftLike | undefined): boolean {
  if (!shift) return false;
  return normalizeHm(seg.startTime) === normalizeHm(shift.start_time) && normalizeHm(seg.endTime) === normalizeHm(shift.end_time);
}

/**
 * 逐日明細一行：「10/13（二）14:00–18:00 4 時」「10/14（三）全天」。
 * 請假表單的多日摘要用；`shift`＝該日的班別（整天＝起訖剛好是上班到下班，顯示「全天」）。
 * 請假時數寫成天＋時（2026-10-11 業主決定，1 天 ＝ `hoursPerDay` 小時，省略＝8）；
 * **整天只寫「全天」**——時數就是一整天，再附「1 天」只是重複；部分天才附時段與時數。
 */
export function describeLeaveDay(seg: LeaveSegment, shift: ShiftLike | undefined, hoursPerDay?: number): string {
  if (isFullDaySegment(seg, shift)) return `${fmtDateWithWeekday(seg.date)}全天`;
  const slot = `${normalizeHm(seg.startTime)}–${normalizeHm(seg.endTime)}`;
  return `${fmtDateWithWeekday(seg.date)}${slot} ${formatLeaveDuration(seg.hours, hoursPerDay)}`;
}

/** 一段請假在單日時的時段標籤：對得上班別的全天／上午／下午就用字，否則顯示時間。 */
function periodLabel(seg: LeaveSegment, shift: ShiftLike | undefined): string {
  const start = normalizeHm(seg.startTime);
  const end = normalizeHm(seg.endTime);
  if (shift) {
    const full = { startTime: normalizeHm(shift.start_time), endTime: normalizeHm(shift.end_time) };
    if (start === full.startTime && end === full.endTime) return "全天";
    const am = halfDayWindow(shift, "am");
    if (start === am.startTime && end === am.endTime) return "上午";
    const pm = halfDayWindow(shift, "pm");
    if (start === pm.startTime && end === pm.endTime) return "下午";
  }
  return `${start}–${end}`;
}

function hoursOf(r: Pick<LeaveRequest, "hours" | "segments">): number | null {
  if (r.hours != null && Number.isFinite(Number(r.hours))) return Number(r.hours);
  if (Array.isArray(r.segments) && r.segments.length > 0) {
    return round2(r.segments.reduce((sum, s) => sum + (Number(s.hours) || 0), 0));
  }
  return null;
}

/**
 * 起迄的期間文字：同一天「09/18（五）09:00–12:00」、跨天「09/18–09/19」（跨天本來就只有日期）。
 * `dateOnly`＝整天型申請（出差）：同一天只留「09/18（五）」，不印存檔用的 00:00–23:59。
 */
function rangeFromIso(startIso: string, endIso: string, tz?: string, dateOnly = false): string {
  const sd = localDateKey(startIso, tz);
  const ed = localDateKey(endIso, tz);
  if (!sd || !ed) return "—";
  if (sd === ed) {
    return dateOnly ? fmtDateWithWeekday(sd) : `${fmtDateWithWeekday(sd)}${fmtHm(startIso, tz)}–${fmtHm(endIso, tz)}`;
  }
  return `${fmtDateShort(sd)}–${fmtDateShort(ed)}`;
}

/**
 * 整天型申請？是 → 期間只該顯示日期、不印時刻。
 *   • 出差（kind=business_trip 且 trip_type=business_trip）：web 表單存成「起日 00:00～迄日 23:59」
 *     （buildTrip，瀏覽器時區），DB 沒有 all_day 欄位——所以看 trip_type，不看「剛好是 00:00／23:59」。
 *   • 在家工作（kind=wfh）：同樣是整天（buildWfhBody）。
 * 公出（trip_type=outing）有起訖時刻，不算；舊列 trip_type 為 null 的出差分辨不出來，維持顯示時刻（不猜）。
 */
export function isAllDayRequest(r: Pick<LeaveRequest, "kind" | "trip_type">): boolean {
  return r.kind === "wfh" || (r.kind === "business_trip" && r.trip_type === "business_trip");
}

/** 在家工作的期間（只有日期）：單日「09/18（五）全天」、跨日「09/18–09/19」；起迄日期無效 → null。 */
function wfhDates(r: Pick<LeaveRequest, "start_at" | "end_at">, tz?: string): string | null {
  const sd = localDateKey(r.start_at, tz);
  const ed = localDateKey(r.end_at, tz);
  if (!sd || !ed) return null;
  if (sd === ed) return `${fmtDateWithWeekday(sd)}全天`;
  return `${fmtDateShort(sd)}–${fmtDateShort(ed)}`;
}

/**
 * 簽核卡「期間」欄的整天型文字（2026-10-12）：出差、在家工作只有日期，不再是「09/18 00:00 ～ 09/19 23:59」；
 * 其他種類（含公出）或日期無效 → null，呼叫端走原本的起訖時刻。
 *   出差：單日「09/18（五）」、跨天「09/18（五）～ 09/19（六）」（簽核卡本來就用「～」連起訖）。
 *   在家工作：與「我的申請」同一份文案（單日「09/18（五）全天」、跨日「09/18–09/19」），兩邊對得上。
 */
export function allDayPeriodText(
  r: Pick<LeaveRequest, "kind" | "trip_type" | "start_at" | "end_at">,
  tz?: string,
): string | null {
  if (!isAllDayRequest(r)) return null;
  if (r.kind === "wfh") return wfhDates(r, tz);
  const text = fmtDateSpan(r.start_at, r.end_at, tz);
  return text === "—" ? null : text;
}

/**
 * 主管簽核卡（/ess/approvals）「期間」欄：
 *   有分段（請假、補卡）用 summarizeSegments（≤3 段逐行、>3 段壓縮）；整天型（出差、在家工作）只顯示日期
 *   （`allDayPeriodText`，列上本來就帶 trip_type，看 kind／trip_type 判斷，不猜 00:00／23:59）；其餘「起 ～ 迄」＋時數。
 * 時數：請假寫成天＋時（2026-10-11 業主決定，1 天 ＝ 8 小時，與 summarizeSegments 同一套），加班等維持小時。
 * 結束時間缺席／無效，或與起始同一分鐘（補卡單 startAt = endAt）→ 只顯示起始，不印「～ —」。
 */
export function approvalPeriodText(
  row: Pick<LeaveRequest, "kind" | "trip_type" | "start_at" | "end_at" | "hours" | "segments">,
  opts: { tz?: string } = {},
): string {
  const segs = summarizeSegments(row.segments);
  if (segs) return segs;
  const hours = row.hours != null ? ` · ${formatRequestHours(row.kind, row.hours)}` : "";
  const allDay = allDayPeriodText(row, opts.tz);
  if (allDay) return `${allDay}${hours}`;
  const start = fmtDateTime(row.start_at, opts.tz);
  const end = row.end_at ? fmtDateTime(row.end_at, opts.tz) : "—";
  return end === "—" || end === start ? `${start}${hours}` : `${start} ～ ${end}${hours}`;
}

/**
 * 簽核頁批次結果、勾選框 aria-label 認「哪一張」用的時間（同一個人送了好幾張時靠它分辨）：
 * 整天型（出差、在家工作）只有日期，與簽核卡的期間同一套（`allDayPeriodText`），不印存檔用的 00:00；
 * 其餘（含公出、舊列 trip_type 缺席的出差）維持起始時刻 `MM/DD HH:mm`。
 */
export function approvalWhenText(
  row: Pick<LeaveRequest, "kind" | "trip_type" | "start_at" | "end_at">,
  opts: { tz?: string } = {},
): string {
  return allDayPeriodText(row, opts.tz) ?? fmtDateTime(row.start_at, opts.tz);
}

/**
 * 清單每列第 2 行的期間摘要（五種申請各自的格式，API 新欄位缺席時退化到 start_at／end_at）。
 *
 * 請假的時數寫成天＋時（2026-10-11 業主決定；`opts.hoursPerDay`＝1 天幾小時，省略＝8），加班、在家工作維持小時。
 * 請假**只留請假時數、不再附日曆天數**：日期範圍本身已經看得出橫跨幾天，再寫「3 天 · 1 天 7 時」
 * 會有兩個「天」並排（日曆天 vs 請假天）；整天只寫「全天」，不重複寫「1 天」。
 * 出差（整天，存成 00:00–23:59）只顯示日期，不印時刻；公出有起訖時刻照舊（見 `isAllDayRequest`）。
 */
export function describeRequest(
  r: Pick<
    LeaveRequest,
    | "kind"
    | "start_at"
    | "end_at"
    | "hours"
    | "segments"
    | "payout"
    | "trip_type"
    | "location"
    | "trip_scope"
    | "advance_requested"
    | "estimated_cost"
  >,
  opts: { shift?: ShiftLike; tz?: string; hoursPerDay?: number } = {},
): string {
  const tz = opts.tz;
  const segments = Array.isArray(r.segments) ? r.segments.filter((s) => s && DATE_RE.test(s.date)) : [];
  switch (r.kind) {
    case "leave": {
      const hours = hoursOf(r);
      const hoursText = hours == null ? "" : ` · ${formatLeaveDuration(hours, opts.hoursPerDay)}`;
      if (segments.length === 1) {
        const seg = segments[0];
        const label = periodLabel(seg, opts.shift ?? DEFAULT_SHIFT);
        // 整天只寫「全天」；上午／下午／指定時段才附時數。
        return `${fmtDateWithWeekday(seg.date)}${label}${label === "全天" ? "" : hoursText}`;
      }
      const sortedSegs = [...segments].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
      const dayShift = opts.shift ?? DEFAULT_SHIFT;
      // 舊多日表單的形狀＝「首日可晚到、末日可早退、其餘整天」（對照班別的上下班時間）：只有這種才能寫成「首日–末日」。
      const rangeShape = sortedSegs.every(
        (seg, i) =>
          (i === 0 || normalizeHm(seg.startTime) === normalizeHm(dayShift.start_time)) &&
          (i === sortedSegs.length - 1 || normalizeHm(seg.endTime) === normalizeHm(dayShift.end_time)),
      );
      if (segments.length > 1 && (hasWorkdayGap(sortedSegs) || !rangeShape)) {
        // 自選日期（2026-10-12）：不連續（例 10/12、10/14 下午、10/20）或中間某天只請半天，寫「首日–末日」會看起來
        // 整段都整天請，改逐日列出（整天只寫日期，其他附時段），超過 4 天只列前 3 天＋「等 N 個日期」。
        const sorted = sortedSegs;
        const shift = dayShift;
        const parts = sorted.map((seg) => {
          const label = periodLabel(seg, shift);
          return label === "全天" ? fmtDateShort(seg.date) : `${fmtDateShort(seg.date)} ${label}`;
        });
        const shown = parts.length > 4 ? `${parts.slice(0, 3).join("、")}…等 ${parts.length} 個日期` : parts.join("、");
        return `${shown}${hoursText}`;
      }
      if (segments.length > 1) {
        const first = segments[0];
        const last = segments[segments.length - 1];
        // 首日從中途開始、或末日只請到中途（多日請假可選開始／結束時間）→ 把起訖的日期＋時間都寫出來，
        // 例「10/13 14:00 – 10/15 12:00 · 1 天 7 時」；兩端都是整天維持「10/13–10/15 · 3 天」。
        const shift = opts.shift ?? DEFAULT_SHIFT;
        const startsMidDay = normalizeHm(first.startTime) !== normalizeHm(shift.start_time);
        const endsMidDay = normalizeHm(last.endTime) !== normalizeHm(shift.end_time);
        if (startsMidDay || endsMidDay) {
          const from = `${fmtDateShort(first.date)} ${normalizeHm(first.startTime)}`;
          const to = `${fmtDateShort(last.date)} ${normalizeHm(last.endTime)}`;
          return `${from} – ${to}${hoursText}`;
        }
        return `${fmtDateShort(first.date)}–${fmtDateShort(last.date)}${hoursText}`;
      }
      return `${rangeFromIso(r.start_at, r.end_at, tz)}${hoursText}`;
    }
    case "ot": {
      const hours = hoursOf(r);
      const payout = r.payout === "comp_time" || r.payout === "pay" ? ` · ${PAYOUT_LABEL[r.payout]}` : "";
      return `${rangeFromIso(r.start_at, r.end_at, tz)}${hours == null ? "" : ` · ${fmtHours(hours)}`}${payout}`;
    }
    case "fix_punch": {
      const seg = segments[0];
      if (seg) {
        const type = seg.type === "in" || seg.type === "out" ? PUNCH_TYPE_LABEL[seg.type] : "補卡";
        return `${fmtDateWithWeekday(seg.date)}${type} ${normalizeHm(seg.startTime)}${seg.timeSource === "backfill" ? "（事後補卡）" : ""}`;
      }
      return fmtDateTime(r.start_at, tz);
    }
    case "business_trip": {
      const location = (r.location ?? "").trim();
      // 出差是整天（存成 00:00–23:59）→ 單日只顯示日期；公出有起訖時刻，照舊。
      const period = rangeFromIso(r.start_at, r.end_at, tz, isAllDayRequest(r));
      const parts = [period, location || null, tripTypeText(r) ?? "公出／出差"].filter(Boolean);
      return parts.join(" · ");
    }
    case "petty_cash": {
      const amount = r.advance_requested;
      if (amount != null && amount !== "" && Number(amount) > 0) return fmtMoney(amount);
      // 自行墊付（不預支）：顯示簽核者要核的預估金額，並標明沒有預支。
      const estimated = r.estimated_cost;
      if (estimated != null && estimated !== "" && Number(estimated) > 0) return `自行墊付 · 預估 ${fmtMoney(estimated)}`;
      return amount == null || amount === "" ? "—" : fmtMoney(amount);
    }
    case "wfh": {
      const hours = hoursOf(r);
      const hoursText = hours == null ? "" : ` · ${fmtHours(hours)}`;
      return `${wfhDates(r, tz) ?? rangeFromIso(r.start_at, r.end_at, tz)}${hoursText}`;
    }
    default:
      return rangeFromIso(r.start_at, r.end_at, tz);
  }
}

/** 成功畫面的摘要：從剛送出的 body 反推成清單同款文案（不用等列表重載）。 */
export function describeBody(body: CreateRequestBody, opts: { shift?: ShiftLike; tz?: string; hoursPerDay?: number } = {}): string {
  return describeRequest(
    {
      kind: body.kind,
      start_at: body.startAt,
      end_at: body.endAt,
      hours: body.hours ?? null,
      segments: body.segments ?? null,
      payout: body.payout ?? null,
      trip_type: body.tripType ?? null,
      location: body.location ?? null,
      trip_scope: body.tripScope ?? null,
      advance_requested: body.advanceRequested ?? null,
      estimated_cost: body.estimatedCost ?? null,
    },
    opts,
  );
}

/** 申請單的事由與備註（去頭尾空白，沒填＝null）；兩者內容相同時只留事由，畫面與匯出才不會重複。 */
export function requestNotes(r: { reason?: string | null; remark?: string | null }): { reason: string | null; remark: string | null } {
  const reason = r.reason?.trim() || null;
  const remark = r.remark?.trim() || null;
  return { reason, remark: remark === reason ? null : remark };
}

/** 「我的申請」每列的「事由：…」「備註：…」（公務車的事由叫用途，與簽核畫面一致）；沒填的不列。 */
export function requestNoteLines(r: Pick<LeaveRequest, "kind"> & { reason?: string | null; remark?: string | null }): string[] {
  const { reason, remark } = requestNotes(r);
  return [reason && `${r.kind === "vehicle_booking" ? "用途" : "事由"}：${reason}`, remark && `備註：${remark}`].filter((x): x is string => !!x);
}

/** 清單每列第 1 行的標題：種類（請假加假別名；公出／出差依 trip_type）。 */
export function requestTitle(r: Pick<LeaveRequest, "kind" | "leave_type_name" | "trip_type">): string {
  if (r.kind === "leave") {
    const name = (r.leave_type_name ?? "").trim();
    return name ? `請假 · ${name}` : "請假";
  }
  if (r.kind === "business_trip") {
    return r.trip_type === "business_trip" || r.trip_type === "outing" ? TRIP_TYPE_LABEL[r.trip_type] : KIND_LABEL.business_trip;
  }
  return KIND_LABEL[r.kind] ?? r.kind;
}

/** 多位候選簽核人的連接符（與後端 `current_approver_name` 相同）。 */
const APPROVER_JOINER = "／";

/** POST /requests 回應裡的一關（只取顯示姓名需要的欄位）。 */
export interface CreatedStepName {
  candidateNames?: readonly string[] | null;
  approverName?: string | null;
}

/** 一關的顯示名：多位候選用「／」串；沒有姓名就空字串。 */
export function approvalStepName(step: CreatedStepName): string {
  const names = (step.candidateNames ?? []).map((n) => n.trim()).filter(Boolean);
  if (names.length > 0) return names.join(APPROVER_JOINER);
  return (step.approverName ?? "").trim();
}

/**
 * 送出成功畫面的簽核鏈摘要：兩關以上才有，「簽核關卡：王小明 → 陳老闆（共 2 關）」。
 * 2026-10-11 起零用金與出差／公出一律「主管 → 老闆」兩關，送出後一眼看到「還要誰簽」；
 * 沒有部門主管的人只剩老闆一關、請假／加班／補卡也是單關 → 回空字串，成功畫面維持原樣。
 */
export function approvalChainSummary(steps: readonly CreatedStepName[]): string {
  if (steps.length < 2) return "";
  const names = steps.map(approvalStepName).filter(Boolean);
  if (names.length === 0) return `簽核關卡：共 ${steps.length} 關`;
  return `簽核關卡：${names.join(" → ")}（共 ${steps.length} 關）`;
}

/**
 * 清單每列第 3 行：pending「等待 王小明 簽核（第 1／2 關）」、rejected「駁回理由：…」、
 * approved「已核准 · 09/17 10:21」、cancelled → null。欄位缺席時退化成 null（舊 API）。
 * 多級簽核（2026-09-22）起同一關可有多位候選：有 `current_approver_names` 就用它串「／」，
 * `current_step_kind === "hr"`（HR 覆核關）加註 →「等待 王小明／李小華（HR 覆核）簽核（第 3／3 關）」；
 * `current_step_kind === "fallback"`（老闆關，2026-10-27 起老闆或任一平台管理員都能簽）加註 →
 * 「等待 陳老闆（老闆或平台管理員）簽核（第 2／2 關）」；沒有新欄位時維持原樣（用 `current_approver_name`）。
 */
export function approvalLine(
  r: Pick<
    LeaveRequest,
    | "status"
    | "current_step"
    | "total_steps"
    | "current_approver_name"
    | "current_approver_names"
    | "current_step_kind"
    | "decision_comment"
    | "decided_at"
  >,
  opts: { tz?: string } = {},
): string | null {
  switch (r.status) {
    case "pending": {
      const names = (r.current_approver_names ?? []).map((n) => n.trim()).filter(Boolean);
      const name = names.length > 0 ? names.join(APPROVER_JOINER) : (r.current_approver_name ?? "").trim();
      const hrNote = r.current_step_kind === "hr" ? "（HR 覆核）" : r.current_step_kind === "fallback" ? "（平台管理員（老闆））" : "";
      const total = r.total_steps != null && Number(r.total_steps) > 0 ? Number(r.total_steps) : null;
      const step = r.current_step != null && Number(r.current_step) > 0 ? Number(r.current_step) : 1;
      const stepText = total && total > 1 ? `（第 ${step}／${total} 關）` : "";
      // 有加註時全形括號後直接接「簽核」，不再留半形空白
      if (name) return `等待 ${name}${hrNote || " "}簽核${stepText}`;
      if (total) return `等待簽核${stepText}`;
      return null;
    }
    case "rejected": {
      const comment = (r.decision_comment ?? "").trim();
      if (comment) return `駁回理由：${comment}`;
      return r.decided_at ? `已駁回 · ${fmtDateTime(r.decided_at, opts.tz)}` : null;
    }
    case "approved":
      return r.decided_at ? `已核准 · ${fmtDateTime(r.decided_at, opts.tz)}` : null;
    default:
      return null;
  }
}

/**
 * 「我的申請」各關的簽核意見（2026-10-12）。GET /requests 每列都帶整條 steps[]、每關含簽核者加註的意見，
 * 但清單只看得到 `decision_comment`（駁回理由＝決定那一關）——兩關以上的單，第一關主管的意見申請人看不到，
 * 簽核卡上卻寫著「簽核意見（申請人看得到）」。回顯示用的行（依關卡順序），例：
 *   「第 1 關・王小明 已核准 10/12 14:05：請注意交接」
 *   單關的單不寫「第 N 關」：「王小明 已核准 10/12 14:05：請注意交接」；HR 覆核關比照 `approvalLine` 加註「（HR 覆核）」。
 * 規則（所有申請種類一致）：
 *   • 只列有意見的關——沒填意見的核准關、待簽的關都不列，沒意見的單不會多出任何一行。
 *   • 單據已駁回時，駁回那一關的理由已由 `approvalLine` 的「駁回理由：…」顯示，這裡不重複；其他關照列。
 *   • 姓名用該關實際簽的人（`approver_name`），沒有再退回候選姓名。
 *   • steps 缺漏或 null（舊 API）→ 空陣列。
 */
export function approvalComments(r: Pick<LeaveRequest, "status" | "steps">, opts: { tz?: string } = {}): string[] {
  const steps = Array.isArray(r.steps) ? [...r.steps].sort((a, b) => a.step_order - b.step_order) : [];
  const multi = steps.length > 1;
  const lines: string[] = [];
  for (const s of steps) {
    const comment = (s.comment ?? "").trim();
    if (!comment) continue;
    if (s.decision !== "approved" && s.decision !== "rejected") continue;
    if (s.decision === "rejected" && r.status === "rejected") continue;
    const actor =
      (s.approver_name ?? "").trim() || approvalStepName({ candidateNames: s.candidate_names, approverName: s.approver_name });
    const who = [multi ? `第 ${s.step_order} 關` : "", actor].filter(Boolean).join("・");
    const hrNote = s.kind === "hr" ? "（HR 覆核）" : "";
    const head = `${who}${hrNote}`;
    const acted = s.acted_at ? fmtDateTime(s.acted_at, opts.tz) : "—";
    const when = acted === "—" ? "" : ` ${acted}`;
    // 全形括號後直接接動詞（與 approvalLine 同），其餘用半形空白隔開
    const lead = head ? (hrNote ? head : `${head} `) : "";
    lines.push(`${lead}${s.decision === "rejected" ? "已駁回" : "已核准"}${when}：${comment}`);
  }
  return lines;
}

/** 每張單附件上限（與 API attachments.ts 的 MAX_FILES 一致）。 */
export const MAX_REQUEST_ATTACHMENTS = 3;

/**
 * 「我的申請」能不能補傳附件：待簽核、附件數已知且未滿 3 個（任何種類都行，API 不分 kind）。
 * 缺憑證的假單（needsAttachment）一定符合。
 */
export function canAddAttachment(r: Pick<LeaveRequest, "status" | "attachment_count">): boolean {
  return r.status === "pending" && typeof r.attachment_count === "number" && r.attachment_count < MAX_REQUEST_ATTACHMENTS;
}

/** pending 請假、假別需憑證、且一個附件都沒有 → 顯示「缺憑證」。 */
export function needsAttachment(
  r: Pick<LeaveRequest, "status" | "kind" | "requires_attachment" | "attachment_count">,
): boolean {
  return r.status === "pending" && r.kind === "leave" && r.requires_attachment === true && r.attachment_count === 0;
}

/** 餘額桶（`GET /leave-balances` 的一列）判斷期間用得到的最小形狀。 */
export interface BalanceBucketLike {
  leave_type_id: string;
  entitled: number | string;
  used: number | string;
  deferred: number | string;
  /** 特休週年制（W1，2026-09-23）：桶的期間；舊 API／舊列沒有這兩欄。 */
  period_start?: string | null;
  period_end?: string | null;
  /** 曆年桶的年份（＝period_start 的年）；沒有 period 欄時用它對申請起日的年份。 */
  year?: number | null;
}

/**
 * 找出「含這個日期」的那一個餘額桶。
 *
 * 週年制（W1）之後，同一個人同一假別會同時存在**兩個以上**的桶（去年週年期、
 * 今年週年期），全部加總會把已經過期的額度也算進來 → 畫面顯示的剩餘時數偏多，
 * 送單前的「超過剩餘時數」提醒就失效。所以改成挑一個：
 *   1. 有 `period_start`／`period_end` 的列：`period_start <= date <= period_end`。
 *   2. 都沒中、且有沒帶 period 欄的舊列：用 `year` 對 `date` 的年份。
 *   3. 還是沒有 → null（呼叫端顯示「尚未設定額度」，不擋送單）。
 * 日期一律是 `YYYY-MM-DD`，字串比較即可。
 */
export function balanceBucketFor<T extends BalanceBucketLike>(
  balances: readonly T[],
  leaveTypeId: string,
  date: string,
): T | null {
  const rows = balances.filter((b) => b.leave_type_id === leaveTypeId);
  if (rows.length === 0) return null;
  const inPeriod = rows.find(
    (b) =>
      typeof b.period_start === "string" &&
      typeof b.period_end === "string" &&
      b.period_start <= date &&
      date <= b.period_end,
  );
  if (inPeriod) return inPeriod;
  const year = Number(date.slice(0, 4));
  const legacy = rows.find((b) => !b.period_start && !b.period_end && Number(b.year) === year);
  return legacy ?? null;
}

/**
 * 假別剩餘時數＝**含申請起日那一個桶**的 entitled + deferred − used。
 * 找不到對應的桶 → null（尚未設定額度／不在任何期間內），呼叫端不顯示也不擋送單。
 *
 * `asOf` 省略時用今天——呼叫端能拿到申請起日的話請傳進來（跨週年期的單才會算對）。
 */
export function remainingHours(
  balances: readonly BalanceBucketLike[],
  leaveTypeId: string,
  asOf: string = todayKey(),
): number | null {
  const bucket = balanceBucketFor(balances, leaveTypeId, asOf);
  if (!bucket) return null;
  return round2((Number(bucket.entitled) || 0) + (Number(bucket.deferred) || 0) - (Number(bucket.used) || 0));
}

/**
 * 補卡單給簽核者看的時間說明（2026-12-24）：送出時間、填寫時間分開列；事後補卡與遲到原因標清楚。
 * 不是補卡單 → 空陣列。舊單（沒有 timeSource）只列送出時間與補卡時間。
 */
export function fixPunchTimingLines(r: { kind: string; segments?: unknown; created_at: string }, tz?: string): string[] {
  if (r.kind !== "fix_punch") return [];
  const lines = [`送出時間：${fmtDateTime(r.created_at, tz) ?? "—"}`];
  for (const seg of (Array.isArray(r.segments) ? r.segments : []) as LeaveSegment[]) {
    const label = seg.type === "in" || seg.type === "out" ? PUNCH_TYPE_LABEL[seg.type] : "補卡";
    const at = `${fmtDateWithWeekday(seg.date)} ${normalizeHm(seg.startTime)}`;
    if (seg.timeSource === "submission") lines.push(`${label}時間：${at}（＝送出時間）`);
    else if (seg.timeSource === "backfill") lines.push(`填寫的${label}時間：${at}（事後補卡，員工填寫）`);
    else lines.push(`${label}時間：${at}`);
    if (seg.lateReason) lines.push(`遲到 ${seg.lateMinutes ?? 0} 分，原因：${seg.lateReason}`);
  }
  return lines;
}

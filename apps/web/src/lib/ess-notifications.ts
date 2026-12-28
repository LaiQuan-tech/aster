/**
 * 通知／簽核卡的純函式（不碰 React／DOM；全部有單元測試）。
 *
 * - `isUnread`／`notificationLink`：通知列表「整列可點→標已讀→導頁」用。
 * - `summarizeSegments`：簽核卡把多段請假壓成一屏看得完的文字。
 * - `TYPE_LABEL`：通知類型 → 員工看得懂的中文 Pill。
 *
 * payload 形狀（apps/api）：
 *   approval          `{ requestId, requestKind, event: "submitted"|"advanced"|"approved"|"rejected", currentStep }`
 *   missing_punch     `{ date, issue }`
 *   attendance_sheet  `{ sheetId, period, … }`
 *   anomaly           `{ anomalyType, from, to, detail }`
 *   late_report       `{ lateReportId, employeeId, workDate, lateMinutes }`（2026-10-11 遲到說明，給主管與老闆）
 *   bonus_run         `{ bonusRunId, event: submitted|approved|returned|withdrawn, auto?, audience? }`（2026-10-26 獎金批次核准：送審給老闆、核准／退回給送審人）
 *   vehicle_*         `{ vehicleId, plateNo, bookingId?, tripId?, kind? }`（2026-11-05 公務車：vehicle_reminder／vehicle_condition／vehicle_booking_cancelled）
 *   worklog_*         2026-12-07 工作日誌：worklog_reminder（本人，連到 /ess/worklog）／worklog_interview（主管／老闆，連到後台工作日誌）
 *   announcement      不看 payload 內容（正式 API 目前沒有產生點，只有 demo 種子；payload 也沒有公告 id）
 * 未讀 ＝ `payload.read !== true`（標記已讀是把 `read: true` 併進 payload）。
 */
import type { LeaveSegment, NotificationItem } from "./ess-api";
import { fmtDateShort } from "./ess-format";
import { formatLeaveDuration } from "./leave-duration";
import { needsDayList } from "./leave-gaps";

/* ------------------------------------------------------------ 類型 --- */

/** 通知類型 → Pill 文字；不在表內的用 `typeLabel()` 退化成「通知」。 */
export const TYPE_LABEL: Record<string, string> = {
  approval: "簽核",
  missing_punch: "忘打卡",
  attendance_sheet: "出勤月表",
  anomaly: "出勤待確認",
  announcement: "公告",
  late_report: "遲到說明",
  bonus_run: "獎金批次",
  vehicle_reminder: "公務車提醒",
  vehicle_condition: "車況待確認",
  vehicle_booking_cancelled: "用車取消",
  disbursement: "已放款",
  profile_change_request: "資料異動",
  profile_change_reviewed: "資料異動",
  calendar_import_draft: "行事曆",
  calendar_import_revision: "行事曆",
  calendar_import_fetch_failed: "行事曆",
  payroll_period: "月結",
  overtime_unapproved_punch: "未核准出勤",
  // 2026-12-07 工作日誌：本人提醒（日誌／每週計畫未填）、主管／老闆的面談通知。
  worklog_reminder: "工作日誌提醒",
  punch_reminder: "未打卡提醒",
  worklog_interview: "工作日誌面談",
  law_watch_change: "法規更新",
  law_watch_failed: "法規更新",
  law_watch_annual: "法規更新",
  // 2026-12-28 補齊：API 有發、這裡沒列的類型原本一律顯示成看不出是什麼的「通知」。
  duty_swap: "值日換班",
  vendor_bank_change_request: "廠商帳戶變更",
  project_task_reminder: "專案任務提醒",
  project_milestone_confirmed: "客戶確認里程碑",
  daily_digest: "今日待辦摘要",
  comp_time_reconcile: "補休帳待確認",
};

/**
 * 通知類型 Pill 的說明（滑鼠移過去／長按顯示）：這類通知是什麼、點下去會去哪。
 * 不在表內就沒有說明（Pill 不帶 title）。
 */
export const TYPE_HINT: Record<string, string> = {
  approval: "申請單的簽核進度：輪到你簽，或你送的單被核准／駁回。點一下前往那張單。",
  missing_punch: "系統發現某天少了上班或下班卡。點一下前往補卡申請（已帶好日期）。",
  punch_reminder: "今天到現在還沒打卡的提醒。上班卡直接回首頁打；下班卡前往補卡申請。",
  attendance_sheet: "出勤月表的送審、核准或退回。點一下前往那張月表。",
  anomaly: "出勤紀錄有需要確認的地方（例如連續遲到、多日沒有打卡）。點一下看那段期間的打卡紀錄。",
  announcement: "公司公告。點一下前往公告頁；需簽收的請打勾「我已看過」。",
  late_report: "同仁填了遲到原因，由老闆決定是否影響全勤。點一下前往簽核頁的「遲到說明」。",
  bonus_run: "獎金批次的送審、核准或退回。",
  vehicle_reminder: "公務車的保養、驗車或逾時未還提醒。",
  vehicle_condition: "還車時回報了車況，需要管理員確認。",
  vehicle_booking_cancelled: "你預約的公務車被取消了。點一下前往公務車頁重新預約。",
  disbursement: "你負責的專案有款項已放款。點一下前往該專案。",
  profile_change_request: "同仁送出個人資料異動，等人資審核。",
  profile_change_reviewed: "你送出的個人資料異動已審核。點一下前往「我的資料」看結果。",
  overtime_unapproved_punch: "部屬在沒有核准加班單的日子出勤，請提醒他補送加班單。",
  worklog_reminder: "工作日誌或每週計畫還沒寫。點一下前往填寫。",
  worklog_interview: "同仁工作日誌缺寫達到面談門檻。",
  duty_swap: "值日／總機換班的申請或結果。點一下前往值日換班頁。",
  project_task_reminder: "指派給你的專案任務快到期或已逾期。",
  project_milestone_confirmed: "客戶在進度頁確認了里程碑，可以安排請款；系統不會自動改請款日期。",
  daily_digest: "今天需要你處理的事項彙總。",
  comp_time_reconcile: "補休帳有需要人工確認的地方。",
};

export function typeHint(type: string | null | undefined): string | undefined {
  return (type && TYPE_HINT[type]) || undefined;
}

export function typeLabel(type: string | null | undefined): string {
  return (type && TYPE_LABEL[type]) || "通知";
}

/* ------------------------------------------------------------ 未讀 --- */

/** 未讀＝payload 沒有 `read: true`（payload 缺席／null／read=false 都算未讀）。 */
export function isUnread(n: Pick<NotificationItem, "payload">): boolean {
  const payload = n.payload;
  if (!payload || typeof payload !== "object") return true;
  return payload.read !== true;
}

/* ------------------------------------------------------------ 導頁 --- */

/**
 * 通知點下去要去哪一頁；回 null 代表沒有對應頁（只展開內文）。
 * 2026-11-09 起搬到 packages/rules/src/notification-link.ts，API 寄 Email／LINE 的連結用同一份
 * （對照表與收件角色規則見該檔；單元測試 packages/rules/src/__tests__/notification-link.test.ts）。
 * web 沒有相依 @hr/rules 套件（不需先 build dist），直接 import 零相依的原始檔。
 */
export { notificationLink } from "../../../../packages/rules/src/notification-link";

/* ------------------------------------------------------- 請假分段 --- */

/**
 * 補卡段卡別 → 顯示文字。六種都要列（與 API PUNCH_SEGMENT_TYPES 同組）：2026-09-23 正式站
 * 一張補「外出開始／結束」的單在 /ess/approvals 顯示成「09/17 15:00 · undefined」，就是這張表
 * 當時只有 in／out。認不得的值退回「補卡（原值）」，永遠不再印 undefined。
 */
const PUNCH_TYPE_LABEL: Record<NonNullable<LeaveSegment["type"]>, string> = {
  in: "補上班卡",
  out: "補下班卡",
  break_in: "補休息開始卡",
  break_out: "補休息結束卡",
  outing_in: "補外出開始卡",
  outing_out: "補外出結束卡",
};

export function punchTypeLabel(type: string): string {
  return (PUNCH_TYPE_LABEL as Record<string, string | undefined>)[type] ?? `補卡（${type}）`;
}

/**
 * 單段：`09/18 09:00–18:00 · 1 天`、`09/18 14:00–18:00 · 4 時`（請假時數寫成天＋時，2026-10-11 業主決定，
 * 1 天 ＝ 8 小時）；補卡段：`09/18 09:00 · 補上班卡`。
 */
export function summarizeSegment(seg: LeaveSegment): string {
  const date = fmtDateShort(seg.date);
  if (seg.type) {
    return `${date} ${seg.startTime} · ${punchTypeLabel(seg.type)}`;
  }
  const hours = Number(seg.hours);
  const hoursText = Number.isFinite(hours) && hours > 0 ? ` · ${formatLeaveDuration(hours)}` : "";
  return `${date} ${seg.startTime}–${seg.endTime}${hoursText}`;
}

/**
 * 多段請假壓成卡片文字：
 *   - 0 段 → ""
 *   - ≤3 段 → 逐段一行（換行分隔；渲染時用 `whitespace-pre-line`）
 *   - >3 段 → 「09/18–09/25 全天 ×6 · 6 天」
 *     時段全部相同且 ≥8 小時叫「全天」；相同但不足 8 小時顯示 `HH:mm–HH:mm`；
 *     時段不一致（多日請假的首日從中途開始、末日只請到中途）→ 寫出起訖的日期＋時間，
 *     例「10/13 14:00 – 10/17 12:00 ×5 · 3 天 7 時」，簽核者才看得出首尾不是整天。
 *   末尾的時數是請假總時數（天＋時，1 天 ＝ 8 小時）；「×N」是段數（日曆上的天），兩者不是同一個「天」。
 *   - >3 段但日期不連續（中間有沒請的上班日）或中間某天只請部分時段（見 leave-gaps 的 needsDayList）
 *     → 不壓縮：逐段一行，最後一行「共 N 天 M 時」。
 */
export function summarizeSegments(segs: LeaveSegment[] | null | undefined): string {
  if (!segs || segs.length === 0) return "";
  if (segs.length <= 3) return segs.map(summarizeSegment).join("\n");

  const sorted = [...segs].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  const first = sorted[0];
  const last = sorted[sorted.length - 1];
  const total = sorted.reduce((sum, seg) => {
    const hours = Number(seg.hours);
    return sum + (Number.isFinite(hours) ? hours : 0);
  }, 0);
  // 自選日期（2026-10-12）：不連續，或中間某天只請半天 → 壓成「首日–末日」會看起來整段都整天請 → 逐段一行＋合計。
  if (needsDayList(sorted)) return [...sorted.map(summarizeSegment), `共 ${formatLeaveDuration(total)}`].join("\n");
  const sameSlot = sorted.every((seg) => seg.startTime === first.startTime && seg.endTime === first.endTime);
  if (!sameSlot) {
    return `${fmtDateShort(first.date)} ${first.startTime} – ${fmtDateShort(last.date)} ${last.endTime} ×${sorted.length} · ${formatLeaveDuration(total)}`;
  }
  const slotHours = Number(first.hours);
  const slot = Number.isFinite(slotHours) && slotHours >= 8 ? "全天" : `${first.startTime}–${first.endTime}`;
  return `${fmtDateShort(first.date)}–${fmtDateShort(last.date)} ${slot} ×${sorted.length} · ${formatLeaveDuration(total)}`;
}

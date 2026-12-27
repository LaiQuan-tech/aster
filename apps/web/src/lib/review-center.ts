/**
 * 統一審核中心（/admin/review）的純函式：把各來源的待審列組裝成同一種佇列列、
 * 依類型篩選／計數、相對等待時間。畫面在 app/admin/review/page.tsx，API 抓取與
 * 動作執行都在畫面；這裡不打 API，方便單元測試（__tests__/review-center.test.ts）。
 *
 * 權限一律用 API 回的旗標，不在前端猜角色：
 *   - 表單簽核：GET /requests/pending-approvals 本身就是「輪到我」。
 *   - 放款：只收 mine=true（輪到我這一關）；別人的關不進佇列、不計數。
 *   - 遲到：canDecide（老闆）才收；自己的／已鎖定的列保留但 canAct=false 並說明。
 *   - 獎金批次：canApprove 才收；自己送審的（selfSubmitted）保留但不能按。
 *   - 廠商帳戶變更：只收 canDecide=true。
 *   - 其餘（月表／報銷／核銷／個資／招募／考核）：清單本身就是權限（抓不到＝該類隱藏）。
 *   - 公告簽收：只顯示待簽人數＋明細連結，沒有一鍵動作。
 *
 * 退回原因：表單簽核維持原行為（選填）；其餘退回／退件一律必填（validateReviewNote）。
 */
import type { ExpenseClaim, JobRequisition, LeaveRequest, Offer } from "./admin-api";
import { contentLines, kindChipLabel } from "./approval-view";
import type { SheetListItem } from "./attendance-sheets-api";
import { runGrandAmount, type BonusRunDetail } from "./bonus-api";
import type { VendorBankChangeRequest } from "./company-api";
import type { PendingDisbursementApproval } from "./disbursements-api";
import type { PendingApproval } from "./ess-api";
import type { KpiReview } from "./kpi-api";
import { LATE_LOCKED_NOTE, OWN_LATE_REPORT_NOTE, type LateReport } from "./late-reports-api";
import type { SettlementItem } from "./leave-settlement-api";
import { formatMoney3 as fmt } from "./money";
import type { ProfileChangeRequest } from "./people-extras-api";

/* ------------------------------------------------------------- 類型 ----- */

export type ReviewKind =
  | "form"
  | "disbursement"
  | "late"
  | "sheet"
  | "expense"
  | "leave_settlement"
  | "bonus"
  | "vendor_bank"
  | "profile"
  | "offer"
  | "requisition"
  | "kpi"
  | "announcement";

/** chips 與排序的固定順序（錢與簽核在前，資訊類在後）。 */
export const REVIEW_KIND_ORDER: readonly ReviewKind[] = [
  "form",
  "disbursement",
  "late",
  "sheet",
  "expense",
  "leave_settlement",
  "bonus",
  "vendor_bank",
  "profile",
  "offer",
  "requisition",
  "kpi",
  "announcement",
];

export const REVIEW_KIND_LABEL: Record<ReviewKind, string> = {
  form: "表單簽核",
  disbursement: "放款",
  late: "遲到說明",
  sheet: "出勤月表",
  expense: "報銷",
  leave_settlement: "假單核銷",
  bonus: "獎金批次",
  vendor_bank: "廠商帳戶變更",
  profile: "個資異動",
  offer: "錄用核准",
  requisition: "職缺需求",
  kpi: "考核定案",
  announcement: "公告簽收",
};

/** 徽章色（對齊 ess-ui PillTone，不 import 元件保持純函式）。 */
export type ReviewTone = "gray" | "green" | "amber" | "red" | "blue" | "brand";

export const REVIEW_KIND_TONE: Record<ReviewKind, ReviewTone> = {
  form: "blue",
  disbursement: "amber",
  late: "red",
  sheet: "blue",
  expense: "amber",
  leave_settlement: "gray",
  bonus: "brand",
  vendor_bank: "red",
  profile: "gray",
  offer: "green",
  requisition: "green",
  kpi: "brand",
  announcement: "gray",
};

export type ReviewActionId = "approve" | "reject" | "affects" | "exempt" | "settle" | "finalize";

export interface ReviewAction {
  id: ReviewActionId;
  label: string;
  /** primary＝主動作（核准類）；danger＝退回類；secondary＝其餘。 */
  tone: "primary" | "secondary" | "danger";
}

/** 動作執行需要的原始列（畫面依 kind 分派到各 API client）。 */
export type ReviewPayload =
  | { kind: "form"; row: PendingApproval }
  | { kind: "disbursement"; row: PendingDisbursementApproval }
  | { kind: "late"; row: LateReport }
  | { kind: "sheet"; row: SheetListItem }
  | { kind: "expense"; row: ExpenseClaim }
  | { kind: "leave_settlement"; row: SettlementItem; period: string }
  | { kind: "bonus"; row: BonusRunDetail }
  | { kind: "vendor_bank"; row: VendorBankChangeRequest }
  | { kind: "profile"; row: ProfileChangeRequest }
  | { kind: "offer"; row: Offer }
  | { kind: "requisition"; row: JobRequisition }
  | { kind: "kpi"; row: KpiReview }
  | { kind: "announcement"; row: AnnouncementPending };

export interface AnnouncementPending {
  id: string;
  title: string;
  createdAt: string | null;
  /** 尚未簽收的人數（>0 才進佇列）。 */
  pendingCount: number;
}

export interface ReviewItem {
  /** 全頁唯一：`${kind}:${id}`。 */
  key: string;
  kind: ReviewKind;
  id: string;
  /** 標題（單別／金額／批次名…）。 */
  title: string;
  /** 申請人／對象。 */
  subject: string;
  /** 一行摘要：日期／金額／事由（精簡，明細看原頁）。 */
  summary: string;
  /** 狀態加註（第幾關、待處理、不能自己審…）；沒有就 null。 */
  statusNote: string | null;
  /** 等待起算時間（ISO 或 YYYY-MM-DD）；API 沒給就 null（不顯示等待）。 */
  createdAt: string | null;
  detailHref: string;
  /** 現在能不能在這裡按動作（權限旗標／own／locked 決定）。 */
  canAct: boolean;
  actions: ReviewAction[];
  /** 有備註欄時的 placeholder；null＝不顯示備註欄。 */
  notePlaceholder: string | null;
  /** 退回／退件是否必填原因（表單簽核選填、其餘必填）。 */
  rejectReasonRequired: boolean;
  payload: ReviewPayload;
}

/* ------------------------------------------------------------- 來源 ----- */

export interface ReviewSources {
  forms?: readonly PendingApproval[] | null;
  disbursements?: readonly PendingDisbursementApproval[] | null;
  late?: { canDecide: boolean; lateReports: readonly LateReport[] } | null;
  /** 本月＋上月、submitted(scope=mine) 與 manager_reviewed 的聯集（這裡再去重）。 */
  sheets?: readonly SheetListItem[] | null;
  expenses?: readonly ExpenseClaim[] | null;
  leaveSettlement?: { period: string; items: readonly SettlementItem[] } | null;
  bonus?: { canApprove: boolean; runs: readonly BonusRunDetail[] } | null;
  vendorBankChanges?: readonly VendorBankChangeRequest[] | null;
  profileChanges?: readonly ProfileChangeRequest[] | null;
  offers?: readonly Offer[] | null;
  requisitions?: readonly JobRequisition[] | null;
  kpiReviews?: readonly KpiReview[] | null;
  announcements?: readonly AnnouncementPending[] | null;
  /** id → 姓名（報銷／考核列只有 employee_id，畫面用員工清單對；對不到回 null）。 */
  employeeName?: (id: string) => string | null;
  /** id → 報銷類別名。 */
  expenseCategoryName?: (id: string) => string | null;
  /** id → 候選人姓名（錄用單只有 candidate_id）。 */
  candidateName?: (id: string) => string | null;
}

const APPROVE: ReviewAction = { id: "approve", label: "核准", tone: "primary" };
const REJECT: ReviewAction = { id: "reject", label: "退回", tone: "danger" };
const NOTE_APPROVE_OPTIONAL_REJECT_REQUIRED = "備註（核准選填、退回必填原因）";

function join(parts: Array<string | null | undefined>, sep = "・"): string {
  return parts.map((p) => (p ?? "").trim()).filter(Boolean).join(sep);
}

function maskAccount(account: string | null | undefined): string {
  const digits = (account ?? "").replace(/\D/g, "");
  return digits.length >= 4 ? `****${digits.slice(-4)}` : "—";
}

/* ---------------------------------------------------------- 組裝佇列 --- */

export function buildReviewQueue(src: ReviewSources): ReviewItem[] {
  const items: ReviewItem[] = [];
  const empName = src.employeeName ?? (() => null);

  for (const row of src.forms ?? []) {
    items.push({
      key: `form:${row.id}`,
      kind: "form",
      id: row.id,
      title: kindChipLabel(row),
      subject: join([row.employee_name, row.department_name]) || "—",
      summary: contentLines(row as LeaveRequest).join("・"), // PendingApproval 的選填欄位與 LeaveRequest 型別不完全相容，執行期同一形狀
      statusNote: row.total_steps > 1 ? `第 ${row.current_step}/${row.total_steps} 關` : null,
      createdAt: row.created_at,
      detailHref: `/admin/approvals?id=${encodeURIComponent(row.id)}`,
      canAct: true,
      actions: [APPROVE, { id: "reject", label: "駁回", tone: "danger" }],
      notePlaceholder: "簽核意見（選填，駁回也選填）",
      rejectReasonRequired: false,
      payload: { kind: "form", row },
    });
  }

  for (const row of src.disbursements ?? []) {
    if (!row.mine) continue; // 不是我這一關：不進佇列、不計數
    items.push({
      key: `disbursement:${row.id}`,
      kind: "disbursement",
      id: row.id,
      title: `${fmt(row.amount)}・${row.payeeName}`,
      subject: `申請：${row.submittedByName ?? row.createdByName ?? "—"}`,
      summary: join([row.disbursementNo, row.allocationLabel, row.purpose, row.note]),
      statusNote: row.totalSteps > 1 ? `第 ${row.currentStepOrder}/${row.totalSteps} 關` : null,
      createdAt: row.submittedAt ?? row.createdAt,
      detailHref: `/admin/disbursements/${encodeURIComponent(row.id)}`,
      canAct: true,
      actions: [{ id: "approve", label: "核准放款", tone: "primary" }, REJECT],
      notePlaceholder: NOTE_APPROVE_OPTIONAL_REJECT_REQUIRED,
      rejectReasonRequired: true,
      payload: { kind: "disbursement", row },
    });
  }

  if (src.late?.canDecide) {
    for (const row of src.late.lateReports) {
      if (row.decision !== null) continue;
      const blocked = row.own ? OWN_LATE_REPORT_NOTE : row.lockedReason ? LATE_LOCKED_NOTE[row.lockedReason] : null;
      items.push({
        key: `late:${row.id}`,
        kind: "late",
        id: row.id,
        title: `遲到 ${row.lateMinutes} 分鐘`,
        subject: row.employeeName,
        summary: join([row.workDate, row.reason]),
        statusNote: blocked,
        createdAt: row.punchAt,
        detailHref: "/admin/punch-records?view=late",
        canAct: !blocked,
        actions: blocked
          ? []
          : [
              { id: "affects", label: "影響全勤", tone: "secondary" },
              { id: "exempt", label: "不影響全勤", tone: "primary" },
            ],
        notePlaceholder: blocked ? null : "備註（選填）",
        rejectReasonRequired: false,
        payload: { kind: "late", row },
      });
    }
  }

  const seenSheets = new Set<string>();
  for (const row of src.sheets ?? []) {
    if (seenSheets.has(row.id)) continue;
    if (row.status !== "submitted" && row.status !== "manager_reviewed") continue;
    seenSheets.add(row.id);
    const financeStage = row.status === "manager_reviewed";
    const anomalies = row.anomalyCount.error + row.anomalyCount.warn;
    items.push({
      key: `sheet:${row.id}`,
      kind: "sheet",
      id: row.id,
      title: `${row.period} 出勤月表`,
      subject: join([row.employeeName, row.department]) || row.employeeName,
      summary: join([
        financeStage ? "主管已審・待財務核准" : "待主管審核",
        anomalies > 0 ? `待確認 ${anomalies} 筆` : null,
        row.otTotalMinutes > 0 ? `加班 ${Math.round((row.otTotalMinutes / 60) * 10) / 10} 小時` : null,
      ]),
      statusNote: null,
      createdAt: row.submittedAt,
      detailHref: `/admin/attendance-statements?employee=${encodeURIComponent(row.employeeId)}&period=${encodeURIComponent(row.period)}`,
      canAct: true,
      actions: [APPROVE, REJECT],
      // 主管審的備註會送出；財務核准端點不收備註，標示清楚不要讓人白打。
      notePlaceholder: financeStage ? "退回必填原因（核准不需備註）" : NOTE_APPROVE_OPTIONAL_REJECT_REQUIRED,
      rejectReasonRequired: true,
      payload: { kind: "sheet", row },
    });
  }

  for (const row of src.expenses ?? []) {
    if (row.status !== "submitted") continue;
    const category = src.expenseCategoryName?.(row.category_id) ?? null;
    items.push({
      key: `expense:${row.id}`,
      kind: "expense",
      id: row.id,
      title: `${fmt(row.amount)}・${category ?? "報銷"}`,
      subject: empName(row.employee_id) ?? "—",
      summary: join([row.incurred_on, row.nature === "allowance" ? "定額補貼" : "實報實銷", row.note]),
      // 報銷沒有逐筆核准：月結時入帳，這裡只能退件，不要假裝核准。
      statusNote: "待處理（月結入帳）",
      createdAt: row.incurred_on,
      detailHref: `/admin/expenses?period=${encodeURIComponent(row.period)}`,
      canAct: true,
      actions: [{ id: "reject", label: "退件", tone: "danger" }],
      notePlaceholder: "退件原因（必填）",
      rejectReasonRequired: true,
      payload: { kind: "expense", row },
    });
  }

  if (src.leaveSettlement) {
    const { period, items: rows } = src.leaveSettlement;
    for (const row of rows) {
      if (row.settledAt) continue;
      items.push({
        key: `leave_settlement:${row.id}`,
        kind: "leave_settlement",
        id: row.id,
        title: `${row.leaveType.name}・${row.periodHours ?? row.hours} 小時`,
        subject: join([row.employee.name, row.employee.departmentName]) || row.employee.name,
        summary: join([
          row.startDate === row.endDate ? row.startDate : `${row.startDate} → ${row.endDate}`,
          row.crossMonth ? "跨月" : null,
          row.requiresAttachment && row.attachmentCount === 0 ? "缺附件" : null,
        ]),
        statusNote: `${period} 待核銷`,
        createdAt: row.startDate,
        detailHref: "/admin/leave-balances?tab=settlement",
        canAct: true,
        actions: [{ id: "settle", label: "核銷", tone: "primary" }],
        notePlaceholder: null,
        rejectReasonRequired: false,
        payload: { kind: "leave_settlement", row, period },
      });
    }
  }

  if (src.bonus?.canApprove) {
    for (const detail of src.bonus.runs) {
      const { run } = detail;
      if (run.status !== "pending_approval") continue;
      const self = detail.selfSubmitted === true;
      items.push({
        key: `bonus:${run.id}`,
        kind: "bonus",
        id: run.id,
        title: `${run.label}・${fmt(runGrandAmount(run.totals))}`,
        subject: `${run.totals.employeeCount} 人・${run.totals.projectCount} 個專案`,
        summary: join([`基準日 ${run.asOf}`, run.note]),
        statusNote: self ? "你送審的批次，請由其他老闆／平台管理員核准" : null,
        createdAt: run.submittedAt ?? run.createdAt,
        detailHref: `/admin/bonus-runs/${encodeURIComponent(run.id)}`,
        canAct: !self,
        actions: self ? [] : [APPROVE, REJECT],
        notePlaceholder: self ? null : "退回原因（必填，核准不需備註）",
        rejectReasonRequired: true,
        payload: { kind: "bonus", row: detail },
      });
    }
  }

  for (const row of src.vendorBankChanges ?? []) {
    if (!row.canDecide) continue;
    items.push({
      key: `vendor_bank:${row.id}`,
      kind: "vendor_bank",
      id: row.id,
      title: row.vendorName ?? "廠商帳戶變更",
      subject: `申請：${row.requestedByName ?? "—"}`,
      summary: join([
        row.vendorBankAccountId ? `其他帳號「${row.vendorBankAccountLabel ?? "—"}」` : "主要帳戶",
        `新帳戶 ${row.new.bankName ?? ""} ${maskAccount(row.new.bankAccount)}（${row.new.accountHolder ?? "—"}）`,
        row.reason,
      ]),
      statusNote: null,
      createdAt: row.createdAt,
      detailHref: `/admin/vendors/${encodeURIComponent(row.vendorId)}`,
      canAct: true,
      actions: [APPROVE, REJECT],
      notePlaceholder: NOTE_APPROVE_OPTIONAL_REJECT_REQUIRED,
      rejectReasonRequired: true,
      payload: { kind: "vendor_bank", row },
    });
  }

  for (const row of src.profileChanges ?? []) {
    if (row.status !== "pending") continue;
    items.push({
      key: `profile:${row.id}`,
      kind: "profile",
      id: row.id,
      title: `資料異動 ${row.fields.length} 項`,
      subject: row.employeeName ?? empName(row.employee_id) ?? "—",
      summary: row.fields
        .map((f) => `${f.label}：${String(f.from ?? "（空）")} → ${String(f.to ?? "（清空）")}`)
        .join("・"),
      statusNote: null,
      createdAt: row.created_at,
      detailHref: `/admin/employees/${encodeURIComponent(row.employee_id)}`,
      canAct: true,
      actions: [APPROVE, REJECT],
      notePlaceholder: NOTE_APPROVE_OPTIONAL_REJECT_REQUIRED,
      rejectReasonRequired: true,
      payload: { kind: "profile", row },
    });
  }

  for (const row of src.offers ?? []) {
    if (row.status !== "draft") continue;
    items.push({
      key: `offer:${row.id}`,
      kind: "offer",
      id: row.id,
      title: "錄用核准",
      subject: src.candidateName?.(row.candidate_id) ?? "—",
      summary: join([
        row.salary != null ? `薪資 ${fmt(row.salary)}` : null,
        row.start_date ? `到職 ${row.start_date}` : null,
        row.note,
      ]),
      statusNote: null,
      createdAt: null,
      detailHref: "/admin/recruitment",
      canAct: true,
      // 退回語意不明：只給核准＋明細，不要亂退。
      actions: [APPROVE],
      notePlaceholder: null,
      rejectReasonRequired: false,
      payload: { kind: "offer", row },
    });
  }

  for (const row of src.requisitions ?? []) {
    if (row.status !== "pending_approval") continue;
    items.push({
      key: `requisition:${row.id}`,
      kind: "requisition",
      id: row.id,
      title: row.title,
      subject: `需求 ${row.headcount} 人`,
      summary: join([row.employment_type, row.is_internal ? "內部職缺" : null, row.description]),
      statusNote: null,
      createdAt: row.created_at,
      detailHref: "/admin/recruitment",
      canAct: true,
      actions: [{ id: "approve", label: "核准開放", tone: "primary" }],
      notePlaceholder: null,
      rejectReasonRequired: false,
      payload: { kind: "requisition", row },
    });
  }

  for (const row of src.kpiReviews ?? []) {
    if (row.status !== "submitted") continue;
    items.push({
      key: `kpi:${row.id}`,
      kind: "kpi",
      id: row.id,
      title: `${row.period} 考核`,
      subject: empName(row.employee_id) ?? "—",
      summary: join([
        row.total_score != null ? `總分 ${row.total_score}` : null,
        `考核者：${empName(row.reviewer_emp_id) ?? "—"}`,
      ]),
      statusNote: null,
      createdAt: row.updated_at,
      detailHref: "/admin/kpi",
      canAct: true,
      actions: [{ id: "finalize", label: "定案", tone: "primary" }],
      notePlaceholder: null,
      rejectReasonRequired: false,
      payload: { kind: "kpi", row },
    });
  }

  for (const row of src.announcements ?? []) {
    if (row.pendingCount <= 0) continue;
    items.push({
      key: `announcement:${row.id}`,
      kind: "announcement",
      id: row.id,
      title: row.title,
      subject: `待簽 ${row.pendingCount} 人`,
      summary: "紙本簽收登錄在公告明細",
      statusNote: null,
      createdAt: row.createdAt,
      detailHref: `/admin/announcements/${encodeURIComponent(row.id)}`,
      canAct: false,
      actions: [],
      notePlaceholder: null,
      rejectReasonRequired: false,
      payload: { kind: "announcement", row },
    });
  }

  return sortReviewQueue(items);
}

/** 等最久的在最上面；沒有時間的排最後，同時間照類型順序。 */
export function sortReviewQueue(items: readonly ReviewItem[]): ReviewItem[] {
  const time = (item: ReviewItem) => {
    const t = item.createdAt ? Date.parse(item.createdAt) : NaN;
    return Number.isFinite(t) ? t : null;
  };
  return [...items].sort((a, b) => {
    const ta = time(a);
    const tb = time(b);
    if (ta !== null && tb !== null && ta !== tb) return ta - tb;
    if (ta !== null && tb === null) return -1;
    if (ta === null && tb !== null) return 1;
    const kindDiff = REVIEW_KIND_ORDER.indexOf(a.kind) - REVIEW_KIND_ORDER.indexOf(b.kind);
    return kindDiff !== 0 ? kindDiff : a.key.localeCompare(b.key);
  });
}

/* ---------------------------------------------------------- 篩選計數 --- */

export type ReviewFilter = ReviewKind | "all";

export function filterReviewQueue(items: readonly ReviewItem[], filter: ReviewFilter): ReviewItem[] {
  return filter === "all" ? [...items] : items.filter((item) => item.kind === filter);
}

export interface ReviewCounts {
  total: number;
  byKind: Record<ReviewKind, number>;
  /** 有筆數的類型（照 REVIEW_KIND_ORDER），chips 用。 */
  kinds: Array<{ kind: ReviewKind; label: string; count: number }>;
}

export function countReviewQueue(items: readonly ReviewItem[]): ReviewCounts {
  const byKind = Object.fromEntries(REVIEW_KIND_ORDER.map((kind) => [kind, 0])) as Record<ReviewKind, number>;
  for (const item of items) byKind[item.kind] += 1;
  return {
    total: items.length,
    byKind,
    kinds: REVIEW_KIND_ORDER.filter((kind) => byKind[kind] > 0).map((kind) => ({
      kind,
      label: REVIEW_KIND_LABEL[kind],
      count: byKind[kind],
    })),
  };
}

/* ---------------------------------------------------------- 小工具 ----- */

/** 退回／退件原因檢查：必填而沒填回錯誤訊息，否則 null。表單簽核選填。 */
export function validateReviewNote(item: Pick<ReviewItem, "rejectReasonRequired">, actionId: ReviewActionId, note: string): string | null {
  if (actionId !== "reject") return null;
  if (item.rejectReasonRequired && !note.trim()) return "退回必須填原因，對方才知道要改什麼。";
  return null;
}

/** 等待時間：「剛剛／等了 25 分鐘／等了 3 小時／等了 2 天／等了 1 個月」。無效或未來回空字串。 */
export function relativeWaiting(createdAt: string | null | undefined, now: Date | number = new Date()): string {
  if (!createdAt) return "";
  const start = Date.parse(createdAt);
  const end = now instanceof Date ? now.getTime() : now;
  if (!Number.isFinite(start) || !Number.isFinite(end)) return "";
  const diffMs = end - start;
  if (diffMs < 0) return "";
  const minutes = Math.floor(diffMs / 60_000);
  if (minutes < 1) return "剛剛";
  if (minutes < 60) return `等了 ${minutes} 分鐘`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `等了 ${hours} 小時`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `等了 ${days} 天`;
  return `等了 ${Math.floor(days / 30)} 個月`;
}

/** 上一個月（YYYY-MM）；格式不對原樣回傳。 */
export function previousPeriod(period: string): string {
  const match = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(period);
  if (!match) return period;
  const year = Number(match[1]);
  const month = Number(match[2]);
  return month === 1 ? `${year - 1}-12` : `${year}-${String(month - 1).padStart(2, "0")}`;
}

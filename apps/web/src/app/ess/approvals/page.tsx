"use client";

import { apiErrorMessage } from "@/lib/api-client";
import { getMeCached } from "@/lib/ess-state";
import { VendorBankChangeReviews } from "@/components/VendorBankChangeReviews";
import { PayeeAccountInfo } from "@/components/PayeeAccountInfo";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  approveRequest,
  getPendingApprovals,
  getRequestAttachments,
  rejectRequest,
  type PendingApproval,
  type RequestKind,
} from "@/lib/ess-api";
import {
  batchActionLabel,
  batchActionVerb,
  batchSummaryLine,
  batchSummaryTitle,
  batchToastMessage,
  batchToastTone,
  isAllSelected,
  runBatchDecision,
  selectedInOrder,
  summarizeBatch,
  toggleId,
  type BatchAction,
  type BatchSummary,
} from "@/lib/ess-approval-batch";
import { primeEssPendingApprovals, useEssState } from "@/lib/ess-state";
import { prefetchLateReports } from "./_components/late-reports-loader";
import {
  APPROVAL_HIGHLIGHT_MISSING,
  highlightDomId,
  highlightState,
  isHighlighted,
  parseHighlightId,
} from "@/lib/approval-highlight";
import {
  approveDisbursement,
  getPendingDisbursementApprovals,
  handlerSignText,
  humanizeDisbursementError,
  rejectDisbursement,
  DISBURSEMENT_STEP_KIND_LABELS,
  type PendingDisbursementApproval,
  payeeSimilarWarningText,
} from "@/lib/disbursements-api";
import { advanceBelowThresholdText, requestAmountsOf } from "@/lib/approval-view";
import { fmtMoney, relativeTime } from "@/lib/ess-format";
import { describePeriodClosed } from "@/lib/period-closed";
import { overtimeCapErrorText } from "@/lib/overtime-approval";
import { leaveBalanceErrorText } from "@/lib/leave-balance-cap";
import { approvalPeriodText, approvalWhenText, fixPunchTimingLines, requestNotes, tripTypeText } from "@/lib/request-forms";
import { LateReportsSection } from "./_components/LateReportsSection";
import { LeaveBalanceSummaryText, LeaveTypeBalanceList } from "@/components/LeaveBalanceSummary";
import { AttachmentToggle } from "@/components/AttachmentToggle";
import { hasCount } from "@/lib/visible-columns";
import { BonusRunApprovalsSection } from "./_components/BonusRunApprovalsSection";
import {
  BottomSheet,
  Button,
  Card,
  ConfirmDialog,
  EmptyState,
  Field,
  Icon,
  InlineError,
  Input,
  Pill,
  SectionTitle,
  Skeleton,
  Textarea,
  useToast,
} from "@/components/ess-ui";
import { consentPromptText, employeeConfirmText } from "@/lib/statutory-split-prompt";
import { StatutoryInfoText } from "@/components/StatutoryInfo";
import { statutoryInfoLines } from "@/lib/statutory-request-info";

type RequestAttachment = { id: string; fileName: string; sizeBytes: number; contentType: string; url: string };

/**
 * /ess/approvals — 主管（或任何被指派為簽核者的人）的「待我簽核」頁。
 *
 * 兩段資料源（M4 起）：
 *   申請單   GET /requests/pending-approvals（假單／加班／補卡／出差／零用金／WFH）
 *   放款單   GET /disbursements/pending-approvals（獨立表 disbursement_approval_steps，
 *            見計畫 §3.0 B；沒有簽核表或沒輪到我就是空陣列，該段不顯示）
 * 一屏一張卡：核准一步（意見選填、預設收起）、駁回開底部面板填理由（必填）。做完決定
 * Toast 回饋 ＋ `primeEssPendingApprovals()` 讓底列徽章立刻減 1（2026-12-16 起不再重打 /me 與第二次待簽清單）（員工端徽章＝待簽申請單＋老闆還能決定的遲到說明，見 lib/ess-badges.ts；放款單不算）。
 * 頁框（頂部列／底列／gate）由 ess/layout.tsx 提供，這裡只負責內容。
 *
 * M1：加班單超過月上限時卡片上多一顆「超過月上限」pill（超額時數另行給付）。
 *
 * 2026-10-11（0930 會議）：申請單可「多選」批次簽核——每張卡有勾選框、頂部有「全選」，勾選後底部
 * 固定列出現「核准（N）」「駁回（N）」；駁回要填一個共同理由，核准會先確認一次。走 POST
 * /requests/batch-decision（逐張檢查是不是輪到我簽；不是的那張回錯誤、其他照常），送出後在頂部
 * 顯示結果（成功 N、失敗 M 與各張原因）並重抓清單。放款單是另一套 API、沒有批次端點，維持逐張。
 * 純函式與 API 呼叫在 lib/ess-approval-batch.ts。
 *
 * 2026-10-11：出差／公出、零用金的卡片多顯示「預估花費」，有預支再加「預支」，主管與老闆核准時看得到金額
 * （lib/approval-view.ts 的 requestAmountsOf；API 每列都回 estimated_cost／advance_requested）。
 */

const KIND_LABEL: Record<RequestKind, string> = {
  leave: "請假",
  ot: "加班",
  fix_punch: "補卡",
  business_trip: "公出/出差",
  petty_cash: "零用金預支",
  wfh: "在家工作",
  vehicle_booking: "公務車預約",
};

const PAYOUT_LABEL: Record<"pay" | "comp_time", string> = {
  pay: "加班費",
  comp_time: "補休",
};

/** 頂部「各類待簽筆數」的顯示順序（業主原則：有多少件、哪幾種，一眼看到不用數卡片）。 */
const KIND_ORDER: readonly RequestKind[] = ["leave", "ot", "fix_punch", "business_trip", "wfh", "petty_cash", "vehicle_booking"];

/** 卡片上各個 Pill 的說明（滑鼠移過去／長按顯示）。 */
const PAYOUT_HINT: Record<"pay" | "comp_time", string> = {
  pay: "申請人選擇這次加班領加班費（隨薪資發放）。",
  comp_time: "申請人選擇這次加班換補休（核准後記入補休時數）。",
};
const BEYOND_CAP_HINT = "這張加班單核准後，申請人本月加班時數會超過月上限；超過的部分不進出勤月表與薪資單，另行給付，請確認後再核准。";
const STEP_HINT = "這張單要經過多關簽核，現在輪到你這一關；你核准後會送往下一關，全部核准才生效。";

/**
 * 把 API 的錯誤碼翻成主管看得懂的話；其他照原文。
 * 這張單碰到已發薪鎖定的月份（409 period_closed，核准／駁回都不行）→「YYYY-MM 已結算，請洽管理者」。
 */
function friendlyError(err: unknown): string {
  const closed = describePeriodClosed(err);
  if (closed) return closed;
  // 409 overtime_cap_exceeded（加班單核准會超過月 40／日 12 小時上限）→ 帶數字的人話。
  const cap = overtimeCapErrorText(err, "核准");
  if (cap) return cap;
  // 409 leave_balance_insufficient（有額度假別核准會超過剩餘）→ 帶天＋時的人話。
  const balance = leaveBalanceErrorText(err, "核准");
  if (balance) return balance;
  const msg = err instanceof Error ? err.message : String(err);
  if (msg.includes("attachment_required")) return "此假別需要附件，申請人尚未上傳，無法核准（可駁回請其補件）。";
  if (msg.includes("not_current_approver")) return "這張單目前不是輪到你簽核。";
  if (msg.includes("own_request")) return "不能簽核自己的單。";
  if (msg.includes("not_pending")) return "這張單已被處理過，請重新整理。";
  if (msg.includes("not_found")) return "找不到這張單，可能已被註銷。";
  return apiErrorMessage(err, "處理失敗");
}

function kindLabel(kind: RequestKind): string {
  return KIND_LABEL[kind] ?? kind;
}

function applicantName(row: PendingApproval): string {
  return row.employee_name ?? row.employee_id.slice(0, 8);
}

/**
 * 批次結果裡認得出是哪一張：「王小明 · 請假（特休）· 10/13 09:00」（同一個人送了好幾張時靠起始時間分辨）。
 * 整天的出差／在家工作只顯示日期（同簽核卡，不印存檔用的 00:00）：「王小明 · 公出/出差 · 09/18（五）」；公出等維持起始時刻。
 */
function rowLabel(row: PendingApproval): string {
  const leaveType = row.leave_type_name ? `（${row.leave_type_name}）` : "";
  return `${applicantName(row)} · ${kindLabel(row.kind)}${leaveType} · ${approvalWhenText(row)}`;
}

export default function ApprovalsPage() {
  // 驗收 F5：只有能覆核廠商收款帳戶變更的人才渲染覆核區塊（不打多餘的 403）。
  const [canReviewBank, setCanReviewBank] = useState(false);
  useEffect(() => {
    getMeCached()
      // /me 新欄位（舊 API 沒有＝不顯示）；不改 ess-api 的 Me 型別，免得與其他功能的改動衝突。
      .then((me) => setCanReviewBank((me as { canReviewVendorBankChanges?: boolean }).canReviewVendorBankChanges === true))
      .catch(() => setCanReviewBank(false));
  }, []);
  const toast = useToast();
  // 老闆待決定的遲到說明筆數（共用狀態，跟底列紅點同一個數）；獎金批次筆數由該段載入後回報。
  const pendingLateReports = useEssState().pendingLateReports ?? 0;
  const [bonusCount, setBonusCount] = useState(0);
  const [rows, setRows] = useState<PendingApproval[]>([]);
  const [disbursements, setDisbursements] = useState<PendingDisbursementApproval[]>([]);
  const [loading, setLoading] = useState(true);
  /** 「重新整理」時 +1：獎金批次、帳戶變更兩段重掛重抓。 */
  const [sectionsKey, setSectionsKey] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  // 核准意見（選填）：預設收起，「加註意見」才展開單行輸入
  const [commentOpenId, setCommentOpenId] = useState<string | null>(null);
  const [approveComment, setApproveComment] = useState<Record<string, string>>({});
  // 駁回：底部面板開在哪張單 + 理由（必填）
  const [rejecting, setRejecting] = useState<PendingApproval | null>(null);
  const [rejectReason, setRejectReason] = useState("");
  const [rejectError, setRejectError] = useState<string | null>(null);
  // 附件清單：展開哪一張單 + 各單已抓到的附件（用 id 當 key 快取，避免重複打 API）
  const [expandedAttachmentsId, setExpandedAttachmentsId] = useState<string | null>(null);
  const [attachmentsById, setAttachmentsById] = useState<Record<string, RequestAttachment[]>>({});
  const [attachmentsLoadingId, setAttachmentsLoadingId] = useState<string | null>(null);
  const [attachmentsError, setAttachmentsError] = useState<Record<string, string>>({});
  // 放款單：核准／駁回（駁回同樣開底部面板填理由）
  const [disbBusyId, setDisbBusyId] = useState<string | null>(null);
  const [rejectingDisb, setRejectingDisb] = useState<PendingDisbursementApproval | null>(null);
  const [disbReason, setDisbReason] = useState("");
  const [disbReasonError, setDisbReasonError] = useState<string | null>(null);
  // 多選批次簽核（申請單；放款單維持逐張）
  const [selectMode, setSelectMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [batchBusy, setBatchBusy] = useState(false);
  /** 事假超過 14 日：要主管看過說明、明確同意才核准。 */
  const [consent, setConsent] = useState<{ row: PendingApproval; message: string } | null>(null);
  const [batchApproveOpen, setBatchApproveOpen] = useState(false);
  const [batchRejectOpen, setBatchRejectOpen] = useState(false);
  const [batchReason, setBatchReason] = useState("");
  const [batchReasonError, setBatchReasonError] = useState<string | null>(null);
  const [batchResult, setBatchResult] = useState<BatchSummary | null>(null);
  const batchResultRef = useRef<HTMLDivElement>(null);
  const selectAllRef = useRef<HTMLInputElement>(null);
  // 通知信「前往處理」連結 ?id=<requestId／disbursementId>：載入後捲到並醒目該張（lib/approval-highlight.ts）。
  const [highlightId, setHighlightId] = useState<string | null>(null);
  const scrolledHighlightRef = useRef<string | null>(null);
  useEffect(() => {
    setHighlightId(parseHighlightId(new URLSearchParams(window.location.search).get("id")));
  }, []);

  // 清單重抓後被處理掉的單自動從勾選裡消失；送出的順序＝畫面順序。清單空了就退出多選。
  const rowIds = useMemo(() => rows.map((row) => row.id), [rows]);
  const selected = useMemo(() => selectedInOrder(selectedIds, rowIds), [selectedIds, rowIds]);
  const selectedSet = useMemo(() => new Set(selected), [selected]);
  const selecting = selectMode && rows.length > 0;
  const allSelected = isAllSelected(selected, rowIds);

  // 頂部各類待簽筆數：申請單依種類分、放款單、遲到說明（老闆）、獎金批次；點一下跳到那一類的第一張。
  const summaryChips = useMemo(() => {
    const chips: { key: string; label: string; count: number; anchor: string }[] = [];
    for (const kind of KIND_ORDER) {
      const ofKind = rows.filter((row) => row.kind === kind);
      if (ofKind.length > 0) chips.push({ key: kind, label: kindLabel(kind), count: ofKind.length, anchor: highlightDomId(ofKind[0].id) });
    }
    // 不在順序表內的新種類也要算進去，不能漏。
    const others = rows.filter((row) => !KIND_ORDER.includes(row.kind));
    if (others.length > 0) chips.push({ key: "other", label: "其他", count: others.length, anchor: highlightDomId(others[0].id) });
    if (disbursements.length > 0) chips.push({ key: "disbursement", label: "放款單", count: disbursements.length, anchor: "approvals-disbursements" });
    if (pendingLateReports > 0) chips.push({ key: "late", label: "遲到說明", count: pendingLateReports, anchor: "approvals-late" });
    if (bonusCount > 0) chips.push({ key: "bonus", label: "獎金批次", count: bonusCount, anchor: "approvals-bonus" });
    return chips;
  }, [rows, disbursements, pendingLateReports, bonusCount]);

  const highlight = highlightState(highlightId, loading, [...rowIds, ...disbursements.map((d) => d.id)]);
  // 從通知連結進來、簽完（單從清單消失）後清掉醒目，不要跳出「此單已處理」。
  const highlightFoundRef = useRef<string | null>(null);
  useEffect(() => {
    if (highlight === "found") highlightFoundRef.current = highlightId;
    else if (highlight === "missing" && highlightId && highlightFoundRef.current === highlightId) setHighlightId(null);
  }, [highlight, highlightId]);
  useEffect(() => {
    if (highlight !== "found" || !highlightId || scrolledHighlightRef.current === highlightId) return;
    scrolledHighlightRef.current = highlightId;
    const target = [...rowIds, ...disbursements.map((d) => d.id)].find((id) => isHighlighted(highlightId, id));
    if (target) document.getElementById(highlightDomId(target))?.scrollIntoView?.({ behavior: "smooth", block: "center" });
  }, [highlight, highlightId, rowIds, disbursements]);

  // 「全選」勾選框的半選狀態（只能用 property 設，不能用 attribute）。
  useEffect(() => {
    if (selectAllRef.current) selectAllRef.current.indeterminate = selected.length > 0 && !allSelected;
  }, [selected.length, allSelected, selecting]);

  // 結果面板在清單頂端，使用者剛按完底部固定列，要把它帶進視野。
  useEffect(() => {
    if (batchResult) batchResultRef.current?.scrollIntoView?.({ behavior: "smooth", block: "start" });
  }, [batchResult]);

  const load = useCallback(async () => {
    const [res, disb] = await Promise.all([
      getPendingApprovals(),
      // 放款簽核是獨立表；還沒套遷移或沒權限時回空陣列，不該讓整頁掛掉。
      getPendingDisbursementApprovals().catch(() => ({ scope: "mine" as const, disbursements: [] })),
    ]);
    setRows(res.requests);
    setDisbursements(disb.disbursements);
    // 徽章筆數直接用這份清單（同一支 API），共用狀態不必再打一次。
    primeEssPendingApprovals(res.requests.length);
  }, []);

  useEffect(() => {
    // 遲到說明（老闆／主管）跟待簽清單同時開始抓，不再等清單回來、段落掛載後才依序發。
    prefetchLateReports();
    let active = true;
    (async () => {
      try {
        await load();
        if (active) setError(null);
      } catch (err) {
        if (active) setError(friendlyError(err));
      } finally {
        if (active) setLoading(false);
      }
    })();
    return () => {
      active = false;
    };
  }, [load]);

  /**
   * 決定做完：
   *   - 這張單已結案（核准到最後一關、駁回）→ 只從清單拿掉這一筆，徽章同步減 1，不重打任何 API（含 /me）。
   *   - 送往下一關、批次 → 重抓清單（下一關可能還是我；列表失敗只顯示錯誤，不影響已成功的決定），徽章用新清單的筆數。
   */
  async function afterDecision(done?: { requestId?: string; disbursementId?: string }) {
    if (done?.requestId) {
      const id = done.requestId;
      setRows((prev) => {
        const next = prev.filter((r) => r.id !== id);
        primeEssPendingApprovals(next.length);
        return next;
      });
      return;
    }
    if (done?.disbursementId) {
      const id = done.disbursementId;
      setDisbursements((prev) => prev.filter((d) => d.id !== id));
      return;
    }
    try {
      await load();
    } catch (err) {
      setError(friendlyError(err));
    }
  }

  async function retry() {
    setSectionsKey((k) => k + 1);
    setLoading(true);
    setError(null);
    try {
      await load();
    } catch (err) {
      setError(friendlyError(err));
    } finally {
      setLoading(false);
    }
  }

  async function onApprove(row: PendingApproval, overLimitConsent = false) {
    setBusyId(row.id);
    setError(null);
    try {
      const comment = (approveComment[row.id] ?? "").trim();
      const res = await approveRequest(row.id, comment || undefined, overLimitConsent);
      toast.show(
        res.status === "approved" ? `已核准，已通知 ${applicantName(row)}` : `已送往第 ${res.currentStep} 關`,
        "success",
      );
      setCommentOpenId((cur) => (cur === row.id ? null : cur));
      await afterDecision(res.status === "approved" ? { requestId: row.id } : undefined);
    } catch (err) {
      const message = consentPromptText(err);
      if (message) setConsent({ row, message });
      else setError(employeeConfirmText(err) ?? friendlyError(err));
    } finally {
      setBusyId(null);
    }
  }

  function openReject(row: PendingApproval) {
    setRejecting(row);
    setRejectReason("");
    setRejectError(null);
    setError(null);
  }

  function closeReject() {
    if (busyId) return;
    setRejecting(null);
    setRejectReason("");
    setRejectError(null);
  }

  async function onConfirmReject() {
    const row = rejecting;
    if (!row) return;
    const reason = rejectReason.trim();
    if (!reason) {
      setRejectError("駁回必須填寫理由，申請人會在通知裡看到。");
      return;
    }
    setBusyId(row.id);
    setRejectError(null);
    try {
      await rejectRequest(row.id, reason);
      toast.show(`已駁回，已通知 ${applicantName(row)}`, "success");
      setRejecting(null);
      setRejectReason("");
      await afterDecision({ requestId: row.id });
    } catch (err) {
      setRejectError(friendlyError(err));
    } finally {
      setBusyId(null);
    }
  }

  async function onApproveDisbursement(row: PendingDisbursementApproval) {
    setDisbBusyId(row.id);
    setError(null);
    try {
      const res = await approveDisbursement(row.id);
      toast.show(
        res.status === "approved" ? `已核准，${row.disbursementNo} 可以付款了` : `已送往第 ${res.currentStep} 關`,
        "success",
      );
      await afterDecision(res.status === "approved" ? { disbursementId: row.id } : undefined);
    } catch (err) {
      setError(humanizeDisbursementError(err, "核准失敗"));
    } finally {
      setDisbBusyId(null);
    }
  }

  function openRejectDisbursement(row: PendingDisbursementApproval) {
    setRejectingDisb(row);
    setDisbReason("");
    setDisbReasonError(null);
    setError(null);
  }

  async function onConfirmRejectDisbursement() {
    const row = rejectingDisb;
    if (!row) return;
    const reason = disbReason.trim();
    if (!reason) {
      setDisbReasonError("駁回必須填寫理由，建單人會在通知裡看到。");
      return;
    }
    setDisbBusyId(row.id);
    setDisbReasonError(null);
    try {
      await rejectDisbursement(row.id, reason);
      toast.show(`已駁回 ${row.disbursementNo}，已通知建單人`, "success");
      setRejectingDisb(null);
      setDisbReason("");
      await afterDecision({ disbursementId: row.id });
    } catch (err) {
      setDisbReasonError(humanizeDisbursementError(err, "駁回失敗"));
    } finally {
      setDisbBusyId(null);
    }
  }

  /* ---------------------------------------------------- 多選批次簽核 --- */

  function enterSelectMode() {
    setSelectMode(true);
    setSelectedIds([]);
    setBatchResult(null);
    setError(null);
  }

  function exitSelectMode() {
    if (batchBusy) return;
    setSelectMode(false);
    setSelectedIds([]);
  }

  function toggleRow(id: string) {
    if (batchBusy) return;
    setSelectedIds((cur) => toggleId(cur, id));
  }

  function toggleAllRows() {
    if (batchBusy) return;
    setSelectedIds(allSelected ? [] : rowIds);
  }

  function openBatchReject() {
    setBatchReason("");
    setBatchReasonError(null);
    setBatchRejectOpen(true);
  }

  function closeBatchReject() {
    if (batchBusy) return;
    setBatchRejectOpen(false);
    setBatchReason("");
    setBatchReasonError(null);
  }

  /**
   * 送出批次：核准（不帶意見）或駁回（共同理由）。runBatchDecision 不丟例外、分批依序送，
   * 逐張結果彙整成結果面板（成功 N、失敗 M 與各張原因）；之後退出多選並重抓清單與徽章。
   */
  async function runBatch(action: BatchAction, comment?: string) {
    const ids = selected;
    if (ids.length === 0 || batchBusy) return;
    const labels = new Map(rows.map((row) => [row.id, rowLabel(row)] as const));
    setBatchBusy(true);
    setError(null);
    try {
      const results = await runBatchDecision({ ids, action, comment });
      const summary = summarizeBatch(action, results, (id) => labels.get(id) ?? "這張單");
      setBatchResult(summary);
      toast.show(batchToastMessage(summary), batchToastTone(summary));
      setBatchApproveOpen(false);
      setBatchRejectOpen(false);
      setBatchReason("");
      setSelectMode(false);
      setSelectedIds([]);
      await afterDecision();
    } catch (err) {
      setError(friendlyError(err));
    } finally {
      setBatchBusy(false);
    }
  }

  async function onConfirmBatchReject() {
    const reason = batchReason.trim();
    if (!reason) {
      setBatchReasonError("駁回必須填寫理由，申請人會在通知裡看到。");
      return;
    }
    await runBatch("reject", reason);
  }

  /** 展開/收合附件清單；展開時才現拉 signed URL，並用 attachmentsById 快取。 */
  async function toggleAttachments(row: PendingApproval) {
    if (expandedAttachmentsId === row.id) {
      setExpandedAttachmentsId(null);
      return;
    }
    setExpandedAttachmentsId(row.id);
    if (attachmentsById[row.id]) return;
    setAttachmentsLoadingId(row.id);
    try {
      const res = await getRequestAttachments(row.id);
      setAttachmentsById((prev) => ({ ...prev, [row.id]: res.attachments }));
      setAttachmentsError((prev) => {
        const next = { ...prev };
        delete next[row.id];
        return next;
      });
    } catch (err) {
      setAttachmentsError((prev) => ({
        ...prev,
        [row.id]: apiErrorMessage(err, "載入附件失敗"),
      }));
    } finally {
      setAttachmentsLoadingId((cur) => (cur === row.id ? null : cur));
    }
  }

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between gap-3 px-1">
        <SectionTitle>待我簽核</SectionTitle>
        <div className="flex items-center gap-3">
          {!loading && rows.length + disbursements.length > 0 && (
            <span className="text-xs text-gray-400">{rows.length + disbursements.length} 張</span>
          )}
          {!loading && !selecting && rows.length >= 2 && (
            <Button variant="secondary" onClick={enterSelectMode}>
              多選
            </Button>
          )}
        </div>
      </div>

      {!loading && summaryChips.length > 0 && (
        <ul aria-label="各類待簽筆數" className="flex flex-wrap gap-1.5 px-1">
          {summaryChips.map((chip) => (
            <li key={chip.key}>
              <a
                href={`#${chip.anchor}`}
                title={`${chip.label}有 ${chip.count} 件等你處理，點一下跳到第一件`}
                className="inline-flex min-h-9 items-center gap-1.5 rounded-full border border-gray-200 bg-white px-3 text-sm text-gray-700 shadow-sm active:bg-gray-50"
              >
                {chip.label}
                <span className="font-semibold tabular-nums" style={{ color: "var(--brand)" }}>
                  {chip.count}
                </span>
              </a>
            </li>
          ))}
        </ul>
      )}

      {highlight === "missing" && (
        <Card>
          <p role="status" className="text-sm text-gray-600">
            {APPROVAL_HIGHLIGHT_MISSING}
          </p>
        </Card>
      )}

      {error && (
        <Card>
          <InlineError>{error}</InlineError>
          <Button variant="secondary" size="sm" className="mt-2" onClick={() => void retry()} disabled={loading}>
            重新整理
          </Button>
        </Card>
      )}

      {batchResult && (
        <div ref={batchResultRef} role="status" className="scroll-mt-20">
          <Card>
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <p className="text-base font-semibold text-gray-900">{batchSummaryTitle(batchResult)}</p>
                <p className="mt-1 text-sm text-gray-600">{batchSummaryLine(batchResult)}</p>
              </div>
              <Button variant="ghost" className="-mr-2 -mt-1 shrink-0" onClick={() => setBatchResult(null)}>
                關閉
              </Button>
            </div>
            {batchResult.failures.length > 0 && (
              <ul className="mt-3 space-y-2">
                {batchResult.failures.map((failure) => (
                  <li key={failure.id} className="rounded-xl bg-red-50 px-3 py-2 text-sm text-red-700">
                    <p className="break-words font-medium">{failure.label}</p>
                    <p className="mt-0.5 text-xs">{failure.reason}</p>
                  </li>
                ))}
              </ul>
            )}
            {batchResult.failures.length > 0 && batchResult.okCount > 0 && (
              <p className="mt-2 text-xs text-gray-400">成功的那幾張已經處理完成；失敗的仍留在下方清單，可以逐張處理。</p>
            )}
          </Card>
        </div>
      )}

      {!loading && selecting && (
        <div className="flex items-center justify-between gap-3 rounded-2xl border border-gray-100 bg-white px-3 shadow-sm">
          <label className="inline-flex min-h-11 flex-1 cursor-pointer items-center gap-3">
            <input
              ref={selectAllRef}
              type="checkbox"
              checked={allSelected}
              disabled={batchBusy}
              onChange={toggleAllRows}
              className="h-6 w-6 cursor-pointer accent-[var(--brand)]"
            />
            <span className="text-sm font-medium text-gray-800">全選（{rows.length} 張）</span>
          </label>
          <Button variant="ghost" onClick={exitSelectMode} disabled={batchBusy}>
            取消多選
          </Button>
        </div>
      )}

      {loading ? (
        <Card>
          <Skeleton lines={5} />
        </Card>
      ) : rows.length === 0 && disbursements.length === 0 ? (
        !error && (
          <Card>
            {pendingLateReports + bonusCount > 0 ? (
              <EmptyState title="目前沒有待你簽核的申請單" hint="下方還有其他項目等你處理（見上方筆數）。" />
            ) : (
              <EmptyState title="目前沒有待你簽核的單" hint="有同仁送單給你時會收到通知。" />
            )}
          </Card>
        )
      ) : rows.length === 0 ? null : (
        <ul className="space-y-3">
          {rows.map((row) => {
            const busy = busyId === row.id;
            const commentOpen = commentOpenId === row.id;
            const attachmentCount = row.attachment_count;
            const attachmentsOpen = expandedAttachmentsId === row.id;
            const { reason, remark } = requestNotes(row);
            // 出差／公出、零用金的金額（主管與老闆核准時要看得到錢）：預估花費、預支（有才有）。
            const amounts = requestAmountsOf(row);
            const tripType = tripTypeText(row);
            const checked = selecting && selectedSet.has(row.id);
            return (
              <li key={row.id} id={highlightDomId(row.id)} className="scroll-mt-20">
                <Card
                  className={
                    checked || isHighlighted(highlightId, row.id) ? "ring-2 ring-[var(--brand)]" : undefined
                  }
                >
                  {/* 頭：（多選時：勾選框，觸控區 44px）申請人·部門｜種類＋假別｜相對時間；多選時點頭部也能勾選 */}
                  <div className="flex items-start gap-1">
                    {selecting && (
                      <label className="-ml-2 -mt-1 flex h-11 w-11 shrink-0 cursor-pointer items-center justify-center">
                        <input
                          type="checkbox"
                          checked={checked}
                          disabled={batchBusy}
                          onChange={() => toggleRow(row.id)}
                          aria-label={`選取 ${rowLabel(row)}`}
                          className="h-6 w-6 cursor-pointer accent-[var(--brand)]"
                        />
                      </label>
                    )}
                    <div
                      className={`flex min-w-0 flex-1 items-start justify-between gap-2${selecting ? " cursor-pointer" : ""}`}
                      onClick={selecting ? () => toggleRow(row.id) : undefined}
                    >
                      <div className="min-w-0">
                        <p className="break-words text-base font-semibold text-gray-900">
                          {applicantName(row)}
                          {row.department_name && (
                            <span className="font-normal text-gray-500"> · {row.department_name}</span>
                          )}
                        </p>
                        <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                          <Pill tone="brand">{kindLabel(row.kind)}</Pill>
                          {row.leave_type_name && <Pill tone="blue">{row.leave_type_name}</Pill>}
                          {row.kind === "ot" && row.payout && (
                            <Pill tone="gray" title={PAYOUT_HINT[row.payout]}>
                              {PAYOUT_LABEL[row.payout]}
                            </Pill>
                          )}
                          {row.beyond_cap && (
                            <Pill tone="amber" title={BEYOND_CAP_HINT}>
                              待確認：超過月上限
                              {row.beyond_cap_detail?.capMinutes
                                ? `（${Math.round((row.beyond_cap_detail.capMinutes / 60) * 10) / 10} 小時）`
                                : ""}
                            </Pill>
                          )}
                          {row.total_steps > 1 && (
                            <Pill tone="amber" title={STEP_HINT}>
                              第 {row.current_step}／{row.total_steps} 關
                            </Pill>
                          )}
                        </div>
                      </div>
                      <time dateTime={row.created_at} className="shrink-0 pt-0.5 text-xs text-gray-400">
                        {relativeTime(row.created_at)}
                      </time>
                    </div>
                  </div>
                  {/* 手機沒有滑鼠：超過月上限代表什麼，直接寫一行在卡片上 */}
                  {row.beyond_cap && <p className="mt-1.5 text-xs text-amber-700">{BEYOND_CAP_HINT}</p>}

                  {/* 身：期間、事由、地點／預估花費／預支（有才顯示）、附件。標籤欄 4.5rem：放得下「預估花費」四個字 */}
                  <dl className="mt-3 grid grid-cols-[4.5rem_1fr] gap-x-2 gap-y-1.5 text-sm text-gray-700">
                    <dt className="text-gray-400">期間</dt>
                    {/* 期間文字由 lib/request-forms.ts 的 approvalPeriodText 組（可單測）：整天型（出差、在家工作）只有日期，公出保留時刻 */}
                    <dd className="whitespace-pre-line">{approvalPeriodText(row)}</dd>
                    {tripType && (
                      <>
                        <dt className="text-gray-400">類型</dt>
                        <dd>{tripType}</dd>
                      </>
                    )}
                    {row.kind === "fix_punch" && (
                      <>
                        {/* 補卡（2026-12-24）：送出時間與填寫時間分開列，主管一眼看出是不是事後補的 */}
                        <dt className="text-gray-400">補卡</dt>
                        <dd className="space-y-0.5">
                          {fixPunchTimingLines(row).map((line) => (
                            <p key={line} className={line.includes("事後補卡") ? "font-medium text-amber-700" : undefined}>
                              {line}
                            </p>
                          ))}
                        </dd>
                      </>
                    )}
                    {statutoryInfoLines(row).length > 0 && (
                      <>
                        <dt className="text-gray-400">法定假</dt>
                        <dd>
                          <StatutoryInfoText row={row} />
                        </dd>
                      </>
                    )}
                    {row.kind === "leave" && row.leaveBalance && (
                      <>
                        <dt className="text-gray-400">剩餘假</dt>
                        <dd>
                          <LeaveBalanceSummaryText balance={row.leaveBalance} hours={row.hours} leaveTypeName={row.leave_type_name} />
                        </dd>
                      </>
                    )}
                    {row.kind === "leave" && row.leaveBalancesByType && row.leaveBalancesByType.length > 0 && (
                      <>
                        <dt className="text-gray-400">各假別</dt>
                        <dd>
                          <LeaveTypeBalanceList
                            list={row.leaveBalancesByType}
                            hoursPerDay={row.leaveBalance?.hoursPerDay}
                            showHeading={false}
                            className="text-xs"
                          />
                        </dd>
                      </>
                    )}
                    {row.kind === "vehicle_booking" && (
                      <>
                        {/* 公務車預約（2026-11-05）：車牌 · 車型（GET /requests/pending-approvals 列上的 vehicle_booking） */}
                        <dt className="text-gray-400">車輛</dt>
                        <dd className="break-words">
                          {[row.vehicle_booking?.plate_no, row.vehicle_booking?.model].filter(Boolean).join(" · ") || (
                            <span className="text-gray-400">（未帶出車輛資料）</span>
                          )}
                        </dd>
                        {row.vehicle_booking?.passengers != null && row.vehicle_booking.passengers > 0 && (
                          <>
                            <dt className="text-gray-400">乘客</dt>
                            <dd>{row.vehicle_booking.passengers} 人</dd>
                          </>
                        )}
                      </>
                    )}
                    {/* 有資料才顯示（2026-12 業主）：沒填事由就整行不畫，不再顯示「（未填）」 */}
                    {reason && (
                      <>
                        <dt className="text-gray-400">{row.kind === "vehicle_booking" ? "用途" : "事由"}</dt>
                        <dd className="whitespace-pre-wrap break-words">{reason}</dd>
                      </>
                    )}
                    {row.location && (
                      <>
                        <dt className="text-gray-400">{row.kind === "vehicle_booking" ? "目的地" : "地點"}</dt>
                        <dd className="break-words">{row.location}</dd>
                      </>
                    )}
                    {amounts.estimatedCost !== null && (
                      <>
                        <dt className="text-gray-400">預估花費</dt>
                        <dd>{fmtMoney(amounts.estimatedCost)}</dd>
                      </>
                    )}
                    {amounts.advance !== null && (
                      <>
                        <dt className="text-gray-400">預支</dt>
                        <dd>
                          {fmtMoney(amounts.advance)}
                          {advanceBelowThresholdText(row) && (
                            <span className="block font-medium text-amber-700">{advanceBelowThresholdText(row)}</span>
                          )}
                        </dd>
                      </>
                    )}
                    {row.company_paid_ticket && (
                      <>
                        <dt className="text-gray-400">代刷車票</dt>
                        <dd className="break-words">{row.company_paid_ticket}</dd>
                      </>
                    )}
                    {remark && (
                      <>
                        <dt className="text-gray-400">備註</dt>
                        <dd className="whitespace-pre-wrap break-words">{remark}</dd>
                      </>
                    )}
                    {hasCount(attachmentCount) && (
                      <>
                        <dt className="text-gray-400">附件</dt>
                        <dd>
                          <span className="inline-flex items-center gap-1" style={{ color: "var(--brand)" }}>
                            <Icon name="paperclip" className="h-4 w-4" />
                            <AttachmentToggle
                              count={attachmentCount}
                              open={attachmentsOpen}
                              onToggle={() => void toggleAttachments(row)}
                              className="font-medium underline underline-offset-2"
                            />
                          </span>
                          {attachmentsOpen && (
                            <div className="mt-1">
                              {attachmentsLoadingId === row.id ? (
                                <p className="text-xs text-gray-400">載入中…</p>
                              ) : attachmentsError[row.id] ? (
                                <InlineError className="text-xs">{attachmentsError[row.id]}</InlineError>
                              ) : (
                                <ul className="space-y-1">
                                  {(attachmentsById[row.id] ?? []).map((att) => (
                                    <li key={att.id}>
                                      <a
                                        href={att.url ?? "#"}
                                        target="_blank"
                                        rel="noreferrer"
                                        className="break-all underline underline-offset-2"
                                        style={{ color: "var(--brand)" }}
                                      >
                                        {att.fileName}
                                      </a>
                                    </li>
                                  ))}
                                </ul>
                              )}
                            </div>
                          )}
                        </dd>
                      </>
                    )}
                  </dl>

                  {/* 動作：核准一步＋駁回（開面板）；「加註意見」展開單行輸入。多選時改由底部固定列批次處理 */}
                  {!selecting && commentOpen && (
                    <div className="mt-3">
                      <Input
                        value={approveComment[row.id] ?? ""}
                        onChange={(e) => setApproveComment((prev) => ({ ...prev, [row.id]: e.target.value }))}
                        placeholder="簽核意見（選填，申請人看得到）"
                        aria-label="簽核意見"
                        maxLength={250}
                        autoFocus
                      />
                    </div>
                  )}
                  {!selecting && (
                    <div className="mt-3 flex gap-2">
                      <Button variant="primary" className="flex-1" loading={busy} onClick={() => void onApprove(row)}>
                        核准
                      </Button>
                      <Button variant="secondary" className="flex-1" disabled={busy} onClick={() => openReject(row)}>
                        駁回
                      </Button>
                    </div>
                  )}
                  {!selecting && !commentOpen && (
                    <button
                      type="button"
                      onClick={() => setCommentOpenId(row.id)}
                      disabled={busy}
                      className="mt-2 text-sm text-gray-500 underline underline-offset-2 disabled:opacity-50"
                    >
                      加註意見
                    </button>
                  )}
                </Card>
              </li>
            );
          })}
        </ul>
      )}

      {!loading && disbursements.length > 0 && (
        <>
          <div id="approvals-disbursements" className="flex scroll-mt-20 items-center justify-between gap-3 px-1 pt-2">
            <SectionTitle>放款單</SectionTitle>
            <span className="text-xs text-gray-400">{disbursements.length} 張</span>
          </div>
          <ul className="space-y-3">
            {disbursements.map((d) => {
              const busy = disbBusyId === d.id;
              const kindLabelText = d.stepKindLabel ?? (d.stepKind ? (DISBURSEMENT_STEP_KIND_LABELS[d.stepKind] ?? d.stepKind) : null);
              return (
                <li key={d.id} id={highlightDomId(d.id)} className="scroll-mt-20">
                  <Card className={isHighlighted(highlightId, d.id) ? "ring-2 ring-[var(--brand)]" : undefined}>
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <p className="break-words text-base font-semibold text-gray-900">{d.payeeName}</p>
                        <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                          <Pill tone="brand">放款</Pill>
                          <Pill tone="gray" title="放款單號">{d.disbursementNo}</Pill>
                          {kindLabelText && (
                            <Pill tone="blue" title={`這一關由「${kindLabelText}」簽核，現在輪到你。`}>
                              {kindLabelText}關
                            </Pill>
                          )}
                          {d.totalSteps > 1 && (
                            <Pill tone="amber" title={STEP_HINT}>
                              第 {d.currentStepOrder}／{d.totalSteps} 關
                            </Pill>
                          )}
                        </div>
                      </div>
                      <time dateTime={d.submittedAt ?? d.createdAt} className="shrink-0 pt-0.5 text-xs text-gray-400">
                        {relativeTime(d.submittedAt ?? d.createdAt)}
                      </time>
                    </div>

                    <dl className="mt-3 grid grid-cols-[3.25rem_1fr] gap-x-2 gap-y-1.5 text-sm text-gray-700">
                      <dt className="text-gray-400">實付</dt>
                      <dd>
                        {fmtMoney(d.amount)}
                        {d.withheldAmount > 0 && <span className="text-gray-400">（代扣 {fmtMoney(d.withheldAmount)}）</span>}
                      </dd>
                      <dt className="text-gray-400">用途</dt>
                      <dd className="whitespace-pre-wrap break-words">
                        {d.purpose ? d.purpose : <span className="text-gray-400">（未填）</span>}
                        {d.nonInstallmentConfirmed && (
                          <span className="ml-1 inline-block rounded-full bg-amber-50 px-2 py-0.5 text-xs text-amber-700">已確認為非期款支出</span>
                        )}
                      </dd>
                      {d.allocationLabel && (
                        <>
                          <dt className="text-gray-400">專案</dt>
                          <dd className="break-words">{d.allocationLabel}</dd>
                        </>
                      )}
                      <dt className="text-gray-400">{d.handlerSignedAt ? "承辦" : "建單"}</dt>
                      <dd>{handlerSignText(d) ?? d.createdByName ?? "—"}</dd>
                    </dl>
                    {/* 2026-11-17：收款戶名／銀行／帳號末 4 碼＋帳戶來源＋名冊近期變更警示。 */}
                    <PayeeAccountInfo d={d} className="mt-2" />
                    {/* 第八輪：收款名稱與名冊廠商相近（已說明或開單後才相近）→ 醒目標示，請核准人確認收款對象。 */}
                    {d.payeeSimilarWarning && (
                      <p role="alert" className="mt-2 rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm font-medium text-red-700">
                        ⚠ {payeeSimilarWarningText(d.payeeSimilarWarning)}
                      </p>
                    )}

                    <div className="mt-3 flex gap-2">
                      <Button variant="primary" className="flex-1" loading={busy} onClick={() => void onApproveDisbursement(d)}>
                        核准
                      </Button>
                      <Button variant="secondary" className="flex-1" disabled={busy} onClick={() => openRejectDisbursement(d)}>
                        駁回
                      </Button>
                    </div>
                  </Card>
                </li>
              );
            })}
          </ul>
        </>
      )}

      {/* 遲到說明（2026-10-11）：主管看部屬的（唯讀）、老闆直接按「影響／不影響全勤」；沒有就不顯示 */}
      {/* 兩段都在進頁時就掛載抓資料（hidden＝先不畫），跟待簽清單並行；按「重新整理」換 key 重掛重抓。 */}
      <BonusRunApprovalsSection key={`bonus-${sectionsKey}`} hidden={loading} onCount={setBonusCount} />
      {/* 2026-11-17 驗收 C／F5：廠商收款帳戶變更待覆核——只對能覆核的人（設定老闆／platform_admin，/me.canReviewVendorBankChanges）渲染 */}
      {canReviewBank && <VendorBankChangeReviews key={`bank-${sectionsKey}`} hidden={loading} />}
      {!loading && <LateReportsSection />}

      {/* 多選批次簽核：底部固定列（手機浮在底部分頁列之上，桌機貼底）＋預留空間，最後一張卡不會被蓋住 */}
      {!loading && selecting && (
        <>
          <div className="h-24" aria-hidden="true" />
          <div className="no-print fixed inset-x-0 bottom-[calc(env(safe-area-inset-bottom)_+_3.6rem)] z-40 border-t border-gray-200 bg-white/95 px-3 py-2 shadow-[0_-4px_12px_rgba(0,0,0,0.06)] backdrop-blur lg:bottom-0">
            <div className="mx-auto flex max-w-3xl items-center gap-2">
              <p className="shrink-0 text-sm text-gray-600" aria-live="polite">
                已選 {selected.length} 張
              </p>
              <Button
                variant="secondary"
                size="lg"
                className="flex-1"
                disabled={selected.length === 0 || batchBusy}
                onClick={openBatchReject}
              >
                {batchActionLabel("reject", selected.length)}
              </Button>
              <Button
                variant="primary"
                size="lg"
                className="flex-1"
                disabled={selected.length === 0}
                loading={batchBusy && !batchRejectOpen}
                onClick={() => setBatchApproveOpen(true)}
              >
                {batchActionLabel("approve", selected.length)}
              </Button>
            </div>
          </div>
        </>
      )}

      <ConfirmDialog
        open={consent !== null}
        title="這張單需要你同意"
        message={consent?.message}
        confirmLabel="我同意，核准"
        onConfirm={() => {
          const c = consent;
          setConsent(null);
          if (c) void onApprove(c.row, true);
        }}
        onCancel={() => setConsent(null)}
      />

      <ConfirmDialog
        open={batchApproveOpen}
        title={`${batchActionVerb("approve")} ${selected.length} 張單`}
        message={`確定核准已勾選的 ${selected.length} 張單嗎？\n申請人會各自收到通知；有多關的單會送往下一關。`}
        confirmLabel={batchActionLabel("approve", selected.length)}
        busy={batchBusy}
        onConfirm={() => void runBatch("approve")}
        onCancel={() => setBatchApproveOpen(false)}
      />

      <BottomSheet open={batchRejectOpen} onClose={closeBatchReject} title={`駁回 ${selected.length} 張單`}>
        <div className="space-y-4">
          <p className="text-sm text-gray-600">已勾選的 {selected.length} 張單會一起駁回，每位申請人都會收到同一段理由。</p>
          <Field
            label="共同駁回理由"
            required
            htmlFor="batch-reject-reason"
            hint="申請人會在通知裡看到這段話。"
            error={batchReasonError ?? undefined}
          >
            <Textarea
              id="batch-reject-reason"
              value={batchReason}
              onChange={(e) => {
                setBatchReason(e.target.value);
                if (batchReasonError) setBatchReasonError(null);
              }}
              placeholder="例：本週人力不足，請改期"
              maxLength={250}
              aria-invalid={batchReasonError ? "true" : undefined}
            />
          </Field>
          <Button
            variant="danger"
            block
            size="lg"
            loading={batchBusy}
            // 沒填理由也能按：按了在欄位下顯示「駁回必須填寫理由」，不讓按鈕灰著卻不說原因。
            disabled={selected.length === 0}
            onClick={() => void onConfirmBatchReject()}
          >
            確認{batchActionLabel("reject", selected.length)}
          </Button>
        </div>
      </BottomSheet>

      <BottomSheet
        open={rejectingDisb !== null}
        onClose={() => {
          if (disbBusyId) return;
          setRejectingDisb(null);
          setDisbReason("");
          setDisbReasonError(null);
        }}
        title="駁回這張放款單"
      >
        {rejectingDisb && (
          <div className="space-y-4">
            <p className="text-sm text-gray-600">
              {rejectingDisb.disbursementNo}｜{rejectingDisb.payeeName}｜實付 {fmtMoney(rejectingDisb.amount)}
            </p>
            <Field label="駁回理由" required htmlFor="disb-reject-reason" hint="建單人會在通知裡看到這段話，單子會退回草稿。" error={disbReasonError ?? undefined}>
              <Textarea
                id="disb-reject-reason"
                value={disbReason}
                onChange={(e) => {
                  setDisbReason(e.target.value);
                  if (disbReasonError) setDisbReasonError(null);
                }}
                placeholder="例：金額與報價不符，請確認後重送"
                maxLength={250}
                aria-invalid={disbReasonError ? "true" : undefined}
              />
            </Field>
            <Button
              variant="danger"
              block
              size="lg"
              loading={disbBusyId === rejectingDisb.id}
              onClick={() => void onConfirmRejectDisbursement()}
            >
              確認駁回
            </Button>
          </div>
        )}
      </BottomSheet>

      <BottomSheet open={rejecting !== null} onClose={closeReject} title="駁回這張單">
        {rejecting && (
          <div className="space-y-4">
            <p className="text-sm text-gray-600">
              {applicantName(rejecting)} 的{kindLabel(rejecting.kind)}
              {rejecting.leave_type_name ? `（${rejecting.leave_type_name}）` : ""}申請
            </p>
            <Field
              label="駁回理由"
              required
              htmlFor="reject-reason"
              hint="申請人會在通知裡看到這段話。"
              error={rejectError ?? undefined}
            >
              <Textarea
                id="reject-reason"
                value={rejectReason}
                onChange={(e) => {
                  setRejectReason(e.target.value);
                  if (rejectError) setRejectError(null);
                }}
                placeholder="例：當日人力不足，請改期"
                maxLength={250}
                aria-invalid={rejectError ? "true" : undefined}
              />
            </Field>
            <Button
              variant="danger"
              block
              size="lg"
              loading={busyId === rejecting.id}
              onClick={() => void onConfirmReject()}
            >
              確認駁回
            </Button>
          </div>
        )}
      </BottomSheet>
    </div>
  );
}

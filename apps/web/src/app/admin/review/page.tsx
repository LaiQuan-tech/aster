"use client";

/**
 * 統一審核中心 /admin/review：所有「輪到我處理」的審核攤成一列佇列，一處核准／退回。
 * 來源（全部既有 API，allSettled 平行抓，單類失敗／403／模組關就隱藏該類）：
 * 表單簽核、放款（mine）、遲到說明（canDecide）、出勤月表（本月＋上月，主管審＋財務核准）、
 * 本期報銷（只能退件）、本期假單核銷、獎金批次、廠商帳戶變更、個資異動、
 * 招募（錄用／職缺，模組啟用才抓）、考核定案（模組啟用才抓）、公告簽收待簽數（只顯示＋連結）。
 * 佇列組裝／篩選／計數／相對時間在 lib/review-center.ts（純函式＋測試）。
 * 權限用 API 旗標（mine／canDecide／canApprove／清單本身），不在前端猜角色。
 * 退回原因：表單簽核維持原行為（選填），其餘必填，placeholder 標示。
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { Button, Card, ConfirmDialog, Empty, ErrorText, Pill, inputCls } from "@/components/admin-ui";
import {
  approveRequest,
  getCandidates,
  getEmployees,
  getExpenseCategories,
  getExpenseClaims,
  getJobRequisitions,
  getOffers,
  rejectExpenseClaim,
  rejectRequest,
  updateJobRequisition,
  updateOffer,
} from "@/lib/admin-api";
import { adminModulesOf, isModuleEnabled } from "@/lib/admin-nav";
import { isOwnRequestError, OWN_REQUEST_TEXT } from "@/lib/approval-view";
import {
  approveAttendanceSheet,
  friendlyError,
  listAttendanceSheets,
  returnAttendanceSheet,
  reviewAttendanceSheet,
} from "@/lib/attendance-sheets-api";
import { approveBonusRun, getMyBonusApprovals, humanizeBonusError, returnBonusRun, runGrandAmount } from "@/lib/bonus-api";
import { decideVendorBankChange, listVendorBankChanges } from "@/lib/company-api";
import { currentMonthTaipei } from "@/lib/current-month";
import {
  approveDisbursement,
  getPendingDisbursementApprovals,
  humanizeDisbursementError,
  rejectDisbursement,
} from "@/lib/disbursements-api";
import { getPendingApprovals } from "@/lib/ess-api";
import { getBrandingCached, invalidateEssCounts } from "@/lib/ess-state";
import { finalizeKpiReview, listKpiReviews } from "@/lib/kpi-api";
import { decideLateReport, getUndecidedLateReports, lateDecisionErrorMessage } from "@/lib/late-reports-api";
import { LATE_REPORTS_CHANGED_EVENT } from "@/lib/late-reason";
import { leaveBalanceErrorText } from "@/lib/leave-balance-cap";
import { friendlySettlementError, listLeaveSettlements, settleLeaveRequests, summarizeSkipped } from "@/lib/leave-settlement-api";
import { formatMoney3 as fmt } from "@/lib/money";
import { overtimeCapErrorText } from "@/lib/overtime-approval";
import { errorMessageOf } from "@/lib/period-closed";
import {
  approveProfileChange,
  getAnnouncementAckSummary,
  listAnnouncementsBy,
  listProfileChangeRequests,
  rejectProfileChange,
} from "@/lib/people-extras-api";
import {
  buildReviewQueue,
  countReviewQueue,
  filterReviewQueue,
  previousPeriod,
  relativeWaiting,
  validateReviewNote,
  REVIEW_KIND_LABEL,
  REVIEW_KIND_TONE,
  type AnnouncementPending,
  type ReviewActionId,
  type ReviewFilter,
  type ReviewItem,
} from "@/lib/review-center";
import { consentPromptText, employeeConfirmText } from "@/lib/statutory-split-prompt";

/** 公告簽收：需簽收的公告逐則查待簽人數；單則失敗就跳過那則，不拖垮整類。 */
async function loadAnnouncementPending(): Promise<AnnouncementPending[]> {
  const { announcements } = await listAnnouncementsBy();
  const signed = announcements.filter((a) => a.requires_signature);
  const results = await Promise.allSettled(signed.map((a) => getAnnouncementAckSummary(a.id)));
  return signed.flatMap((a, i) => {
    const res = results[i];
    return res.status === "fulfilled"
      ? [{ id: a.id, title: a.title, createdAt: a.created_at, pendingCount: res.value.pending.length }]
      : [];
  });
}

/** 月表：本月＋上月 ×（主管審 submitted scope=mine、財務核准 manager_reviewed）；部分失敗用成功的部分。 */
async function loadSheets(periods: string[]) {
  const calls = periods.flatMap((period) => [
    listAttendanceSheets({ period, status: "submitted", scope: "mine" }),
    listAttendanceSheets({ period, status: "manager_reviewed" }),
  ]);
  const results = await Promise.allSettled(calls);
  const ok = results.filter((r): r is PromiseFulfilledResult<{ sheets: Awaited<ReturnType<typeof listAttendanceSheets>>["sheets"] }> => r.status === "fulfilled");
  if (ok.length === 0) throw results[0].status === "rejected" ? results[0].reason : new Error("月表載入失敗");
  return ok.flatMap((r) => r.value.sheets);
}

function actionError(item: ReviewItem, err: unknown): string {
  switch (item.kind) {
    case "form":
      if (isOwnRequestError(err)) return OWN_REQUEST_TEXT;
      return employeeConfirmText(err) ?? overtimeCapErrorText(err, "核准") ?? leaveBalanceErrorText(err, "核准") ?? errorMessageOf(err, "處理失敗");
    case "disbursement":
      return humanizeDisbursementError(err, "處理失敗");
    case "late":
      return lateDecisionErrorMessage(err);
    case "sheet":
      return friendlyError(err, "處理失敗");
    case "bonus":
      return humanizeBonusError(err, "處理失敗");
    case "leave_settlement":
      return friendlySettlementError(err, "核銷失敗");
    default:
      return errorMessageOf(err, "處理失敗");
  }
}

export default function ReviewCenterPage() {
  const [items, setItems] = useState<ReviewItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [filter, setFilter] = useState<ReviewFilter>("all");
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [consent, setConsent] = useState<{ message: string; item: ReviewItem } | null>(null);

  const load = useCallback(async (initial = false) => {
    if (initial) setLoading(true);
    else setRefreshing(true);
    try {
      // 模組開關（招募／考核啟用才抓）；branding 有快取、頁框已抓過，失敗就當模組未啟用。
      const modules = adminModulesOf(await getBrandingCached().then((r) => r.features).catch(() => null));
      const period = currentMonthTaipei();
      const periods = [period, previousPeriod(period)];
      const notEnabled = Promise.reject(new Error("module_disabled"));

      const [
        forms, disbursements, late, sheets, expenses, leaveSettlement, bonus,
        vendorBank, profile, offers, requisitions, kpi, announcements,
        employees, categories, candidates,
      ] = await Promise.allSettled([
        getPendingApprovals(),
        getPendingDisbursementApprovals(),
        getUndecidedLateReports(),
        loadSheets(periods),
        getExpenseClaims({ period, status: "submitted" }),
        listLeaveSettlements({ period, status: "unsettled" }),
        getMyBonusApprovals(),
        listVendorBankChanges({ status: "pending" }),
        listProfileChangeRequests("pending"),
        isModuleEnabled(modules, "recruitment") ? getOffers({ status: "draft" }) : notEnabled,
        isModuleEnabled(modules, "recruitment") ? getJobRequisitions({ status: "pending_approval" }) : notEnabled,
        isModuleEnabled(modules, "kpi") ? listKpiReviews({ status: "submitted" }) : notEnabled,
        loadAnnouncementPending(),
        getEmployees(),
        getExpenseCategories(),
        isModuleEnabled(modules, "recruitment") ? getCandidates() : notEnabled,
      ]);

      const employeeMap = new Map(
        employees.status === "fulfilled" ? employees.value.employees.map((e) => [e.id, e.emp_no ? `${e.emp_no} · ${e.name}` : e.name]) : [],
      );
      const categoryMap = new Map(
        categories.status === "fulfilled" ? categories.value.categories.map((c) => [c.id, c.name]) : [],
      );
      const candidateMap = new Map(
        candidates.status === "fulfilled" ? candidates.value.candidates.map((c) => [c.id, c.name]) : [],
      );

      // 單類失敗（403／模組關）隱藏該類；全部主來源都失敗才顯示錯誤，不假裝「全部處理完」。
      const mainSources = [forms, disbursements, late, sheets, expenses, leaveSettlement, bonus, vendorBank, profile, announcements];
      const moduleSources = [offers, requisitions, kpi].filter(
        (r) => !(r.status === "rejected" && r.reason instanceof Error && r.reason.message === "module_disabled"),
      );
      const allFailed = [...mainSources, ...moduleSources].every((r) => r.status === "rejected");

      setItems(
        buildReviewQueue({
          forms: forms.status === "fulfilled" ? forms.value.requests : null,
          disbursements: disbursements.status === "fulfilled" ? disbursements.value.disbursements : null,
          late: late.status === "fulfilled" ? late.value : null,
          sheets: sheets.status === "fulfilled" ? sheets.value : null,
          expenses: expenses.status === "fulfilled" ? expenses.value.claims : null,
          leaveSettlement:
            leaveSettlement.status === "fulfilled" ? { period, items: leaveSettlement.value.items } : null,
          bonus: bonus.status === "fulfilled" ? bonus.value : null,
          vendorBankChanges: vendorBank.status === "fulfilled" ? vendorBank.value.requests : null,
          profileChanges: profile.status === "fulfilled" ? profile.value.requests : null,
          offers: offers.status === "fulfilled" ? offers.value.offers : null,
          requisitions: requisitions.status === "fulfilled" ? requisitions.value["job-requisitions"] : null,
          kpiReviews: kpi.status === "fulfilled" ? kpi.value.reviews : null,
          announcements: announcements.status === "fulfilled" ? announcements.value : null,
          employeeName: (id) => employeeMap.get(id) ?? null,
          expenseCategoryName: (id) => categoryMap.get(id) ?? null,
          candidateName: (id) => candidateMap.get(id) ?? null,
        }),
      );
      setError(allFailed ? "審核清單載入失敗，請重新整理再試。" : null);
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    void load(true);
  }, [load]);

  const counts = useMemo(() => countReviewQueue(items), [items]);
  const visible = useMemo(() => filterReviewQueue(items, filter), [items, filter]);

  async function act(item: ReviewItem, actionId: ReviewActionId, overLimitConsent = false) {
    const note = (notes[item.key] ?? "").trim();
    const noteError = validateReviewNote(item, actionId, note);
    if (noteError) {
      setError(noteError);
      return;
    }
    const p = item.payload;
    // 金額／不可逆動作先確認（同原頁面）。
    if (p.kind === "disbursement" && actionId === "approve" &&
      !window.confirm(`核准放款 ${fmt(p.row.amount)} 給「${p.row.payeeName}」？`)) return;
    if (p.kind === "vendor_bank" && actionId === "approve" &&
      !window.confirm(
        `確認核准「${p.row.vendorName ?? ""}」的收款帳戶變更？核准後立即改為新帳號 ${p.row.new.bankAccount ?? ""}。\n請先與廠商（以名冊上原有的聯絡方式）核對過新帳號。`,
      )) return;
    if (p.kind === "expense" && actionId === "reject" &&
      !window.confirm(`確定退件這張 ${fmt(p.row.amount)} 元的報銷？\n\n原因：${note}\n\n退件後不會在月結時核銷，員工需重新填報。`)) return;
    if (p.kind === "bonus" && actionId === "approve" &&
      !window.confirm(`核准獎金批次「${p.row.run.label}」（${fmt(runGrandAmount(p.row.run.totals))}、${p.row.run.totals.employeeCount} 人）？`)) return;
    if (p.kind === "kpi" && actionId === "finalize" &&
      !window.confirm(`定案 ${item.subject} 的 ${p.row.period} 考核？定案後分數不可再改。`)) return;

    setBusyKey(item.key);
    setError(null);
    setMsg(null);
    try {
      let done = "";
      switch (p.kind) {
        case "form":
          if (actionId === "approve") await approveRequest(p.row.id, note || undefined, overLimitConsent);
          else await rejectRequest(p.row.id, note || undefined);
          done = actionId === "approve" ? "已核准" : "已駁回";
          break;
        case "disbursement": {
          if (actionId === "approve") {
            const res = await approveDisbursement(p.row.id, note || undefined);
            done = res.status === "approved" ? "已核准，可以放款了" : `已送往第 ${res.currentStep} 關`;
          } else {
            await rejectDisbursement(p.row.id, note);
            done = "已退回";
          }
          break;
        }
        case "late":
          await decideLateReport(p.row.id, actionId === "exempt" ? "exempt" : "affects", note || undefined);
          window.dispatchEvent(new Event(LATE_REPORTS_CHANGED_EVENT));
          done = actionId === "exempt" ? "已決定：不影響全勤" : "已決定：影響全勤";
          break;
        case "sheet":
          if (p.row.status === "submitted") {
            await reviewAttendanceSheet(p.row.id, actionId === "approve" ? "approve" : "return", note || undefined);
          } else if (actionId === "approve") {
            await approveAttendanceSheet(p.row.id);
          } else {
            await returnAttendanceSheet(p.row.id, note);
          }
          done = actionId === "approve" ? "已核准" : "已退回";
          break;
        case "expense":
          await rejectExpenseClaim(p.row.id, note);
          done = "已退件";
          break;
        case "leave_settlement": {
          const res = await settleLeaveRequests(p.period, [p.row.id]);
          if (res.settled === 0) throw new Error(`未能核銷：${summarizeSkipped(res.skipped) || "請到假單核銷頁查看"}`);
          done = "已核銷";
          break;
        }
        case "bonus":
          if (actionId === "approve") await approveBonusRun(p.row.run.id);
          else await returnBonusRun(p.row.run.id, note);
          done = actionId === "approve" ? "已核准" : "已退回";
          break;
        case "vendor_bank":
          await decideVendorBankChange(p.row.id, actionId === "approve" ? "approve" : "reject", note || undefined);
          done = actionId === "approve" ? "已核准，收款帳戶已更新" : "已退回";
          break;
        case "profile":
          if (actionId === "approve") await approveProfileChange(p.row.id, note || undefined);
          else await rejectProfileChange(p.row.id, note);
          done = actionId === "approve" ? "已核准並套用" : "已退回";
          break;
        case "offer":
          await updateOffer(p.row.id, { status: "approved" });
          done = "已核准";
          break;
        case "requisition":
          await updateJobRequisition(p.row.id, { status: "open" });
          done = "已核准開放";
          break;
        case "kpi":
          await finalizeKpiReview(p.row.id);
          done = "已定案";
          break;
        case "announcement":
          break;
      }
      setMsg(`${done}：${REVIEW_KIND_LABEL[item.kind]}・${item.title}`);
      setNotes((prev) => ({ ...prev, [item.key]: "" }));
      invalidateEssCounts();
      await load();
    } catch (err) {
      // 表單超限 409：同意對話框，同意後帶 overLimitConsent 重送（同簽核頁）。
      const consentText = item.kind === "form" && actionId === "approve" ? consentPromptText(err) : null;
      if (consentText) setConsent({ message: consentText, item });
      else setError(actionError(item, err));
    } finally {
      setBusyKey(null);
    }
  }

  if (loading) return <Card><Empty>載入中…</Empty></Card>;

  return (
    <div className="space-y-4">
      <ErrorText>{error}</ErrorText>
      {msg && <p className="rounded-md bg-emerald-50 px-3 py-2 text-sm text-emerald-700">{msg}</p>}

      {/* 總數＋類型篩選（每類帶筆數） */}
      <div className="flex flex-wrap items-center gap-2">
        <p className="text-base font-bold text-gray-900">待處理 {counts.total} 筆</p>
        <span className="grow" />
        <Button size="sm" variant="secondary" disabled={refreshing} onClick={() => void load()}>
          {refreshing ? "更新中…" : "重新整理"}
        </Button>
      </div>
      {counts.total > 0 && (
        <div className="flex flex-wrap gap-1.5">
          <Chip active={filter === "all"} label="全部" count={counts.total} onClick={() => setFilter("all")} />
          {counts.kinds.map(({ kind, label, count }) => (
            <Chip key={kind} active={filter === kind} label={label} count={count} onClick={() => setFilter(kind)} />
          ))}
        </div>
      )}

      <Card>
        {counts.total === 0 ? (
          <div className="py-10 text-center">
            <p className="text-[17px] font-semibold text-gray-800">全部處理完了</p>
            <p className="mt-1 text-sm text-gray-500">目前沒有待你處理的審核。</p>
          </div>
        ) : visible.length === 0 ? (
          <div className="py-10 text-center">
            <p className="text-[17px] font-semibold text-gray-800">這類已處理完</p>
            <p className="mt-1 text-sm text-gray-500">還有其他 {counts.total} 筆待處理。</p>
            <Button size="sm" variant="secondary" className="mt-3" onClick={() => setFilter("all")}>
              看全部
            </Button>
          </div>
        ) : (
          <div className="divide-y">
            {visible.map((item) => {
              const waiting = relativeWaiting(item.createdAt);
              const busy = busyKey === item.key;
              return (
                <div key={item.key} className="py-3 first:pt-0 last:pb-0">
                  <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
                    <Pill tone={REVIEW_KIND_TONE[item.kind]}>{REVIEW_KIND_LABEL[item.kind]}</Pill>
                    <span className="font-medium text-gray-900">{item.title}</span>
                    <span className="text-sm text-gray-600">{item.subject}</span>
                    {waiting && <span className="text-xs text-gray-400">{waiting}</span>}
                    <span className="grow" />
                    <Link href={item.detailHref} className="text-xs hover:underline" style={{ color: "var(--brand)" }}>
                      明細
                    </Link>
                  </div>
                  {item.summary && <div className="mt-0.5 text-sm text-gray-500">{item.summary}</div>}
                  {item.statusNote && (
                    <div className={`mt-0.5 text-xs ${item.canAct ? "text-gray-400" : "text-amber-700"}`}>
                      {item.statusNote}
                    </div>
                  )}
                  {item.canAct && item.actions.length > 0 && (
                    <div className="mt-2 flex flex-wrap items-center gap-2">
                      {item.notePlaceholder && (
                        <input
                          className={`${inputCls} min-w-[12rem] grow`}
                          value={notes[item.key] ?? ""}
                          onChange={(e) => setNotes((prev) => ({ ...prev, [item.key]: e.target.value }))}
                          placeholder={item.notePlaceholder}
                          aria-label={`${item.title} 的備註`}
                          maxLength={500}
                        />
                      )}
                      {item.actions.map((action) => (
                        <Button
                          key={action.id}
                          size="sm"
                          variant={action.tone === "primary" ? "primary" : "secondary"}
                          className={action.tone === "danger" ? "text-red-600" : undefined}
                          disabled={busy}
                          loading={busy}
                          onClick={() => void act(item, action.id)}
                        >
                          {action.label}
                        </Button>
                      ))}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </Card>

      <ConfirmDialog
        open={consent !== null}
        title="需要你的同意"
        message={consent?.message}
        confirmLabel="同意並核准"
        onConfirm={() => {
          const target = consent;
          setConsent(null);
          if (target) void act(target.item, "approve", true);
        }}
        onCancel={() => setConsent(null)}
      />
    </div>
  );
}

function Chip({ active, label, count, onClick }: { active: boolean; label: string; count: number; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={active}
      className={`rounded-full px-3 py-1.5 text-sm font-medium ${
        active ? "text-white" : "bg-gray-100 text-gray-700 hover:bg-gray-200"
      }`}
      style={active ? { backgroundColor: "var(--brand)" } : undefined}
    >
      {label} {count}
    </button>
  );
}

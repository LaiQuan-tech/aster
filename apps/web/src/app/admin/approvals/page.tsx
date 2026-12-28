"use client";

/**
 * 簽核 `/admin/approvals?status=pending|in_progress|approved|rejected|all`
 *
 * 2026-09 後台簡化 WP2：原「待審核表單」（/admin/approvals）＋「表單紀錄管理」（/admin/form-records，
 * 現 307 → `?status=all`）合併成一頁，用 Segmented 切換狀態，URL 是唯一真相。
 *
 * 取資料：pending／in_progress 都抓 `GET /requests?status=pending` 同一份再依簽核者切桶
 * （`bucketOf`：目前關卡的候選簽核人含我＝待簽核、都是別人＝簽核中；多級簽核起同一關可有多位候選，
 * 例如 manager_hr 模式最後的 HR 覆核關）；approved／rejected 各抓自己的；all 不帶 status。
 * 「變更簽核人」下拉預設值＝第一位候選（`resolveApproverId`），改掉後該關只剩新簽核人一位能簽。
 * 篩選列＝兩頁聯集（表單類型｜單位｜工號/姓名｜起迄日｜關鍵字｜搜尋｜匯出 CSV），單位與關鍵字在 client 端。
 * 各桶列操作（`actionsFor`）：待簽核＝核准／駁回／變更簽核人／註銷；簽核中＝催簽／代理簽核（confirm）／
 * 變更簽核人／註銷；已核准＝註銷 disabled；已駁回／已取消＝註銷；附件只在該單有附件時顯示「查看附件（N）」（列表 API 帶 attachment_count；展開才抓、依 id 快取）；
 * 單位／附件整批都沒資料就整欄隱藏（lib/visible-columns）。
 * 批次列（簽核意見＋批次核准／駁回）只在 pending／in_progress；統計方塊只在 all。
 * 決策成功 → toast＋`invalidateEssCounts()`（側欄待簽徽章）＋重抓；錯誤 InlineError。
 * 純函式（解析／分桶／篩選／統計／CSV／操作表）在 `@/lib/approval-view`，有單元測試。
 * 頁框（標題「簽核」／分頁列／Toast）由 admin/layout 的 AdminShell 提供，本檔只回內容。
 */
import { employeeOptionsOf } from "@/lib/employee-combobox";
import { departmentOptionsOf } from "@/lib/entity-options";
import { SearchableSelect } from "@/components/SearchableSelect";
import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import {
  APPROVAL_HIGHLIGHT_MISSING,
  highlightDomId,
  highlightState,
  isHighlighted,
  parseHighlightId,
} from "@/lib/approval-highlight";
import {
  BottomSheet,
  Button,
  Card,
  ConfirmDialog,
  EmptyState,
  Field,
  InlineError,
  Input,
  Pill,
  Segmented,
  Select,
  Skeleton,
  Textarea,
  labelCls,
  useToast,
  type PillTone,
} from "@/components/admin-ui";
import {
  approveRequest,
  batchDecideRequests,
  changeRequestApprover,
  deleteRequest,
  getApprovalFlows,
  getDepartments,
  getEmployees,
  getRequestAttachments,
  getRequests,
  rejectRequest,
  remindRequest,
  type ApprovalFlow,
  type Department,
  type Employee,
  type LeaveRequest,
  type RequestKind,
} from "@/lib/admin-api";
import { companyStaffIds, useCompanyScope, useOnCompanyChange } from "@/lib/company-scope";
import { CompanyHiddenNote } from "@/components/CompanySwitcher";
import { getMeCached, invalidateEssCounts } from "@/lib/ess-state";
// 標記文案與 ESS「我的申請」共用一份（純字串常數，不牽連 ESS 的資料層）。
import { BEYOND_CAP_LABEL } from "@/lib/request-forms";
import { errorMessageOf, periodClosedMessage } from "@/lib/period-closed";
import { overtimeBatchItemText, overtimeCapErrorText } from "@/lib/overtime-approval";
import { leaveBalanceBatchItemText, leaveBalanceErrorText } from "@/lib/leave-balance-cap";
import {
  BUCKET_LABEL,
  KIND_OPTIONS,
  kindChipLabel,
  applyClientFilters,
  bucketOf,
  buildApprovalLookup,
  contentLines,
  csvFileName,
  csvMatrix,
  csvText,
  decisionLines,
  employeeLabel,
  hasBatchRow,
  isOwnRequestError,
  OWN_REQUEST_TEXT,
  parseApprovalView,
  pendingCounts,
  resolveApproverId,
  rowActionsFor,
  rowsForView,
  statusParamFor,
  viewOptions,
  type ApprovalBucket,
  type ApprovalView,
  type BucketContext,
} from "@/lib/approval-view";

import { EmployeeCombobox } from "@/components/EmployeeCombobox";
import { employedInPeriod } from "@/lib/employee-status";
import { LeaveBalanceSummaryText, LeaveTypeBalanceList } from "@/components/LeaveBalanceSummary";
import { AttachmentToggle, showAttachmentToggle } from "@/components/AttachmentToggle";
import { visibleColumns } from "@/lib/visible-columns";
import { consentPromptText, employeeConfirmText, overLimitConsentItemText } from "@/lib/statutory-split-prompt";
import { StatutoryInfoText } from "@/components/StatutoryInfo";
import { StatutoryEventSheet } from "./_StatutoryEventSheet";
import { CollapsibleFilters } from "@/components/CollapsibleFilters";
import { StickyTableScroll } from "@/components/StickyTableScroll";
import { appliedFilters } from "@/lib/filter-panel";
import { ShowMore, useShowMore } from "@/components/ShowMore";
import { fetchPage, peekPage } from "@/lib/page-cache";
type RequestAttachment = { id: string; fileName: string; sizeBytes: number; contentType: string; url: string };

const BUCKET_TONE: Record<ApprovalBucket, PillTone> = {
  pending_mine: "amber",
  in_progress: "blue",
  approved: "green",
  rejected: "red",
  cancelled: "gray",
};

/** 核准／駁回／代理簽核／變更簽核人／註銷碰到已發薪鎖定的月份（409 period_closed）→「YYYY-MM 已結算，請洽管理者」。 */
function errMsg(err: unknown, fallback: string): string {
  // 單筆／代理簽核遇到 403 own_request（不能簽自己的單）→ 中文，不秀錯誤碼。
  if (isOwnRequestError(err)) return OWN_REQUEST_TEXT;
  // 409 overtime_cap_exceeded（加班單核准會超過月 40／日 12 小時上限）→ 帶數字的人話。
  // 409 leave_balance_insufficient（有額度假別核准會超過剩餘）→「此假別剩餘 X，申請 Y，超過額度無法核准」。
  return employeeConfirmText(err) ?? overtimeCapErrorText(err, "核准") ?? leaveBalanceErrorText(err, "核准") ?? errorMessageOf(err, fallback);
}

function dateOnly(iso: string): string {
  return new Date(iso).toLocaleDateString("zh-TW", { year: "numeric", month: "2-digit", day: "2-digit" });
}

function downloadCsv(text: string, fileName: string) {
  const blob = new Blob([text], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = fileName;
  anchor.click();
  URL.revokeObjectURL(url);
}

/** 先畫幾列；其餘按「顯示更多」。筆數、計數、匯出都以全部資料計算。 */
const ROWS_PER_BATCH = 100;
/** 日期輸入停下來多久才查（打年份時每按一鍵都會變）。 */
const DATE_DEBOUNCE_MS = 250;

/** 同一組條件的表單清單；離開再回來先顯示上次的（lib/page-cache.ts）。 */
type RequestQuery = NonNullable<Parameters<typeof getRequests>[0]>;
const requestsKey = (query: RequestQuery) => `/requests?${JSON.stringify(query)}`;

const ROW_BUTTON = "rounded-md px-3 py-1.5 text-xs font-medium disabled:cursor-not-allowed disabled:opacity-50";

function ApprovalsView() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const view: ApprovalView = parseApprovalView(searchParams.get("status"));
  const urlHighlightId = parseHighlightId(searchParams.get("id"));
  // 簽完（單從清單消失）後清掉醒目，不要跳出「此單已處理」。
  const [dismissedHighlightId, setDismissedHighlightId] = useState<string | null>(null);
  const highlightId = urlHighlightId && urlHighlightId === dismissedHighlightId ? null : urlHighlightId;
  const highlightFoundRef = useRef<string | null>(null);
  const scrolledHighlightRef = useRef<string | null>(null);
  const statusParam = statusParamFor(view);
  const batchRow = hasBatchRow(view);
  const toast = useToast();

  // 參考資料：mount 抓一次（登入者 id、員工、單位、簽核流程）
  const [meId, setMeId] = useState<string | null>(null);
  // 老闆關（step_kind=fallback）platform_admin 也能簽 → 這類單對 platform_admin 歸「待簽核」（lib/approval-view bucketOf）。
  const [meIsPlatformAdmin, setMeIsPlatformAdmin] = useState(false);
  const [employees, setEmployees] = useState<Employee[]>([]);
  const [departments, setDepartments] = useState<Department[]>([]);
  const [flows, setFlows] = useState<ApprovalFlow[]>([]);
  const [refsLoaded, setRefsLoaded] = useState(false);

  // 伺服器端篩選（隨 view／篩選重抓）
  const [kind, setKind] = useState<"" | RequestKind>("");
  const [employeeId, setEmployeeId] = useState("");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  /** 真正拿去查的申請起訖日（from／to 停 250ms 才跟上）。 */
  const [range, setRange] = useState({ from: "", to: "" });
  useEffect(() => {
    if (range.from === from && range.to === to) return;
    const timer = setTimeout(() => setRange({ from, to }), DATE_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [from, to, range]);
  // client 端篩選
  const [deptId, setDeptId] = useState("");
  const [keyword, setKeyword] = useState("");

  /** 本 view 的伺服器資料；pending／in_progress 是同一份 pending。 */
  const [rows, setRows] = useState<LeaveRequest[]>([]);
  /** Segmented 計數用的 pending 清單（pending／in_progress 與 rows 同一份；all 從 rows 取；其餘另抓）。 */
  const [pendingRows, setPendingRows] = useState<LeaveRequest[]>([]);
  const [loading, setLoading] = useState(true);
  /** 畫面上是上次的資料、最新的還沒回來（或沒讀到）：簽核與批次動作一律停用。 */
  const [stale, setStale] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const loadSeq = useRef(0);

  // 批次列／列操作
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [comment, setComment] = useState("");
  const [approverDrafts, setApproverDrafts] = useState<Record<string, string>>({});
  /** 事假超過 14 日：看過說明、明確同意才核准。 */
  const [consent, setConsent] = useState<{ message: string; approve: () => Promise<void> } | null>(null);
  const [eventTarget, setEventTarget] = useState<LeaveRequest | null>(null);
  const [proxyTarget, setProxyTarget] = useState<LeaveRequest | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<LeaveRequest | null>(null);
  const [deleteReason, setDeleteReason] = useState("");
  const [deleteError, setDeleteError] = useState<string | null>(null);

  // 附件清單：展開哪一張單 + 各單已抓到的附件（用 id 當 key 快取，避免重複打 API）
  const [expandedAttachmentsId, setExpandedAttachmentsId] = useState<string | null>(null);
  const [attachmentsById, setAttachmentsById] = useState<Record<string, RequestAttachment[]>>({});
  const [attachmentsLoadingId, setAttachmentsLoadingId] = useState<string | null>(null);
  const [attachmentsError, setAttachmentsError] = useState<Record<string, string>>({});

  /* ------------------------------------------------------------ 載入 --- */

  useEffect(() => {
    let active = true;
    (async () => {
      const [meRes, empRes, deptRes, flowRes] = await Promise.allSettled([
        getMeCached(),
        getEmployees(),
        getDepartments(),
        getApprovalFlows(),
      ]);
      if (!active) return;
      if (meRes.status === "fulfilled") {
        setMeId(meRes.value.id);
        setMeIsPlatformAdmin(meRes.value.role === "platform_admin");
      }
      if (empRes.status === "fulfilled") setEmployees(empRes.value.employees);
      if (deptRes.status === "fulfilled") setDepartments(deptRes.value.departments);
      if (flowRes.status === "fulfilled") setFlows(flowRes.value.flows);
      const failed = [empRes, deptRes, flowRes].find((res) => res.status === "rejected");
      if (failed && failed.status === "rejected") setError(errMsg(failed.reason, "載入人員資料失敗"));
      setRefsLoaded(true);
    })();
    return () => {
      active = false;
    };
  }, []);

  const load = useCallback(async () => {
    const seq = ++loadSeq.current;
    const base = {
      kind: kind || undefined,
      employeeId: employeeId || undefined,
      from: range.from || undefined,
      to: range.to || undefined,
    };
    const needsSeparatePending = statusParam === "approved" || statusParam === "rejected";
    const viewQuery: RequestQuery = { ...base, status: statusParam };
    const pendingQuery: RequestQuery = { ...base, status: "pending" };
    type Listed = Awaited<ReturnType<typeof getRequests>>;
    const showRows = (viewRes: Listed, pendingRes: Listed | null) => {
      setRows(viewRes.requests);
      setPendingRows(pendingRes ? pendingRes.requests : viewRes.requests.filter((row) => row.status === "pending"));
      setSelectedIds((ids) => ids.filter((id) => viewRes.requests.some((row) => row.id === id && row.status === "pending")));
    };
    setStale(true);
    const oldView = peekPage<Listed>(requestsKey(viewQuery));
    const oldPending = needsSeparatePending ? peekPage<Listed>(requestsKey(pendingQuery)) : null;
    const showOld = oldView !== undefined && oldPending !== undefined;
    if (showOld) showRows(oldView, oldPending);
    setLoading(!showOld);
    try {
      const [viewRes, pendingRes] = await Promise.all([
        fetchPage(requestsKey(viewQuery), () => getRequests(viewQuery)),
        needsSeparatePending ? fetchPage(requestsKey(pendingQuery), () => getRequests(pendingQuery)) : Promise.resolve(null),
      ]);
      if (seq !== loadSeq.current) return; // 已被更新的查詢取代
      showRows(viewRes, pendingRes);
      setStale(false);
      setError(null);
    } catch (err) {
      if (seq !== loadSeq.current) return;
      setError(errMsg(err, "載入表單失敗"));
    } finally {
      if (seq === loadSeq.current) setLoading(false);
    }
  }, [employeeId, kind, range, statusParam]);

  /** 決定做完的重抓要用「當下」的分頁與條件，不是按下時的。 */
  const loadRef = useRef(load);
  useEffect(() => {
    loadRef.current = load;
    void load();
  }, [load]);

  /* ------------------------------------------------------------ 衍生 --- */

  const lookup = useMemo(() => buildApprovalLookup(employees, departments, flows), [departments, employees, flows]);
  const ctx = useMemo<BucketContext>(
    () => ({ meId, flowByKind: lookup.flowByKind, fallbackHrId: lookup.fallbackHrId, meIsPlatformAdmin }),
    [lookup, meId, meIsPlatformAdmin],
  );
  const filters = useMemo(() => ({ deptId, keyword }), [deptId, keyword]);
  // 後台公司切換：只看這家公司員工的單；通知信點進來的那一張一律看得到。換公司就清勾選，不會簽到看不見的單。
  const { companyId } = useCompanyScope();
  const staff = useMemo(() => companyStaffIds(employees, companyId), [employees, companyId]);
  const inStaff = useCallback((row: LeaveRequest) => !staff || staff.has(row.employee_id) || row.id === highlightId, [staff, highlightId]);
  useOnCompanyChange(() => {
    setSelectedIds([]);
    setEmployeeId("");
  });
  const visible = useMemo(
    () => applyClientFilters(rowsForView(rows, view, ctx), filters, lookup).filter(inStaff),
    [ctx, filters, inStaff, lookup, rows, view],
  );
  const counts = useMemo(
    () => pendingCounts(applyClientFilters(pendingRows, filters, lookup).filter(inStaff), ctx),
    [ctx, filters, inStaff, lookup, pendingRows],
  );
  const hiddenByCompany = useMemo(
    () => (staff ? applyClientFilters(rowsForView(rows, view, ctx), filters, lookup).length - visible.length : 0),
    [ctx, filters, lookup, rows, staff, view, visible],
  );
  /** 有資料才顯示（2026-12 業主）：整批都沒單位／都沒附件 → 整欄隱藏；附件數由列表 API 批次帶回。 */
  const show = useMemo(
    () =>
      visibleColumns(visible, {
        dept: (row) => lookup.employeeDept(row.employee_id),
        attachments: (row) => (showAttachmentToggle(row.attachment_count) ? true : null),
      }),
    [lookup, visible],
  );
  const options = useMemo(() => viewOptions(counts), [counts]);
  /** 篩選區收起時顯示在折疊列上的「已套用條件」（components/CollapsibleFilters）；只是文字，不影響篩選本身。 */
  const appliedFilterTexts = useMemo(() => {
    const employee = employees.find((item) => item.id === employeeId);
    return appliedFilters([
      ["表單類型", KIND_OPTIONS.find((option) => option.value === kind)?.label],
      ["單位", deptId ? (departments.find((department) => department.id === deptId)?.name ?? "已選") : ""],
      ["人員", employeeId ? (employee ? employeeLabel(employee) : "已選") : ""],
      ["申請起日", from],
      ["申請迄日", to],
      ["關鍵字", keyword],
    ]);
  }, [departments, deptId, employeeId, employees, from, keyword, kind, to]);

  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds]);
  const highlightIndex = highlightId ? visible.findIndex((row) => isHighlighted(highlightId, row.id)) : -1;
  const paging = useShowMore(visible.length, ROWS_PER_BATCH, [view, kind, employeeId, deptId, keyword, range.from, range.to, companyId].join("|"), highlightIndex + 1);
  const selectableRows = useMemo(
    // 全選只選已經顯示出來的列，不會簽到還沒看到的單。
    () => (batchRow ? visible.slice(0, paging.shown).filter((row) => row.status === "pending") : []),
    [batchRow, paging.shown, visible],
  );
  /** 換了關鍵字／部門後，被篩掉的勾選不算數：只送畫面上看得到的。 */
  const sendIds = useMemo(() => selectableRows.filter((row) => selectedSet.has(row.id)).map((row) => row.id), [selectableRows, selectedSet]);
  const allSelected = selectableRows.length > 0 && selectableRows.every((row) => selectedSet.has(row.id));
  /** 批次列不顯示時，單筆核准／駁回不夾帶看不到的意見。 */
  const actionComment = batchRow ? comment.trim() || undefined : undefined;

  /* ---------------------------------------------------------- handlers --- */

  function changeView(next: ApprovalView) {
    if (next === view) return;
    setSelectedIds([]);
    setExpandedAttachmentsId(null);
    router.replace(`/admin/approvals?status=${next}`, { scroll: false });
  }

  function toggleOne(id: string) {
    setSelectedIds((ids) => (ids.includes(id) ? ids.filter((value) => value !== id) : [...ids, id]));
  }

  function toggleAll() {
    setSelectedIds(allSelected ? [] : selectableRows.map((row) => row.id));
  }

  /** 決定做完：側欄徽章重抓＋列表重抓（列表失敗只顯示錯誤，不影響已成功的決定）。 */
  async function afterDecision() {
    invalidateEssCounts(); // 決定單子不會改到 /me，只重抓計數
    await loadRef.current();
  }

  async function decide(id: string, action: "approve" | "reject", overLimitConsent = false) {
    setBusyId(id);
    setError(null);
    try {
      if (action === "approve") await approveRequest(id, actionComment, overLimitConsent);
      else await rejectRequest(id, actionComment);
      toast.show(action === "approve" ? "已核准 1 張表單" : "已駁回 1 張表單", "success");
      await afterDecision();
    } catch (err) {
      const message = consentPromptText(err);
      if (message) setConsent({ message, approve: () => decide(id, "approve", true) });
      else setError(errMsg(err, "處理失敗"));
    } finally {
      setBusyId(null);
    }
  }

  async function batch(action: "approve" | "reject") {
    if (sendIds.length === 0) {
      setError("請先勾選要批次處理的表單");
      return;
    }
    setBusyId("batch");
    setError(null);
    try {
      const result = await batchDecideRequests({ ids: sendIds, action, comment: actionComment });
      toast.show(`批次完成：成功 ${result.ok} 張，失敗 ${result.failed} 張`, result.failed > 0 ? "info" : "success");
      await afterDecision();
    } catch (err) {
      setError(errMsg(err, "批次處理失敗"));
    } finally {
      setBusyId(null);
    }
  }

  async function remind(id: string) {
    setBusyId(id);
    setError(null);
    try {
      await remindRequest(id);
      toast.show("已送出催簽提醒", "success");
    } catch (err) {
      setError(errMsg(err, "催簽失敗"));
    } finally {
      setBusyId(null);
    }
  }

  /** 代理簽核：HR 以 batch-decision 覆寫單筆（ConfirmDialog 確認後）。 */
  async function proxyApprove(overLimitConsent = false, target = proxyTarget) {
    if (!target) return;
    setBusyId(target.id);
    setError(null);
    try {
      const result = await batchDecideRequests({
        ids: [target.id],
        action: "approve",
        comment: actionComment ?? "HR 代理簽核",
        overLimitConsent,
      });
      if (result.failed > 0) {
        const failed = result.results.find((item) => !item.ok);
        // period_closed 是整批 200、只有這張失敗；月份在逐張結果裡，不能只丟錯誤碼。
        if (failed && !failed.ok) {
          const consentText = overLimitConsentItemText(failed);
          if (consentText) {
            setProxyTarget(null);
            setConsent({ message: consentText, approve: () => proxyApprove(true, target) });
            return;
          }
          if (failed.error === "period_closed") throw new Error(periodClosedMessage(failed.period));
          // 加班上限（數字在 failed.cap，日／月上限分開說）／上限檢查失敗 → 與 ESS 批次同一套人話。
          throw new Error(employeeConfirmText(failed) ?? overtimeBatchItemText(failed, "核准") ?? leaveBalanceBatchItemText(failed, "核准") ?? failed.error);
        }
        throw new Error("代理簽核失敗");
      }
      setProxyTarget(null);
      toast.show("已完成 HR 代理簽核", "success");
      await afterDecision();
    } catch (err) {
      setProxyTarget(null);
      setError(errMsg(err, "代理簽核失敗"));
    } finally {
      setBusyId(null);
    }
  }

  /** 下拉預設值：第一位候選簽核人（後端相容欄位 current_approver_emp_id 也是它）；沒有候選 → 空。 */
  function defaultApproverId(row: LeaveRequest): string {
    return resolveApproverId(row, ctx.flowByKind, ctx.fallbackHrId) ?? "";
  }

  async function changeApprover(row: LeaveRequest) {
    const currentId = defaultApproverId(row);
    const approverEmpId = approverDrafts[row.id] ?? currentId;
    if (!approverEmpId) {
      setError("請先選擇新的簽核人");
      return;
    }
    if (approverEmpId === currentId) {
      toast.show("目前簽核人未變更", "info");
      return;
    }
    setBusyId(row.id);
    setError(null);
    try {
      await changeRequestApprover(row.id, approverEmpId, actionComment);
      toast.show("已變更目前簽核人並送出通知", "success");
      setApproverDrafts((drafts) => {
        const next = { ...drafts };
        delete next[row.id];
        return next;
      });
      await afterDecision();
    } catch (err) {
      setError(errMsg(err, "變更簽核人失敗"));
    } finally {
      setBusyId(null);
    }
  }

  function openDelete(row: LeaveRequest) {
    setDeleteTarget(row);
    setDeleteReason("");
    setDeleteError(null);
  }

  function closeDelete() {
    if (busyId === deleteTarget?.id) return;
    setDeleteTarget(null);
  }

  /** 註銷：伺服器端軟刪除（紀錄、附件、簽核軌跡都保留），理由必填會存進 delete_reason 供追溯。 */
  async function confirmDelete() {
    const target = deleteTarget;
    if (!target) return;
    const reason = deleteReason.trim();
    if (!reason) {
      setDeleteError("註銷理由為必填");
      return;
    }
    setBusyId(target.id);
    setDeleteError(null);
    setError(null);
    try {
      await deleteRequest(target.id, reason);
      setDeleteTarget(null);
      toast.show("表單紀錄已註銷（紀錄保留）", "success");
      await afterDecision();
    } catch (err) {
      setDeleteError(errMsg(err, "註銷失敗"));
    } finally {
      setBusyId(null);
    }
  }

  /** 展開/收合附件清單；展開時才現拉 signed URL，並用 attachmentsById 快取。 */
  async function toggleAttachments(requestId: string) {
    if (expandedAttachmentsId === requestId) {
      setExpandedAttachmentsId(null);
      return;
    }
    setExpandedAttachmentsId(requestId);
    if (attachmentsById[requestId]) return;
    setAttachmentsLoadingId(requestId);
    try {
      const res = await getRequestAttachments(requestId);
      setAttachmentsById((prev) => ({ ...prev, [requestId]: res.attachments }));
      setAttachmentsError((prev) => {
        const next = { ...prev };
        delete next[requestId];
        return next;
      });
    } catch (err) {
      setAttachmentsError((prev) => ({ ...prev, [requestId]: errMsg(err, "載入附件失敗") }));
    } finally {
      setAttachmentsLoadingId((cur) => (cur === requestId ? null : cur));
    }
  }

  function clearFilters() {
    setKind("");
    setDeptId("");
    setEmployeeId("");
    setFrom("");
    setTo("");
    setKeyword("");
  }

  function exportCsv() {
    if (visible.length === 0) {
      setError("目前沒有可匯出的表單");
      return;
    }
    downloadCsv(csvText(csvMatrix(visible, lookup, ctx)), csvFileName());
    toast.show(`已匯出 ${visible.length} 筆`, "success");
  }

  /* ------------------------------------------------------------ render --- */

  const showSkeleton = loading || !refsLoaded;
  // 通知信連結 ?status=pending&id=<requestId>：載入後捲到並醒目該列；不在本頁清單 → 提示（lib/approval-highlight.ts）。
  const highlight = highlightState(highlightId, showSkeleton || stale, visible.map((row) => row.id));
  useEffect(() => {
    if (highlight === "found") highlightFoundRef.current = highlightId;
    else if (highlight === "missing" && highlightId && highlightFoundRef.current === highlightId) setDismissedHighlightId(highlightId);
  }, [highlight, highlightId]);
  useEffect(() => {
    if (highlight !== "found" || !highlightId || scrolledHighlightRef.current === highlightId) return;
    scrolledHighlightRef.current = highlightId;
    const target = visible.find((row) => isHighlighted(highlightId, row.id));
    if (target) document.getElementById(highlightDomId(target.id))?.scrollIntoView?.({ behavior: "smooth", block: "center" });
  }, [highlight, highlightId, visible]);

  return (
    <>
      <div className="flex flex-col gap-3 md:flex-row md:items-center md:justify-between">
        <Segmented
          options={options}
          value={view}
          onChange={changeView}
          size="sm"
          className="w-full md:w-auto"
          aria-label="簽核狀態"
        />
        <p className="text-xs text-gray-500">
          {view === "pending" && "輪到你簽的表單；勾選後可批次核准／駁回。"}
          {view === "in_progress" && "簽核者是其他人的表單；可催簽、代理簽核或變更簽核人。"}
          {view === "approved" && "已核准的表單不可註銷（假別餘額與單據已生效）。"}
          {view === "rejected" && "已駁回的表單保留作為紀錄；需要時可註銷。"}
          {view === "all" && "全部表單（含已取消）；匯出 CSV 會帶目前篩選結果。"}
        </p>
      </div>

      <Card>
        <CollapsibleFilters
          pageKey="approvals"
          applied={appliedFilterTexts}
          onClear={clearFilters}
          actions={
            <Button variant="secondary" onClick={exportCsv} disabled={showSkeleton} className="md:min-h-10">
              匯出 CSV
            </Button>
          }
        >
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2 lg:grid-cols-8">
          <div>
            <label className={labelCls} htmlFor="approvals-kind">
              表單類型
            </label>
            <Select id="approvals-kind" value={kind} onChange={(event) => setKind(event.target.value as "" | RequestKind)}>
              <option value="">全部</option>
              {KIND_OPTIONS.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </Select>
          </div>
          <div>
            <label className={labelCls} htmlFor="approvals-dept">
              單位
            </label>
            <SearchableSelect id="approvals-dept" options={departmentOptionsOf(departments)} value={deptId} onChange={setDeptId} placeholder="輸入單位名稱搜尋" emptyLabel="全部單位" ariaLabel="單位" />
          </div>
          <div className="lg:col-span-2">
            <label className={labelCls} htmlFor="approvals-employee">
              工號 / 姓名
            </label>
            {/* 查歷史：在職者＋申請期間仍在職的離職者（沒填起日＝全列），離職者標「已離職」。 */}
            <EmployeeCombobox
              id="approvals-employee"
              options={employeeOptionsOf(employedInPeriod(staff ? employees.filter((e) => staff.has(e.id)) : employees, from, to, [employeeId]))}
              value={employeeId}
              onChange={setEmployeeId}
              emptyLabel="全部人員"
              ariaLabel="工號 / 姓名"
            />
          </div>
          <div>
            <label className={labelCls} htmlFor="approvals-from">
              申請起日
            </label>
            <Input id="approvals-from" type="date" value={from} onChange={(event) => setFrom(event.target.value)} />
          </div>
          <div>
            <label className={labelCls} htmlFor="approvals-to">
              申請迄日
            </label>
            <Input id="approvals-to" type="date" value={to} onChange={(event) => setTo(event.target.value)} />
          </div>
          <div className="flex items-end gap-2 md:col-span-2 lg:col-span-2">
            <Button variant="primary" onClick={() => (range.from === from && range.to === to ? void load() : setRange({ from, to }))} disabled={loading} className="flex-1 md:min-h-10 lg:flex-none">
              搜尋
            </Button>
          </div>
          <div className="md:col-span-2 lg:col-span-8">
            <label className={labelCls} htmlFor="approvals-keyword">
              關鍵字
            </label>
            <Input
              id="approvals-keyword"
              value={keyword}
              onChange={(event) => setKeyword(event.target.value)}
              placeholder="搜尋姓名、工號、單位、原因、地點、代理人或目前簽核人"
            />
          </div>
        </div>
        </CollapsibleFilters>
      </Card>

      <Card>
        {/* 筆數一眼可見（2026-12-27 業主：不往下拉會沒發現還有資料）：列表上方先講總筆數與待處理數，底部再標已全部顯示。 */}
        {!showSkeleton && (
          <p role="status" className="mb-4 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-gray-600">
            <span>目前檢視共 <strong className="text-gray-900">{visible.length}</strong> 筆</span>
            <span>待你簽核 <strong className={counts.pending_mine > 0 ? "text-red-600" : "text-gray-900"}>{counts.pending_mine}</strong> 筆</span>
            <span>簽核中（別人）<strong className="text-gray-900">{counts.in_progress}</strong> 筆</span>
            {visible.length > 0 && (
              <span className="text-gray-400">{paging.shown < visible.length ? `已顯示 ${paging.shown} 筆，往下捲或按「顯示更多」看其餘 ${visible.length - paging.shown} 筆` : `往下捲可看全部 ${visible.length} 筆`}</span>
            )}
            {stale && !error && <span className="text-gray-400">更新中…</span>}
          </p>
        )}
        {highlight === "missing" && (
          <p role="status" className="mb-4 rounded-md bg-amber-50 px-3 py-2 text-sm text-amber-800">
            {APPROVAL_HIGHLIGHT_MISSING}
          </p>
        )}
        {batchRow && (
          <div className="mb-4 grid grid-cols-1 gap-3 lg:grid-cols-[1fr_auto_auto]">
            <div>
              <label className={labelCls} htmlFor="approvals-comment">
                簽核意見
              </label>
              <Input
                id="approvals-comment"
                value={comment}
                onChange={(event) => setComment(event.target.value)}
                placeholder="可輸入批次或單筆簽核意見（代理簽核／變更簽核人也會帶上）"
              />
            </div>
            <div className="flex items-end">
              <Button
                variant="danger"
                onClick={() => void batch("reject")}
                disabled={stale || busyId === "batch" || sendIds.length === 0}
                loading={busyId === "batch"}
                className="w-full md:min-h-10"
              >
                批次駁回{sendIds.length > 0 ? `（${sendIds.length}）` : ""}
              </Button>
            </div>
            <div className="flex items-end">
              <Button
                variant="primary"
                onClick={() => void batch("approve")}
                disabled={stale || busyId === "batch" || sendIds.length === 0}
                loading={busyId === "batch"}
                className="w-full md:min-h-10"
              >
                批次核准{sendIds.length > 0 ? `（${sendIds.length}）` : ""}
              </Button>
            </div>
          </div>
        )}

        {error && <InlineError className="mb-3">{error}</InlineError>}
        <CompanyHiddenNote className="mb-3">{!showSkeleton && hiddenByCompany > 0 && `另有 ${hiddenByCompany} 張是其他公司或未指派公司的人送的，不在這裡。`}</CompanyHiddenNote>

        {showSkeleton ? (
          <Skeleton lines={5} />
        ) : visible.length === 0 ? (
          <EmptyState
            title={view === "pending" ? "目前沒有待你簽核的表單" : "目前沒有符合條件的表單"}
            hint={keyword || deptId ? "試試清除關鍵字或單位篩選" : undefined}
          />
        ) : (
          <StickyTableScroll label="簽核清單">
            <table className="w-full text-left text-sm">
              <thead>
                <tr className="border-b border-gray-200 text-xs text-gray-500">
                  {batchRow && (
                    <th className="w-10 py-2 pr-4">
                      <input type="checkbox" checked={allSelected} onChange={toggleAll} aria-label="全選" />
                    </th>
                  )}
                  <th className="py-2 pr-4">申請日期</th>
                  {show.dept && <th className="py-2 pr-4">單位</th>}
                  <th className="py-2 pr-4">工號 / 姓名</th>
                  <th className="py-2 pr-4">表單類型</th>
                  <th className="py-2 pr-4">內容</th>
                  <th className="py-2 pr-4">狀態</th>
                  {show.attachments && <th className="py-2 pr-4">附件</th>}
                  <th className="py-2">操作</th>
                </tr>
              </thead>
              <tbody>
                {visible.slice(0, paging.shown).map((row) => {
                  const bucket = bucketOf(row, ctx);
                  const actions = rowActionsFor(row, bucket, ctx.meId, { canActAsBoss: meIsPlatformAdmin });
                  const busy = stale || busyId === row.id || busyId === "batch";
                  const canSelect = batchRow && row.status === "pending";
                  return (
                    <tr
                      key={row.id}
                      id={highlightDomId(row.id)}
                      className={`scroll-mt-20 border-b border-gray-50 align-top${isHighlighted(highlightId, row.id) ? " bg-amber-50 outline outline-2 outline-[var(--brand)]" : ""}`}
                    >
                      {batchRow && (
                        <td className="py-3 pr-4">
                          <input
                            type="checkbox"
                            checked={selectedSet.has(row.id)}
                            disabled={!canSelect}
                            onChange={() => toggleOne(row.id)}
                            aria-label={`選取 ${row.id}`}
                          />
                        </td>
                      )}
                      <td className="whitespace-nowrap py-3 pr-4 text-gray-600">{dateOnly(row.created_at)}</td>
                      {show.dept && <td className="py-3 pr-4 text-gray-600">{lookup.employeeDept(row.employee_id) ?? ""}</td>}
                      <td className="py-3 pr-4 font-medium text-gray-800">
                        {lookup.employeeName(row.employee_id) ?? row.employee_id.slice(0, 8)}
                      </td>
                      <td className="py-3 pr-4">
                        <Pill tone={row.kind === "leave" && row.leave_type_name ? "blue" : "gray"}>{kindChipLabel(row)}</Pill>
                        {/* M1：加班單送出時已超過月加班上限；超額部分不入薪資加班費，改由「現金給付」另行支付 */}
                        {row.beyond_cap === true && (
                          <span className="mt-1 block">
                            <Pill tone="red">{BEYOND_CAP_LABEL}</Pill>
                          </span>
                        )}
                      </td>
                      <td className="max-w-sm py-3 pr-4 text-gray-600">
                        {contentLines(row).map((line, index) => (
                          <p key={`${row.id}-${index}`} className={index === 0 ? "" : "text-xs text-gray-400"}>
                            {line}
                          </p>
                        ))}
                        {decisionLines(row).length > 0 && (
                          <ul aria-label="簽核意見" className="mt-1 space-y-0.5 border-l-2 border-gray-200 pl-2 text-xs text-gray-600">
                            {decisionLines(row).map((line, index) => (
                              <li key={index} className={`break-words${line.startsWith("駁回理由：") ? " text-red-600" : ""}`}>
                                {line}
                              </li>
                            ))}
                          </ul>
                        )}
                        <StatutoryInfoText row={row} className="mt-1 text-xs" />
                        {row.statutory_info?.eventLabel && (
                          <button type="button" onClick={() => setEventTarget(row)} className="mt-1 text-xs text-blue-700 underline">
                            {row.statutory_info.eventDate ? "更正" : "補"}
                            {row.statutory_info.eventLabel}
                          </button>
                        )}
                        {row.kind === "leave" && row.leaveBalance && (
                          <LeaveBalanceSummaryText
                            balance={row.leaveBalance}
                            hours={row.hours}
                            leaveTypeName={row.leave_type_name}
                            className="mt-1 block text-xs"
                          />
                        )}
                        {row.kind === "leave" && row.leaveBalancesByType && (
                          <LeaveTypeBalanceList
                            list={row.leaveBalancesByType}
                            hoursPerDay={row.leaveBalance?.hoursPerDay}
                            className="mt-1 text-xs"
                          />
                        )}
                      </td>
                      <td className="py-3 pr-4">
                        <Pill tone={BUCKET_TONE[bucket]}>{BUCKET_LABEL[bucket]}</Pill>
                      </td>
                      {show.attachments && (
                      <td className="py-3 pr-4">
                        <AttachmentToggle
                          count={row.attachment_count}
                          open={expandedAttachmentsId === row.id}
                          onToggle={() => void toggleAttachments(row.id)}
                        />
                        {expandedAttachmentsId === row.id && showAttachmentToggle(row.attachment_count) && (
                          <div className="mt-1 max-w-[12rem]">
                            {attachmentsLoadingId === row.id ? (
                              <p className="text-xs text-gray-400">載入中…</p>
                            ) : attachmentsError[row.id] ? (
                              <p className="text-xs text-red-600">{attachmentsError[row.id]}</p>
                            ) : (attachmentsById[row.id] ?? []).length === 0 ? (
                              <p className="text-xs text-gray-400">無附件</p>
                            ) : (
                              <ul className="space-y-0.5">
                                {(attachmentsById[row.id] ?? []).map((att) => (
                                  <li key={att.id} className="truncate">
                                    <a
                                      href={att.url ?? "#"}
                                      target="_blank"
                                      rel="noreferrer"
                                      className="text-xs underline"
                                      style={{ color: "var(--brand)" }}
                                      title={att.fileName}
                                    >
                                      {att.fileName}
                                    </a>
                                  </li>
                                ))}
                              </ul>
                            )}
                          </div>
                        )}
                      </td>
                      )}
                      <td className="py-3">
                        <div className="flex flex-wrap gap-2">
                          {actions.map((action) => {
                            switch (action.key) {
                              case "approve":
                                return (
                                  <button
                                    key={action.key}
                                    type="button"
                                    onClick={() => void decide(row.id, "approve")}
                                    disabled={busy || action.disabled}
                                    className={`${ROW_BUTTON} bg-green-600 text-white`}
                                  >
                                    核准
                                  </button>
                                );
                              case "reject":
                                return (
                                  <button
                                    key={action.key}
                                    type="button"
                                    onClick={() => void decide(row.id, "reject")}
                                    disabled={busy || action.disabled}
                                    className={`${ROW_BUTTON} bg-red-600 text-white`}
                                  >
                                    駁回
                                  </button>
                                );
                              case "remind":
                                return (
                                  <button
                                    key={action.key}
                                    type="button"
                                    onClick={() => void remind(row.id)}
                                    disabled={busy || action.disabled}
                                    className={`${ROW_BUTTON} border border-amber-300 text-amber-700`}
                                  >
                                    催簽
                                  </button>
                                );
                              case "proxy_approve":
                                return (
                                  <button
                                    key={action.key}
                                    type="button"
                                    onClick={() => setProxyTarget(row)}
                                    disabled={busy || action.disabled}
                                    className={`${ROW_BUTTON} border border-green-300 text-green-700`}
                                  >
                                    代理簽核
                                  </button>
                                );
                              case "change_approver":
                                return (
                                  <span key={action.key} className="inline-flex flex-wrap items-center gap-2">
                                    <EmployeeCombobox
                                      className="w-56 max-w-full"
                                      inputClassName="w-full rounded-md border border-gray-300 px-2 py-1.5 text-xs"
                                      ariaLabel="新的簽核人"
                                      options={lookup.approverCandidates.map((employee) => ({ id: employee.id, label: employeeLabel(employee), searchText: `${(employee as { emp_no?: string | null }).emp_no ?? ""} ${employee.name}` }))}
                                      value={approverDrafts[row.id] ?? defaultApproverId(row)}
                                      disabled={busy}
                                      onChange={(id) => setApproverDrafts((drafts) => ({ ...drafts, [row.id]: id }))}
                                      emptyLabel="選擇簽核人"
                                    />
                                    <button
                                      type="button"
                                      onClick={() => void changeApprover(row)}
                                      disabled={busy || action.disabled}
                                      className={`${ROW_BUTTON} border border-blue-300 text-blue-700`}
                                    >
                                      變更簽核人
                                    </button>
                                  </span>
                                );
                              case "delete":
                                return (
                                  <button
                                    key={action.key}
                                    type="button"
                                    onClick={() => openDelete(row)}
                                    disabled={busy || action.disabled}
                                    title={action.disabled ? "已核准的表單不可註銷" : undefined}
                                    className={`${ROW_BUTTON} border border-red-300 text-red-700`}
                                  >
                                    註銷
                                  </button>
                                );
                              case "attachments":
                                return null; // 附件欄已有「查看附件」
                            }
                          })}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </StickyTableScroll>
        )}
        {!showSkeleton && <ShowMore total={visible.length} shown={paging.shown} onMore={paging.more} />}
        {!showSkeleton && visible.length > 0 && paging.shown === visible.length && (
          <p className="mt-3 text-center text-xs text-gray-400">— 共 {visible.length} 筆，已全部顯示 —</p>
        )}
      </Card>

      <ConfirmDialog
        open={proxyTarget !== null}
        title="HR 代理簽核"
        message={
          proxyTarget
            ? `確定要以 HR 身分代理核准 ${lookup.employeeName(proxyTarget.employee_id) ?? proxyTarget.employee_id.slice(0, 8)} 的${kindChipLabel(proxyTarget)}申請？\n目前簽核人：${lookup.approverLabel(proxyTarget)}${actionComment ? `\n簽核意見：${actionComment}` : "\n簽核意見：HR 代理簽核"}`
            : undefined
        }
        confirmLabel="代理核准"
        busy={proxyTarget !== null && busyId === proxyTarget.id}
        onConfirm={() => void proxyApprove()}
        onCancel={() => setProxyTarget(null)}
      />

      <ConfirmDialog
        open={consent !== null}
        title="這張單需要主管同意"
        message={consent?.message}
        confirmLabel="同意並核准"
        onConfirm={() => {
          const c = consent;
          setConsent(null);
          void c?.approve();
        }}
        onCancel={() => setConsent(null)}
      />

      {eventTarget && (
        <StatutoryEventSheet
          row={eventTarget}
          name={lookup.employeeName(eventTarget.employee_id) ?? eventTarget.employee_id.slice(0, 8)}
          onClose={() => setEventTarget(null)}
          onSaved={() => {
            setEventTarget(null);
            toast.show("已儲存事件日期", "success");
            void load().catch((err: unknown) => setError(errMsg(err, "重新整理失敗")));
          }}
          errorText={(err) => errMsg(err, "儲存失敗")}
        />
      )}

      <BottomSheet open={deleteTarget !== null} onClose={closeDelete} title="註銷表單紀錄">
        {deleteTarget && (
          <div className="space-y-4">
            <p className="text-sm text-gray-600">
              {lookup.employeeName(deleteTarget.employee_id) ?? deleteTarget.employee_id.slice(0, 8)} 的
              {kindChipLabel(deleteTarget)}申請（{dateOnly(deleteTarget.created_at)}）。
              紀錄不會被刪除，僅標記為已註銷並保留附件與簽核軌跡供追溯。
            </p>
            <Field label="註銷理由" required htmlFor="approvals-delete-reason" error={deleteError ?? undefined}>
              <Textarea
                id="approvals-delete-reason"
                value={deleteReason}
                onChange={(event) => setDeleteReason(event.target.value)}
                placeholder="例如：員工重複送單、日期填錯已另填新單"
                maxLength={250}
                aria-invalid={deleteError ? "true" : undefined}
              />
            </Field>
            <div className="grid grid-cols-2 gap-3">
              <Button variant="secondary" size="lg" onClick={closeDelete} disabled={busyId === deleteTarget.id}>
                取消
              </Button>
              <Button variant="danger" size="lg" onClick={() => void confirmDelete()} loading={busyId === deleteTarget.id}>
                確定註銷
              </Button>
            </div>
          </div>
        )}
      </BottomSheet>
    </>
  );
}

export default function ApprovalsPage() {
  return (
    <Suspense
      fallback={
        <>
          <Card>
            <Skeleton lines={3} />
          </Card>
          <Card>
            <Skeleton lines={5} />
          </Card>
        </>
      }
    >
      <ApprovalsView />
    </Suspense>
  );
}

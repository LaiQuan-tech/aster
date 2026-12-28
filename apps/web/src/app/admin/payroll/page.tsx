"use client";

/**
 * 後台「月結發薪」（2026-11-09 業主核准：原「薪資資料與執行」/admin/payroll 與「薪資單」/admin/payslips 合併成一頁）。
 * 一頁看到當月每位員工還有什麼沒就緒，在列表逐一處理，全部就緒才「完成 YYYY-MM 發薪並鎖定」。
 *
 *   - 2026-12-28 簡化：頂列只留鎖定狀態、待處理數字、下一步一顆按鈕，其餘動作與流程進度收進「更多」；
 *     「需要處理」與「沒薪資設定補齊」預設收合；員工清單每人一個薪資狀態標籤（滑鼠移上去看說明）＋各狀態人數。
 *   - 頂部：月份；步驟條 ①檢查待辦 ②執行薪資 ③核對並定案 ④寄送薪資條 ⑤鎖定（lib/payroll-month-api.ts stepViews）；
 *     合計卡（原薪資單頁）；「執行薪資（全部）」「全部定案」「批次寄送 Email」「匯出工資清冊 CSV」（原邏輯與錯誤處理，
 *     含 period_closed 等閘門訊息）。
 *   - 需要處理（_components/PayrollAttentionCard，判斷在 lib/payroll-attention.ts）：會被略過的人、沒有薪資設定、草稿要重算、
 *     月表未核准就先算、沒算到勞健保、和上個月差很多；全部即時推導，只提醒不擋。
 *   - 沒帶 ?period 時的預設月份：上個月有月表且未鎖定 → 上個月，否則當月。
 *   - 員工清單（GET /payroll-periods/:period/employees；可搜尋、篩選 全部／未就緒／已就緒／有提醒）：
 *     待簽申請、出勤月表、遲到說明、核銷／報銷、薪資單（狀態＋實發）。點選 → 明細面板（_components/EmployeeMonthPanel）。
 *   - 即時薪資（2026-12-27，_components/LivePay）：清單多一欄「即時薪資」＝系統現在算出來的實發（和正式結算同一支引擎，只算不存），
 *     點人在明細面板下方看逐項金額、和薪資單並排對照；另外讀、不擋主畫面。
 *   - 確認發薪（_components/PayrollPaymentsCard）：發薪日、匯款／現金、確認後自動寄薪資條、全年加總匯出（2026-12-27）。
 *   - 底部：鎖定區（_components/PeriodLockCard：未全過時按鈕停用並列出卡在誰、哪一項；重新開放與權限照舊；最近 12 個月收合）、
 *     薪資加減項（前期更正，#payroll-adjustments）、工資清冊明細（原薪資單頁的全表，收合）。
 *   - 員工薪資保險資料（基本薪資、投保、勞退、固定津貼、健保眷屬、扶養親屬）搬到員工內頁的「薪資與勞健保」區
 *     （/admin/employees/[id]?tab=salary）。
 *   - 網址：?period=YYYY-MM&employee=<id>；舊網址 /admin/payslips（帶 period）由 next.config 轉址過來。
 * 權限：HR／平台管理員（逐人列表與檢查清單 API 為 requireHrAdmin；會計的導覽看不到這頁）。
 */
import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import { Button, Card, ErrorText, Input, Segmented } from "@/components/admin-ui";
import { apiDownload, apiErrorMessage } from "@/lib/api-client";
import { finalizePayslip, getEmployees, getPayslips, runPayroll, type Employee } from "@/lib/admin-api";
import { sendPayslip, sendPayslipsBatch } from "@/lib/cash-payouts-api";
import { companyStaffIds, useCompanyScope, setCompanyScope } from "@/lib/company-scope";
import { CompanyHiddenNote, WholeGroupNote } from "@/components/CompanySwitcher";
import { getMeCached } from "@/lib/ess-state";
import { payrollGateText } from "@/lib/payroll-gate";
import {
  ROSTER_FILTER_LABEL,
  filterRoster,
  getPeriodEmployees,
  getRunCheck,
  lockBlockersOf,
  payStatusCounts,
  payStatusOf,
  payslipCell,
  rosterCounts,
  rosterLabel,
  rowBadges,
  type RowBadge,
  sortRosterForAdmin,
  sheetCell,
  stepViews,
  type Cell,
  type PayStatusKey,
  type PeriodEmployeeRow,
  type PeriodEmployeesResponse,
  type RosterFilter,
  type RunCheck,
} from "@/lib/payroll-month-api";
import { payrollPeriodErrorMessage } from "@/lib/payroll-periods-api";
import { errorMessageOf } from "@/lib/period-closed";
import { EmployeeMonthPanel } from "./_components/EmployeeMonthPanel";
import { LivePayCellView, LivePayDetail, useLivePay } from "./_components/LivePay";
import { PayrollAttentionCard } from "./_components/PayrollAttentionCard";
import { PERIOD_MISMATCH_TEXT, attentionGroups, canRunGroupActions, defaultPayrollPeriod, finalizeAllPlan, payslipsMatchPeriod, runNotes, runSummaryText, type RunResult } from "@/lib/payroll-attention";
import { previousPeriod } from "@/lib/payroll-adjustments-api";
import { PayrollAdjustmentsCard } from "./_components/PayrollAdjustmentsCard";
import { PeriodLockCard } from "./_components/PeriodLockCard";
import { IncomeTaxCard } from "./_components/IncomeTaxCard";
import { PayrollPaymentsCard } from "./_components/PayrollPaymentsCard";
import { SalaryGapBatchCard } from "./_components/SalaryGapBatchCard";
import { PayStatusStats, PayStatusTag } from "./_components/PayStatusTag";
import { BatchAnomalyCard } from "../attendance-statements/_components/BatchAnomalyCard";
import { MonthCloseFlowBar } from "@/components/MonthCloseFlowBar";
import { SEND_SKIP_LABEL, money, payslipTotalsOf, PayslipLedgerTable, type PayslipRow } from "./_components/payslip-bits";
import { currentMonthTaipei } from "@/lib/current-month";
import { makeEmpNameLookup, sortByEmpName } from "@/lib/payroll-emp-name";
import { finalizeBatchWithConfirm, finalizeWithConfirm } from "@/lib/payroll-finalize-batch";

const PERIOD_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

function readUrl(): { period: string | null; employee: string | null } {
  if (typeof window === "undefined") return { period: null, employee: null };
  const q = new URLSearchParams(window.location.search);
  const period = q.get("period");
  return { period: period && PERIOD_RE.test(period) ? period : null, employee: q.get("employee") };
}

function writeUrl(period: string, employee: string | null) {
  const url = new URL(window.location.href);
  url.searchParams.set("period", period);
  if (employee) url.searchParams.set("employee", employee);
  else url.searchParams.delete("employee");
  window.history.replaceState(window.history.state, "", url.toString());
}

const TONE_CLASS: Record<Cell["tone"], string> = {
  ok: "text-gray-500",
  warn: "text-amber-700",
  bad: "text-red-700 font-medium",
  none: "text-gray-300",
};
const DOT_CLASS: Record<Cell["tone"], string> = {
  ok: "bg-green-500",
  warn: "bg-amber-500",
  bad: "bg-red-500",
  none: "bg-gray-200",
};

function CellView({ cell }: { cell: Cell }) {
  return (
    <span className={`inline-flex items-center gap-1.5 whitespace-nowrap ${TONE_CLASS[cell.tone]}`}>
      <span className={`inline-block h-1.5 w-1.5 shrink-0 rounded-full ${DOT_CLASS[cell.tone]}`} aria-hidden />
      {cell.text}
    </span>
  );
}


const BADGE_CLASS: Record<RowBadge["tone"], string> = {
  bad: "bg-red-50 text-red-700 ring-red-200",
  warn: "bg-amber-50 text-amber-700 ring-amber-200",
  ok: "bg-green-50 text-green-700 ring-green-200",
};

/** 員工列狀態徽章（判斷在 lib/payroll-month-api.ts rowBadges）：只列要處理的事，明細點開面板看。 */
function Badges({ row }: { row: PeriodEmployeeRow }) {
  return (
    <span className="flex flex-wrap gap-1">
      {rowBadges(row).map((b) => (
        <span key={b.text} className={`inline-flex whitespace-nowrap rounded-full px-2 py-0.5 text-xs font-medium ring-1 ring-inset ${BADGE_CLASS[b.tone]}`}>
          {b.text}
        </span>
      ))}
    </span>
  );
}

export default function PayrollMonthPage({
  embeddedPeriod,
  embeddedEmployeeId,
  externalRefreshKey,
  onData,
}: {
  /** 嵌入「發薪水」頁時由上方帶月份。 */
  embeddedPeriod?: string;
  /** 嵌入時：上方選的員工同步到這裡。 */
  embeddedEmployeeId?: string | null;
  /** 嵌入時：上方（待確認批次、月表簽核）有變動就加一，這裡跟著重抓。 */
  externalRefreshKey?: number;
  /** 嵌入時：逐人列表載入後回報給上方（左側員工清單顯示每人薪資狀態用）；請傳穩定的函式。 */
  onData?: (data: PeriodEmployeesResponse) => void;
} = {}) {
  const [period, setPeriod] = useState(() => currentMonthTaipei());
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [urlReady, setUrlReady] = useState(false);
  const [employees, setEmployees] = useState<Employee[]>([]);
  const [meId, setMeId] = useState<string | null>(null);
  const [loaded, setLoaded] = useState<{ list: PeriodEmployeesResponse; payslips: PayslipRow[] } | null>(null);
  /** 最近一次讀取失敗的月份；讀不到時全體動作一律停用。 */
  const [failedPeriod, setFailedPeriod] = useState<string | null>(null);
  // 換月份當下就不再顯示舊月份的資料（不等新資料回來），全體動作才不會送到舊月份。
  const data = loaded?.list.period === period ? loaded.list : null;
  const payslips = useMemo(() => (loaded?.list.period === period ? loaded.payslips : []), [loaded, period]);
  const loadFailed = failedPeriod === period;
  const canAct = canRunGroupActions({ period, dataPeriod: data?.period ?? null, loadFailed, payslips });
  const periodRef = useRef(period);
  periodRef.current = period;
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [runMsg, setRunMsg] = useState<{ ok: boolean; text: string } | null>(null);
  /** 剛執行那一次的結果（其他提醒用）；換月份就不顯示。 */
  const [runResult, setRunResult] = useState<{ period: string; result: RunResult } | null>(null);
  /** 「需要處理」的額外資料；null＝載入中，欄位 null＝讀取失敗。 */
  const [extra, setExtra] = useState<{ period: string; check: RunCheck | null; previous: PayslipRow[] | null } | null>(null);
  const loadSeq = useRef(0);
  const extraSeq = useRef(0);
  const [sendMsg, setSendMsg] = useState<string | null>(null);
  const [filter, setFilter] = useState<RosterFilter>("all");
  const [keyword, setKeyword] = useState("");
  const [refreshKey, setRefreshKey] = useState(0);
  const [lockKey, setLockKey] = useState(0);
  const [adjFocus, setAdjFocus] = useState<{ employeeId: string; period: string; nonce: number } | null>(null);
  /** 依薪資狀態篩選員工清單（點上方狀態人數）；null＝不篩。 */
  const [payFilter, setPayFilter] = useState<PayStatusKey | null>(null);
  /** 次要動作（執行薪資／全部定案／批次寄送／匯出）與流程進度收在「更多」。 */
  const [showMore, setShowMore] = useState(false);
  /** 從頂列數字點進來時，把收合的卡片打開。 */
  const [gapOpenKey, setGapOpenKey] = useState(0);
  const [attentionOpenKey, setAttentionOpenKey] = useState(0);

  // 嵌入「發薪水」頁（2026-12-28 合併）：月份跟上方出勤確認同步，不讀寫網址。
  useEffect(() => {
    if (embeddedPeriod) { setPeriod(embeddedPeriod); setUrlReady(true); }
  }, [embeddedPeriod]);
  useEffect(() => {
    if (embeddedPeriod) setSelectedId(embeddedEmployeeId ?? null);
  }, [embeddedPeriod, embeddedEmployeeId]);
  // 網址 → 初始月份與員工（舊網址 /admin/payslips?period= 轉過來也吃得到）。
  useEffect(() => {
    if (embeddedPeriod) return;
    const u = readUrl();
    if (u.employee) setSelectedId(u.employee);
    if (u.period) {
      setPeriod(u.period);
      setUrlReady(true);
      return;
    }
    // 網址沒指定月份：上個月有月表而且還沒鎖定就先看上個月，否則當月（讀不到也用當月）。
    let active = true;
    const current = currentMonthTaipei();
    getPeriodEmployees(previousPeriod(current))
      .catch(() => null)
      .then((prev) => {
        if (!active) return;
        setPeriod(defaultPayrollPeriod(current, prev));
        setUrlReady(true);
      });
    return () => {
      active = false;
    };
  }, []);
  useEffect(() => {
    if (urlReady && !embeddedPeriod) writeUrl(period, selectedId);
  }, [period, selectedId, urlReady]);

  useEffect(() => {
    getEmployees()
      .then((r) => setEmployees(r.employees))
      .catch((err) => setError(apiErrorMessage(err, "載入員工失敗")));
    getMeCached()
      .then((me) => setMeId(me.id))
      .catch(() => setMeId(null));
  }, []);

  const load = useCallback(async () => {
    // 動作做到一半換了月份：舊月份的收尾重讀不能蓋掉新月份的讀取。
    if (!urlReady || periodRef.current !== period) return;
    // 換月份時，還在途的舊回應直接丟掉。
    const seq = ++loadSeq.current;
    setLoading(true);
    try {
      const [list, slips] = await Promise.all([getPeriodEmployees(period), getPayslips(period)]);
      if (seq !== loadSeq.current) return;
      setLoaded({ list, payslips: slips.payslips as PayslipRow[] });
      setFailedPeriod(null);
      setError(null);
    } catch (err) {
      if (seq !== loadSeq.current) return;
      setFailedPeriod(period);
      setError(payrollPeriodErrorMessage(err, "載入月結資料失敗"));
    } finally {
      if (seq === loadSeq.current) setLoading(false);
    }
  }, [period, urlReady]);

  useEffect(() => {
    void load();
  }, [load]);

  // 換月份：上個月動作的結果訊息不留著。
  useEffect(() => {
    setRunMsg(null);
    setSendMsg(null);
  }, [period]);

  // 「需要處理」的額外資料另外讀，不擋主畫面；失敗時明講，不能當成沒事。
  useEffect(() => {
    if (!urlReady) return;
    const seq = ++extraSeq.current;
    void Promise.all([
      getRunCheck(period).catch(() => null),
      getPayslips(previousPeriod(period))
        .then((res) => res.payslips as PayslipRow[])
        .catch(() => null),
    ]).then(([check, previous]) => {
      if (seq === extraSeq.current) setExtra({ period, check, previous });
    });
  }, [period, urlReady, refreshKey]);

  // 即時薪資（只算不存，人資核對用）：另外讀，不擋主畫面；任何動作之後跟著 refreshKey 重算。
  const livePay = useLivePay(period, urlReady, refreshKey);

  /** 任何動作之後：重抓逐人列表、薪資單、鎖定卡、加減項卡。 */
  const afterChange = useCallback((): Promise<void> => {
    setLockKey((k) => k + 1);
    setRefreshKey((k) => k + 1);
    return load();
  }, [load]);

  // 嵌入時：上方的待確認／簽核有變動 → 這裡的清單與「需要處理」跟著重抓（第一次掛載不算）。
  const externalSeen = useRef(externalRefreshKey);
  useEffect(() => {
    if (externalSeen.current === externalRefreshKey) return;
    externalSeen.current = externalRefreshKey;
    void afterChange();
  }, [externalRefreshKey, afterChange]);
  useEffect(() => {
    if (data) onData?.(data);
  }, [data, onData]);

  // 顯示名稱：一次建 Map（lib/payroll-emp-name.ts），輸出與舊版 employees.find／roster.find 逐字相同。
  const empName = useMemo(() => makeEmpNameLookup(employees, data?.employees), [employees, data]);

  const rows = useMemo(() => data?.employees ?? [], [data]);
  // 搜尋框打字先更新輸入框，清單用 deferred 值稍後跟上（結果相同，只是不卡輸入）。
  const deferredKeyword = useDeferredValue(keyword);
  // 後台公司切換：只篩清單、合計卡、清冊與 CSV；執行／定案／寄送／鎖定與步驟進度一律全集團（用 rows／payslips）。
  const { companyId, companyName } = useCompanyScope();
  const staff = useMemo(() => companyStaffIds(employees, companyId), [employees, companyId]);
  const companyRows = useMemo(() => (staff ? rows.filter((r) => staff.has(r.employeeId)) : rows), [rows, staff]);
  const companySlips = useMemo(() => (staff ? payslips.filter((p) => staff.has(p.employee_id)) : payslips), [payslips, staff]);
  const unassigned = useMemo(() => {
    const assigned = new Set(employees.filter((e) => e.company_id).map((e) => e.id));
    return rows.filter((r) => !assigned.has(r.employeeId)).length;
  }, [employees, rows]);
  const periodStatus = data?.status ?? null;
  const payCounts = useMemo(() => payStatusCounts(companyRows, periodStatus), [companyRows, periodStatus]);
  const visible = useMemo(() => {
    const base = sortRosterForAdmin(filterRoster(companyRows, filter, deferredKeyword));
    return payFilter ? base.filter((r) => payStatusOf(r, periodStatus) === payFilter) : base;
  }, [companyRows, filter, deferredKeyword, payFilter, periodStatus]);
  const counts = useMemo(() => rosterCounts(companyRows), [companyRows]);
  const groupCounts = useMemo(() => rosterCounts(rows), [rows]);
  const steps = useMemo(() => stepViews(rows, data?.status ?? null), [rows, data]);
  const blockers = useMemo(() => (data ? lockBlockersOf(rows) : null), [data, rows]);
  const groupTotals = useMemo(() => payslipTotalsOf(payslips), [payslips]);
  const totals = useMemo(() => payslipTotalsOf(companySlips), [companySlips]);
  const ledgerRows = useMemo(() => sortByEmpName(companySlips, empName), [companySlips, empName]);
  const selected = rows.find((r) => r.employeeId === selectedId) ?? null;
  const selectedSlip = selected ? (payslips.find((p) => p.employee_id === selected.employeeId) ?? null) : null;
  const locked = data?.status === "closed";
  // 三份資料都是目前月份才比對，避免換月份的瞬間拿錯月份。
  const current = extra?.period === period && data?.period === period ? extra : null;
  const groups = useMemo(
    () =>
      data?.period === period && current
        ? attentionGroups({ period, rows, payslips, previous: current.previous, check: current.check, locked })
        : [],
    [data, period, current, rows, payslips, locked],
  );
  const notes = useMemo(() => (runResult?.period === period ? runNotes(runResult.result, period, groups) : []), [runResult, period, groups]);
  const attentionErrors = [
    ...(current && !current.check ? ["沒有讀到「會被略過的人」與「要重算的草稿」，請重新整理再看一次。"] : []),
    ...(current && !current.previous ? ["沒有讀到上個月的薪資單，無法和上個月比較，請重新整理再看一次。"] : []),
  ];

  /** 從「需要處理」點進來：清單在上方，桌機也要捲到明細。 */
  function pickFromAttention(id: string) {
    setSelectedId(id);
    requestAnimationFrame(() => document.getElementById("payroll-employee-panel")?.scrollIntoView({ behavior: "smooth", block: "start" }));
  }

  function pick(id: string) {
    setSelectedId(id);
    // 手機：面板在清單下方，捲過去。
    requestAnimationFrame(() => {
      if (window.matchMedia("(max-width: 1023px)").matches) {
        document.getElementById("payroll-employee-panel")?.scrollIntoView({ behavior: "smooth", block: "start" });
      }
    });
  }

  /* -------------------------------------------------------- 全體動作 --- */

  async function runAll() {
    if (busy || !canAct) return;
    setRunMsg(null);
    setRunResult(null);
    setBusy(true);
    try {
      const result = await runPayroll(period);
      setRunMsg({ ok: true, text: runSummaryText(period, result) });
      setRunResult({ period, result });
      afterChange();
    } catch (err) {
      // 已發薪鎖定 → 409 period_closed。整批執行不會因單一員工的異常而 409（該人略過，列在「需要處理」）。
      setRunMsg({ ok: false, text: payrollGateText(err, empName) ?? errorMessageOf(err, "執行失敗") });
    } finally {
      setBusy(false);
    }
  }

  async function finalizeAll() {
    if (busy || !canAct || !payslips.some((p) => p.status !== "finalized")) return;
    setRunMsg(null);
    setBusy(true);
    try {
      // 按下當時重新讀一次，剛處理好的人才不會被舊資料排除；讀不到就在確認視窗講明，後端仍會逐張擋下。
      const plan = finalizeAllPlan(period, payslips, await getRunCheck(period).catch(() => null), empName);
      if (plan.ids.length === 0) {
        setRunMsg({ ok: false, text: plan.text });
        return;
      }
      if (!confirm(companyId ? `這會處理全集團，不只目前選的公司。\n\n${plan.text}` : plan.text)) return;
      if (periodRef.current !== period || !payslipsMatchPeriod(period, payslips)) {
        setRunMsg({ ok: false, text: PERIOD_MISMATCH_TEXT });
        return;
      }
      // 並行上限 3（lib/payroll-finalize-batch.ts：每張獨立、已定案再送視為成功；結果同序列逐張）。
      const { succeeded, failed } = await finalizeBatchWithConfirm(
        plan.ids,
        finalizePayslip,
        empName,
        (text) => confirm(text),
      );
      // 已定案成功的那幾張要看得到：先重新載入，再顯示失敗訊息（帶上是哪幾位；例如 409 adjustments_stale＝加減項有異動，
      // 要先重新執行薪資）。顯示 API 的中文說明，不是代碼。要等載入完成：load 成功會清掉錯誤訊息，沒等的話原因一閃就消失。
      await afterChange();
      if (failed.length > 0) {
        const byId = new Map(payslips.map((p) => [p.id, p]));
        const detail = failed
          .map((f) => {
            const p = byId.get(f.id);
            return `${p ? `${empName(p.employee_id)}：` : ""}${apiErrorMessage(f.error, "定案失敗")}`;
          })
          .join("；");
        setError(
          `已定案 ${succeeded.length} 張；${failed.length} 張未定案（${detail}）。處理後可在下方工資清冊逐張定案，或再按「全部定案」重試剩下的草稿。`,
        );
      }
    } finally {
      setBusy(false);
    }
  }

  /** 寄送失敗：優先顯示 API 附的中文說明（例如 409 mail_not_configured），沒有才退回代碼。 */
  function describeSendError(err: unknown, fallback: string): string {
    const msg = apiErrorMessage(err, fallback);
    return msg === fallback ? msg : `${fallback}：${msg}`;
  }

  /** 批次寄送：只寄已定案的，未寄成功的逐筆列出原因。 */
  async function sendBatch() {
    const finalized = payslips.filter((p) => p.status === "finalized");
    if (busy || !canAct || finalized.length === 0) return;
    if (!confirm(`確定把 ${period} ${companyId ? "全集團" : ""}的 ${finalized.length} 張已定案薪資單寄給本人？`)) return;
    if (periodRef.current !== period || !payslipsMatchPeriod(period, payslips)) {
      setSendMsg(PERIOD_MISMATCH_TEXT);
      return;
    }
    setBusy(true);
    setSendMsg(null);
    try {
      const res = await sendPayslipsBatch(period);
      const skipped = res.skipped.filter((s) => s.reason !== "not_finalized");
      setSendMsg(
        `已寄出 ${res.sent} 張` +
          (skipped.length > 0
            ? `；未寄出 ${skipped.length} 張（${skipped.map((s) => `${empName(s.employeeId)}：${SEND_SKIP_LABEL[s.reason] ?? s.reason}`).join("、")}）`
            : ""),
      );
      afterChange();
      setError(null);
    } catch (err) {
      setError(describeSendError(err, "批次寄送失敗"));
    } finally {
      setBusy(false);
    }
  }


  /* ------------------------------------------------------ 待處理總覽 --- */
  const attentionTotal = groups.reduce((sum, g) => sum + g.items.length, 0);
  const salaryGapCount = rows.filter((r) => r.salaryGap).length;
  const unsentCount = payslips.filter((x) => x.status === "finalized" && !x.sent_at).length;
  const hardGroups = groups.filter((g) => g.key !== "review");
  const hardTotal = hardGroups.reduce((sum, g) => sum + g.items.length, 0);

  function scrollToId(id: string) {
    requestAnimationFrame(() => document.getElementById(id)?.scrollIntoView({ behavior: "smooth", block: "start" }));
  }
  /** 待確認：上方有「待確認批次處理」就到那裡，沒有就打開本區的「需要處理」。 */
  function goToAnomalies() {
    if (document.getElementById("batch-anomalies")) scrollToId("batch-anomalies");
    else openAttention();
  }
  function openAttention() {
    setAttentionOpenKey((k) => k + 1);
    scrollToId("payroll-attention-card");
  }
  function openSalaryGap() {
    setGapOpenKey((k) => k + 1);
    scrollToId("salary-gap-batch");
  }
  function showBlocked() {
    setPayFilter(null);
    setFilter("blocked");
    scrollToId("payroll-roster-card");
  }

  /** 卡住的人在別家公司時，先切回全集團才看得到。 */
  function showBlockedInGroup() {
    if (counts.blocked < groupCounts.blocked) setCompanyScope(null);
    showBlocked();
  }

  /** 下一步：依目前狀態只給一個主要動作，管理員不用自己判斷先做哪件。 */
  const nextStep: { label: string; hint: string; run: () => void; disabled?: boolean } = loadFailed
    ? { label: "重新讀取", hint: "這個月的資料讀不到", run: () => void load(), disabled: loading }
    : !data
    ? { label: "讀取中…", hint: "正在讀取這個月的資料", run: () => {}, disabled: true }
    : locked
    ? { label: "已鎖定", hint: `${period} 已完成發薪`, run: () => scrollToId("payroll-lock-card") }
    : hardTotal > 0
      ? { label: `先確認 ${hardTotal} 項待確認`, hint: hardGroups.map((g) => `${g.title} ${g.items.length}`).join("、"), run: goToAnomalies }
      : payslips.length === 0
        ? { label: "執行薪資", hint: "還沒有薪資單", run: () => void runAll(), disabled: busy || !canAct }
        : groupTotals.draft > 0
          ? { label: `核對後全部定案（${groupTotals.draft}）`, hint: "草稿定案後才能寄送與鎖定", run: () => void finalizeAll(), disabled: busy || !canAct }
          : groupCounts.blocked > 0
            ? { label: `處理 ${groupCounts.blocked} 位待處理員工`, hint: "全部完成才能鎖定", run: showBlockedInGroup }
            : unsentCount > 0
              ? { label: `確認發薪並寄薪資條（${unsentCount}）`, hint: "記發薪日與匯款／現金，確認後自動寄出", run: () => scrollToId("payroll-payments-card") }
              : { label: "完成發薪並鎖定", hint: "全部就緒", run: () => scrollToId("payroll-lock-card") };

  const finalizeOne = useCallback(async (id: string) => {
    setBusy(true);
    try {
      if (await finalizeWithConfirm(id, finalizePayslip, empName, (text) => confirm(text))) afterChange();
    } catch (err) {
      setError(apiErrorMessage(err, "定案失敗"));
    } finally {
      setBusy(false);
    }
  }, [afterChange, empName]);

  const sendOne = useCallback(async (p: PayslipRow) => {
    setBusy(true);
    try {
      await sendPayslip(p.id);
      afterChange();
      setError(null);
    } catch (err) {
      setError(describeSendError(err, "寄送失敗"));
    } finally {
      setBusy(false);
    }
  }, [afterChange]);
  // 工資清冊（React.memo）的 callback 要穩定，搜尋打字／選人時收合中的清冊才不會整表重繪。
  const onLedgerFinalize = useCallback((id: string) => void finalizeOne(id), [finalizeOne]);
  const onLedgerSend = useCallback((p: PayslipRow) => void sendOne(p), [sendOne]);

  /* ------------------------------------------------------------- 畫面 --- */

  return (
    <div className="min-w-0 space-y-4">
      {error && <ErrorText>{error}</ErrorText>}

      <Card>
        {/* 頂列（2026-12-28 業主：「這下面好複雜，簡化他」）：鎖定狀態＋待處理數字＋下一步一顆按鈕；
            其餘動作（執行薪資／全部定案／批次寄送／匯出）與流程進度收進「更多」。 */}
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
          {!embeddedPeriod && (<label className="block text-xs font-medium text-gray-500">
            發薪月份
            <Input
              type="month"
              value={period}
              onChange={(e) => {
                if (!e.target.value) return;
                setPeriod(e.target.value);
                setRunMsg(null);
                setSendMsg(null);
              }}
              disabled={!urlReady}
              className="mt-1 w-40"
              data-testid="payroll-period"
            />
          </label>)}
          <span
            className={`cursor-help rounded-full px-2.5 py-1 text-xs font-semibold ${locked ? "bg-green-100 text-green-700" : "bg-gray-100 text-gray-600"}`}
            title={
              locked
                ? `${period} 已完成發薪並鎖定：薪資單與出勤月表都不能再改。\n下一步：不用再處理；要更正請用前期更正或重新開放。`
                : `${period} 還沒鎖定：薪資還可以執行、修改、定案。\n下一步：照「下一步」按鈕做，全部完成後鎖定。`
            }
            data-testid="payroll-lock-badge"
          >
            {locked ? "🔒 已鎖定" : "未鎖定"}
          </span>
          {/* 待處理：只有數字，點數字直達處理處 */}
          <div className="flex flex-wrap items-center gap-1 text-sm" data-testid="payroll-overview">
            <span className="text-xs text-gray-400">待處理</span>
            {[
              { label: "員工", value: counts.blocked, alert: counts.blocked > 0, title: `共 ${companyRows.length} 人，已完成 ${counts.ready} 人。點一下只看待處理的人。`, onClick: showBlocked },
              {
                label: "待確認",
                value: attentionTotal,
                alert: hardTotal > 0,
                title: hardTotal > 0 ? `待確認 ${hardTotal} 項，要先處理。點一下看是誰、什麼事。` : attentionTotal > 0 ? "只有提醒，不擋發薪。點一下看明細。" : "沒有待確認項目。",
                onClick: openAttention,
              },
              { label: "沒薪資設定", value: salaryGapCount, alert: salaryGapCount > 0, title: salaryGapCount > 0 ? "點一下展開補齊表。" : "全員已設定。", onClick: openSalaryGap },
              {
                label: "草稿",
                value: totals.draft,
                alert: totals.draft > 0,
                title: `草稿待定案 ${totals.draft} 張・已定案 ${totals.finalized} 張・未寄 ${companySlips.filter((x) => x.status === "finalized" && !x.sent_at).length} 張`,
                onClick: () => scrollToId("payroll-roster-card"),
              },
              ...(locked
                ? []
                : [
                    {
                      label: "卡住鎖定",
                      value: blockers?.length ?? 0,
                      alert: (blockers?.length ?? 0) > 0,
                      title: (blockers?.length ?? 0) > 0 ? "這些人還有項目沒完成，不能鎖定。點一下看卡在誰。" : "可以鎖定。",
                      onClick: () => scrollToId("payroll-lock-card"),
                    },
                  ]),
            ].map((t) => (
              <button
                key={t.label}
                type="button"
                onClick={t.onClick}
                title={t.title}
                className={`rounded-full px-2 py-0.5 text-xs tabular-nums ${t.alert ? "bg-red-50 font-semibold text-red-700 hover:bg-red-100" : "bg-gray-50 text-gray-500 hover:bg-gray-100"}`}
              >
                {t.label} {data ? t.value : loading ? "…" : "—"}
              </button>
            ))}
          </div>
          <Button onClick={nextStep.run} disabled={nextStep.disabled} title={nextStep.hint} data-testid="payroll-next-step">
            下一步：{nextStep.label}
          </Button>
          <button
            type="button"
            onClick={() => setShowMore((v) => !v)}
            aria-expanded={showMore}
            className="ml-auto rounded-md border border-gray-300 px-3 py-1.5 text-sm text-gray-700"
            data-testid="payroll-more"
          >
            更多 {showMore ? "▴" : "▾"}
          </button>
        </div>
        <p className="mt-1 truncate text-xs text-gray-400" title={nextStep.hint}>{nextStep.hint}</p>

        {showMore && (
          <div className="mt-3 space-y-3 border-t border-gray-100 pt-3">
            <div className="flex flex-wrap gap-2">
              <Button variant="secondary" onClick={() => void runAll()} disabled={busy || locked || !canAct} data-testid="payroll-run-all">
                執行薪資（全部）
              </Button>
              <Button variant="secondary" onClick={() => void finalizeAll()} disabled={busy || !canAct || groupTotals.draft === 0}>
                全部定案（{groupTotals.draft}）
              </Button>
              <Button
                variant="secondary"
                onClick={() => void sendBatch()}
                disabled={busy || !canAct || groupTotals.finalized === 0}
                title="把本期已定案的薪資單寄到每位同仁的公司信箱（無則個人信箱／登入信箱）"
              >
                批次寄送 Email（{groupTotals.finalized}）
              </Button>
              <Button
                variant="secondary"
                onClick={() => apiDownload(`/reports/payroll?period=${period}&format=csv${companyId ? `&companyId=${companyId}` : ""}`, `工資清冊_${period}${companyName ? `_${companyName}` : ""}.csv`).catch((e) => setError(apiErrorMessage(e, "下載失敗")))}
              >
                匯出 CSV
              </Button>
            </div>
            <MonthCloseFlowBar
              period={period}
              current={locked ? "lock" : hardTotal > 0 ? "anomalies" : salaryGapCount > 0 && payslips.length === 0 ? "salary" : "payroll"}
              counts={{ anomalies: hardTotal, salary: salaryGapCount, payroll: groupTotals.draft }}
            />
            {/* 步驟進度：一行小徽章 */}
            <ol className="flex flex-wrap gap-1.5" data-testid="payroll-steps">
              {steps.map((s) => (
                <li
                  key={s.key}
                  className={`rounded-full px-2.5 py-1 text-xs tabular-nums ${s.done ? "bg-green-50 font-medium text-green-700" : "bg-gray-50 text-gray-500"}`}
                >
                  {"①②③④⑤"[s.no - 1]} {s.label} {data ? s.progress : loading ? "…" : "—"}
                </li>
              ))}
            </ol>
          </div>
        )}
        <WholeGroupNote className="mt-2">執行薪資、全部定案、批次寄送與下方的鎖定，都會處理全集團所有人；步驟進度也是全集團。待確認提醒與沒有薪資設定的人數也是全集團。清單、合計與匯出只有這家公司。</WholeGroupNote>
        {runMsg && (
          <p role={runMsg.ok ? "status" : "alert"} className={`mt-3 whitespace-pre-line break-words text-sm ${runMsg.ok ? "text-green-700" : "text-red-600"}`}>
            {runMsg.text}
          </p>
        )}
        {sendMsg && <p className="mt-2 break-words text-sm text-gray-600">{sendMsg}</p>}

        {/* 金額合計：一行，實發最醒目 */}
        <div className="mt-3 flex flex-wrap items-baseline gap-x-5 gap-y-1 border-t border-gray-100 pt-3 text-sm" data-testid="payroll-totals">
          <span>
            <span className="text-xs text-gray-400">實發合計 </span>
            <span className="text-lg font-bold tabular-nums text-emerald-700">{data ? money(totals.net) : "—"}</span>
          </span>
          <span className="tabular-nums text-gray-500"><span className="text-xs text-gray-400">應發 </span>{data ? money(totals.gross) : "—"}</span>
          <span className="tabular-nums text-gray-500"><span className="text-xs text-gray-400">應扣 </span>{data ? money(totals.deductions) : "—"}</span>
          <span className="tabular-nums text-gray-500" title="公司負擔，不從員工實發扣除"><span className="text-xs text-gray-400">雇主勞退 </span>{data ? money(totals.employerPension) : "—"}</span>
          <span className="tabular-nums text-gray-500" title="應發合計 ＋ 固定津貼免稅部分 ＋ 雇主勞退提撥（雇主勞健保負擔未計）"><span className="text-xs text-gray-400">人事成本 </span>{data ? money(Math.round(totals.laborCost * 100) / 100) : "—"}</span>
        </div>
      </Card>

      {!(error && data?.period !== period) && (
        <div id="payroll-attention-card" className="scroll-mt-4">
        <PayrollAttentionCard openKey={attentionOpenKey} groups={groups} notes={notes} loading={!current} errors={attentionErrors} nameOf={empName} onPick={pickFromAttention} />
        </div>
      )}

      <IncomeTaxCard />
      {/* 嵌入「發薪水」頁時，同一張「待確認批次處理」已在頁面上方，這裡不重複。 */}
      {!locked && !embeddedPeriod && <BatchAnomalyCard period={period} refreshKey={refreshKey} onChanged={() => void afterChange()} onPickEmployee={pickFromAttention} />}
      {!locked && <SalaryGapBatchCard openKey={gapOpenKey} people={rows.filter((r) => r.salaryGap)} onChanged={() => void afterChange()} />}

      <div className="grid min-w-0 grid-cols-1 gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,26rem)]">
        <div id="payroll-roster-card" className="min-w-0 scroll-mt-4">
        <Card>
          <div className="mb-2 flex flex-wrap items-center gap-2">
            <h2 className="text-sm font-semibold text-gray-900">員工</h2>
            <span className="text-xs tabular-nums text-gray-400">
              共 {companyRows.length} 人{!data ? "" : counts.blocked > 0 ? ` · 待處理 ${counts.blocked}` : " · 全部完成"}
            </span>
            <span className="text-xs text-gray-300">待處理排前面，點人看明細</span>
          </div>
          {/* 各薪資狀態人數（點＝只看該狀態；滑鼠移上去看說明） */}
          <div className="mb-3">
            <PayStatusStats counts={payCounts} selected={payFilter} onSelect={setPayFilter} legend />
          </div>
          <div className="mb-3 flex flex-col gap-2 sm:flex-row sm:items-center">
            <Input value={keyword} onChange={(e) => setKeyword(e.target.value)} placeholder="搜尋工號或姓名" className="sm:w-56" aria-label="搜尋員工" />
            <Segmented
              size="sm"
              compact
              aria-label="篩選員工"
              value={filter}
              onChange={setFilter}
              options={(Object.keys(ROSTER_FILTER_LABEL) as RosterFilter[]).map((k) => ({ value: k, label: `${ROSTER_FILTER_LABEL[k]} ${counts[k]}` }))}
            />
            <span role="status" className="text-xs tabular-nums text-gray-400">顯示 {visible.length} 人</span>
          </div>

          <CompanyHiddenNote className="mb-3">{!loading && employees.length === 0 ? "員工名冊讀不到，無法依公司篩選，請重新整理。" : unassigned > 0 && `另有 ${unassigned} 位未指派公司，不在這裡。`}</CompanyHiddenNote>
          {!data ? (
            <p className="text-sm text-gray-400">{loadFailed ? "讀不到這個月的資料，請重試" : "載入中…"}</p>
          ) : visible.length === 0 ? (
            <p className="py-6 text-center text-sm text-gray-400">{companyRows.length === 0 ? (rows.length > 0 ? "這家公司沒有在職員工" : `${period} 沒有在職員工`) : "沒有符合條件的員工"}</p>
          ) : (
            <>
              {/* 手機：每人一張小卡 */}
              <ul className="divide-y divide-gray-100 sm:hidden" data-testid="payroll-roster-mobile">
                {visible.map((r) => (
                  <li key={r.employeeId}>
                    <button
                      type="button"
                      onClick={() => pick(r.employeeId)}
                      className={`w-full px-1 py-2.5 text-left ${selectedId === r.employeeId ? "bg-gray-50" : ""}`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="min-w-0 truncate font-medium text-gray-900">{rosterLabel(r)}</span>
                        <span className="flex shrink-0 items-center gap-1.5 text-xs tabular-nums">
                          <PayStatusTag status={payStatusOf(r, periodStatus)} />
                          <CellView cell={payslipCell(r)} />
                        </span>
                      </div>
                      <div className="mt-1.5"><Badges row={r} /></div>
                      <div className="mt-1.5 flex items-start justify-between gap-2 text-xs tabular-nums">
                        <span className="text-gray-400">即時薪資</span>
                        <LivePayCellView view={livePay} employeeId={r.employeeId} />
                      </div>
                    </button>
                  </li>
                ))}
              </ul>
              {/* 桌機：表格 */}
              <div className="hidden overflow-x-auto sm:block">
                <table className="w-full text-left text-sm" data-testid="payroll-roster">
                  <thead>
                    <tr className="border-b border-gray-200 text-xs text-gray-500">
                      <th className="py-2 pr-3">員工</th>
                      <th className="py-2 pr-3" title="這位這個月的薪資單在哪個階段；滑鼠移到標籤上看說明">薪資狀態</th>
                      <th className="py-2 pr-3">待處理事項</th>
                      <th className="py-2 pr-3 text-right" title="系統現在算出來的實發金額，只供核對，不會存檔">即時薪資</th>
                      <th className="py-2 text-right">薪資單（實發）</th>
                    </tr>
                  </thead>
                  <tbody>
                    {visible.map((r) => (
                      <tr
                        key={r.employeeId}
                        onClick={() => pick(r.employeeId)}
                        className={`cursor-pointer border-b border-gray-50 hover:bg-gray-50 ${selectedId === r.employeeId ? "bg-gray-50" : ""}`}
                        data-testid={`payroll-roster-row-${r.employeeId}`}
                      >
                        <td className="py-2.5 pr-3">
                          <button type="button" className="whitespace-nowrap text-left font-medium text-gray-900 hover:underline">
                            {rosterLabel(r)}
                          </button>
                        </td>
                        <td className="py-2.5 pr-3"><PayStatusTag status={payStatusOf(r, periodStatus)} /></td>
                        <td className="py-2.5 pr-3"><Badges row={r} /></td>
                        <td className="py-2.5 pr-3 text-right tabular-nums"><LivePayCellView view={livePay} employeeId={r.employeeId} /></td>
                        <td className="py-2.5 text-right tabular-nums"><CellView cell={payslipCell(r)} /></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          )}
        </Card>
        </div>

        <div id="payroll-employee-panel" className="min-w-0 scroll-mt-4 lg:sticky lg:top-4 lg:self-start">
          <Card>
            {selected ? (
              <>
              <EmployeeMonthPanel
                key={`${selected.employeeId}-${period}`}
                row={selected}
                period={period}
                payslip={selectedSlip}
                meId={meId}
                locked={locked}
                empName={empName}
                onChanged={afterChange}
                onEditAdjustments={() => setAdjFocus((f) => ({ employeeId: selected.employeeId, period, nonce: (f?.nonce ?? 0) + 1 }))}
                onClose={() => setSelectedId(null)}
              />
              <LivePayDetail view={livePay} employeeId={selected.employeeId} />
              </>
            ) : (
              <p className="py-6 text-center text-sm text-gray-400">點選左側員工，查看並處理這個月還沒就緒的項目</p>
            )}
          </Card>
        </div>
      </div>

      {/* 確認發薪：發薪日、匯款／現金、自動寄薪資條、全年加總（2026-12-27）。鎖定後仍可記。 */}
      <div id="payroll-payments-card" className="scroll-mt-4">
        <PayrollPaymentsCard period={period} ready={urlReady} refreshKey={refreshKey} payslips={payslips} empName={empName} onChanged={afterChange} />
      </div>

      {/* 月結與發薪鎖定：全部就緒才能鎖；卡住的人點名字跳過去。重新開放與權限照舊；最近 12 個月收合。 */}
      <WholeGroupNote>完成發薪並鎖定會處理全集團所有人，不只目前這家公司。</WholeGroupNote>
      <div id="payroll-lock-card" className="scroll-mt-4">
      <PeriodLockCard key={lockKey} period={period} blockers={blockers} onPickEmployee={pick} onChanged={afterChange} />
      </div>

      {/* 前期更正：#payroll-adjustments 是重新開放對話框裡「前往前期更正」的錨點。 */}
      <PayrollAdjustmentsCard employees={employees} refreshKey={refreshKey} focus={adjFocus} />

      <details className="rounded-xl border border-gray-200 bg-white p-4 md:p-5" data-testid="payroll-ledger">
        <summary className="cursor-pointer select-none text-sm font-medium text-gray-600">工資清冊明細（{companySlips.length} 張，逐列應發／應扣／實發）</summary>
        <div className="mt-3 min-w-0">
          {!data ? (
            <p className="text-sm text-gray-400">{loadFailed ? "讀不到薪資單，請重試" : "載入中…"}</p>
          ) : companySlips.length === 0 ? (
            <p className="text-sm text-gray-400">{period} 沒有薪資單</p>
          ) : (
            <PayslipLedgerTable rows={ledgerRows} empName={empName} busy={busy} onFinalize={onLedgerFinalize} onSend={onLedgerSend} />
          )}
        </div>
      </details>
    </div>
  );
}

"use client";

import { departmentOptionsOf } from "@/lib/entity-options";
import { SearchableSelect } from "@/components/SearchableSelect";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { Card, ErrorText } from "@/components/admin-ui";
import { MonthPicker } from "@/components/MonthPicker";
import { getDepartments, getEmployees, type Department, type Employee } from "@/lib/admin-api";
import { apiErrorMessage } from "@/lib/api-client";
import {
  batchApproveAttendanceSheets,
  batchSubmitAttendanceSheets,
  currentSheetPeriod,
  exportAttendanceSheetsXlsx,
  friendlyError,
  generateAttendanceSheets,
  getAttendanceSheet,
  listAttendanceSheets,
  SHEET_STATUS_LABEL,
  type SheetListItem,
  type SheetStatus,
} from "@/lib/attendance-sheets-api";
import {
  buildRoster,
  buildStatementsSearch,
  filterRoster,
  readStatementsQuery,
  STATEMENT_STATUS_TILES,
  statusStats,
  todoSummary,
} from "@/lib/attendance-statements-page";
import { companyStaffIds, useCompanyScope, useOnCompanyChange } from "@/lib/company-scope";
import { CompanyHiddenNote, WholeGroupNote } from "@/components/CompanySwitcher";
import { listPeriodCloses, type PeriodClose } from "@/lib/backup-api";
import { periodStatusDetail, periodStatusLabel } from "@/lib/payroll-periods-api";
import type { EmployeeStatements } from "@/lib/statements-api";
import { EmployeeStatementsPanel } from "../employees/_components/EmployeeStatementsPanel";
import { EmployeeRoster } from "./_components/EmployeeRoster";
import { clearSheetFocusHash, requestSheetFocus, setSheetFocusHash, type SheetFocus } from "@/lib/sheet-focus";
import { SheetReviewBar } from "./_components/SheetReviewBar";
import { BatchAnomalyCard } from "./_components/BatchAnomalyCard";
import { MonthCloseFlowBar } from "@/components/MonthCloseFlowBar";
import { findLatestNonEmptyPeriod } from "@/lib/latest-sheet-period";

/**
 * 後台「出勤統計表」（2026-11-09 業主：原「出勤月表與月結」/admin/attendance-sheets 併入，一頁完成「看＋簽核＋結算進度」）。
 *
 *   - 頂部：月份、部門、「需要處理什麼」數字卡（待核准／異常／未送出／已完成）＋下一步一顆按鈕
 *     （一鍵核准無異常的 batch-approve、異常逐筆看、逐筆審核連審核中心、全完成連月結發薪鎖定）、
 *     狀態小標籤（含張數，點＝依狀態篩選）、月結鎖定進度（唯讀）、「產生月表」「匯出 Excel」。
 *     清單預設只看需處理的人（需處理／全部切換，帶筆數）。
 *   - 左側（桌機）／上方可收合（手機）：員工清單（components 見 _components/EmployeeRoster），可搜尋（EmployeeCombobox 同款篩選）。
 *   - 右側：月表狀態列（_components/SheetReviewBar：狀態、時間、異常清單、核准／退回／重開／重算／匯出單張、逐日月表與快照）
 *     ＋ 出勤統計表（EmployeeStatementsPanel live：出勤｜請假單｜支出表、列印、下載 Excel、假日列、凍結提示、重新整理）。
 *   - 網址：?employee=&period=&status=&dept=&anomaly=1（lib/attendance-statements-page.ts）；舊網址
 *     /admin/attendance-sheets（query 原樣）與 /admin/attendance-sheets/:id（→ ?sheet=:id）由 next.config 轉址過來。
 * 權限：HR／平台管理員／會計（同原兩頁；會計的金額在 API 端遮成「—」，簽核動作的守門在 API）。
 */

/** 月結的唯一入口在月結發薪頁（HR 完成發薪並鎖定；老闆或老闆指定的人重新開放）。 */
function PayrollLink() {
  return (
    <Link href="/admin/payroll" className="text-xs font-medium hover:underline" style={{ color: "var(--brand)" }}>
      到月結發薪完成發薪／重新開放
    </Link>
  );
}

const PRINT_SHEET_CLASS = "print-attendance-sheet";

export default function AttendanceStatementsPage() {
  const [period, setPeriod] = useState(currentSheetPeriod());
  const [status, setStatus] = useState<SheetStatus | "">("");
  const [dept, setDept] = useState("");
  const [onlyAnomaly, setOnlyAnomaly] = useState(false);
  // 預設只看需處理的人；網址帶了狀態／異常／員工（從審核中心等處連進來）就看全部，不藏人。
  const [todoOnly, setTodoOnly] = useState(true);
  const [employeeId, setEmployeeId] = useState("");
  const [search, setSearch] = useState("");
  const [rosterOpen, setRosterOpen] = useState(true);
  // 桌機清單收合（2026-12-27 業主：左邊員工表讓畫面很擠）：收起後內容全寬，偏好記在本機。
  const [rosterCollapsed, setRosterCollapsed] = useState(false);
  useEffect(() => {
    try {
      setRosterCollapsed(window.localStorage.getItem("attendance-roster-collapsed") === "1");
    } catch { /* ignore */ }
  }, []);
  const toggleRosterCollapsed = useCallback(() => {
    setRosterCollapsed((v) => {
      try {
        window.localStorage.setItem("attendance-roster-collapsed", v ? "0" : "1");
      } catch { /* ignore */ }
      return !v;
    });
  }, []);
  // 掛載後才讀網址（免得 SSR 與掛載內容不一致），讀完才開始載入與寫回網址。
  const [queryReady, setQueryReady] = useState(false);
  const periodFromUrl = useRef(false);

  const [departments, setDepartments] = useState<Department[]>([]);
  const [employees, setEmployees] = useState<Employee[]>([]);
  const [sheets, setSheets] = useState<SheetListItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [statementReload, setStatementReload] = useState(0);
  const [barReload, setBarReload] = useState(0);
  const [autoApprove, setAutoApprove] = useState(true);

  const [periodClose, setPeriodClose] = useState<PeriodClose | null>(null);
  const [periodCloseState, setPeriodCloseState] = useState<"loading" | "ready" | "error">("loading");
  const periodCloseSeq = useRef(0);
  const sheetsSeq = useRef(0);
  // 自動跳月份要讀「最新」的員工與篩選（loadSheets 只依 period 重抓），用 ref 同步。
  const employeeIdRef = useRef("");
  const filtersActiveRef = useRef(false);
  employeeIdRef.current = employeeId;
  filtersActiveRef.current = Boolean(status || dept || onlyAnomaly);

  // 1) 讀網址；舊網址 /admin/attendance-sheets/:id 轉來帶 ?sheet=:id → 用月表換成員工＋月份。
  useEffect(() => {
    const q = readStatementsQuery(window.location.search);
    if (q.period) {
      setPeriod(q.period);
      periodFromUrl.current = true;
    }
    setStatus(q.status);
    setDept(q.dept);
    setOnlyAnomaly(q.anomaly);
    if (q.status || q.anomaly || q.employee || q.sheet) setTodoOnly(false);
    if (q.employee) {
      setEmployeeId(q.employee);
      if (window.matchMedia?.("(max-width: 1023px)").matches) setRosterOpen(false);
    }
    if (!q.sheet) {
      setQueryReady(true);
      return;
    }
    getAttendanceSheet(q.sheet)
      .then((res) => {
        setEmployeeId(res.sheet.employeeId);
        setPeriod(res.sheet.period);
        periodFromUrl.current = true;
        if (window.matchMedia?.("(max-width: 1023px)").matches) setRosterOpen(false);
      })
      .catch((err) => setError(friendlyError(err, "找不到這張出勤月表")))
      .finally(() => setQueryReady(true));
  }, []);

  // 2) 網址同步（可分享、重新整理保留）。
  useEffect(() => {
    if (!queryReady) return;
    // 保留 hash（#anomalies-error／#approve：狀態藥丸跨頁連結的落點，月表卡片載入後才套用）。
    const next = `${window.location.pathname}${buildStatementsSearch({ employee: employeeId || null, period, status, dept, anomaly: onlyAnomaly })}${window.location.hash}`;
    if (next !== `${window.location.pathname}${window.location.search}${window.location.hash}`) window.history.replaceState(window.history.state, "", next);
  }, [queryReady, employeeId, period, status, dept, onlyAnomaly]);

  useEffect(() => {
    getDepartments()
      .then((res) => setDepartments(res.departments))
      .catch(() => null);
    getEmployees()
      .then((res) => setEmployees(res.employees))
      .catch((err) => setError(apiErrorMessage(err, "讀取員工失敗")));
  }, []);

  const loadPeriodClose = useCallback(async () => {
    periodCloseSeq.current += 1;
    const seq = periodCloseSeq.current;
    setPeriodClose(null);
    setPeriodCloseState("loading");
    try {
      const res = await listPeriodCloses(period);
      if (seq !== periodCloseSeq.current) return;
      setPeriodClose(res.closes[0] ?? null);
      setPeriodCloseState("ready");
    } catch {
      if (seq === periodCloseSeq.current) setPeriodCloseState("error");
    }
  }, [period]);

  useEffect(() => {
    if (queryReady) void loadPeriodClose();
  }, [loadPeriodClose, queryReady]);

  // 當月還沒有月表（月初、或 demo 資料在別的月份）且網址沒指定月份、沒套篩選（狀態／部門／異常）、沒選員工：往前找最近有月表的月份（最多 12 個月）。
  const autoJumped = useRef(false);
  const probedSheets = useRef<{ period: string; items: SheetListItem[] } | null>(null);
  const sheetsCountRef = useRef(0);
  const loadSheets = useCallback(async () => {
    sheetsSeq.current += 1;
    const seq = sheetsSeq.current;
    if (sheetsCountRef.current === 0) setLoading(true);
    try {
      // 往前找月份時剛抓到的那一份：只用一次、只給那個月份用，之後的重抓一律重打。
      const probed = probedSheets.current;
      probedSheets.current = null;
      const res = probed?.period === period ? { sheets: probed.items } : await listAttendanceSheets({ period });
      if (seq !== sheetsSeq.current) return;
      if (res.sheets.length === 0 && !autoJumped.current && !periodFromUrl.current && !employeeIdRef.current && !filtersActiveRef.current) {
        autoJumped.current = true;
        // 每批 3 個月並行（lib/latest-sheet-period.ts），取最近的非空月份——規則同以前的逐月序列。
        const found = await findLatestNonEmptyPeriod(
          period,
          async (p) => (await listAttendanceSheets({ period: p })).sheets,
          { isStale: () => seq !== sheetsSeq.current },
        );
        if (seq !== sheetsSeq.current) return;
        if (found) {
          setMessage(`${period} 尚無月表，已切到最近有資料的 ${found.period}`);
          probedSheets.current = found; // 這個月的清單剛抓到，換月份後那次載入直接用
          setPeriod(found.period);
          return;
        }
      }
      autoJumped.current = true;
      sheetsCountRef.current = res.sheets.length;
      setSheets(res.sheets);
      setError(null);
    } catch (err) {
      if (seq === sheetsSeq.current) setError(friendlyError(err, "載入失敗"));
    } finally {
      if (seq === sheetsSeq.current) setLoading(false);
    }
  }, [period]);

  useEffect(() => {
    if (queryReady) void loadSheets();
  }, [loadSheets, queryReady]);

  // 後台公司切換：清單、狀態張數與匯出只看這家公司的人；產生月表與月結進度仍是全集團。
  const { companyId, companyName } = useCompanyScope();
  const staff = useMemo(() => companyStaffIds(employees, companyId), [employees, companyId]);
  const allRoster = useMemo(() => buildRoster(employees, sheets), [employees, sheets]);
  const roster = useMemo(() => (staff ? allRoster.filter((r) => staff.has(r.employeeId)) : allRoster), [allRoster, staff]);
  const companySheets = useMemo(() => (staff ? sheets.filter((s) => staff.has(s.employeeId)) : sheets), [sheets, staff]);
  const unassigned = useMemo(() => {
    const assigned = new Set(employees.filter((e) => e.company_id).map((e) => e.id));
    return allRoster.filter((r) => !assigned.has(r.employeeId)).length;
  }, [allRoster, employees]);
  useOnCompanyChange((id) => {
    const next = companyStaffIds(employees, id);
    if (next && employeeId && !next.has(employeeId)) selectEmployee("");
  });
  // 搜尋或點了狀態／異常篩選時不套「只看需處理」，免得要找的人被藏起來。
  const effectiveTodoOnly = todoOnly && !status && !onlyAnomaly && !search.trim();
  const visibleRoster = useMemo(
    () => filterRoster(roster, { status, dept, anomaly: onlyAnomaly, query: search, todoOnly: effectiveTodoOnly }),
    [roster, status, dept, onlyAnomaly, search, effectiveTodoOnly],
  );
  const todo = useMemo(() => todoSummary(roster, dept), [roster, dept]);
  const stats = useMemo(() => statusStats(companySheets, dept), [companySheets, dept]);
  const groupStats = useMemo(() => statusStats(sheets, dept), [sheets, dept]);
  const deptNameById = useMemo(() => new Map(departments.map((d) => [d.id, d.name])), [departments]);
  const selectedRow = roster.find((r) => r.employeeId === employeeId) ?? null;
  const selectedSheet = sheets.find((s) => s.employeeId === employeeId) ?? null;

  /** 點清單列＝換員工（清掉上一位的 #錨點）；點列上的「需處理／提醒」藥丸＝換員工並直接到異常清單。 */
  function selectEmployee(id: string, focus?: SheetFocus) {
    // 同一位：月表已在畫面上，立即套用；換人：寫 hash，等新月表載入後套用一次（套用完月表卡片會清掉）。
    if (focus && id === employeeId) requestSheetFocus(focus);
    else if (focus) setSheetFocusHash(focus);
    else clearSheetFocusHash();
    setEmployeeId(id);
    if (window.matchMedia?.("(max-width: 1023px)").matches) {
      setRosterOpen(false);
      window.scrollTo({ top: 0, behavior: "smooth" });
    }
  }

  // 清單（整月全員）重抓合併：逐日修改觸發一次、接著統計表重算又觸發一次，300ms 內只打一支。
  // 計時器一律呼叫「最新」的 loadSheets（ref），換月份時取消尚未發出的那一支，不會抓到舊月份。
  const loadSheetsRef = useRef(loadSheets);
  loadSheetsRef.current = loadSheets;
  const sheetsReloadTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const requestSheetsReload = useCallback(() => {
    if (sheetsReloadTimer.current) clearTimeout(sheetsReloadTimer.current);
    sheetsReloadTimer.current = setTimeout(() => {
      sheetsReloadTimer.current = null;
      void loadSheetsRef.current();
    }, 300);
  }, []);
  useEffect(
    () => () => {
      if (sheetsReloadTimer.current) clearTimeout(sheetsReloadTimer.current);
      sheetsReloadTimer.current = null;
    },
    [period],
  );

  /** 簽核／逐日修改後：重抓清單與統計表。 */
  const onSheetChanged = useCallback(() => {
    requestSheetsReload();
    setStatementReload((n) => n + 1);
  }, [requestSheetsReload]);

  /** 統計表開畫面（或按重新整理）時重算了月表 → 清單與狀態列跟著刷新。 */
  const onStatementLoaded = useCallback(
    (data: EmployeeStatements) => {
      if (data.recompute?.ran) {
        requestSheetsReload();
        setBarReload((n) => n + 1);
      }
    },
    [requestSheetsReload],
  );

  function printSheet() {
    const cleanup = () => {
      document.body.classList.remove(PRINT_SHEET_CLASS);
      window.removeEventListener("afterprint", cleanup);
    };
    document.body.classList.add(PRINT_SHEET_CLASS);
    window.addEventListener("afterprint", cleanup);
    window.print();
  }

  async function onGenerate() {
    setBusy(true);
    setMessage(null);
    setError(null);
    try {
      const res = await generateAttendanceSheets(period);
      const base = `已產生 ${res.generated} 張、重建 ${res.rebuilt} 張、略過 ${res.skipped.length} 張（非在職期間）`;
      // 特休出勤日補休帳對帳提醒（2026-12-15）：接在訊息後面，HR 也會收到站內通知。
      setMessage(res.warnings && res.warnings.length > 0 ? `${base}。⚠ ${res.warnings.join("；")}` : base);
      await loadSheets();
      setStatementReload((n) => n + 1);
    } catch (err) {
      setError(friendlyError(err, "產生失敗"));
    } finally {
      setBusy(false);
    }
  }

  /** 一鍵核准無異常的待核准月表；有異常的留著逐筆看。後端會再查一次，不符合的略過。 */
  async function onBatchApprove() {
    const ids = todo.cleanReadyIds;
    if (ids.length === 0) return;
    if (!window.confirm(`一鍵核准 ${ids.length} 張無異常的出勤月表？\n\n有異常的 ${todo.waitingApprove - ids.length} 張不會動，留著逐筆看。`)) return;
    setBusy(true);
    setMessage(null);
    setError(null);
    try {
      const res = await batchApproveAttendanceSheets(period, ids);
      const warnings = res.approved.flatMap((a) => a.warnings);
      setMessage(
        `已核准 ${res.approvedCount} 張${res.skippedCount > 0 ? `，略過 ${res.skippedCount} 張（狀態或異常已變，請重新整理後逐筆看）` : ""}${warnings.length > 0 ? `。⚠ ${warnings.join("；")}` : ""}`,
      );
      await loadSheets();
      setStatementReload((n) => n + 1);
      setBarReload((n) => n + 1);
    } catch (err) {
      setError(friendlyError(err, "批次核准失敗"));
    } finally {
      setBusy(false);
    }
  }

  /** 批次代送草稿／退回（員工未送出的管理員一次代送）；勾了自動核准，無異常且到核准關的一併核准。 */
  async function onBatchSubmit() {
    const ids = companySheets
      .filter((sh) => (!dept || sh.deptId === dept) && (sh.status === "draft" || sh.status === "returned" || (autoApprove && sh.status === "manager_reviewed" && sh.anomalyCount.error + sh.anomalyCount.warn === 0)))
      .map((sh) => sh.id);
    if (ids.length === 0) return;
    if (!window.confirm(`批次代送 ${ids.length} 張月表？${autoApprove ? "\n無異常且已到核准關的會一併核准；有主管的代送後等主管審，不跳關。" : ""}\n有待確認未填說明的會被擋下並列出。`)) return;
    setBusy(true); setMessage(null); setError(null);
    try {
      const res = await batchSubmitAttendanceSheets(period, ids, autoApprove);
      const reasons: Record<string, string> = { anomalies_unacknowledged: "待確認未填說明", has_anomaly: "有異常留逐筆", not_ready: "狀態已變", unsettled_leave: "假單未核銷" };
      const skippedText = res.skipped.length > 0 ? `，略過 ${res.skipped.length} 張（${[...new Set(res.skipped.map((x) => reasons[x.reason] ?? x.reason))].join("、")}）` : "";
      setMessage(`已代送 ${res.submittedCount} 張、核准 ${res.approvedCount} 張${skippedText}。`);
      await loadSheets(); setStatementReload((n) => n + 1); setBarReload((n) => n + 1);
    } catch (err) { setError(friendlyError(err, "批次代送失敗")); } finally { setBusy(false); }
  }

  async function onExportAll() {
    setError(null);
    try {
      await exportAttendanceSheetsXlsx(period, `出勤月表_${period}${companyName ? `_${companyName}` : ""}.xlsx`, companyId);
    } catch (err) {
      setError(friendlyError(err, "匯出失敗"));
    }
  }

  const nextStep = periodClose?.status === "closed" ? "payroll" : todo.nextStep;
  const selectCls = "rounded-md border border-gray-300 px-3 py-2 text-sm focus:border-gray-400 focus:outline-none";

  return (
    <div className="space-y-4">
      <Card className="print:hidden">
        <div className="flex flex-wrap items-end gap-3">
          <div>
            <label className="mb-1 block text-xs font-medium text-gray-500">月份</label>
            <MonthPicker
              value={period}
              onChange={(p) => {
                periodFromUrl.current = true;
                setMessage(null);
                setPeriod(p);
              }}
              disabled={loading}
            />
          </div>
          <div className="min-w-0">
            <label className="mb-1 block text-xs font-medium text-gray-500" htmlFor="statement-dept">
              部門
            </label>
            <SearchableSelect id="statement-dept" options={departmentOptionsOf(departments)} value={dept} onChange={setDept} placeholder="輸入部門名稱搜尋" emptyLabel="全部部門" ariaLabel="部門" inputClassName={`${selectCls} max-w-full`} />
          </div>
          <div className="flex flex-wrap gap-2 sm:ml-auto">
            <button
              type="button"
              onClick={() => void onGenerate()}
              disabled={busy}
              className="rounded-md border border-gray-300 px-4 py-2 text-sm font-medium text-gray-700 disabled:opacity-50"
            >
              產生月表
            </button>
            <button
              type="button"
              onClick={() => void onExportAll()}
              className="rounded-md border border-gray-300 px-4 py-2 text-sm font-medium text-gray-700"
            >
              匯出 Excel
            </button>
          </div>
        </div>

        <div className="mt-3 print:hidden">
          <MonthCloseFlowBar
            period={period}
            current={periodClose?.status === "closed" ? "lock" : todo.anomalyPeople > 0 ? "anomalies" : todo.notSubmitted + todo.waitingManager + todo.waitingApprove > 0 ? "approve" : todo.noSheet > 0 ? "sheets" : "salary"}
            counts={{ anomalies: todo.anomalyPeople, approve: todo.notSubmitted + todo.waitingManager + todo.waitingApprove, sheets: todo.noSheet }}
          />
        </div>
        <WholeGroupNote className="mt-2 sm:text-right">「產生月表」會處理全集團所有人；匯出只有這家公司。</WholeGroupNote>
        <CompanyHiddenNote className="mt-2">{!loading && employees.length === 0 ? "員工名冊讀不到，無法依公司篩選，請重新整理。" : unassigned > 0 && `另有 ${unassigned} 位未指派公司，不在這裡。`}</CompanyHiddenNote>

        {/* 需要處理什麼：一進來先看這四個數字，下一步只給一顆按鈕。批次與總覽在這頁，逐筆審核在審核中心。 */}
        {todo.people > 0 && (
          <>
            <div className="mt-3 grid grid-cols-2 gap-2 lg:grid-cols-4" role="group" aria-label="需要處理什麼">
              <button type="button" onClick={() => { setStatus("manager_reviewed"); setOnlyAnomaly(false); }} className="rounded-xl bg-gray-50 p-3 text-left hover:bg-gray-100">
                <p className="text-xs text-gray-500">待核准</p>
                <p className="mt-1 text-lg font-semibold text-gray-900">{todo.waitingApprove} 張</p>
                <p className="text-xs text-gray-500">無異常 {todo.cleanReadyIds.length} 張可一鍵核准</p>
              </button>
              <button type="button" onClick={() => { setStatus(""); setOnlyAnomaly(true); }} className="rounded-xl bg-gray-50 p-3 text-left hover:bg-gray-100">
                <p className="text-xs text-gray-500">異常需處理</p>
                <p className={`mt-1 text-lg font-semibold ${todo.anomalyPeople > 0 ? "text-red-700" : "text-gray-900"}`}>{todo.anomalyPeople} 人</p>
                <p className="text-xs text-gray-500">逐筆看，點我只看待確認</p>
              </button>
              <button type="button" onClick={() => { setStatus(""); setOnlyAnomaly(false); setTodoOnly(true); }} className="rounded-xl bg-gray-50 p-3 text-left hover:bg-gray-100">
                <p className="text-xs text-gray-500">未送出</p>
                <p className="mt-1 text-lg font-semibold text-gray-900">{todo.notSubmitted + todo.noSheet} 人</p>
                <p className="text-xs text-gray-500">{todo.noSheet > 0 ? `其中 ${todo.noSheet} 人還沒產生月表` : "等員工送出"}{todo.waitingManager > 0 ? `・待主管審 ${todo.waitingManager} 張` : ""}</p>
              </button>
              <button type="button" onClick={() => { setStatus(""); setOnlyAnomaly(false); setTodoOnly(false); }} className="rounded-xl bg-gray-50 p-3 text-left hover:bg-gray-100">
                <p className="text-xs text-gray-500">已完成</p>
                <p className="mt-1 text-lg font-semibold text-gray-900">{todo.done} / {todo.people} 人</p>
                <p className="text-xs text-gray-500">已核准或已鎖定，點我看全部</p>
              </button>
            </div>
            <div className="mt-2 flex flex-wrap items-center gap-3 rounded-xl border border-gray-100 px-3 py-2" data-testid="next-step">
              <span className="text-sm text-gray-700">
                下一步：
                {periodClose?.status === "closed"
                  ? "這個月已月結鎖定，不用再處理"
                  : nextStep === "generate"
                    ? "這個月還沒產生月表"
                    : nextStep === "batch"
                      ? `一鍵核准 ${todo.cleanReadyIds.length} 張無異常的，有異常的再逐筆看`
                      : nextStep === "anomaly"
                        ? "逐筆看異常，確認後在右邊核准或退回"
                        : nextStep === "manager"
                          ? `${todo.waitingManager} 張等主管審，逐筆審核在審核中心`
                          : nextStep === "chase"
                            ? `等 ${todo.notSubmitted + todo.noSheet} 人送出（可在清單點人代送出）`
                            : "月表都核准了，去月結發薪完成發薪並鎖定"}
              </span>
              {nextStep === "generate" && (
                <button type="button" onClick={() => void onGenerate()} disabled={busy} className="rounded-md px-4 py-1.5 text-sm font-medium text-white disabled:opacity-50" style={{ backgroundColor: "var(--brand)" }}>
                  產生月表
                </button>
              )}
              {nextStep === "batch" && (
                <button type="button" onClick={() => void onBatchApprove()} disabled={busy} className="rounded-md px-4 py-1.5 text-sm font-medium text-white disabled:opacity-50" style={{ backgroundColor: "var(--brand)" }} data-testid="batch-approve">
                  一鍵核准 {todo.cleanReadyIds.length} 張
                </button>
              )}
              {nextStep === "anomaly" && (
                <button type="button" onClick={() => { setStatus(""); setOnlyAnomaly(true); }} className="rounded-md px-4 py-1.5 text-sm font-medium text-white" style={{ backgroundColor: "var(--brand)" }}>
                  只看待確認（{stats.anyAnomaly} 張）
                </button>
              )}
              {nextStep === "manager" && (
                <Link href="/admin/review" className="rounded-md px-4 py-1.5 text-sm font-medium text-white" style={{ backgroundColor: "var(--brand)" }}>
                  到審核中心
                </Link>
              )}
              {nextStep === "payroll" && (
                <Link href={`/admin/payroll?period=${period}`} className="rounded-md px-4 py-1.5 text-sm font-medium text-white" style={{ backgroundColor: "var(--brand)" }}>
                  去月結發薪鎖定
                </Link>
              )}
              {(todo.notSubmitted > 0 || (autoApprove && todo.waitingApprove > 0)) && periodClose?.status !== "closed" && (
                <span className="flex flex-wrap items-center gap-2">
                  <label className="flex items-center gap-1 text-xs text-gray-600">
                    <input type="checkbox" checked={autoApprove} onChange={(e) => setAutoApprove(e.target.checked)} />
                    無異常自動核准
                  </label>
                  <button type="button" onClick={() => void onBatchSubmit()} disabled={busy} className="rounded-md border border-gray-300 px-3 py-1.5 text-sm font-medium text-gray-700 disabled:opacity-50" data-testid="batch-submit">
                    批次代送未送出（{todo.notSubmitted}）
                  </button>
                </span>
              )}
              <Link href="/admin/review" className="ml-auto text-xs font-medium hover:underline" style={{ color: "var(--brand)" }}>
                逐筆審核在審核中心 →
              </Link>
            </div>
          </>
        )}

        {/* 月結狀態（唯讀）。完成發薪並鎖定／重新開放統一在月結發薪頁。 */}
        <div className="mt-3 flex flex-wrap items-center gap-2 text-sm" data-testid="period-close-badge">
          {periodClose ? (
            <>
              <span
                className={`rounded-full px-2.5 py-0.5 text-xs font-semibold ${
                  periodClose.status === "closed" ? "bg-green-100 text-green-700" : "bg-amber-100 text-amber-700"
                }`}
              >
                {periodStatusLabel(periodClose.status)}
              </span>
              <span className="text-gray-600">
                {periodStatusDetail(periodClose)}
                {periodClose.status === "closed" ? ` · ${periodClose.lockedCount}/${periodClose.sheetCount} 張已鎖定` : ""}
                {periodClose.note ? ` · ${periodClose.note}` : ""}
              </span>
            </>
          ) : periodCloseState === "ready" ? (
            <>
              <span className="rounded-full bg-gray-100 px-2.5 py-0.5 text-xs font-semibold text-gray-600">{periodStatusLabel("open")}</span>
              <span className="text-gray-500">
                {period} 尚未月結 · {companyId ? "全集團 " : ""}{groupStats.byStatus.locked}/{groupStats.total} 張已鎖定
              </span>
            </>
          ) : null}
          <PayrollLink />
        </div>

        {message && <p className="mt-2 text-sm text-green-600">{message}</p>}
        {error && (
          <div className="mt-2">
            <ErrorText>{error}</ErrorText>
          </div>
        )}

        <div className="mt-3 flex flex-wrap items-center gap-1.5" role="group" aria-label="依狀態篩選">
          <button
            type="button"
            onClick={() => { setStatus(""); setOnlyAnomaly(false); }}
            aria-pressed={status === "" && !onlyAnomaly}
            className={`rounded-full px-2.5 py-1 text-xs ${status === "" && !onlyAnomaly ? "bg-gray-900 font-medium text-white" : "bg-gray-100 text-gray-600 hover:bg-gray-200"}`}
          >
            全部 {stats.total}
          </button>
          {STATEMENT_STATUS_TILES.map((s) => (
            <button
              key={s}
              type="button"
              onClick={() => { setStatus(status === s ? "" : s); setOnlyAnomaly(false); }}
              aria-pressed={status === s}
              className={`rounded-full px-2.5 py-1 text-xs ${status === s ? "bg-gray-900 font-medium text-white" : "bg-gray-100 text-gray-600 hover:bg-gray-200"}`}
            >
              {SHEET_STATUS_LABEL[s]} {stats.byStatus[s]}
            </button>
          ))}
          {onlyAnomaly && (
            <button type="button" onClick={() => setOnlyAnomaly(false)} className="rounded-full bg-red-100 px-2.5 py-1 text-xs font-medium text-red-700">
              只看待確認 {stats.anyAnomaly} ✕
            </button>
          )}
        </div>
      </Card>

      <BatchAnomalyCard period={period} refreshKey={barReload + statementReload} onChanged={onSheetChanged} onPickEmployee={(id) => selectEmployee(id, "anomalies-error")} />

      <div className={`grid gap-4 ${rosterCollapsed ? "lg:grid-cols-[minmax(0,1fr)]" : "lg:grid-cols-[15rem_minmax(0,1fr)]"}`}>
        <aside className={`min-w-0 print:hidden ${rosterCollapsed ? "lg:hidden" : ""}`}>
          <div className="rounded-2xl border border-gray-200 bg-white lg:sticky lg:top-4">
            <button
              type="button"
              onClick={() => setRosterOpen((v) => !v)}
              aria-expanded={rosterOpen}
              className="flex w-full items-center justify-between px-3 py-2.5 text-left text-sm font-medium text-gray-800 lg:hidden"
            >
              <span className="min-w-0 truncate">
                員工清單（{visibleRoster.length}）
                {selectedRow ? `・${selectedRow.empNo ? `${selectedRow.empNo} ` : ""}${selectedRow.name}` : ""}
              </span>
              <span aria-hidden>{rosterOpen ? "▴" : "▾"}</span>
            </button>
            <div className={rosterOpen ? "block" : "hidden lg:block"}>
              <div className="border-t border-gray-100 p-2 lg:border-t-0">
                <div className="mb-2 flex rounded-md bg-gray-100 p-0.5 text-xs" role="group" aria-label="清單範圍">
                  <button
                    type="button"
                    aria-pressed={effectiveTodoOnly}
                    onClick={() => { setTodoOnly(true); setStatus(""); setOnlyAnomaly(false); }}
                    className={`flex-1 rounded px-2 py-1 ${effectiveTodoOnly ? "bg-white font-medium text-gray-900 shadow-sm" : "text-gray-500"}`}
                  >
                    需處理 {todo.todo}
                  </button>
                  <button
                    type="button"
                    aria-pressed={!todoOnly && !status && !onlyAnomaly}
                    onClick={() => { setTodoOnly(false); setStatus(""); setOnlyAnomaly(false); }}
                    className={`flex-1 rounded px-2 py-1 ${!todoOnly && !status && !onlyAnomaly ? "bg-white font-medium text-gray-900 shadow-sm" : "text-gray-500"}`}
                  >
                    全部 {todo.people}
                  </button>
                </div>
                <input
                  type="search"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="輸入工號、姓名搜尋"
                  aria-label="搜尋員工"
                  className="w-full rounded-md border border-gray-300 px-3 py-1.5 text-sm focus:border-gray-400 focus:outline-none"
                />
                <div className="mt-1 hidden items-center justify-between px-1 lg:flex">
                  <p className="text-xs text-gray-400">共 {visibleRoster.length} 人</p>
                  <button type="button" onClick={toggleRosterCollapsed} className="rounded px-1.5 py-0.5 text-xs text-gray-500 hover:bg-gray-100" aria-label="收合員工清單">
                    收合 ◂
                  </button>
                </div>
              </div>
              <div className="max-h-[60vh] overflow-y-auto border-t border-gray-100 lg:max-h-[calc(100vh-12rem)]">
                {loading && sheets.length === 0 ? (
                  <p className="px-3 py-6 text-center text-sm text-gray-500">載入中…</p>
                ) : effectiveTodoOnly && visibleRoster.length === 0 && todo.people > 0 ? (
                  <p className="px-3 py-6 text-center text-sm text-gray-500">都處理完了 ✓<br />切到「全部」可看所有人</p>
                ) : (
                  <EmployeeRoster
                    rows={visibleRoster}
                    selectedId={employeeId}
                    onSelect={selectEmployee}
                    deptName={(id) => (id ? (deptNameById.get(id) ?? null) : null)}
                  />
                )}
              </div>
            </div>
          </div>
        </aside>

        <div className="min-w-0 space-y-4">
          {employeeId && (
            <div className="flex flex-wrap items-center gap-2 print:hidden">
              {rosterCollapsed && (
                <button type="button" onClick={toggleRosterCollapsed} className="rounded-md border border-gray-300 bg-white px-3 py-1.5 text-sm text-gray-700 hover:bg-gray-50">
                  ▸ 員工清單（{visibleRoster.length}）
                </button>
              )}
              <span className="text-sm font-medium text-gray-900">
                {selectedRow ? `${selectedRow.empNo ? `${selectedRow.empNo} · ` : ""}${selectedRow.name}` : ""}
              </span>
              {(() => {
                const idx = visibleRoster.findIndex((r) => r.employeeId === employeeId);
                const prev = idx > 0 ? visibleRoster[idx - 1] : null;
                const next = idx >= 0 && idx < visibleRoster.length - 1 ? visibleRoster[idx + 1] : null;
                return (
                  <span className="ml-auto flex gap-1.5">
                    <button type="button" disabled={!prev} onClick={() => prev && selectEmployee(prev.employeeId)} className="rounded-md border border-gray-300 bg-white px-3 py-1.5 text-sm text-gray-700 disabled:opacity-40">
                      ◂ 上一位{prev ? ` ${prev.name}` : ""}
                    </button>
                    <button type="button" disabled={!next} onClick={() => next && selectEmployee(next.employeeId)} className="rounded-md border border-gray-300 bg-white px-3 py-1.5 text-sm text-gray-700 disabled:opacity-40">
                      下一位{next ? ` ${next.name}` : ""} ▸
                    </button>
                  </span>
                );
              })()}
            </div>
          )}
          {employeeId ? (
            <>
              <SheetReviewBar
                key={`${employeeId}-${period}`}
                sheetId={selectedSheet?.id ?? null}
                listLoading={loading && !selectedSheet}
                reloadKey={barReload}
                onChanged={onSheetChanged}
                onPrintSheet={printSheet}
              />
              <div className="statement-print-area">
                <EmployeeStatementsPanel
                  key={employeeId}
                  employeeId={employeeId}
                  kind="attendance"
                  live
                  period={period}
                  reloadKey={statementReload}
                  onLoaded={onStatementLoaded}
                />
              </div>
            </>
          ) : (
            <Card className="print:hidden">
              <p className="py-8 text-center text-sm text-gray-500">
                點左邊的人看明細與簽核；無異常的在上方一鍵核准就好。
              </p>
            </Card>
          )}
        </div>
      </div>
    </div>
  );
}

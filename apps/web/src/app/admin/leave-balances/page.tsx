"use client";

import { Suspense, useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import { StickyTableScroll } from "@/components/StickyTableScroll";
import { Card, PrimaryButton, ErrorText, Empty, Segmented, inputCls, labelCls } from "@/components/admin-ui";
import { CollapsibleCard } from "@/components/CollapsibleCard";
import { useSearchParams } from "next/navigation";
import { LeaveExpiryPanel } from "./_expiry";
import { LeaveOverviewPanel } from "./_overview";
import {
  getDepartments,
  getEmployees,
  getLeaveBalancesAdmin,
  getLeaveTypes,
  getRequests,
  type Department,
  type Employee,
  type LeaveBalance,
  type LeaveRequest,
  type LeaveType,
} from "@/lib/admin-api";
import { TAIPEI_TZ, fmtHm, localDateKey, todayKey } from "@/lib/ess-format";
import {
  ANNUAL_GRANT_SKIP_REASONS as SKIP_REASONS,
  balancePeriodLabel,
  balanceSourceClass,
  balanceSourceLabel,
  putLeaveBalance,
  runAnnualGrant,
  type AnnualGrantEntry,
  type AnnualGrantResult,
} from "@/lib/leave-balances-api";
import { formatLeaveDuration, formatLeaveRemaining, leaveHoursInputHint } from "@/lib/leave-duration";
import {
  downloadEmployeeLeaveRegister,
  getEmployeeLeaveRegister,
  type EmployeeLeaveRegister,
} from "@/lib/leave-register-api";
import { sheet } from "@/lib/sheet-styles";

import { EmployeeCombobox } from "@/components/EmployeeCombobox";
import { columnHasData } from "@/lib/visible-columns";
import { batchGrantTargets, employedInPeriod, employeeStatusNote, pickableEmployees } from "@/lib/employee-status";
const yearNow = new Date().getFullYear();
// 2026-10-27：預設改為「剩餘總覽」（一人一列、欄＝假別）；舊的一桶一列表格保留為「餘額明細」，避免功能消失。
const tabs = [
  { id: "overview", label: "剩餘總覽" },
  { id: "expiry", label: "特休到期" },
  { id: "special", label: "特殊假" },
  { id: "query", label: "餘額明細" },
  { id: "register", label: "請假表" },
  { id: "grant", label: "年度給假" },
] as const;

type TabId = (typeof tabs)[number]["id"];


// useSearchParams 需要 Suspense 邊界（next build 的 CSR bailout 規則）。
export default function LeaveBalancesPage() {
  return (
    <Suspense fallback={<Empty>載入中…</Empty>}>
      <LeaveBalancesContent />
    </Suspense>
  );
}

function LeaveBalancesContent() {
  const searchParams = useSearchParams();
  const [activeTab, setActiveTab] = useState<TabId>(() => tabs.find((tab) => tab.id === searchParams?.get("tab"))?.id ?? "overview");
  const [departments, setDepartments] = useState<Department[]>([]);
  const [deptId, setDeptId] = useState("");
  const [nameQuery, setNameQuery] = useState("");
  const [employees, setEmployees] = useState<Employee[]>([]);
  const [leaveTypes, setLeaveTypes] = useState<LeaveType[]>([]);
  const [balances, setBalances] = useState<LeaveBalance[]>([]);
  // 1 天 ＝ 幾小時（規則參數 payroll.dailyRegularHours，API 隨 /leave-balances 回；缺席用 8）。只用在顯示，
  // 資料與輸入仍是小時。年度請假表與年度給假結果各自帶自己的 dailyRegularHours，見下面。
  const [hoursPerDay, setHoursPerDay] = useState<number | undefined>(undefined);
  const [leaveRequests, setLeaveRequests] = useState<LeaveRequest[]>([]);
  const [leaveRegister, setLeaveRegister] = useState<EmployeeLeaveRegister | null>(null);
  const [employeeId, setEmployeeId] = useState("");
  // 內頁「返回」帶 ?year= 回來時沿用同一年度。
  const [year, setYear] = useState(() => {
    const y = Number(searchParams?.get("year"));
    return Number.isInteger(y) && y >= 2000 && y <= 2100 ? y : yearNow;
  });
  const [editEmployeeId, setEditEmployeeId] = useState("");
  const [editLeaveTypeId, setEditLeaveTypeId] = useState("");
  const [entitled, setEntitled] = useState("");
  const [deferred, setDeferred] = useState("");
  const [periodStart, setPeriodStart] = useState("");
  const [periodEnd, setPeriodEnd] = useState("");
  const [batchAll, setBatchAll] = useState(false);
  // 「手動給假 / 調整」整張可收放；開合由這裡管，才能在收起時把 error 顯示在卡片外（error 同時是載入失敗的唯一出口）。
  const [manualOpen, setManualOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  // 週年制年度給假（W1）：先 dryRun 預覽、核對清單後才正式執行。
  const [grantAsOf, setGrantAsOf] = useState(() => todayKey(TAIPEI_TZ));
  const [grantMigrate, setGrantMigrate] = useState(false);
  /** 還有幾列舊的曆年列可以搬；0＝不顯示那個選項。 */
  const [migratable, setMigratable] = useState(0);
  /** 上面那個查詢的狀態；沒查完或失敗時不能預覽也不能執行（可能漏掉要搬的列）。 */
  const [migrateCheck, setMigrateCheck] = useState<"loading" | "ok" | "error">("loading");
  const [migrateError, setMigrateError] = useState("");
  const [migrateRetry, setMigrateRetry] = useState(0);
  const [grantBusy, setGrantBusy] = useState(false);
  const [grantPreview, setGrantPreview] = useState<AnnualGrantResult | null>(null);
  /** 目前這份預覽用的參數；正式執行一律沿用，寫入的才會是核對過的那一份。 */
  const [grantPreviewParams, setGrantPreviewParams] = useState<{ asOf: string; migrate: boolean } | null>(null);
  const [grantDone, setGrantDone] = useState<AnnualGrantResult | null>(null);
  const [grantError, setGrantError] = useState<string | null>(null);

  const names = useMemo(() => {
    const employeeMap = new Map(employees.map((employee) => [employee.id, employee.emp_no ? `${employee.emp_no} · ${employee.name}` : employee.name]));
    const leaveTypeMap = new Map(leaveTypes.map((leaveType) => [leaveType.id, leaveType.name]));
    return { employeeMap, leaveTypeMap };
  }, [employees, leaveTypes]);

  const specialLeaveTypeIds = useMemo(() => {
    return new Set(
      leaveTypes
        .filter((leaveType) => /特|補|婚|喪|病|公|產|陪產|家庭|生理/.test(leaveType.name))
        .map((leaveType) => leaveType.id),
    );
  }, [leaveTypes]);

  const specialRequests = useMemo(() => {
    return leaveRequests.filter((request) => {
      if (request.kind !== "leave") return false;
      if (employeeId && request.employee_id !== employeeId) return false;
      const requestYear = new Date(request.start_at).getFullYear();
      if (requestYear !== year) return false;
      if (specialLeaveTypeIds.size === 0) return true;
      return !!request.leave_type_id && specialLeaveTypeIds.has(request.leave_type_id);
    });
  }, [employeeId, leaveRequests, specialLeaveTypeIds, year]);
  /** 有資料才顯示（2026-12 業主）：整批特殊假都沒填原因就隱藏「原因」欄，部分沒填留白。 */
  const showSpecialReason = columnHasData(specialRequests, (r) => r.reason);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [balanceRes, employeeRes, leaveTypeRes, requestRes, registerRes] = await Promise.all([
        getLeaveBalancesAdmin({ employeeId: employeeId || undefined, year }),
        getEmployees(),
        getLeaveTypes(),
        getRequests({ kind: "leave", employeeId: employeeId || undefined, from: `${year}-01-01`, to: `${year}-12-31` }),
        activeTab === "register" && employeeId
          ? getEmployeeLeaveRegister({ employeeId, year })
          : Promise.resolve(null),
      ]);
      setBalances(balanceRes.balances);
      setHoursPerDay(balanceRes.dailyRegularHours);
      setEmployees(employeeRes.employees);
      setLeaveTypes(leaveTypeRes.leaveTypes);
      setLeaveRequests(requestRes.requests);
      setLeaveRegister(registerRes);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "載入假別時數失敗");
    } finally {
      setLoading(false);
    }
  }, [activeTab, employeeId, year]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    // 單位清單只用於總覽篩選；讀不到不擋頁面。
    getDepartments()
      .then((r) => setDepartments(r.departments))
      .catch(() => setDepartments([]));
  }, []);

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    setMessage(null);
    setError(null);
    if (!editLeaveTypeId || !entitled) {
      setError("請選擇假別並輸入可用時數");
      return;
    }
    if (!batchAll && !editEmployeeId) {
      setError("請選擇員工，或啟用全員批次給假");
      return;
    }
    try {
      // 全員批次給假只套用在職員工（以套用期間判斷；留白＝該年度），離職者略過並顯示人數。
      const batch = batchAll
        ? batchGrantTargets(employees, periodStart || `${year}-01-01`, periodEnd || `${year}-12-31`)
        : null;
      const targetEmployeeIds = batch ? batch.targets.map((employee) => employee.id) : [editEmployeeId];
      for (const targetEmployeeId of targetEmployeeIds) {
        await putLeaveBalance({
          employeeId: targetEmployeeId,
          leaveTypeId: editLeaveTypeId,
          year,
          entitled: Number(entitled),
          deferred: deferred ? Number(deferred) : undefined,
          // 期間留白＝沿用曆年（該年 1/1～12/31）；填了就是手調某一段週年期。
          periodStart: periodStart || undefined,
          periodEnd: periodEnd || undefined,
        });
      }
      setMessage(
        batch
          ? `已批次給假 ${targetEmployeeIds.length} 人${batch.skipped.length > 0 ? `（略過已離職 ${batch.skipped.length} 人）` : ""}`
          : "假別時數已儲存",
      );
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "儲存失敗");
    }
  }

  // 有沒有舊曆年列可搬：用同一支預覽（dryRun，只算不寫）問後端，沒有就不顯示選項。執行完也重查一次。
  useEffect(() => {
    if (activeTab !== "grant") return;
    let stale = false;
    setMigratable(0);
    setMigrateCheck("loading");
    runAnnualGrant({ asOf: grantAsOf || undefined, dryRun: true, migrate: true })
      .then((r) => {
        if (stale) return;
        setMigratable(r.migrated.length);
        setMigrateCheck("ok");
      })
      .catch((err) => {
        if (stale) return;
        setMigrateError(err instanceof Error ? err.message : "查詢失敗");
        setMigrateCheck("error");
      });
    return () => {
      stale = true;
    };
  }, [activeTab, grantAsOf, grantDone, migrateRetry]);

  /** 換了基準日或搬遷選項：舊的預覽不能再拿來執行。 */
  function clearGrantResult() {
    setGrantPreview(null);
    setGrantPreviewParams(null);
    setGrantDone(null);
    setGrantError(null);
  }

  /** dryRun=true 只算不寫；dryRun=false 才真的發放／搬遷。 */
  async function runGrant(dryRun: boolean) {
    if (migrateCheck !== "ok" || (!dryRun && !grantPreviewParams)) return;
    setGrantBusy(true);
    if (dryRun) clearGrantResult();
    else setGrantError(null);
    try {
      if (dryRun) {
        const migrate = grantMigrate && migratable > 0;
        const result = await runAnnualGrant({ asOf: grantAsOf || undefined, dryRun, migrate });
        setGrantPreview(result);
        setGrantPreviewParams({ asOf: result.asOf, migrate });
      } else {
        const result = await runAnnualGrant({ ...grantPreviewParams!, dryRun });
        clearGrantResult();
        setGrantDone(result);
        setGrantMigrate(false);
        await load();
      }
    } catch (err) {
      setGrantError(err instanceof Error ? err.message : "年度給假失敗");
    } finally {
      setGrantBusy(false);
    }
  }

  const grantShown = grantDone ?? grantPreview;
  const grantRows: AnnualGrantEntry[] = grantShown
    ? [...grantShown.granted, ...grantShown.migrated, ...grantShown.skipped]
    : [];
  // 年度請假表自己帶 dailyRegularHours（也是這一欄「1日 = N小時」的來源），年度給假結果也是；時數以外的都用上面 /leave-balances 回的。
  const registerPerDay = leaveRegister?.register.dailyRegularHours;
  const grantPerDay = grantShown?.dailyRegularHours;

  return (
    <>
      <Segmented<TabId>
        aria-label="假別時數管理檢視"
        options={tabs.map((tab) => ({ value: tab.id, label: tab.label }))}
        value={activeTab}
        onChange={setActiveTab}
        className="w-full md:w-auto"
      />

      {activeTab === "expiry" ? <LeaveExpiryPanel /> : (
      <Card>
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-4">
          <div>
            <label className={labelCls}>年度</label>
            <input type="number" className={inputCls} value={year} onChange={(event) => setYear(Number(event.target.value))} />
            <p className="mt-1 text-xs text-gray-400">週年制下＝「期間與這一年重疊」的餘額桶</p>
          </div>
          {activeTab === "overview" ? (
            <>
              <div>
                <label className={labelCls}>單位</label>
                <select className={inputCls} value={deptId} onChange={(event) => setDeptId(event.target.value)}>
                  <option value="">全部單位</option>
                  {departments.map((department) => (
                    <option key={department.id} value={department.id}>{department.name}</option>
                  ))}
                </select>
              </div>
              <div className="sm:col-span-2">
                <label className={labelCls}>工號 / 姓名</label>
                <input
                  type="search"
                  className={inputCls}
                  placeholder="輸入姓名或工號篩選"
                  value={nameQuery}
                  onChange={(event) => setNameQuery(event.target.value)}
                />
              </div>
            </>
          ) : (
            <>
              <div className="sm:col-span-2">
                <label className={labelCls}>工號 / 姓名</label>
                <EmployeeCombobox
                  // 查歷史：在職者＋該年度仍在職的離職者（標「已離職」）。
                  options={employedInPeriod(employees, `${year}-01-01`, `${year}-12-31`, [employeeId]).map((employee) => ({ id: employee.id, label: names.employeeMap.get(employee.id) ?? employee.name, searchText: `${employee.emp_no ?? ""} ${employee.name}`, note: employeeStatusNote(employee) }))}
                  value={employeeId}
                  onChange={setEmployeeId}
                  emptyLabel="全部人員"
                  ariaLabel="工號 / 姓名"
                />
              </div>
              <div className="flex items-end">
                <PrimaryButton onClick={() => void load()}>搜尋</PrimaryButton>
              </div>
            </>
          )}
        </div>
      </Card>
      )}

      {activeTab === "overview" && (
        <LeaveOverviewPanel year={year} departments={departments} deptId={deptId} q={nameQuery} />
      )}

      {activeTab === "special" && (
        <Card>
          <h2 className="mb-4 text-sm font-medium text-gray-500">特殊假確認（{specialRequests.length} 筆）</h2>
          {loading ? (
            <Empty>載入中…</Empty>
          ) : specialRequests.length === 0 ? (
            <Empty>查無特殊假申請</Empty>
          ) : (
            <StickyTableScroll>
              <table className="w-full text-left text-sm">
                <thead>
                  <tr className="border-b border-gray-200 text-xs text-gray-500">
                    <th className="py-2 pr-4">申請人</th>
                    <th className="py-2 pr-4">假別</th>
                    <th className="py-2 pr-4">期間</th>
                    <th className="py-2 pr-4">時數</th>
                    {showSpecialReason && <th className="py-2 pr-4">原因</th>}
                    <th className="py-2">狀態</th>
                  </tr>
                </thead>
                <tbody>
                  {specialRequests.map((request) => (
                    <tr key={request.id} className="border-b border-gray-50">
                      <td className="py-2 pr-4 font-medium text-gray-800">
                        {names.employeeMap.get(request.employee_id) ?? request.employee_id.slice(0, 8)}
                      </td>
                      <td className="py-2 pr-4">{request.leave_type_id ? names.leaveTypeMap.get(request.leave_type_id) : "未指定"}</td>
                      {/* 請假可以只請幾個小時、多日也可從中途開始／請到中途 → 期間要帶時間（當地時區） */}
                      <td className="py-2 pr-4">
                        {localDateKey(request.start_at)} {fmtHm(request.start_at)} → {localDateKey(request.end_at)} {fmtHm(request.end_at)}
                      </td>
                      <td className="py-2 pr-4 whitespace-nowrap">{formatLeaveDuration(request.hours, hoursPerDay)}</td>
                      {showSpecialReason && <td className="py-2 pr-4">{request.reason ?? ""}</td>}
                      <td className="py-2">{request.status}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </StickyTableScroll>
          )}
        </Card>
      )}

      {activeTab === "query" && (
        <Card>
          <h2 className="mb-1 text-sm font-medium text-gray-500">餘額明細（一個餘額桶一列，共 {balances.length} 列）</h2>
          <p className="mb-4 text-xs text-gray-400">要看每個人各假別剩多少，請用「剩餘總覽」；要手動增減時數，請在總覽點員工進內頁。</p>
          {loading ? (
            <Empty>載入中…</Empty>
          ) : balances.length === 0 ? (
            <Empty>查無資料</Empty>
          ) : (
            <StickyTableScroll>
              <table className="w-full text-left text-sm">
                <thead>
                  <tr className="border-b border-gray-200 text-xs text-gray-500">
                    <th className="py-2 pr-4">姓名</th>
                    <th className="py-2 pr-4">期間</th>
                    <th className="py-2 pr-4">來源</th>
                    <th className="py-2 pr-4">假別</th>
                    <th className="py-2 pr-4">本期給假</th>
                    <th className="py-2 pr-4">遞延</th>
                    <th className="py-2 pr-4">已用</th>
                    <th className="py-2">剩餘</th>
                  </tr>
                </thead>
                <tbody>
                  {balances.map((balance) => {
                    const available = Number(balance.entitled) + Number(balance.deferred) - Number(balance.used);
                    return (
                      <tr key={balance.id} className="border-b border-gray-50">
                        <td className="py-2 pr-4 font-medium text-gray-800">
                          {names.employeeMap.get(balance.employee_id) ?? balance.employee_id.slice(0, 8)}
                        </td>
                        <td className="py-2 pr-4 whitespace-nowrap">{balancePeriodLabel(balance)}</td>
                        <td className="py-2 pr-4">
                          <span
                            className={`rounded-full px-2 py-0.5 text-xs ${balanceSourceClass(balance.source)}`}
                            title={balance.note ?? undefined}
                          >
                            {balanceSourceLabel(balance.source)}
                          </span>
                        </td>
                        <td className="py-2 pr-4">{names.leaveTypeMap.get(balance.leave_type_id) ?? balance.leave_type_id.slice(0, 8)}</td>
                        <td className="py-2 pr-4 whitespace-nowrap">{formatLeaveDuration(Number(balance.entitled), hoursPerDay)}</td>
                        <td className="py-2 pr-4 whitespace-nowrap">{formatLeaveDuration(Number(balance.deferred), hoursPerDay)}</td>
                        <td className="py-2 pr-4 whitespace-nowrap">{formatLeaveDuration(Number(balance.used), hoursPerDay)}</td>
                        <td className="py-2 whitespace-nowrap">{formatLeaveRemaining(available, hoursPerDay)}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </StickyTableScroll>
          )}
        </Card>
      )}

      {activeTab === "register" && (
        <Card>
          <div className="mb-4 flex flex-wrap items-start justify-between gap-3">
            <div>
              <h2 className="text-sm font-medium text-gray-700">年度請假表</h2>
              {leaveRegister && (
                <p className="mt-1 text-xs text-gray-500">
                  {leaveRegister.employee.empNo ? `${leaveRegister.employee.empNo} · ` : ""}
                  {leaveRegister.employee.name}　到職日：{leaveRegister.employee.hireDate || "未填"}　
                  1日 = {leaveRegister.register.dailyRegularHours}小時
                </p>
              )}
            </div>
            {leaveRegister && (
              <button
                type="button"
                className="rounded-xl border border-gray-200 px-4 py-2 text-sm text-gray-700 disabled:opacity-40"
                onClick={() => void downloadEmployeeLeaveRegister({
                  employeeId: leaveRegister.employee.id,
                  year,
                  employeeName: leaveRegister.employee.name,
                })}
              >
                匯出 Excel
              </button>
            )}
          </div>
          {loading ? (
            <Empty>載入中…</Empty>
          ) : !employeeId ? (
            <Empty>請先選擇員工，再查看年度請假表</Empty>
          ) : !leaveRegister ? (
            <Empty>查無員工資料</Empty>
          ) : (
            <div className={sheet.frame}>
              <table className={`min-w-full ${sheet.table}`}>
                <thead>
                  <tr>
                    <th className={sheet.th}>月份</th>
                    {leaveRegister.register.leaveTypes.map((type) => (
                      <th key={type.id} className={sheet.th}>{type.name}</th>
                    ))}
                    <th className={sheet.th}>合計</th>
                  </tr>
                </thead>
                <tbody>
                  {leaveRegister.register.months.map((month) => (
                    <tr key={month.month} className={sheet.row}>
                      <td className={`${sheet.td} text-center`}>{month.month}月</td>
                      {leaveRegister.register.leaveTypes.map((type) => (
                        <td key={type.id} className={`${sheet.td} text-center tabular-nums whitespace-nowrap`}>
                          {formatLeaveDuration(month.hoursByType[type.id] ?? 0, registerPerDay)}
                        </td>
                      ))}
                      <td className={`${sheet.td} text-center font-medium tabular-nums whitespace-nowrap`}>
                        {formatLeaveDuration(month.totalHours, registerPerDay)}
                      </td>
                    </tr>
                  ))}
                  <tr className={sheet.totalRow}>
                    <td className={`${sheet.td} text-center`}>總計</td>
                    {leaveRegister.register.leaveTypes.map((type) => (
                      <td key={type.id} className={`${sheet.td} text-center tabular-nums whitespace-nowrap`}>
                        {formatLeaveDuration(leaveRegister.register.totals.hoursByType[type.id] ?? 0, registerPerDay)}
                      </td>
                    ))}
                    <td className={`${sheet.td} text-center tabular-nums whitespace-nowrap`}>
                      {formatLeaveDuration(leaveRegister.register.totals.totalHours, registerPerDay)}
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
          )}
        </Card>
      )}

      {activeTab === "grant" && (
        <>
          <Card>
            <h2 className="mb-1 text-sm font-medium text-gray-500">特休週年制 · 年度給假</h2>
            <p className="mb-4 text-xs text-gray-400">
              依每個人的到職日週年期間與年資表（規則參數 → 特休）自動發放；已有本期餘額桶的人會自動跳過。
              先「預覽」核對清單，確認無誤再「正式執行」。
            </p>
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-4">
              <div>
                <label className={labelCls}>基準日</label>
                <input type="date" className={inputCls} value={grantAsOf} disabled={grantBusy} onChange={(event) => { setGrantAsOf(event.target.value); clearGrantResult(); }} />
              </div>
              {migratable > 0 && (
                <label className="flex items-end gap-2 pb-2 text-sm text-gray-600 sm:col-span-2">
                  <input type="checkbox" checked={grantMigrate} disabled={grantBusy} onChange={(event) => { setGrantMigrate(event.target.checked); clearGrantResult(); }} />
                  同時把 {migratable} 人舊的曆年列搬成週年期（上線一次性）
                </label>
              )}
              <div className="flex items-end gap-2">
                <PrimaryButton onClick={() => void runGrant(true)} disabled={grantBusy || migrateCheck !== "ok"}>
                  {grantBusy ? "處理中…" : migrateCheck === "loading" ? "檢查中…" : "預覽"}
                </PrimaryButton>
                <button
                  type="button"
                  className="rounded-xl border border-gray-200 px-4 py-2 text-sm text-gray-700 disabled:opacity-40"
                  disabled={grantBusy || !grantPreview || migrateCheck !== "ok"}
                  onClick={() => void runGrant(false)}
                >
                  正式執行
                </button>
              </div>
            </div>
            {migrateCheck === "error" && (
              <p className="mt-3 text-sm text-amber-700">
                查不到有沒有舊的曆年列要搬，暫時不能預覽與執行（{migrateError}）。
                <button type="button" className="ml-2 underline" onClick={() => setMigrateRetry((n) => n + 1)}>再查一次</button>
              </p>
            )}
            {grantError && <div className="mt-3"><ErrorText>{grantError}</ErrorText></div>}
            {grantShown && (
              <div className="mt-4">
                <p className={`text-sm ${grantShown.dryRun ? "text-amber-600" : "text-green-600"}`}>
                  {grantShown.dryRun ? "預覽（尚未寫入）" : "已執行"}：基準日 {grantShown.asOf}、
                  假別 {grantShown.leaveTypeCode}、每日工時 {grantShown.dailyRegularHours} 小時、
                  新增 {grantShown.granted.length}、搬遷 {grantShown.migrated.length}、跳過 {grantShown.skipped.length}
                  {grantShown.basis === "calendar" && "（規則目前是曆年制，不會自動發放）"}
                </p>
                <StickyTableScroll className="mt-3">
                  <table className="w-full text-left text-sm">
                    <thead>
                      <tr className="border-b border-gray-200 text-xs text-gray-500">
                        <th className="py-2 pr-4">姓名</th>
                        <th className="py-2 pr-4">到職日</th>
                        <th className="py-2 pr-4">週年期間</th>
                        <th className="py-2 pr-4">年資（月）</th>
                        <th className="py-2 pr-4">給假</th>
                        <th className="py-2">結果</th>
                      </tr>
                    </thead>
                    <tbody>
                      {grantRows.map((row) => (
                        <tr key={`${row.employeeId}-${row.action}`} className="border-b border-gray-50">
                          <td className="py-2 pr-4 font-medium text-gray-800">
                            {row.empNo ? `${row.empNo} · ${row.name}` : row.name}
                          </td>
                          <td className="py-2 pr-4 whitespace-nowrap">{row.hireDate || "—"}</td>
                          <td className="py-2 pr-4 whitespace-nowrap">
                            {row.periodStart && row.periodEnd ? `${row.periodStart} ～ ${row.periodEnd}` : "—"}
                          </td>
                          <td className="py-2 pr-4">{row.seniorityMonths}</td>
                          <td className="py-2 pr-4 whitespace-nowrap">{formatLeaveDuration(row.entitledHours, grantPerDay)}</td>
                          <td className="py-2">
                            {row.action === "granted" && <span className="text-green-700">新增</span>}
                            {row.action === "migrated" && (
                              <span className="text-amber-700">
                                由曆年 {row.fromYear} 搬遷（已用 {formatLeaveDuration(row.usedHours, grantPerDay)}）
                              </span>
                            )}
                            {row.action === "skipped" && (
                              <span className="text-gray-500">跳過 · {SKIP_REASONS[row.reason ?? ""] ?? row.reason}</span>
                            )}
                          </td>
                        </tr>
                      ))}
                      {grantRows.length === 0 && (
                        <tr>
                          <td colSpan={6} className="py-3 text-gray-400">沒有符合條件的員工（需在職且有到職日）</td>
                        </tr>
                      )}
                    </tbody>
                  </table>
                </StickyTableScroll>
              </div>
            )}
          </Card>

          <CollapsibleCard
            title="手動給假 / 調整"
            hint="期間留白＝上方「年度」的 1/1～12/31（事假、病假類照員工自己的年度）；要調某一段週年期就填期間起日（迄日留白＝起日 + 1 年 − 1 天）。"
            open={manualOpen}
            onOpenChange={setManualOpen}
          >
            <form onSubmit={onSubmit} className="grid grid-cols-1 gap-4 sm:grid-cols-5">
              <div>
                <label className={labelCls}>員工</label>
                <EmployeeCombobox
                  options={pickableEmployees(employees, [editEmployeeId]).map((employee) => ({ id: employee.id, label: names.employeeMap.get(employee.id) ?? employee.name, searchText: `${employee.emp_no ?? ""} ${employee.name}`, note: employeeStatusNote(employee) }))}
                  value={editEmployeeId}
                  onChange={setEditEmployeeId}
                  emptyLabel="請選擇"
                  disabled={batchAll}
                  ariaLabel="員工"
                />
              </div>
              <div>
                <label className={labelCls}>假別</label>
                <select className={inputCls} value={editLeaveTypeId} onChange={(event) => setEditLeaveTypeId(event.target.value)}>
                  <option value="">請選擇</option>
                  {leaveTypes.map((leaveType) => (
                    <option key={leaveType.id} value={leaveType.id}>{leaveType.name}</option>
                  ))}
                </select>
              </div>
              <div>
                <label className={labelCls}>本期給假時數</label>
                <input type="number" step="0.5" className={inputCls} value={entitled} onChange={(event) => setEntitled(event.target.value)} />
                <p className="mt-1 text-xs text-gray-400">{leaveHoursInputHint(entitled, hoursPerDay)}</p>
              </div>
              <div>
                <label className={labelCls}>遞延時數</label>
                <input type="number" step="0.5" className={inputCls} value={deferred} onChange={(event) => setDeferred(event.target.value)} />
                <p className="mt-1 text-xs text-gray-400">{leaveHoursInputHint(deferred, hoursPerDay)}</p>
              </div>
              <div className="flex items-end">
                <PrimaryButton type="submit">儲存</PrimaryButton>
              </div>
              <div>
                <label className={labelCls}>期間起日（選填）</label>
                <input type="date" className={inputCls} value={periodStart} onChange={(event) => setPeriodStart(event.target.value)} />
              </div>
              <div>
                <label className={labelCls}>期間迄日（選填）</label>
                <input type="date" className={inputCls} value={periodEnd} onChange={(event) => setPeriodEnd(event.target.value)} />
              </div>
              <label className="flex items-center gap-2 text-sm text-gray-600 sm:col-span-5">
                <input type="checkbox" checked={batchAll} onChange={(event) => setBatchAll(event.target.checked)} />
                套用給全部員工
              </label>
            </form>
            {message && <p className="mt-3 text-sm text-green-600">{message}</p>}
            {error && <div className="mt-3"><ErrorText>{error}</ErrorText></div>}
          </CollapsibleCard>
          {/* 收起時錯誤（含載入失敗）不能被藏住：改顯示在卡片下方。 */}
          {!manualOpen && error ? <ErrorText>{error}</ErrorText> : null}
        </>
      )}
    </>
  );
}

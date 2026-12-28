"use client";

import { useLoadSeq } from "@/lib/use-load-seq";
import { apiErrorMessage } from "@/lib/api-client";
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { anomalyForExport, hasRealAnomaly } from "@/lib/attendance-anomaly";
import { Card, PrimaryButton, ErrorText, Empty, inputCls, labelCls } from "@/components/admin-ui";
import {
  getEmployees,
  getAttendanceDays,
  settleAttendance,
  type AttendanceDay,
  type Employee,
} from "@/lib/admin-api";
import { errorMessageOf } from "@/lib/period-closed";
import { StickyTableScroll } from "@/components/StickyTableScroll";
import { ListCount, ListCountFooter } from "@/components/ListCount";

import { EmployeeCombobox } from "@/components/EmployeeCombobox";
import { employedInPeriod, employeeStatusNote } from "@/lib/employee-status";
import { currentMonthTaipei } from "@/lib/current-month";
import { SETTLEMENT_STATUS_LABEL, filterBySettlement, settlementStatusOf, type SettlementStatus } from "@/lib/attendance-settlement";
import { DAY_TYPE_LABEL, dayTypeLabel } from "@/lib/overtime-approval";
const monthNow = currentMonthTaipei();

type DataType = "all" | "worked" | "late" | "overtime" | "night" | "anomaly";
type SettlementStatusFilter = "all" | SettlementStatus;

const dataTypeLabels: Record<DataType, string> = {
  all: "全部",
  worked: "有出勤",
  late: "遲到",
  overtime: "加班",
  night: "夜間",
  anomaly: "待確認",
};

function minutes(value: number) {
  const hours = Math.floor(value / 60);
  const mins = value % 60;
  return `${hours}時${mins}分`;
}

function monthRange(month: string) {
  const [year, monthNumber] = month.split("-").map(Number);
  const start = `${month}-01`;
  const end = new Date(Date.UTC(year, monthNumber, 0)).toISOString().slice(0, 10);
  return { start, end };
}

const defaultRange = monthRange(monthNow);

function downloadCsv(
  rows: AttendanceDay[],
  employeeName: Map<string, string>,
  options: {
    payrollMonth: string;
    dataType: DataType;
    cutoffDate: string;
    filenameSuffix: string;
  },
) {
  const header = [
    "薪資年月",
    "資料類型",
    "結算狀態",
    "截止日",
    "員工",
    "日期",
    "工作分鐘",
    "遲到分鐘",
    "加班分鐘",
    "夜間分鐘",
    "日別",
    "待確認",
  ];
  const csvRows = rows.map((row) => [
    options.payrollMonth,
    dataTypeLabels[options.dataType],
    SETTLEMENT_STATUS_LABEL[settlementStatusOf(row)],
    options.cutoffDate,
    employeeName.get(row.employee_id) ?? row.employee_id,
    row.work_date,
    row.worked_minutes,
    row.late_minutes,
    row.overtime_minutes,
    row.night_minutes,
    row.day_type ?? "",
    anomalyForExport(row.anomaly),
  ]);
  const csv = [header, ...csvRows]
    .map((row) => row.map((cell) => `"${String(cell).replaceAll("\"", "\"\"")}"`).join(","))
    .join("\n");
  const blob = new Blob([`\uFEFF${csv}`], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = `attendance-settlement-${options.filenameSuffix}.csv`;
  anchor.click();
  URL.revokeObjectURL(url);
}

export default function AttendanceSettlementPage() {
  const [employees, setEmployees] = useState<Employee[]>([]);
  const [rows, setRows] = useState<AttendanceDay[]>([]);
  const [employeeId, setEmployeeId] = useState("");
  const [payrollMonth, setPayrollMonth] = useState(monthNow);
  const [from, setFrom] = useState(defaultRange.start);
  const [to, setTo] = useState(defaultRange.end);
  const [dataType, setDataType] = useState<DataType>("all");
  const [settlementStatusFilter, setSettlementStatusFilter] = useState<SettlementStatusFilter>("all");
  const [dayType, setDayType] = useState("");
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [settling, setSettling] = useState(false);
  const settlingRef = useRef(false);

  const employeeName = useMemo(() => {
    const map = new Map<string, string>();
    for (const employee of employees) {
      map.set(employee.id, employee.emp_no ? `${employee.emp_no} · ${employee.name}` : employee.name);
    }
    return map;
  }, [employees]);

  const filteredRows = useMemo(() => {
    return filterBySettlement(rows, settlementStatusFilter).filter((row) => {
      if (dayType && row.day_type !== dayType) return false;
      if (dataType === "worked") return row.worked_minutes > 0;
      if (dataType === "late") return row.late_minutes > 0;
      if (dataType === "overtime") return row.overtime_minutes > 0;
      if (dataType === "night") return row.night_minutes > 0;
      if (dataType === "anomaly") return hasRealAnomaly(row.anomaly);
      return true;
    });
  }, [dataType, dayType, rows, settlementStatusFilter]);

  // 「只看異常 N 筆」＝點下去會看到的筆數：不套目前的資料類型（點了就會換成「異常」），其餘篩選照套。
  const anomalyCount = useMemo(() => {
    return filterBySettlement(rows, settlementStatusFilter).filter((row) => (!dayType || row.day_type === dayType) && hasRealAnomaly(row.anomaly)).length;
  }, [dayType, rows, settlementStatusFilter]);

  const beginLoad = useLoadSeq(employeeId, from, to);
  const load = useCallback(async () => {
    const isLatest = beginLoad();
    if (!isLatest()) return;
    setLoading(true);
    setRows([]);
    try {
      const res = await getAttendanceDays({
        employeeId: employeeId || undefined,
        from,
        to,
      });
      if (!isLatest()) return;
      setRows(res.attendanceDays);
      setLoadFailed(false);
      setError(null);
    } catch (err) {
      if (!isLatest()) return;
      setLoadFailed(true);
      setError(apiErrorMessage(err, "載入結算資料失敗"));
    } finally {
      if (isLatest()) setLoading(false);
    }
  }, [employeeId, from, to, beginLoad]);

  useEffect(() => {
    getEmployees().then((response) => setEmployees(response.employees)).catch(() => null);
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  /** 選月份就帶出整月起迄（仍可再改）。 */
  function onMonthChange(month: string) {
    if (!month) return;
    const range = monthRange(month);
    setPayrollMonth(month);
    setFrom(range.start);
    setTo(range.end);
    setMessage(null);
  }

  async function onSettle(event: FormEvent) {
    event.preventDefault();
    if (settlingRef.current) return;
    if (from.slice(0, 7) !== to.slice(0, 7)) {
      setError("一次只能結算同一個月，請調整起迄日期");
      return;
    }
    settlingRef.current = true;
    setSettling(true);
    setMessage(null);
    setError(null);
    try {
      const res = await settleAttendance({ employeeId: employeeId || undefined, from, to });
      // 特休出勤日補休帳對帳提醒（凍結沒動帳／補休餘額為負）：接在成功訊息後面，HR 也會收到站內通知。
      const warnings = res.warnings ?? [];
      setMessage(warnings.length > 0 ? `已結算 ${res.settled} 筆出勤日。⚠ ${warnings.join("；")}` : `已結算 ${res.settled} 筆出勤日`);
      await load();
    } catch (err) {
      // 結算區間碰到已發薪鎖定的月份 → 409 period_closed →「YYYY-MM 已結算，請洽管理者」。
      setError(errorMessageOf(err, "結算失敗"));
    } finally {
      settlingRef.current = false;
      setSettling(false);
    }
  }

  function downloadFilteredRows() {
    downloadCsv(filteredRows, employeeName, {
      payrollMonth,
      dataType,
      cutoffDate: to,
      filenameSuffix: `${payrollMonth}-${dataType}`,
    });
  }

  function downloadAllRows() {
    downloadCsv(rows, employeeName, {
      payrollMonth,
      dataType: "all",
      cutoffDate: to,
      filenameSuffix: `${payrollMonth}-all`,
    });
  }

  return (
    <>
      <Card>
        <form onSubmit={onSettle} className="space-y-4">
          <div className="grid grid-cols-1 gap-4 lg:grid-cols-4">
            <div>
              <label className={labelCls}>薪資年月</label>
              <div className="flex gap-2">
                <input type="month" className={inputCls} value={payrollMonth} onChange={(event) => onMonthChange(event.target.value)} />
              </div>
            </div>
            <div className="lg:col-span-2">
              <label className={labelCls}>工號 / 姓名</label>
              <EmployeeCombobox
                // 查歷史：在職者＋查詢區間仍在職的離職者（標「已離職」）。
                options={employedInPeriod(employees, from, to, [employeeId]).map((employee) => ({ id: employee.id, label: employeeName.get(employee.id) ?? employee.name, searchText: `${employee.emp_no ?? ""} ${employee.name}`, note: employeeStatusNote(employee) }))}
                value={employeeId}
                onChange={setEmployeeId}
                emptyLabel="全部人員"
                ariaLabel="工號 / 姓名"
              />
            </div>
            <div>
              <label className={labelCls}>結算日期（起）</label>
              <input type="date" className={inputCls} value={from} onChange={(event) => setFrom(event.target.value)} />
            </div>
            <div>
              <label className={labelCls}>結算日期（迄）</label>
              <input type="date" className={inputCls} value={to} onChange={(event) => setTo(event.target.value)} />
            </div>
            <div>
              <label className={labelCls}>資料類型</label>
              <select className={inputCls} value={dataType} onChange={(event) => setDataType(event.target.value as typeof dataType)}>
                <option value="all">全部</option>
                <option value="worked">有出勤</option>
                <option value="late">遲到</option>
                <option value="overtime">加班</option>
                <option value="night">夜間</option>
                <option value="anomaly">待確認</option>
              </select>
            </div>
            <div>
              <label className={labelCls}>結算狀態</label>
              <select
                className={inputCls}
                value={settlementStatusFilter}
                onChange={(event) => setSettlementStatusFilter(event.target.value as SettlementStatusFilter)}
              >
                <option value="all">全部</option>
                <option value="unsettled">未結算</option>
                <option value="settled">已結算</option>
              </select>
            </div>
            <div>
              <label className={labelCls}>日別</label>
              <select className={inputCls} value={dayType} onChange={(event) => setDayType(event.target.value)}>
                <option value="">全部</option>
                {Object.entries(DAY_TYPE_LABEL).map(([value, label]) => (
                  <option key={value} value={value}>{label}</option>
                ))}
              </select>
            </div>
          </div>
          <div className="flex flex-wrap gap-2">
            <PrimaryButton type="submit" disabled={settling}>{settling ? "結算中…" : "執行結算"}</PrimaryButton>
            <button type="button" onClick={() => void load()} className="rounded-md border px-4 py-2 text-sm">
              搜尋
            </button>
            <button
              type="button"
              onClick={downloadAllRows}
              disabled={loading || rows.length === 0}
              className="rounded-md border border-blue-300 px-4 py-2 text-sm font-medium text-blue-700 disabled:opacity-50"
            >
              下載全部結算 CSV
            </button>
            <button
              type="button"
              onClick={downloadFilteredRows}
              disabled={loading || filteredRows.length === 0}
              className="rounded-md border border-gray-300 px-4 py-2 text-sm font-medium text-gray-700 disabled:opacity-50"
            >
              下載目前篩選
            </button>
          </div>
          {message && <p className="text-sm text-green-600">{message}</p>}
          {error && <ErrorText>{error}</ErrorText>}
        </form>
      </Card>

      <Card>
        <div className="mb-4 flex flex-wrap items-center gap-x-3 gap-y-1">
          <h2 className="text-sm font-medium text-gray-500">結算結果</h2>
          {!loading && anomalyCount > 0 && dataType !== "anomaly" && (
            <button type="button" onClick={() => setDataType("anomaly")} className="text-sm font-medium text-orange-700 underline">
              只看待確認 {anomalyCount} 筆
            </button>
          )}
        </div>
        {!loading && !loadFailed && (
          <ListCount total={filteredRows.length} extra={[{ label: "待確認", value: anomalyCount, alert: true }]} />
        )}
        {loading ? (
          <Empty>載入中…</Empty>
        ) : loadFailed ? (
          <Empty>讀不到結算資料，請按「搜尋」重試</Empty>
        ) : filteredRows.length === 0 ? (
          <Empty>{settlementStatusFilter === "unsettled" ? "清單裡沒有未結算的資料；還沒結算過的日子要按「執行結算」才會列出來" : "查無結算資料"}</Empty>
        ) : (
          <StickyTableScroll label="結算結果">
            <table className="w-full text-left text-sm">
              <thead>
                <tr className="border-b border-gray-200 text-xs text-gray-500">
                  <th className="py-2 pr-4">工號/姓名</th>
                  <th className="py-2 pr-4">日期</th>
                  <th className="py-2 pr-4">工作時數</th>
                  <th className="py-2 pr-4">遲到</th>
                  <th className="py-2 pr-4">加班</th>
                  <th className="py-2 pr-4">夜間</th>
                  <th className="py-2 pr-4">日別</th>
                  <th className="py-2 pr-4">待確認</th>
                  <th className="py-2">結算狀態</th>
                </tr>
              </thead>
              <tbody>
                {filteredRows.map((row) => (
                  <tr key={row.id} className="border-b border-gray-50">
                    <td className="py-2 pr-4 font-medium text-gray-800">
                      {employeeName.get(row.employee_id) ?? row.employee_id.slice(0, 8)}
                    </td>
                    <td className="py-2 pr-4">{row.work_date}</td>
                    <td className="py-2 pr-4">{minutes(row.worked_minutes)}</td>
                    <td className="py-2 pr-4">{minutes(row.late_minutes)}</td>
                    <td className="py-2 pr-4">{minutes(row.overtime_minutes)}</td>
                    <td className="py-2 pr-4">{minutes(row.night_minutes)}</td>
                    <td className="py-2 pr-4">{dayTypeLabel(row.day_type)}</td>
                    <td className="py-2 pr-4">{hasRealAnomaly(row.anomaly) ? "有" : "—"}</td>
                    <td className="py-2">{SETTLEMENT_STATUS_LABEL[settlementStatusOf(row)]}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </StickyTableScroll>
        )}
        {!loading && !loadFailed && <ListCountFooter total={filteredRows.length} />}
      </Card>
    </>
  );
}

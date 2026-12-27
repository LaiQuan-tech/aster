"use client";

import { Suspense, useCallback, useEffect, useMemo, useState } from "react";
import { useSearchParams } from "next/navigation";
import { Segmented, Skeleton } from "@/components/ess-ui";
import { getDepartments, getEmployees, type Department, type Employee } from "@/lib/admin-api";
import { RecordsView } from "./_views/RecordsView";
import { DayView } from "./_views/DayView";
import { WeekView } from "./_views/WeekView";
import { LateReportsView } from "./_views/LateReportsView";
import { WorklogView } from "./_views/WorklogView";
import { companyStaffIds, useCompanyScope } from "@/lib/company-scope";
import { CompanyHiddenNote } from "@/components/CompanySwitcher";
import { ErrorText } from "@/components/admin-ui";
import { EmployeeCombobox } from "@/components/EmployeeCombobox";
import { employedInPeriod, employeeStatusNote, todayTaipei } from "@/lib/employee-status";

type Tab = "day" | "week" | "records" | "late";
/** ?view= 的全部值：worklog（2026-12-07 工作日誌）是後台導覽的獨立分頁，不在上面的分段切換裡。 */
type View = Tab | "worklog";

const TABS: { value: Tab; label: string }[] = [
  { value: "day", label: "當日總覽" },
  { value: "week", label: "週表" },
  { value: "records", label: "打卡紀錄" },
  { value: "late", label: "遲到說明" },
];

/** 網址 ?view=（week／records／late／worklog；當日總覽＝預設、不寫）。舊網址 /admin/late-reports 轉到 ?view=late。 */
function parseView(v: string | null): View {
  return v === "week" || v === "records" || v === "late" || v === "worklog" ? v : "day";
}

const inputCls = "w-full rounded-md border border-gray-300 px-3 py-2 text-sm focus:border-gray-400 focus:outline-none";
const labelCls = "mb-1 block text-xs font-medium text-gray-500";

/**
 * 後台出勤與簽核 › 打卡紀錄（2026-10-27 業主：「這一頁我要一目瞭然，每位員工的上下班時間」）。
 * 四個檢視：當日總覽（預設）／週表／打卡紀錄（原本的流水帳，篩選與欄位不變）／遲到說明（2026-11-09 原
 * 「遲到說明」分頁 /admin/late-reports 搬來，自帶月份／決定狀態／員工篩選）。檢視記在網址 ?view=。
 * 單位、員工篩選前三個檢視共用（打卡紀錄分頁沿用它原本那一排篩選，綁同一份狀態）。
 */
export default function PunchRecordsPage() {
  // useSearchParams 需要 Suspense 邊界（next build 的 CSR bailout 規則）。
  return (
    <Suspense fallback={<Skeleton lines={4} />}>
      <PunchRecordsContent />
    </Suspense>
  );
}

/**
 * 檢視跟著網址 ?view= 走（useSearchParams）：從分頁列點「工作日誌」（同一頁、只換 query）也會切過去。
 * 切換用 history.replaceState，Next 會同步到 useSearchParams。
 */
function PunchRecordsContent() {
  const searchParams = useSearchParams();
  const view = parseView(searchParams.get("view"));
  if (view === "worklog") return <WorklogView />;
  return <PunchViews tab={view} />;
}

function PunchViews({ tab }: { tab: Tab }) {
  const setTab = (next: Tab) => {
    const url = new URL(window.location.href);
    if (next === "day") url.searchParams.delete("view");
    else url.searchParams.set("view", next);
    window.history.replaceState(null, "", url);
  };
  const [allEmployees, setEmployees] = useState<Employee[]>([]);
  const [rosterError, setRosterError] = useState(false);
  // 後台公司切換：四個檢視都只看這家公司的人。
  const { companyId } = useCompanyScope();
  const staff = useMemo(() => companyStaffIds(allEmployees, companyId), [allEmployees, companyId]);
  const employees = useMemo(() => (staff ? allEmployees.filter((e) => staff.has(e.id)) : allEmployees), [allEmployees, staff]);
  const unassigned = useMemo(
    () => employedInPeriod(allEmployees, todayTaipei(), todayTaipei(), []).filter((e) => !e.company_id).length,
    [allEmployees],
  );
  const [departments, setDepartments] = useState<Department[]>([]);
  const [fDept, setFDept] = useState("");
  const [fEmp, setFEmp] = useState("");
  // 日／週檢視目前的日期區間（""＝今天）；員工下拉依此列出該期間仍在職的離職者。
  const [range, setRange] = useState<{ from: string; to: string }>({ from: "", to: "" });
  const onRangeChange = useCallback((from: string, to: string) => {
    setRange((cur) => (cur.from === from && cur.to === to ? cur : { from, to }));
  }, []);

  useEffect(() => {
    Promise.all([getEmployees(), getDepartments()])
      .then(([employeeRes, departmentRes]) => {
        setEmployees(employeeRes.employees);
        setDepartments(departmentRes.departments);
      })
      .catch(() => setRosterError(true));
  }, []);

  // 選了單位就只列該單位的員工；原本選的員工不在該單位 → 清掉。
  const empOptions = useMemo(
    () =>
      employedInPeriod(employees, range.from || todayTaipei(), range.to || todayTaipei(), [fEmp]).filter(
        (e) => !fDept || e.dept_id === fDept,
      ),
    [employees, fDept, fEmp, range],
  );
  useEffect(() => {
    if (fEmp && fDept && !empOptions.some((e) => e.id === fEmp)) setFEmp("");
  }, [empOptions, fDept, fEmp]);
  // 換公司後，原本選的員工不在這家 → 清掉。
  useEffect(() => {
    if (fEmp && staff && allEmployees.length > 0 && !staff.has(fEmp)) setFEmp("");
  }, [allEmployees, fEmp, staff]);

  const filter = { companyId: companyId ?? undefined, deptId: fDept || undefined, employeeId: fEmp || undefined };

  return (
    <>
      <div className="mb-4 flex flex-wrap items-end justify-between gap-3">
        <Segmented options={TABS} value={tab} onChange={setTab} aria-label="打卡紀錄檢視方式" />
        {(tab === "day" || tab === "week") && (
          <div className="flex flex-wrap items-end gap-3">
            <div className="w-40">
              <label className={labelCls}>單位</label>
              <select className={inputCls} value={fDept} onChange={(e) => setFDept(e.target.value)}>
                <option value="">全部</option>
                {departments.map((dept) => (
                  <option key={dept.id} value={dept.id}>{dept.name}</option>
                ))}
              </select>
            </div>
            <div className="w-44">
              <label className={labelCls}>員工</label>
              <EmployeeCombobox
                options={empOptions.map((e) => ({ id: e.id, label: e.emp_no ? `${e.emp_no} ${e.name}` : e.name, searchText: `${e.emp_no ?? ""} ${e.name}`, note: employeeStatusNote(e) }))}
                value={fEmp}
                onChange={setFEmp}
                emptyLabel="全部"
                ariaLabel="員工"
              />
            </div>
          </div>
        )}
      </div>

      <CompanyHiddenNote className="mb-3">{unassigned > 0 && `另有 ${unassigned} 位在職員工未指派公司，不在這裡。`}</CompanyHiddenNote>
      {companyId && rosterError && <ErrorText>員工名冊讀不到，無法依公司篩選，請重新整理。</ErrorText>}
      {tab === "day" && <DayView filter={filter} onRangeChange={onRangeChange} />}
      {tab === "week" && <WeekView filter={filter} onRangeChange={onRangeChange} />}
      {tab === "late" && <LateReportsView staff={staff} />}
      {tab === "records" && (
        <RecordsView
          employees={employees}
          departments={departments}
          fDept={fDept}
          setFDept={setFDept}
          fEmp={fEmp}
          setFEmp={setFEmp}
        />
      )}
    </>
  );
}

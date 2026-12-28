"use client";

import { useLoadSeq } from "@/lib/use-load-seq";
import { departmentOptionsOf } from "@/lib/entity-options";
import { SearchableSelect } from "@/components/SearchableSelect";
import { Fragment, useCallback, useEffect, useMemo, useState } from "react";
import { StickyTableScroll } from "@/components/StickyTableScroll";
import { Card, Empty, ErrorText, inputCls, labelCls } from "@/components/admin-ui";
import { BottomSheet, Button, Pill, Segmented, Textarea, useToast, type PillTone } from "@/components/ess-ui";
import { companyStaffIds, useCompanyScope } from "@/lib/company-scope";
import { CompanyHiddenNote } from "@/components/CompanySwitcher";
import { EmployeeCombobox } from "@/components/EmployeeCombobox";
import { getDepartments, getEmployees, type Department, type Employee } from "@/lib/admin-api";
import { apiErrorMessage, type ApiError } from "@/lib/api-client";
import { addDays, fmtDateTime, fmtDateWithWeekday, todayKey } from "@/lib/ess-format";
import { blankIfEmpty, hasValue, joinPresent, visibleColumns } from "@/lib/visible-columns";
import {
  INTERVIEW_KIND_LABEL,
  INTERVIEW_STATUS_LABEL,
  INTERVIEW_TRIGGER_LABEL,
  fromDateTimeLocal,
  hasLogContent,
  isWorklogUnavailable,
  itemProjectLabel,
  logFlags,
  logSummary,
  missingStats,
  mondayOf,
  projectLabel,
  toDateTimeLocal,
  worklogSaveErrorText,
  type WorkLog,
  type WorkPlan,
  type WorklogInterview,
} from "@/lib/worklog";
import {
  getAdminWorkPlans,
  getAdminWorklogs,
  getWorklogInterviews,
  patchWorklogInterview,
  type AdminWorkPlanRow,
  type AdminWorklogRow,
} from "@/lib/worklog-admin-api";

/**
 * 出勤與簽核 › 工作日誌（/admin/punch-records?view=worklog，2026-12-07）。三個子分頁：
 *   - 日誌：日期區間＋單位／員工篩選；表格列應寫日的員工、日期、已寫／未寫、摘要，點列展開完整內容；上方附每人缺寫天數。
 *   - 每週計畫：選週，列每人是否已交，可展開看專案列（含工作事項）與待辦。
 *   - 面談紀錄：狀態篩選；可設預約時間、標記完成、取消、寫備註（PATCH /worklog-interviews/:id）。
 * 權限在 API（老闆／HR／platform_admin 全部；主管只看所轄部門）。後端未上線（404）時只顯示「尚未開放」。
 * 選填欄位（單位、摘要、預約時間、備註）照 lib/visible-columns.ts「有資料才顯示」。
 */

type Sub = "logs" | "plans" | "interviews";
const SUBS: { value: Sub; label: string }[] = [
  { value: "logs", label: "日誌" },
  { value: "plans", label: "每週計畫" },
  { value: "interviews", label: "面談紀錄" },
];

/** 「尚未開放」（404／403 module_disabled／503 worklog_not_migrated）安靜顯示，不當錯誤；其他錯誤碼轉中文。 */
function errText(err: unknown): { text: string; quiet: boolean } {
  if (isWorklogUnavailable(err)) return { text: "工作日誌功能尚未開放", quiet: true };
  if ((err as ApiError)?.status === 403 && (err as ApiError)?.code !== "own_interview") return { text: "你沒有權限查看工作日誌", quiet: false };
  return { text: worklogSaveErrorText((err as ApiError)?.code, apiErrorMessage(err, "載入失敗")), quiet: false };
}

/** 錯誤區塊：尚未開放用灰字 Empty，其他用紅字 ErrorText。 */
function LoadError({ error }: { error: { text: string; quiet: boolean } }) {
  return error.quiet ? <Empty>{error.text}</Empty> : <ErrorText>{error.text}</ErrorText>;
}

function empLabel(r: { employee_code?: string | null; employee_name?: string | null }): string {
  return joinPresent([r.employee_code ?? "", r.employee_name ?? ""], " ").join("");
}

export function WorklogView() {
  const [sub, setSub] = useState<Sub>("logs");
  const [allEmployees, setEmployees] = useState<Employee[]>([]);
  const [departments, setDepartments] = useState<Department[]>([]);
  const [rosterError, setRosterError] = useState(false);
  // 後台公司切換：三個子分頁都只看這家公司的人。
  const { companyId } = useCompanyScope();
  const staff = useMemo(() => companyStaffIds(allEmployees, companyId), [allEmployees, companyId]);
  const employees = useMemo(() => (staff ? allEmployees.filter((e) => staff.has(e.id)) : allEmployees), [allEmployees, staff]);

  useEffect(() => {
    Promise.all([getEmployees(), getDepartments()])
      .then(([e, d]) => {
        setEmployees(e.employees);
        setDepartments(d.departments);
      })
      .catch(() => setRosterError(true));
  }, []);

  return (
    <>
      <div className="max-w-md">
        <Segmented options={SUBS} value={sub} onChange={setSub} aria-label="工作日誌檢視" />
      </div>
      <CompanyHiddenNote>未指派公司的人不在這裡。</CompanyHiddenNote>
      {companyId && rosterError && <ErrorText>員工名冊讀不到，無法依公司篩選，請重新整理。</ErrorText>}
      {sub === "logs" && <LogsPanel staff={staff} employees={employees} departments={departments} />}
      {sub === "plans" && <PlansPanel staff={staff} departments={departments} />}
      {sub === "interviews" && <InterviewsPanel staff={staff} employees={employees} />}
    </>
  );
}

/* --------------------------------------------------------------- 日誌 --- */

type Staff = ReadonlySet<string> | null;

function LogsPanel({ staff, employees, departments }: { staff: Staff; employees: Employee[]; departments: Department[] }) {
  const today = todayKey();
  const [from, setFrom] = useState(addDays(today, -13));
  const [to, setTo] = useState(today);
  const [deptId, setDeptId] = useState("");
  const [empId, setEmpId] = useState("");
  const [allRows, setRows] = useState<AdminWorklogRow[]>([]);
  const rows = useMemo(() => (staff ? allRows.filter((r) => staff.has(r.employee_id)) : allRows), [allRows, staff]);
  useEffect(() => {
    if (empId && staff && staff.size > 0 && !staff.has(empId)) setEmpId("");
  }, [empId, staff]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<{ text: string; quiet: boolean } | null>(null);
  const [open, setOpen] = useState<string | null>(null);

  const beginLoad = useLoadSeq(from, to, deptId, empId);
  const load = useCallback(async () => {
    const isLatest = beginLoad();
    if (!isLatest()) return;
    if (!from || !to || from > to) return;
    setLoading(true);
    try {
      const res = await getAdminWorklogs({ from, to, deptId: deptId || undefined, empId: empId || undefined });
      if (!isLatest()) return;
      setRows(Array.isArray(res.rows) ? res.rows : []);
      setError(null);
    } catch (err) {
      if (!isLatest()) return;
      setRows([]);
      setError(errText(err));
    } finally {
      if (isLatest()) setLoading(false);
    }
  }, [from, to, deptId, empId, beginLoad]);

  useEffect(() => {
    void load();
  }, [load]);

  const empOptions = useMemo(() => employees.filter((e) => !deptId || e.dept_id === deptId), [employees, deptId]);
  const listed = useMemo(
    () => rows.filter((r) => r.required || r.log).sort((a, b) => (a.work_date < b.work_date ? 1 : a.work_date > b.work_date ? -1 : empLabel(a).localeCompare(empLabel(b)))),
    [rows],
  );
  const stats = useMemo(() => missingStats(rows), [rows]);
  const show = visibleColumns(listed, { dept: (r) => r.dept_name, summary: (r) => logSummary(r.log) });
  const statShow = visibleColumns(stats, { dept: (r) => r.dept_name });
  const colCount = 4 + (show.dept ? 1 : 0) + (show.summary ? 1 : 0);

  return (
    <>
      <Card>
        <div className="grid gap-3 sm:grid-cols-4">
          <div>
            <label className={labelCls}>起</label>
            <input type="date" className={inputCls} value={from} max={to} onChange={(e) => setFrom(e.target.value)} />
          </div>
          <div>
            <label className={labelCls}>迄</label>
            <input type="date" className={inputCls} value={to} min={from} onChange={(e) => setTo(e.target.value)} />
          </div>
          <div>
            <label className={labelCls}>單位</label>
            <SearchableSelect options={departmentOptionsOf(departments)} value={deptId} onChange={(id) => { setDeptId(id); setEmpId(""); }} placeholder="輸入單位名稱搜尋" emptyLabel="全部" ariaLabel="單位" />
          </div>
          <div>
            <label className={labelCls}>員工</label>
            <EmployeeCombobox
              options={empOptions.map((e) => ({ id: e.id, label: e.emp_no ? `${e.emp_no} ${e.name}` : e.name, searchText: `${e.emp_no ?? ""} ${e.name}` }))}
              value={empId}
              onChange={setEmpId}
              emptyLabel="全部"
              ariaLabel="員工"
            />
          </div>
        </div>
      </Card>

      {error ? (
        <Card>
          <LoadError error={error} />
        </Card>
      ) : loading ? (
        <Card>
          <Empty>載入中…</Empty>
        </Card>
      ) : (
        <>
          {stats.length > 0 && (
            <Card title={`缺寫統計（${stats.length} 人）`}>
              <StickyTableScroll>
                <table className="w-full text-left text-sm">
                  <thead>
                    <tr className="border-b border-gray-200 text-xs text-gray-500">
                      <th className="py-2 pr-3">員工</th>
                      {statShow.dept && <th className="py-2 pr-3">單位</th>}
                      <th className="py-2 pr-3 text-right">應寫天數</th>
                      <th className="py-2 pr-3 text-right">缺寫天數</th>
                    </tr>
                  </thead>
                  <tbody>
                    {stats.map((s) => (
                      <tr key={s.employee_id} className="border-b border-gray-50">
                        <td className="whitespace-nowrap py-2 pr-3">{empLabel(s)}</td>
                        {statShow.dept && <td className="py-2 pr-3">{blankIfEmpty(s.dept_name)}</td>}
                        <td className="py-2 pr-3 text-right tabular-nums">{s.required}</td>
                        <td className={`py-2 pr-3 text-right tabular-nums ${s.missing > 0 ? "font-semibold text-red-600" : "text-gray-500"}`}>{s.missing}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </StickyTableScroll>
            </Card>
          )}
          <Card title={`日誌（共 ${listed.length} 筆）`}>
            {listed.length === 0 ? (
              <Empty>這個區間沒有需要寫日誌的紀錄</Empty>
            ) : (
              <StickyTableScroll>
                <table className="w-full text-left text-sm">
                  <thead>
                    <tr className="border-b border-gray-200 text-xs text-gray-500">
                      <th className="py-2 pr-3">日期</th>
                      <th className="py-2 pr-3">員工</th>
                      {show.dept && <th className="py-2 pr-3">單位</th>}
                      <th className="py-2 pr-3">狀態</th>
                      {show.summary && <th className="py-2 pr-3">內容摘要</th>}
                      <th className="py-2" />
                    </tr>
                  </thead>
                  <tbody>
                    {listed.map((r) => {
                      const key = `${r.employee_id}:${r.work_date}`;
                      const written = hasLogContent(r.log);
                      const isOpen = open === key;
                      return (
                        <Fragment key={key}>
                          <tr className="border-b border-gray-50 align-top">
                            <td className="whitespace-nowrap py-2 pr-3 tabular-nums">{fmtDateWithWeekday(r.work_date)}</td>
                            <td className="whitespace-nowrap py-2 pr-3">{empLabel(r)}</td>
                            {show.dept && <td className="py-2 pr-3">{blankIfEmpty(r.dept_name)}</td>}
                            <td className="py-2 pr-3">
                              <div className="flex flex-wrap gap-1">
                                {written ? (
                                  <Pill tone="green" title="這一天的工作日誌已經送出，按右邊「查看內容」看全文">已寫</Pill>
                                ) : (
                                  <Pill tone="red" title="這一天應該寫工作日誌，但還沒送出（計入上方缺寫天數）">未寫</Pill>
                                )}
                                {logFlags(r.log).map((f) => (
                                  <Pill key={f} tone="amber" title={`系統標記：${f}`}>{f}</Pill>
                                ))}
                              </div>
                            </td>
                            {show.summary && <td className="max-w-md whitespace-pre-wrap break-words py-2 pr-3 text-gray-700">{logSummary(r.log)}</td>}
                            <td className="whitespace-nowrap py-2 text-right">
                              {written && (
                                <button type="button" className="text-sm font-medium text-[var(--brand)]" onClick={() => setOpen(isOpen ? null : key)}>
                                  {isOpen ? "收合" : "查看內容"}
                                </button>
                              )}
                            </td>
                          </tr>
                          {isOpen && r.log && (
                            <tr className="border-b border-gray-100 bg-gray-50/60">
                              <td colSpan={colCount} className="px-3 py-3">
                                <LogDetail log={r.log} />
                              </td>
                            </tr>
                          )}
                        </Fragment>
                      );
                    })}
                  </tbody>
                </table>
              </StickyTableScroll>
            )}
          </Card>
        </>
      )}
    </>
  );
}

function LogDetail({ log }: { log: WorkLog }) {
  return (
    <div className="space-y-2 text-sm">
      {log.items.length > 0 && (
        <ul className="space-y-1">
          {log.items.map((it, i) => (
            <li key={i} className="flex gap-2">
              <span className="shrink-0 font-medium text-gray-700">{itemProjectLabel(it)}</span>
              {hasValue(it.note) && <span className="whitespace-pre-wrap break-words text-gray-800">{it.note}</span>}
            </li>
          ))}
        </ul>
      )}
      {hasValue(log.content) && <p className="whitespace-pre-wrap break-words text-gray-800">{log.content}</p>}
      {log.submitted_at && <p className="text-xs text-gray-400">送出時間 {fmtDateTime(log.submitted_at)}</p>}
    </div>
  );
}

/* ----------------------------------------------------------- 每週計畫 --- */

function PlansPanel({ staff, departments }: { staff: Staff; departments: Department[] }) {
  const [week, setWeek] = useState(mondayOf(todayKey()));
  const [deptId, setDeptId] = useState("");
  const [allRows, setRows] = useState<AdminWorkPlanRow[]>([]);
  const rows = useMemo(() => (staff ? allRows.filter((r) => staff.has(r.employee_id)) : allRows), [allRows, staff]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<{ text: string; quiet: boolean } | null>(null);
  const [open, setOpen] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await getAdminWorkPlans({ weekStart: week, deptId: deptId || undefined });
      setRows(Array.isArray(res.rows) ? res.rows : []);
      setError(null);
    } catch (err) {
      setRows([]);
      setError(errText(err));
    } finally {
      setLoading(false);
    }
  }, [week, deptId]);

  useEffect(() => {
    void load();
  }, [load]);

  const listed = useMemo(() => rows.filter((r) => r.required || r.plan), [rows]);
  const show = visibleColumns(listed, { dept: (r) => r.dept_name });
  const submitted = listed.filter((r) => r.plan?.submitted_at).length;
  const colCount = 4 + (show.dept ? 1 : 0);

  return (
    <>
      <Card>
        <div className="flex flex-wrap items-end gap-3">
          <div>
            <label className={labelCls}>週次（週一）</label>
            <div className="flex items-center gap-2">
              <Button variant="secondary" size="sm" onClick={() => setWeek(addDays(week, -7))} aria-label="上一週">‹</Button>
              <input
                type="date"
                className={inputCls}
                value={week}
                onChange={(e) => e.target.value && setWeek(mondayOf(e.target.value))}
              />
              <Button variant="secondary" size="sm" onClick={() => setWeek(addDays(week, 7))} aria-label="下一週">›</Button>
            </div>
          </div>
          <div className="w-40">
            <label className={labelCls}>單位</label>
            <SearchableSelect options={departmentOptionsOf(departments)} value={deptId} onChange={setDeptId} placeholder="輸入單位名稱搜尋" emptyLabel="全部" ariaLabel="單位" />
          </div>
          {!loading && !error && listed.length > 0 && (
            <p className="text-sm text-gray-500">已交 {submitted}／{listed.length} 人</p>
          )}
        </div>
      </Card>
      <Card>
        {error ? (
          <LoadError error={error} />
        ) : loading ? (
          <Empty>載入中…</Empty>
        ) : listed.length === 0 ? (
          <Empty>這一週沒有需要交計畫的人</Empty>
        ) : (
          <StickyTableScroll>
            <table className="w-full text-left text-sm">
              <thead>
                <tr className="border-b border-gray-200 text-xs text-gray-500">
                  <th className="py-2 pr-3">員工</th>
                  {show.dept && <th className="py-2 pr-3">單位</th>}
                  <th className="py-2 pr-3">狀態</th>
                  <th className="py-2 pr-3 text-right">專案／待辦</th>
                  <th className="py-2" />
                </tr>
              </thead>
              <tbody>
                {listed.map((r) => {
                  const isOpen = open === r.employee_id;
                  const done = !!r.plan?.submitted_at;
                  return (
                    <Fragment key={r.employee_id}>
                      <tr className="border-b border-gray-50 align-top">
                        <td className="whitespace-nowrap py-2 pr-3">{empLabel(r)}</td>
                        {show.dept && <td className="py-2 pr-3">{blankIfEmpty(r.dept_name)}</td>}
                        <td className="py-2 pr-3">
                          <div className="flex flex-wrap gap-1">
                            {done ? (
                              <Pill tone="green" title="這一週的計畫已經送出，按右邊「展開」看專案與待辦">已交</Pill>
                            ) : (
                              <Pill tone="red" title={r.plan ? "有填內容但還沒送出" : "這一週應該交計畫，但還沒填"}>未交</Pill>
                            )}
                            {logFlags(r.plan).map((f) => (
                              <Pill key={f} tone="amber" title={`系統標記：${f}`}>{f}</Pill>
                            ))}
                          </div>
                        </td>
                        <td className="py-2 pr-3 text-right tabular-nums">
                          {r.plan ? `${r.plan.project_items.length}／${r.plan.todos.length}` : ""}
                        </td>
                        <td className="whitespace-nowrap py-2 text-right">
                          {r.plan && (
                            <button type="button" className="text-sm font-medium text-[var(--brand)]" onClick={() => setOpen(isOpen ? null : r.employee_id)}>
                              {isOpen ? "收合" : "展開"}
                            </button>
                          )}
                        </td>
                      </tr>
                      {isOpen && r.plan && (
                        <tr className="border-b border-gray-100 bg-gray-50/60">
                          <td colSpan={colCount} className="px-3 py-3">
                            <PlanDetail plan={r.plan} />
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  );
                })}
              </tbody>
            </table>
          </StickyTableScroll>
        )}
      </Card>
    </>
  );
}

function Check({ done }: { done: boolean }) {
  return <span className={`mr-1.5 inline-block w-4 ${done ? "text-emerald-600" : "text-gray-300"}`} aria-label={done ? "已完成" : "未完成"}>{done ? "✓" : "○"}</span>;
}

function PlanDetail({ plan }: { plan: WorkPlan }) {
  return (
    <div className="grid gap-4 text-sm md:grid-cols-2">
      {plan.project_items.length > 0 && (
        <div>
          <p className="mb-1 text-xs font-medium text-gray-500">專案</p>
          <ul className="space-y-2">
            {plan.project_items.map((p) => (
              <li key={p.project_id}>
                <p className="font-medium text-gray-800">{projectLabel(p)}</p>
                {p.tasks.length > 0 && (
                  <ul className="ml-1 mt-0.5 space-y-0.5">
                    {p.tasks.map((t, i) => (
                      <li key={i} className={t.done ? "text-gray-400 line-through" : "text-gray-700"}>
                        <Check done={t.done} />
                        {t.text}
                      </li>
                    ))}
                  </ul>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}
      {plan.todos.length > 0 && (
        <div>
          <p className="mb-1 text-xs font-medium text-gray-500">待辦</p>
          <ul className="space-y-0.5">
            {plan.todos.map((t, i) => (
              <li key={i} className={t.done ? "text-gray-400 line-through" : "text-gray-700"}>
                <Check done={t.done} />
                {t.text}
                {t.due && <span className="ml-2 text-xs text-gray-400">到期 {fmtDateWithWeekday(t.due)}</span>}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

/* ----------------------------------------------------------- 面談紀錄 --- */

const STATUS_FILTERS: { value: "" | WorklogInterview["status"]; label: string }[] = [
  { value: "", label: "全部" },
  { value: "pending", label: "待面談" },
  { value: "scheduled", label: "已預約" },
  { value: "done", label: "已完成" },
  { value: "cancelled", label: "已取消" },
];

const STATUS_TONE: Record<WorklogInterview["status"], PillTone> = {
  pending: "red",
  scheduled: "blue",
  done: "green",
  cancelled: "gray",
};

/** 狀態的滑鼠提示。 */
const STATUS_HINT: Record<WorklogInterview["status"], string> = {
  pending: "需要面談、還沒約時間；按「處理」設定預約時間",
  scheduled: "已約好面談時間，面談後按「處理」→「標記完成」",
  done: "面談已完成",
  cancelled: "這次面談已取消（可在「處理」重新開啟）",
};

function refDatesText(iv: WorklogInterview): string {
  if (iv.kind === "weekly") return iv.ref_dates[0] ? `${fmtDateWithWeekday(iv.ref_dates[0])} 當週` : "";
  return [...iv.ref_dates].sort().map(fmtDateWithWeekday).join("、");
}

function InterviewsPanel({ staff, employees }: { staff: Staff; employees: Employee[] }) {
  const [status, setStatus] = useState<"" | WorklogInterview["status"]>("pending");
  const [allItems, setItems] = useState<WorklogInterview[]>([]);
  // 一次抓全部狀態、前端再篩：每個狀態各有幾筆直接攤開在下方按鈕上（業主：待處理一目瞭然）。
  const scoped = useMemo(() => (staff ? allItems.filter((i) => staff.has(i.employee_id)) : allItems), [allItems, staff]);
  const items = useMemo(() => (status ? scoped.filter((i) => i.status === status) : scoped), [scoped, status]);
  const countOf = (value: "" | WorklogInterview["status"]) => (value ? scoped.filter((i) => i.status === value).length : scoped.length);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<{ text: string; quiet: boolean } | null>(null);
  const [editing, setEditing] = useState<WorklogInterview | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await getWorklogInterviews(undefined);
      setItems(Array.isArray(res.interviews) ? res.interviews : []);
      setError(null);
    } catch (err) {
      setItems([]);
      setError(errText(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const empById = useMemo(() => new Map(employees.map((e) => [e.id, e] as const)), [employees]);
  const nameOf = (iv: WorklogInterview) => {
    const e = empById.get(iv.employee_id);
    return empLabel({ employee_code: iv.employee_code ?? e?.emp_no ?? null, employee_name: iv.employee_name ?? e?.name ?? "" });
  };
  const show = visibleColumns(items, { scheduled: (r) => r.scheduled_at, note: (r) => r.note });

  return (
    <>
      <Card>
        <p className={labelCls}>狀態</p>
        <div className="flex flex-wrap gap-2" role="group" aria-label="面談狀態">
          {STATUS_FILTERS.map((o) => (
            <button
              key={o.value}
              type="button"
              aria-pressed={status === o.value}
              title={o.value ? STATUS_HINT[o.value] : "所有狀態的面談紀錄"}
              onClick={() => setStatus(o.value)}
              className={`rounded-full px-3 py-1.5 text-sm font-medium ${status === o.value ? "text-white" : "bg-gray-100 text-gray-600 hover:bg-gray-200"}`}
              style={status === o.value ? { backgroundColor: "var(--brand)" } : undefined}
            >
              {o.label}
              {!loading && !error ? `（${countOf(o.value)}）` : ""}
            </button>
          ))}
        </div>
      </Card>
      <Card>
        {!loading && !error && (
          <p role="status" className="mb-3 text-sm text-gray-600">目前檢視共 <strong className="text-gray-900">{items.length}</strong> 筆面談紀錄，往下捲可看全部</p>
        )}
        {error ? (
          <LoadError error={error} />
        ) : loading ? (
          <Empty>載入中…</Empty>
        ) : items.length === 0 ? (
          <Empty>沒有面談紀錄</Empty>
        ) : (
          <StickyTableScroll>
            <table className="w-full text-left text-sm">
              <thead>
                <tr className="border-b border-gray-200 text-xs text-gray-500">
                  <th className="py-2 pr-3">員工</th>
                  <th className="py-2 pr-3">類型</th>
                  <th className="py-2 pr-3">相關日期</th>
                  <th className="py-2 pr-3">觸發原因</th>
                  <th className="py-2 pr-3">狀態</th>
                  {show.scheduled && <th className="py-2 pr-3">預約時間</th>}
                  {show.note && <th className="py-2 pr-3">備註</th>}
                  <th className="py-2" />
                </tr>
              </thead>
              <tbody>
                {items.map((iv) => (
                  <tr key={iv.id} className="border-b border-gray-50 align-top">
                    <td className="whitespace-nowrap py-2 pr-3">{nameOf(iv)}</td>
                    <td className="whitespace-nowrap py-2 pr-3">{INTERVIEW_KIND_LABEL[iv.kind] ?? iv.kind}</td>
                    <td className="py-2 pr-3 tabular-nums">{refDatesText(iv)}</td>
                    <td className="whitespace-nowrap py-2 pr-3">{INTERVIEW_TRIGGER_LABEL[iv.trigger] ?? iv.trigger}</td>
                    <td className="py-2 pr-3">
                      <Pill tone={STATUS_TONE[iv.status] ?? "gray"} title={STATUS_HINT[iv.status]}>{INTERVIEW_STATUS_LABEL[iv.status] ?? iv.status}</Pill>
                    </td>
                    {show.scheduled && <td className="whitespace-nowrap py-2 pr-3 tabular-nums">{iv.scheduled_at ? fmtDateTime(iv.scheduled_at) : ""}</td>}
                    {show.note && <td className="max-w-xs whitespace-pre-wrap break-words py-2 pr-3 text-gray-700">{blankIfEmpty(iv.note)}</td>}
                    <td className="whitespace-nowrap py-2 text-right">
                      <button type="button" className="text-sm font-medium text-[var(--brand)]" onClick={() => setEditing(iv)}>
                        處理
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </StickyTableScroll>
        )}
      </Card>
      <InterviewSheet
        interview={editing}
        title={editing ? `${nameOf(editing)} 面談` : ""}
        onClose={() => setEditing(null)}
        onSaved={(next) => {
          setItems((cur) => cur.map((iv) => (iv.id === next.id ? { ...iv, ...next } : iv)));
          setEditing(null);
        }}
      />
    </>
  );
}

function InterviewSheet({
  interview,
  title,
  onClose,
  onSaved,
}: {
  interview: WorklogInterview | null;
  title: string;
  onClose: () => void;
  onSaved: (next: WorklogInterview) => void;
}) {
  const toast = useToast();
  const [when, setWhen] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setWhen(toDateTimeLocal(interview?.scheduled_at));
    setNote(interview?.note ?? "");
    setError(null);
  }, [interview]);

  const submit = async (status?: WorklogInterview["status"]) => {
    if (!interview) return;
    const scheduled = fromDateTimeLocal(when);
    const body: { status?: WorklogInterview["status"]; scheduled_at?: string | null; note?: string | null } = {
      scheduled_at: scheduled,
      note: note.trim() ? note.trim() : null,
    };
    if (status) body.status = status;
    else if (scheduled && interview.status === "pending") body.status = "scheduled";
    setBusy(true);
    setError(null);
    try {
      const res = await patchWorklogInterview(interview.id, body);
      toast.show("面談紀錄已更新", "success");
      onSaved(res.interview);
    } catch (err) {
      setError(worklogSaveErrorText((err as ApiError)?.code, apiErrorMessage(err, "儲存失敗")));
    } finally {
      setBusy(false);
    }
  };

  const closed = interview?.status === "done" || interview?.status === "cancelled";
  return (
    <BottomSheet open={interview !== null} onClose={busy ? () => undefined : onClose} title={title}>
      {interview && (
        <div className="space-y-3">
          <p className="text-sm text-gray-600">
            {joinPresent(
              [INTERVIEW_KIND_LABEL[interview.kind], refDatesText(interview), INTERVIEW_TRIGGER_LABEL[interview.trigger]],
              "・",
            ).join("")}
          </p>
          <div>
            <label className={labelCls} htmlFor="iv-when">預約時間</label>
            <input id="iv-when" type="datetime-local" className={inputCls} value={when} disabled={busy} onChange={(e) => setWhen(e.target.value)} />
          </div>
          <div>
            <label className={labelCls} htmlFor="iv-note">備註</label>
            <Textarea id="iv-note" rows={3} value={note} maxLength={2000} disabled={busy} onChange={(e) => setNote(e.target.value)} placeholder="面談內容、後續追蹤" />
          </div>
          {error && <ErrorText>{error}</ErrorText>}
          <div className="flex flex-col gap-2 pt-1">
            <Button block loading={busy} disabled={busy} onClick={() => void submit()}>
              儲存
            </Button>
            {!closed && (
              <Button block variant="secondary" disabled={busy} onClick={() => void submit("done")}>
                標記完成
              </Button>
            )}
            {!closed && (
              <Button block variant="danger" disabled={busy} onClick={() => void submit("cancelled")}>
                取消面談
              </Button>
            )}
            {closed && (
              <Button block variant="secondary" disabled={busy} onClick={() => void submit(when ? "scheduled" : "pending")}>
                重新開啟
              </Button>
            )}
          </div>
        </div>
      )}
    </BottomSheet>
  );
}

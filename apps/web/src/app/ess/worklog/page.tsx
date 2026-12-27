"use client";

/**
 * 員工端工作日誌 `/ess/worklog`（2026-12-07）。
 *   分頁「每日日誌」：近 30 天要寫的日子（GET /my/worklogs 的 requiredDates＝有上班打卡的日子；不需要寫的日子不列）。
 *     已寫 → 綠色「已寫」＋標記（逾期補填／面談時填寫）＋摘要，點開可修改；未寫 → 紅字＋「補寫」。
 *   分頁「每週計畫」：可切換週；專案列從「我的專案」選（代號＋名稱），每列多條工作事項（可勾完成）；
 *     另有待辦清單（文字＋可選到期日＋勾選）；儲存走 PUT /my/work-plans/:weekStart。
 * 網址：`?tab=plan` 直接開每週計畫（打卡提示的「現在填寫」）、`&week=YYYY-MM-DD` 指定週；`?date=YYYY-MM-DD` 直接開那天的補寫。
 * 模組未開時 EssShell 直接顯示 GatePanel（lib/ess-tabs.ts）；API 404（後端未上線）、403 module_disabled、
 * 503 worklog_not_migrated 時頁面只顯示「尚未開放」（isWorklogUnavailable）。
 */
import { SearchableSelect } from "@/components/SearchableSelect";
import { Suspense, useCallback, useEffect, useMemo, useState } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import {
  BottomSheet,
  Button,
  Card,
  EmptyState,
  InlineError,
  Input,
  Pill,
  Segmented,
  Skeleton,
  useToast,
} from "@/components/ess-ui";
import { apiErrorMessage, type ApiError } from "@/lib/api-client";
import { addDays, fmtDateWithWeekday, todayKey } from "@/lib/ess-format";
import { getMyWorkPlan, getMyWorklogProjects, getMyWorklogs, saveMyWorkPlan, saveMyWorklog } from "@/lib/ess-api";
import {
  buildDailyRows,
  cleanPlan,
  formToLogBody,
  isDateKey,
  isWorklogUnavailable,
  isLogBodyEmpty,
  itemProjectLabel,
  logFlags,
  logSummary,
  logToForm,
  mondayOf,
  projectLabel,
  worklogSaveErrorText,
  type DailyRow,
  type LogFormValue,
  type PlanProjectItem,
  type PlanTodo,
  type WorkLog,
  type WorkPlan,
  type WorklogProject,
} from "@/lib/worklog";
import { WorkLogEditor } from "../_components/WorkLogEditor";

type Tab = "daily" | "plan";
const TABS: { value: Tab; label: string }[] = [
  { value: "daily", label: "每日日誌" },
  { value: "plan", label: "每週計畫" },
];
const DAYS = 30;


export default function WorklogPage() {
  return (
    <Suspense fallback={<Skeleton lines={4} />}>
      <WorklogContent />
    </Suspense>
  );
}

function WorklogContent() {
  const searchParams = useSearchParams();
  const router = useRouter();
  const pathname = usePathname() ?? "/ess/worklog";
  const tab: Tab = searchParams.get("tab") === "plan" ? "plan" : "daily";
  const weekParam = searchParams.get("week");
  const dateParam = searchParams.get("date");
  const [projects, setProjects] = useState<WorklogProject[]>([]);

  useEffect(() => {
    let active = true;
    void getMyWorklogProjects()
      .then((res) => active && setProjects(Array.isArray(res?.projects) ? res.projects : []))
      .catch(() => active && setProjects([]));
    return () => {
      active = false;
    };
  }, []);

  const setTab = (next: Tab) => {
    router.replace(next === "plan" ? `${pathname}?tab=plan` : pathname, { scroll: false });
  };

  return (
    <div className="mx-auto flex w-full max-w-2xl flex-col gap-4">
      <Segmented options={TABS} value={tab} onChange={setTab} aria-label="工作日誌分頁" />
      {tab === "daily" ? (
        <DailyTab projects={projects} openDate={isDateKey(dateParam) ? dateParam : null} />
      ) : (
        <PlanTab projects={projects} initialWeek={isDateKey(weekParam) ? mondayOf(weekParam) : null} />
      )}
    </div>
  );
}

/* ---------------------------------------------------------- 每日日誌 --- */

function DailyTab({ projects, openDate }: { projects: WorklogProject[]; openDate: string | null }) {
  const toast = useToast();
  const today = todayKey();
  const from = addDays(today, -(DAYS - 1));
  const [rows, setRows] = useState<DailyRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const [editing, setEditing] = useState<{ date: string; log: WorkLog | null } | null>(null);
  const [openedParam, setOpenedParam] = useState(false);

  const load = useCallback(async () => {
    setError(null);
    try {
      const res = await getMyWorklogs(from, today);
      setRows(buildDailyRows(res.logs ?? [], res.requiredDates ?? []));
    } catch (err) {
      if (isWorklogUnavailable(err)) setUnavailable(true);
      else setError(worklogSaveErrorText((err as ApiError)?.code, apiErrorMessage(err, "載入失敗")));
    }
  }, [from, today]);

  useEffect(() => {
    void load();
  }, [load]);

  // ?date= 直接開那天的補寫（只開一次）。
  useEffect(() => {
    if (!openDate || openedParam || rows === null) return;
    setOpenedParam(true);
    if (openDate > today) return;
    const row = rows.find((r) => r.date === openDate);
    setEditing({ date: openDate, log: row?.log ?? null });
  }, [openDate, openedParam, rows, today]);

  if (unavailable) return <EmptyState title="工作日誌尚未開放" hint="公司開通後就能在這裡填寫" />;

  return (
    <>
      <Card title={`近 ${DAYS} 天`}>
        {error ? (
          <div className="space-y-2">
            <InlineError>{error}</InlineError>
            <Button variant="secondary" size="sm" onClick={() => void load()}>
              重試
            </Button>
          </div>
        ) : rows === null ? (
          <Skeleton lines={4} />
        ) : rows.length === 0 ? (
          <EmptyState title="近 30 天沒有需要寫日誌的日子" hint="有上班打卡的日子才需要寫" />
        ) : (
          <ul className="-mx-1 divide-y divide-black/[0.06]">
            {rows.map((row) => (
              <DailyRowItem key={row.date} row={row} onEdit={() => setEditing({ date: row.date, log: row.log })} />
            ))}
          </ul>
        )}
      </Card>
      <LogEditSheet
        target={editing}
        projects={projects}
        onClose={() => setEditing(null)}
        onSaved={() => {
          toast.show("工作日誌已儲存", "success");
          setEditing(null);
          void load();
        }}
      />
    </>
  );
}

function DailyRowItem({ row, onEdit }: { row: DailyRow; onEdit: () => void }) {
  const flags = logFlags(row.log);
  const summary = logSummary(row.log, 60);
  return (
    <li className="flex items-start gap-3 px-1 py-3">
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-[15px] font-medium text-gray-900">{fmtDateWithWeekday(row.date)}</span>
          {row.state === "done" ? (
            <Pill tone="green">已寫</Pill>
          ) : (
            <span className="text-sm font-semibold text-red-600">未寫</span>
          )}
          {flags.map((f) => (
            <Pill key={f} tone="amber">
              {f}
            </Pill>
          ))}
        </div>
        {summary && <p className="mt-0.5 truncate text-sm text-gray-500">{summary}</p>}
      </div>
      {row.state === "done" ? (
        <Button variant="ghost" size="sm" onClick={onEdit}>
          查看／修改
        </Button>
      ) : (
        <Button size="sm" onClick={onEdit}>
          補寫
        </Button>
      )}
    </li>
  );
}

function LogEditSheet({
  target,
  projects,
  onClose,
  onSaved,
}: {
  target: { date: string; log: WorkLog | null } | null;
  projects: WorklogProject[];
  onClose: () => void;
  onSaved: () => void;
}) {
  const [form, setForm] = useState<LogFormValue>(() => logToForm(null));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setForm(logToForm(target?.log ?? null));
    setError(null);
  }, [target]);

  // 既有日誌裡、已不在我的專案清單的專案：編輯時保留原選項。
  const extraProjects = useMemo<WorklogProject[]>(
    () =>
      (target?.log?.items ?? [])
        .filter((it) => it.project_id)
        .map((it) => ({ id: it.project_id as string, code: it.project_code, name: it.project_name ?? itemProjectLabel(it) })),
    [target],
  );

  const onSubmit = async () => {
    if (!target) return;
    const body = formToLogBody(form, projects, target.log?.items);
    if (isLogBodyEmpty(body)) return setError("請至少寫一項工作內容");
    setBusy(true);
    setError(null);
    try {
      await saveMyWorklog(target.date, body);
      onSaved();
    } catch (err) {
      setError(worklogSaveErrorText((err as ApiError)?.code, apiErrorMessage(err, "儲存失敗")));
    } finally {
      setBusy(false);
    }
  };

  const flags = logFlags(target?.log);
  return (
    <BottomSheet open={target !== null} onClose={busy ? () => undefined : onClose} title={target ? `${fmtDateWithWeekday(target.date)} 工作日誌` : undefined}>
      {target && (
        <form
          className="space-y-3"
          onSubmit={(e) => {
            e.preventDefault();
            void onSubmit();
          }}
        >
          {flags.length > 0 && (
            <div className="flex gap-1.5">
              {flags.map((f) => (
                <Pill key={f} tone="amber">
                  {f}
                </Pill>
              ))}
            </div>
          )}
          <WorkLogEditor value={form} onChange={setForm} projects={projects} extraProjects={extraProjects} idPrefix="wl-page" disabled={busy} />
          {error && <InlineError>{error}</InlineError>}
          <div className="flex flex-col gap-2 pt-1">
            <Button type="submit" size="lg" block loading={busy} disabled={busy}>
              儲存
            </Button>
            <Button type="button" variant="secondary" size="lg" block disabled={busy} onClick={onClose}>
              取消
            </Button>
          </div>
        </form>
      )}
    </BottomSheet>
  );
}

/* ---------------------------------------------------------- 每週計畫 --- */

function PlanTab({ projects, initialWeek }: { projects: WorklogProject[]; initialWeek: string | null }) {
  const toast = useToast();
  const thisWeek = mondayOf(todayKey());
  const [week, setWeek] = useState(initialWeek ?? thisWeek);
  const [plan, setPlan] = useState<WorkPlan | null>(null);
  const [items, setItems] = useState<PlanProjectItem[]>([]);
  const [todos, setTodos] = useState<PlanTodo[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [unavailable, setUnavailable] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [adding, setAdding] = useState("");

  const load = useCallback(async (w: string) => {
    setLoaded(false);
    setError(null);
    try {
      const res = await getMyWorkPlan(w);
      setPlan(res.plan);
      setItems(res.plan?.project_items ?? []);
      setTodos(res.plan?.todos ?? []);
    } catch (err) {
      if (isWorklogUnavailable(err)) setUnavailable(true);
      else setError(worklogSaveErrorText((err as ApiError)?.code, apiErrorMessage(err, "載入失敗")));
      setPlan(null);
      setItems([]);
      setTodos([]);
    } finally {
      setLoaded(true);
    }
  }, []);

  useEffect(() => {
    void load(week);
  }, [load, week]);

  if (unavailable) return <EmptyState title="每週工作計畫尚未開放" hint="公司開通後就能在這裡填寫" />;

  const available = projects.filter((p) => !items.some((it) => it.project_id === p.id));
  const weekEnd = addDays(week, 6);
  const canNext = week < addDays(thisWeek, 7);

  const setItem = (idx: number, next: PlanProjectItem) => setItems((cur) => cur.map((it, i) => (i === idx ? next : it)));
  const setTodo = (idx: number, patch: Partial<PlanTodo>) =>
    setTodos((cur) => cur.map((t, i) => (i === idx ? { ...t, ...patch } : t)));

  const onSave = async () => {
    setSaving(true);
    setError(null);
    try {
      const saved = await saveMyWorkPlan(week, cleanPlan(items, todos));
      setPlan(saved);
      setItems(saved?.project_items ?? cleanPlan(items, todos).project_items);
      setTodos(saved?.todos ?? cleanPlan(items, todos).todos);
      toast.show("每週計畫已儲存", "success");
    } catch (err) {
      setError(worklogSaveErrorText((err as ApiError)?.code, apiErrorMessage(err, "儲存失敗")));
    } finally {
      setSaving(false);
    }
  };

  const flags = logFlags(plan);
  return (
    <>
      <div className="flex items-center justify-between gap-2">
        <Button variant="secondary" size="sm" onClick={() => setWeek(addDays(week, -7))} aria-label="上一週">
          ‹ 上一週
        </Button>
        <div className="text-center">
          <p className="text-[15px] font-semibold text-gray-900">
            {fmtDateWithWeekday(week)} – {fmtDateWithWeekday(weekEnd)}
          </p>
          <div className="mt-0.5 flex flex-wrap items-center justify-center gap-1.5">
            {week === thisWeek && <Pill tone="brand">本週</Pill>}
            {loaded && (plan?.submitted_at ? <Pill tone="green">已交</Pill> : <Pill tone="gray">未交</Pill>)}
            {flags.map((f) => (
              <Pill key={f} tone="amber">
                {f}
              </Pill>
            ))}
          </div>
        </div>
        <Button variant="secondary" size="sm" disabled={!canNext} onClick={() => setWeek(addDays(week, 7))} aria-label="下一週">
          下一週 ›
        </Button>
      </div>

      {!loaded ? (
        <Skeleton lines={5} />
      ) : (
        <>
          <Card title="專案與工作事項">
            <div className="space-y-3">
              {items.length === 0 && <p className="text-sm text-gray-500">還沒有加入專案</p>}
              {items.map((item, idx) => (
                <div key={item.project_id} className="rounded-xl bg-[var(--ios-fill)] p-3">
                  <div className="flex items-center justify-between gap-2">
                    <p className="min-w-0 truncate text-[15px] font-semibold text-gray-900">{projectLabel(item)}</p>
                    <button
                      type="button"
                      className="shrink-0 text-sm text-gray-400 hover:text-red-500"
                      onClick={() => setItems((cur) => cur.filter((_, i) => i !== idx))}
                    >
                      移除
                    </button>
                  </div>
                  <ul className="mt-2 space-y-2">
                    {item.tasks.map((task, tIdx) => (
                      <li key={tIdx} className="flex items-center gap-2">
                        <input
                          type="checkbox"
                          aria-label="完成"
                          className="h-5 w-5 shrink-0 accent-[var(--brand)]"
                          checked={task.done}
                          onChange={(e) =>
                            setItem(idx, { ...item, tasks: item.tasks.map((t, i) => (i === tIdx ? { ...t, done: e.target.checked } : t)) })
                          }
                        />
                        <Input
                          aria-label="工作事項"
                          value={task.text}
                          maxLength={300}
                          placeholder="工作事項"
                          className={task.done ? "text-gray-400 line-through" : undefined}
                          onChange={(e) =>
                            setItem(idx, { ...item, tasks: item.tasks.map((t, i) => (i === tIdx ? { ...t, text: e.target.value } : t)) })
                          }
                        />
                        <button
                          type="button"
                          aria-label="刪除工作事項"
                          className="flex h-10 w-8 shrink-0 items-center justify-center text-xl text-gray-400 hover:text-red-500"
                          onClick={() => setItem(idx, { ...item, tasks: item.tasks.filter((_, i) => i !== tIdx) })}
                        >
                          ×
                        </button>
                      </li>
                    ))}
                  </ul>
                  <Button
                    variant="ghost"
                    size="sm"
                    className="mt-1"
                    onClick={() => setItem(idx, { ...item, tasks: [...item.tasks, { text: "", done: false }] })}
                  >
                    ＋ 工作事項
                  </Button>
                </div>
              ))}
              {available.length > 0 && (
                <div className="flex items-center gap-2">
                  <label htmlFor="plan-add-project" className="sr-only">
                    加入專案
                  </label>
                  <div className="min-w-0 flex-1">
                    <SearchableSelect id="plan-add-project" options={available.map((p) => ({ id: p.id, label: projectLabel(p), searchText: projectLabel(p) }))} value={adding} onChange={setAdding} placeholder="輸入專案編號／名稱搜尋" emptyLabel="選擇要加入的專案…" ariaLabel="加入專案" />
                  </div>
                  <Button
                    variant="secondary"
                    disabled={!adding}
                    onClick={() => {
                      const p = projects.find((x) => x.id === adding);
                      if (!p) return;
                      setItems((cur) => [...cur, { project_id: p.id, code: p.code ?? "", name: p.name, tasks: [{ text: "", done: false }] }]);
                      setAdding("");
                    }}
                  >
                    加入
                  </Button>
                </div>
              )}
              {projects.length === 0 && items.length === 0 && (
                <p className="text-xs text-gray-400">目前沒有你參與中的專案；可以只填下方待辦。</p>
              )}
            </div>
          </Card>

          <Card title="待辦清單">
            <ul className="space-y-2">
              {todos.map((todo, idx) => (
                <li key={idx} className="flex flex-wrap items-center gap-2">
                  <input
                    type="checkbox"
                    aria-label="完成"
                    className="h-5 w-5 shrink-0 accent-[var(--brand)]"
                    checked={todo.done}
                    onChange={(e) => setTodo(idx, { done: e.target.checked })}
                  />
                  <Input
                    aria-label="待辦內容"
                    value={todo.text}
                    maxLength={300}
                    placeholder="待辦事項"
                    className={`min-w-0 flex-1 basis-40 ${todo.done ? "text-gray-400 line-through" : ""}`}
                    onChange={(e) => setTodo(idx, { text: e.target.value })}
                  />
                  <Input
                    type="date"
                    aria-label="到期日（選填）"
                    value={todo.due ?? ""}
                    className="w-40"
                    onChange={(e) => setTodo(idx, { due: e.target.value || null })}
                  />
                  <button
                    type="button"
                    aria-label="刪除待辦"
                    className="flex h-10 w-8 shrink-0 items-center justify-center text-xl text-gray-400 hover:text-red-500"
                    onClick={() => setTodos((cur) => cur.filter((_, i) => i !== idx))}
                  >
                    ×
                  </button>
                </li>
              ))}
            </ul>
            <Button variant="ghost" size="sm" className="mt-1" onClick={() => setTodos((cur) => [...cur, { text: "", done: false, due: null }])}>
              ＋ 待辦
            </Button>
          </Card>

          {error && <InlineError>{error}</InlineError>}
          <Button size="lg" block loading={saving} disabled={saving} onClick={() => void onSave()}>
            儲存每週計畫
          </Button>
        </>
      )}
    </>
  );
}

/**
 * 工作日誌＋每週工作計畫（2026-12-07）前端純函式。
 *
 * 共用型別與 `promptActions`／`promptTitle`／`promptMessage` 來自 packages/rules/src/worklog.ts
 * （API 算打卡提示、web 選按鈕共用同一份）。web 沒有相依 @hr/rules 套件（不需先 build dist），
 * 照 lib/ess-notifications.ts 的慣例直接 import 零相依的原始檔。
 *
 * 這裡放員工端／後台共用的顯示判斷：首頁提醒卡要不要出現、日誌清單怎麼排、專案下拉選項、
 * 日誌表單 → API body 的轉換。全部有單元測試（lib/__tests__/worklog.test.ts）。
 */
import type {
  PlanProjectItem,
  PlanTodo,
  WorkLog,
  WorkLogItem,
  WorklogInterview,
  WorklogPrompt,
  WorklogStatus,
} from "../../../../packages/rules/src/worklog";
import { addDays, weekdayOf } from "./ess-format";

export {
  promptActions,
  promptActionLabel,
  promptMessage,
  promptTitle,
} from "../../../../packages/rules/src/worklog";
export type {
  PlanProjectItem,
  PlanTask,
  PlanTodo,
  WeeklyPlanState,
  WorkLog,
  WorkLogItem,
  WorkPlan,
  WorklogInterview,
  WorklogInterviewKind,
  WorklogInterviewStatus,
  WorklogInterviewTrigger,
  WorklogPrompt,
  WorklogPromptAction,
  WorklogPromptKind,
  WorklogStatus,
} from "../../../../packages/rules/src/worklog";

/** 每日日誌的提示（要在彈窗內直接寫日誌）；週計畫的提示改導到 /ess/worklog?tab=plan。 */
export function isDailyPrompt(p: Pick<WorklogPrompt, "kind">): boolean {
  return p.kind === "daily_today" || p.kind === "daily_overdue" || p.kind === "daily_last_chance";
}

/**
 * 從 POST /punch 回應安全取出 worklogPrompt：舊 API 沒這欄、或 kind 不認得 → null（不跳彈窗）。
 * dates 只留 YYYY-MM-DD 字串並由舊到新排序。
 */
const PROMPT_KINDS = new Set(["daily_today", "daily_overdue", "daily_last_chance", "weekly_monday", "weekly_last_chance"]);
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function worklogPromptOf(res: unknown): WorklogPrompt | null {
  if (!res || typeof res !== "object") return null;
  return parsePrompt((res as { worklogPrompt?: unknown }).worklogPrompt);
}

/**
 * 這次打卡要依序跳的提示（2026-12-07 追加）：新 API 帶 `worklogPrompts`（陣列，依優先序、最後機會在前）；
 * 沒有這個陣列（舊 API）→ 退回只用 `worklogPrompt`。不合法的項目丟掉、重複的（同 kind＋日期＋週）只留第一個。
 */
export function worklogPromptsOf(res: unknown): WorklogPrompt[] {
  if (!res || typeof res !== "object") return [];
  const list = (res as { worklogPrompts?: unknown }).worklogPrompts;
  const raw: unknown[] = Array.isArray(list) ? list : [(res as { worklogPrompt?: unknown }).worklogPrompt];
  const seen = new Set<string>();
  const out: WorklogPrompt[] = [];
  for (const item of raw) {
    const p = parsePrompt(item);
    if (!p) continue;
    const key = `${p.kind}|${p.dates.join(",")}|${p.weekStart ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(p);
  }
  return out;
}

function parsePrompt(raw: unknown): WorklogPrompt | null {
  if (!raw || typeof raw !== "object") return null;
  const p = raw as Partial<WorklogPrompt>;
  if (typeof p.kind !== "string" || !PROMPT_KINDS.has(p.kind)) return null;
  const dates = Array.isArray(p.dates) ? p.dates.filter((d): d is string => typeof d === "string" && DATE_RE.test(d)).sort() : [];
  const weekStart = typeof p.weekStart === "string" && DATE_RE.test(p.weekStart) ? p.weekStart : null;
  const prompt: WorklogPrompt = { kind: p.kind, dates, weekStart, mustChoose: p.mustChoose === true };
  // 每日提示卻沒有日期 → 沒東西可寫，不跳。
  if (isDailyPrompt(prompt) && dates.length === 0) return null;
  return prompt;
}

/* ------------------------------------------------------- 首頁提醒卡 --- */

/**
 * ESS 首頁提醒卡的文字行；回空陣列＝整張卡不顯示。
 *   - status 為 null（404／舊 API／載入失敗）或 enabled=false → 不顯示。
 *   - 有缺寫日 →「N 天工作日誌未寫」。
 *   - 本週要交計畫、還沒交、而且已過週一下班的提醒點（monday／last_chance／overdue）→「本週工作計畫未交」。
 */
export function worklogCardLines(status: WorklogStatus | null | undefined): string[] {
  if (!status || status.enabled !== true) return [];
  const lines: string[] = [];
  const missing = Array.isArray(status.missingDates) ? status.missingDates.length : 0;
  if (missing > 0) lines.push(`${missing} 天工作日誌未寫`);
  const planDue = status.weeklyState === "monday" || status.weeklyState === "last_chance" || status.weeklyState === "overdue";
  if (status.weeklyPlanRequired && !status.weeklyPlanSubmitted && planDue) lines.push("本週工作計畫未交");
  return lines;
}

/* ---------------------------------------------------------- 日期 --- */

/** 這個日期所在那週的週一（週日算前一週）。 */
export function mondayOf(dateKey: string): string {
  const w = weekdayOf(dateKey);
  if (w < 0) return dateKey;
  return addDays(dateKey, w === 0 ? -6 : 1 - w);
}

export function isDateKey(value: string | null | undefined): value is string {
  return typeof value === "string" && DATE_RE.test(value);
}

/* ------------------------------------------------------ 每日日誌清單 --- */

export type DailyRowState = "done" | "missing";

export interface DailyRow {
  date: string;
  state: DailyRowState;
  log: WorkLog | null;
}

/**
 * 員工「每日日誌」清單：只列要寫的日子（`requiredDates`，區間內有上班打卡），新到舊。
 * 不在 requiredDates 但有寫的日誌（例如補打卡被退）一樣列出來，不讓已寫的內容消失。
 */
export function buildDailyRows(logs: readonly WorkLog[], requiredDates: readonly string[]): DailyRow[] {
  const byDate = new Map(logs.map((log) => [log.work_date, log] as const));
  const dates = new Set<string>(requiredDates.filter(isDateKey));
  for (const log of logs) if (isDateKey(log.work_date)) dates.add(log.work_date);
  return [...dates]
    .sort((a, b) => (a < b ? 1 : a > b ? -1 : 0))
    .map((date) => {
      const log = byDate.get(date) ?? null;
      return { date, state: log && hasLogContent(log) ? "done" : "missing", log };
    });
}

/** 日誌的標記（逾期補填／面談時填寫）；面談時填寫優先顯示在前。 */
export function logFlags(log: Pick<WorkLog, "filled_late" | "filled_in_meeting"> | null | undefined): string[] {
  if (!log) return [];
  const out: string[] = [];
  if (log.filled_in_meeting) out.push("面談時填寫");
  if (log.filled_late) out.push("逾期補填");
  return out;
}

export function hasLogContent(log: Pick<WorkLog, "content" | "items"> | null | undefined): boolean {
  if (!log) return false;
  if (typeof log.content === "string" && log.content.trim()) return true;
  return Array.isArray(log.items) && log.items.some((it) => !!it && (it.note?.trim() || it.project_id));
}

/* --------------------------------------------------------- 專案下拉 --- */

export interface WorklogProject {
  id: string;
  code: string | null;
  name: string;
}

/** 專案下拉的「其他／非專案」值。 */
export const OTHER_PROJECT_VALUE = "__other__";
export const OTHER_PROJECT_LABEL = "其他／非專案";

/** 下拉選項文字：「代號 名稱」，沒代號只顯示名稱。 */
export function projectLabel(p: { code?: string | null; name?: string | null }): string {
  return [p.code?.trim(), p.name?.trim()].filter(Boolean).join(" ");
}

/** 日誌項目顯示文字：有專案顯示「代號 名稱」，否則「其他／非專案」。 */
export function itemProjectLabel(item: Pick<WorkLogItem, "project_id" | "project_code" | "project_name">): string {
  if (!item.project_id && !item.project_code && !item.project_name) return OTHER_PROJECT_LABEL;
  return projectLabel({ code: item.project_code, name: item.project_name }) || OTHER_PROJECT_LABEL;
}

/* ----------------------------------------------------- 日誌表單轉換 --- */

/** 表單的一列：project＝專案 id、OTHER_PROJECT_VALUE（其他）或 ""（還沒選）。 */
export interface LogFormRow {
  project: string;
  note: string;
}

export interface LogFormValue {
  content: string;
  rows: LogFormRow[];
}

export function emptyLogForm(): LogFormValue {
  return { content: "", rows: [{ project: "", note: "" }] };
}

/** 既有日誌 → 表單（編輯／補寫用）；專案已不在我的專案清單時仍保留原專案（以 id 帶回）。 */
export function logToForm(log: WorkLog | null | undefined): LogFormValue {
  if (!log) return emptyLogForm();
  const rows = (log.items ?? []).map<LogFormRow>((it) => ({
    project: it.project_id ?? OTHER_PROJECT_VALUE,
    note: it.note ?? "",
  }));
  return { content: log.content ?? "", rows: rows.length > 0 ? rows : [{ project: "", note: "" }] };
}

/**
 * 表單 → PUT /my/worklogs/:date 的 body。
 *   - 沒選專案也沒內容的列丟掉；選了專案沒寫內容的列保留（note 空字串）。
 *   - 沒選專案但有寫內容 → 視為「其他／非專案」。
 *   - 專案 id 找不到（已離開專案）時，沿用 `previous` 裡同 id 的代號／名稱。
 */
export function formToLogBody(
  form: LogFormValue,
  projects: readonly WorklogProject[],
  previous?: readonly WorkLogItem[] | null,
): { content: string; items: WorkLogItem[] } {
  const byId = new Map(projects.map((p) => [p.id, p] as const));
  const prevById = new Map((previous ?? []).filter((it) => it.project_id).map((it) => [it.project_id as string, it] as const));
  const items: WorkLogItem[] = [];
  for (const row of form.rows) {
    const note = row.note.trim();
    if (!row.project && !note) continue;
    if (!row.project || row.project === OTHER_PROJECT_VALUE) {
      if (!note) continue;
      items.push({ project_id: null, project_code: null, project_name: null, note });
      continue;
    }
    const p = byId.get(row.project);
    const prev = prevById.get(row.project);
    items.push({
      project_id: row.project,
      project_code: p ? p.code : (prev?.project_code ?? null),
      project_name: p ? p.name : (prev?.project_name ?? null),
      note,
    });
  }
  return { content: form.content.trim(), items };
}

export function isLogBodyEmpty(body: { content: string; items: readonly WorkLogItem[] }): boolean {
  return !body.content.trim() && body.items.length === 0;
}

/** 工作日誌 API 的錯誤碼 → 中文（PUT／PATCH／查詢失敗共用）。不認得的碼 → fallback。 */
export function worklogSaveErrorText(code: string | undefined | null, fallback: string): string {
  switch (code) {
    case "future_date":
      return "不能填寫未來日期的日誌";
    case "empty":
      return "請至少寫一項工作內容";
    case "invalid_week_start":
      return "週次不正確，請重新選擇";
    case "invalid_project":
      return "選的專案不在你的專案清單裡，請重新選擇";
    case "invalid_range":
      return "日期區間不正確或太長，請縮短區間";
    case "interview_closed":
      return "這筆面談已結案，不能再修改";
    case "own_interview":
      return "不能處理自己的面談紀錄，請由其他主管處理";
    case "invalid_dates":
      return "選的日期不需要或已填寫日誌";
    case "invalid_week":
      return "只能為本週或上週申請";
    case "module_disabled":
    case "worklog_not_migrated":
      return "工作日誌功能尚未開放";
    default:
      return fallback;
  }
}

/**
 * 「功能尚未開放」類的錯誤：一律安靜處理（頁面顯示「尚未開放」、首頁卡不顯示），不當成載入失敗。
 *   - 404：後端還沒有這支端點；
 *   - 403 module_disabled：租戶把工作日誌模組關了；
 *   - 503 worklog_not_migrated：資料表還沒建（migration 未套）。
 * 其他 403（例如非主管看後台）不算，照常顯示權限錯誤。
 */
export function isWorklogUnavailable(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const { status, code } = err as { status?: number; code?: string };
  if (status === 404) return true;
  if (status === 403 && code === "module_disabled") return true;
  if (status === 503 && code === "worklog_not_migrated") return true;
  return false;
}

/* -------------------------------------------------------- 每週計畫 --- */

/** 清掉空白的工作事項／待辦（儲存前）；專案列一律保留（選了就算有計畫）。 */
export function cleanPlan(
  projectItems: readonly PlanProjectItem[],
  todos: readonly PlanTodo[],
): { project_items: PlanProjectItem[]; todos: PlanTodo[] } {
  return {
    project_items: projectItems
      .filter((p) => p.project_id)
      .map((p) => ({ ...p, tasks: p.tasks.map((t) => ({ text: t.text.trim(), done: t.done })).filter((t) => t.text) })),
    todos: todos
      .map((t) => ({ text: t.text.trim(), done: t.done, due: t.due && isDateKey(t.due) ? t.due : null }))
      .filter((t) => t.text),
  };
}

/* ---------------------------------------------------------- 面談紀錄 --- */

export const INTERVIEW_STATUS_LABEL: Record<WorklogInterview["status"], string> = {
  pending: "待面談",
  scheduled: "已預約",
  done: "已完成",
  cancelled: "已取消",
};

export const INTERVIEW_TRIGGER_LABEL: Record<WorklogInterview["trigger"], string> = {
  chose_office: "自選至主管辦公室",
  overdue_2days: "連續逾 2 日",
};

export const INTERVIEW_KIND_LABEL: Record<WorklogInterview["kind"], string> = {
  daily: "日誌",
  weekly: "週計畫",
};

/** 內容摘要（後台表格用）：總述優先，其次第一個項目；最多 n 字。 */
export function logSummary(log: Pick<WorkLog, "content" | "items"> | null | undefined, n = 40): string {
  if (!log) return "";
  const first = log.content?.trim() || (log.items ?? []).map((it) => it.note?.trim()).find(Boolean) || "";
  return first.length > n ? `${first.slice(0, n)}…` : first;
}

/* ------------------------------------------------------ 後台缺寫統計 --- */

export interface MissingStat {
  employee_id: string;
  employee_code: string | null;
  employee_name: string;
  dept_name: string | null;
  required: number;
  missing: number;
}

/**
 * 後台日誌列表 → 每人缺寫天數（只算 required 的日子；沒有內容的日誌算缺寫）。
 * 缺寫多的在前，同數依工號／姓名；全勤寫齊的人也列（missing 0）讓主管看得出誰有在寫。
 */
export function missingStats(
  rows: readonly {
    employee_id: string;
    employee_code: string | null;
    employee_name: string;
    dept_name: string | null;
    required: boolean;
    log: Pick<WorkLog, "content" | "items"> | null;
  }[],
): MissingStat[] {
  const map = new Map<string, MissingStat>();
  for (const r of rows) {
    if (!r.required) continue;
    const cur =
      map.get(r.employee_id) ??
      { employee_id: r.employee_id, employee_code: r.employee_code, employee_name: r.employee_name, dept_name: r.dept_name, required: 0, missing: 0 };
    cur.required += 1;
    if (!hasLogContent(r.log)) cur.missing += 1;
    map.set(r.employee_id, cur);
  }
  return [...map.values()].sort(
    (a, b) => b.missing - a.missing || (a.employee_code ?? "").localeCompare(b.employee_code ?? "") || a.employee_name.localeCompare(b.employee_name),
  );
}

/** ISO 時間 → <input type="datetime-local"> 的值（瀏覽器本地時區）；無效 → ""。 */
export function toDateTimeLocal(iso: string | null | undefined): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** <input type="datetime-local"> 的值 → ISO；空字串／無效 → null。 */
export function fromDateTimeLocal(value: string): string | null {
  if (!value) return null;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

/* ------------------------------------------------------ 提示佇列 --- */

/**
 * 打卡後提示佇列（首頁）：queue[0] 是正在顯示的提示；planWeek 非 null＝有週計畫選了「現在填寫」、
 * 等其他提示處理完再導頁（值是 weekStart，未知時為 ""）。
 *
 * 2026-12-07 複驗：週計畫按「現在填寫」若馬上導到 /ess/worklog?tab=plan，佇列裡剩下的提示（daily_today、
 * 週二的 daily_last_chance 這種 mustChoose）就不見了。所以改成把導頁排到最後：剩下的提示一個一個處理完，
 * 佇列空了才導頁。
 */
export interface PromptQueueState {
  queue: WorklogPrompt[];
  planWeek: string | null;
}

export function initialPromptQueue(prompts: WorklogPrompt[]): PromptQueueState {
  return { queue: prompts, planWeek: null };
}

/** 週計畫頁網址（帶週）。 */
export function planHref(weekStart: string | null | undefined): string {
  return `/ess/worklog?tab=plan${weekStart ? `&week=${weekStart}` : ""}`;
}

/**
 * 目前顯示的提示處理完（送出／稍後／至主管辦公室；週計畫選「現在填寫」時 goPlan=true）→ 下一個狀態，
 * 以及佇列清空時要導去的頁（只有之前有週計畫選了「現在填寫」才導）。
 */
export function advancePromptQueue(
  state: PromptQueueState,
  opts?: { goPlan?: boolean },
): { state: PromptQueueState; navigate: string | null } {
  const [head, ...rest] = state.queue;
  let planWeek = state.planWeek;
  if (opts?.goPlan && head) planWeek = head.weekStart ?? "";
  if (rest.length > 0) return { state: { queue: rest, planWeek }, navigate: null };
  return { state: { queue: [], planWeek: null }, navigate: planWeek !== null ? planHref(planWeek) : null };
}

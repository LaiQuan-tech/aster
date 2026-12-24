import type {
  PlanProjectItem,
  PlanTodo,
  WorkLog,
  WorkLogItem,
  WorkPlan,
  WorklogInterview,
  WorklogInterviewKind,
  WorklogInterviewTrigger,
} from "@hr/rules"
import { supabaseAdmin } from "../lib/supabase.js"
import { logger } from "../lib/logger.js"
import { bossNotificationRecipients, isBossOrPlatformAdmin, loadConfiguredBossEmpId } from "../lib/boss.js"
import { addDaysKey, type DateKey } from "../lib/tz.js"
import { isHrRole, managedDeptIds, managerOfEmployee, type SelfEmployee } from "../middleware/scope.js"
import { enqueue } from "./notify.js"
import { coveredByInterviews, loadOpenInterviews, mondayOf, worklogNotificationsEnabled } from "./worklog-status.js"

/**
 * 工作日誌／每週計畫／面談紀錄的讀寫（2026-12-07，migration 0123）。路由在 routes/worklogs.ts，
 * 排程在 services/worklog-jobs.ts，狀態與打卡提示在 services/worklog-status.ts。
 *
 * 權限（worklogScope）：老闆、HR（hr_admin）、platform_admin 看全部；主管看自己管轄的部門（含子部門）的人；
 * 其他人 → null（後台端點回 403）。員工端 /my/* 一律只碰本人（employee_id 來自 token）。
 */

export const WORK_LOG_COLS = "work_date, content, items, filled_late, filled_in_meeting, submitted_at, updated_at"
export const WORK_PLAN_COLS = "week_start, project_items, todos, filled_late, filled_in_meeting, submitted_at, updated_at"
export const INTERVIEW_COLS =
  "id, tenant_id, employee_id, kind, ref_dates, trigger, status, manager_emp_id, scheduled_at, note, completed_at, completed_by, created_at"

/* ── 形狀轉換 ───────────────────────────────────────────────────────── */

type Row = Record<string, unknown>

function arr<T>(v: unknown): T[] {
  return Array.isArray(v) ? (v as T[]) : []
}

export function toWorkLog(r: Row): WorkLog {
  return {
    work_date: String(r.work_date),
    content: typeof r.content === "string" ? r.content : "",
    items: arr<WorkLogItem>(r.items),
    filled_late: r.filled_late === true,
    filled_in_meeting: r.filled_in_meeting === true,
    submitted_at: (r.submitted_at as string | null) ?? null,
    updated_at: (r.updated_at as string | null) ?? null,
  }
}

export function toWorkPlan(r: Row): WorkPlan {
  return {
    week_start: String(r.week_start),
    project_items: arr<PlanProjectItem>(r.project_items),
    todos: arr<PlanTodo>(r.todos),
    filled_late: r.filled_late === true,
    filled_in_meeting: r.filled_in_meeting === true,
    submitted_at: (r.submitted_at as string | null) ?? null,
    updated_at: (r.updated_at as string | null) ?? null,
  }
}

export function toInterview(r: Row, emp?: { name?: string | null; emp_no?: string | null }): WorklogInterview {
  return {
    id: String(r.id),
    employee_id: String(r.employee_id),
    ...(emp ? { employee_name: emp.name ?? "", employee_code: emp.emp_no ?? "" } : {}),
    kind: r.kind as WorklogInterview["kind"],
    ref_dates: arr<string>(r.ref_dates),
    trigger: r.trigger as WorklogInterview["trigger"],
    status: r.status as WorklogInterview["status"],
    manager_emp_id: (r.manager_emp_id as string | null) ?? null,
    scheduled_at: (r.scheduled_at as string | null) ?? null,
    note: (r.note as string | null) ?? null,
    completed_at: (r.completed_at as string | null) ?? null,
    created_at: String(r.created_at),
  }
}

/* ── 權限範圍 ───────────────────────────────────────────────────────── */

export interface WorklogScope {
  /** 看全公司（老闆、HR、platform_admin）。 */
  all: boolean
  /** 不是 all 時看得到的員工（所轄部門的人）。 */
  employeeIds: string[]
}

/** 後台的可見範圍；沒有任何管理權 → null（403）。 */
export async function worklogScope(tenantId: string, self: SelfEmployee): Promise<WorklogScope | null> {
  if (self.active === false) return null
  const boss = await loadConfiguredBossEmpId(tenantId)
  if (isBossOrPlatformAdmin(boss, self) || isHrRole(self.role)) return { all: true, employeeIds: [] }
  const deptIds = await managedDeptIds(tenantId, self)
  if (deptIds.length === 0) return null
  const { data, error } = await supabaseAdmin.from("employees").select("id").eq("tenant_id", tenantId).in("dept_id", deptIds)
  if (error) throw new Error(`worklog (scope employees): ${error.message}`)
  return { all: false, employeeIds: (data ?? []).map((e) => e.id as string) }
}

export function scopeAllows(scope: WorklogScope, employeeId: string): boolean {
  return scope.all || scope.employeeIds.includes(employeeId)
}

/* ── 我的專案（日誌／計畫的專案下拉）────────────────────────────────── */

export interface ProjectOption {
  id: string
  code: string
  name: string
}

/**
 * 自己是成員（project_members）或負責人（lead_emp_id），且進行中（status='active'）、未刪除、未封存、
 * 不是預留案號（reserved_at 為 null）的專案。代號空的以空字串回。
 */
export async function myWorklogProjects(tenantId: string, employeeId: string): Promise<ProjectOption[]> {
  const { data: members, error: mErr } = await supabaseAdmin
    .from("project_members")
    .select("project_id")
    .eq("tenant_id", tenantId)
    .eq("employee_id", employeeId)
  if (mErr) throw new Error(`worklog (project members): ${mErr.message}`)
  const memberIds = Array.from(new Set((members ?? []).map((m) => m.project_id as string)))
  const cols = "id, code, name, status, archived_at, deleted_at, reserved_at, lead_emp_id"
  const base = () =>
    supabaseAdmin
      .from("projects")
      .select(cols)
      .eq("tenant_id", tenantId)
      .eq("status", "active")
      .is("deleted_at", null)
      .is("archived_at", null)
      .is("reserved_at", null)
  const [led, joined] = await Promise.all([
    base().eq("lead_emp_id", employeeId),
    memberIds.length > 0 ? base().in("id", memberIds) : Promise.resolve({ data: [], error: null }),
  ])
  if (led.error) throw new Error(`worklog (projects led): ${led.error.message}`)
  if (joined.error) throw new Error(`worklog (projects joined): ${joined.error.message}`)
  const byId = new Map<string, ProjectOption>()
  for (const p of [...((led.data ?? []) as Row[]), ...((joined.data ?? []) as Row[])]) {
    byId.set(String(p.id), { id: String(p.id), code: (p.code as string | null) ?? "", name: String(p.name ?? "") })
  }
  return Array.from(byId.values()).sort((a, b) => (a.code || a.name).localeCompare(b.code || b.name))
}

/** 這些專案 id 在本租戶的代號與名稱（寫入時以 DB 為準，不信任前端帶的代號／名稱）。查不到的 id 不在 map 裡。 */
export async function projectLabels(tenantId: string, ids: string[]): Promise<Map<string, { code: string; name: string }>> {
  const map = new Map<string, { code: string; name: string }>()
  const unique = Array.from(new Set(ids.filter(Boolean)))
  if (unique.length === 0) return map
  const { data, error } = await supabaseAdmin
    .from("projects")
    .select("id, code, name")
    .eq("tenant_id", tenantId)
    .is("deleted_at", null)
    .in("id", unique)
  if (error) throw new Error(`worklog (project labels): ${error.message}`)
  for (const p of (data ?? []) as Row[]) map.set(String(p.id), { code: (p.code as string | null) ?? "", name: String(p.name ?? "") })
  return map
}

/* ── 日誌與計畫寫入 ─────────────────────────────────────────────────── */

export class WorklogInputError extends Error {
  constructor(public code: string) {
    super(code)
  }
}

/**
 * PUT /my/worklogs/:date。不能寫未來日期（future_date）、內容與事項都空（empty）；已鎖薪資期間仍可寫（日誌不影響薪資）。
 * filled_late：第一次送出時日期早於今天才算；之後編輯沿用第一次的值。filled_in_meeting：有未結案的面談涵蓋這天（或之前已標）。
 */
export async function saveWorkLog(input: {
  tenantId: string
  employeeId: string
  workDate: DateKey
  today: DateKey
  content: string
  items: WorkLogItem[]
}): Promise<WorkLog> {
  if (input.workDate > input.today) throw new WorklogInputError("future_date")
  const content = input.content.trim()
  const rawItems = input.items.filter((i) => i.project_id || i.note.trim().length > 0)
  if (!content && rawItems.length === 0) throw new WorklogInputError("empty")
  const labels = await projectLabels(
    input.tenantId,
    rawItems.map((i) => i.project_id).filter((id): id is string => !!id),
  )
  const items: WorkLogItem[] = rawItems.map((i) => {
    if (i.project_id && !labels.has(i.project_id)) throw new WorklogInputError("invalid_project")
    const label = i.project_id ? labels.get(i.project_id) : undefined
    return {
      project_id: i.project_id ?? null,
      project_code: label ? label.code : null,
      project_name: label ? label.name : null,
      note: i.note.trim(),
      ...(typeof i.hours === "number" ? { hours: i.hours } : {}),
    }
  })

  const { data: existing, error: exErr } = await supabaseAdmin
    .from("work_logs")
    .select("id, filled_late, filled_in_meeting, submitted_at")
    .eq("tenant_id", input.tenantId)
    .eq("employee_id", input.employeeId)
    .eq("work_date", input.workDate)
    .maybeSingle()
  if (exErr) throw new Error(`worklog (existing log): ${exErr.message}`)
  const covered = coveredByInterviews(await loadOpenInterviews(input.tenantId, [input.employeeId]))
  const nowIso = new Date().toISOString()
  const filledInMeeting = (existing?.filled_in_meeting as boolean | undefined) === true || covered.dates.has(input.workDate)

  if (existing) {
    const { data, error } = await supabaseAdmin
      .from("work_logs")
      .update({ content, items, filled_in_meeting: filledInMeeting, updated_at: nowIso })
      .eq("tenant_id", input.tenantId)
      .eq("id", existing.id as string)
      .select(WORK_LOG_COLS)
      .single()
    if (error || !data) throw new Error(`worklog (update log): ${error?.message}`)
    return toWorkLog(data as Row)
  }
  const { data, error } = await supabaseAdmin
    .from("work_logs")
    .upsert(
      {
        tenant_id: input.tenantId,
        employee_id: input.employeeId,
        work_date: input.workDate,
        content,
        items,
        filled_late: input.workDate < input.today,
        filled_in_meeting: filledInMeeting,
        submitted_at: nowIso,
        updated_at: nowIso,
      },
      { onConflict: "tenant_id,employee_id,work_date" },
    )
    .select(WORK_LOG_COLS)
    .single()
  if (error || !data) throw new Error(`worklog (insert log): ${error?.message}`)
  return toWorkLog(data as Row)
}

/**
 * PUT /my/work-plans/:weekStart。weekStart 必須是週一（invalid_week_start）。
 * filled_late：第一次送出時已過週二（今天 > 週二）才算。專案列的代號／名稱以 DB 為準（查不到 → invalid_project）。
 */
export async function saveWorkPlan(input: {
  tenantId: string
  employeeId: string
  weekStart: DateKey
  today: DateKey
  projectItems: PlanProjectItem[]
  todos: PlanTodo[]
}): Promise<WorkPlan> {
  if (mondayOf(input.weekStart) !== input.weekStart) throw new WorklogInputError("invalid_week_start")
  const labels = await projectLabels(
    input.tenantId,
    input.projectItems.map((p) => p.project_id),
  )
  const projectItems: PlanProjectItem[] = input.projectItems.map((p) => {
    const label = labels.get(p.project_id)
    if (!label) throw new WorklogInputError("invalid_project")
    return {
      project_id: p.project_id,
      code: label.code,
      name: label.name,
      tasks: p.tasks.map((t) => ({ text: t.text.trim(), done: t.done === true })).filter((t) => t.text.length > 0),
    }
  })
  const todos: PlanTodo[] = input.todos
    .map((t) => ({ text: t.text.trim(), done: t.done === true, ...(t.due !== undefined ? { due: t.due ?? null } : {}) }))
    .filter((t) => t.text.length > 0)

  const { data: existing, error: exErr } = await supabaseAdmin
    .from("work_plans")
    .select("id, filled_in_meeting")
    .eq("tenant_id", input.tenantId)
    .eq("employee_id", input.employeeId)
    .eq("week_start", input.weekStart)
    .maybeSingle()
  if (exErr) throw new Error(`worklog (existing plan): ${exErr.message}`)
  const covered = coveredByInterviews(await loadOpenInterviews(input.tenantId, [input.employeeId]))
  const nowIso = new Date().toISOString()
  const filledInMeeting = (existing?.filled_in_meeting as boolean | undefined) === true || covered.weeks.has(input.weekStart)

  if (existing) {
    const { data, error } = await supabaseAdmin
      .from("work_plans")
      .update({ project_items: projectItems, todos, filled_in_meeting: filledInMeeting, updated_at: nowIso })
      .eq("tenant_id", input.tenantId)
      .eq("id", existing.id as string)
      .select(WORK_PLAN_COLS)
      .single()
    if (error || !data) throw new Error(`worklog (update plan): ${error?.message}`)
    return toWorkPlan(data as Row)
  }
  const { data, error } = await supabaseAdmin
    .from("work_plans")
    .upsert(
      {
        tenant_id: input.tenantId,
        employee_id: input.employeeId,
        week_start: input.weekStart,
        project_items: projectItems,
        todos,
        filled_late: input.today > addDaysKey(input.weekStart, 1),
        filled_in_meeting: filledInMeeting,
        submitted_at: nowIso,
        updated_at: nowIso,
      },
      { onConflict: "tenant_id,employee_id,week_start" },
    )
    .select(WORK_PLAN_COLS)
    .single()
  if (error || !data) throw new Error(`worklog (insert plan): ${error?.message}`)
  return toWorkPlan(data as Row)
}

/* ── 面談紀錄 ───────────────────────────────────────────────────────── */

function overlaps(a: readonly string[], b: readonly string[]): boolean {
  const set = new Set(a)
  return b.some((d) => set.has(d))
}

/**
 * 同人、同類、日期有交集的**未結案**（pending／scheduled）面談紀錄，最早建立的在前（created_at、id 排序）。
 * done 與 cancelled 都不算：面談完成後若又繼續缺寫，要能再建（2026-12-07 驗收）。
 */
async function openOverlappingInterviews(
  tenantId: string,
  employeeId: string,
  kind: WorklogInterviewKind,
  refDates: string[],
): Promise<Row[]> {
  const { data, error } = await supabaseAdmin
    .from("worklog_interviews")
    .select(INTERVIEW_COLS)
    .eq("tenant_id", tenantId)
    .eq("employee_id", employeeId)
    .eq("kind", kind)
    .in("status", ["pending", "scheduled"])
    .order("created_at", { ascending: true })
    .order("id", { ascending: true })
  if (error) throw new Error(`worklog (find interview): ${error.message}`)
  return ((data ?? []) as Row[]).filter((r) => overlaps(arr<string>(r.ref_dates), refDates))
}

/** 冪等判斷用：最早那筆（沒有＝null）。 */
async function findOverlappingInterview(
  tenantId: string,
  employeeId: string,
  kind: WorklogInterviewKind,
  refDates: string[],
): Promise<Row | null> {
  return (await openOverlappingInterviews(tenantId, employeeId, kind, refDates))[0] ?? null
}

export const RACE_CANCEL_NOTE = "重複自動取消"

/**
 * 寫入後再檢查一次（2026-12-07 驗收：office-visit 與 overdue-scan 同時建）：同人同類、日期有交集的未結案面談裡，
 * 最早建立的（created_at、id 排序）若不是自己 → 把自己改成 cancelled（note「重複自動取消」），回最早那筆。
 * 兩邊同時跑時看到的是同一組列、排序一致，只有最早那筆會留下。回 null＝自己就是最早那筆。
 */
export async function resolveInterviewRace(tenantId: string, mine: WorklogInterview): Promise<WorklogInterview | null> {
  const open = await openOverlappingInterviews(tenantId, mine.employee_id, mine.kind, mine.ref_dates)
  const earliest = open[0]
  if (!earliest || String(earliest.id) === mine.id) return null
  const { error } = await supabaseAdmin
    .from("worklog_interviews")
    .update({ status: "cancelled", note: RACE_CANCEL_NOTE, updated_at: new Date().toISOString() })
    .eq("tenant_id", tenantId)
    .eq("id", mine.id)
  if (error) throw new Error(`worklog (cancel duplicate interview): ${error.message}`)
  return toInterview(earliest)
}

/** 通知內文（純函式）。 */
export function interviewMessage(input: {
  name: string
  kind: WorklogInterviewKind
  trigger: WorklogInterviewTrigger
  refDates: string[]
}): { title: string; body: string } {
  const what = input.kind === "weekly" ? `${input.refDates[0] ?? ""} 當週工作計畫` : `${[...input.refDates].sort().join("、")} 工作日誌`
  if (input.trigger === "chose_office") {
    return {
      title: `工作日誌面談：${input.name}`,
      body: `${input.name} 未填寫 ${what}，選擇明早至主管辦公室填寫。請安排面談時間。`,
    }
  }
  return {
    title: `工作日誌連續未寫：${input.name}`,
    body: `${input.name} 已連續 ${input.refDates.length} 個上班日未寫工作日誌（${what}）。系統已建立面談紀錄，請安排面談。`,
  }
}

/** 通知直屬主管＋老闆（＋所有在職 platform_admin），不通知本人；比照 late-reports notifyLateReport。 */
export async function notifyWorklogInterview(input: {
  tenantId: string
  employeeId: string
  employeeName: string
  interviewId: string
  kind: WorklogInterviewKind
  trigger: WorklogInterviewTrigger
  refDates: string[]
  managerEmpId: string | null
}): Promise<number> {
  // 通知暫停中（預設）：面談紀錄照建，不通知主管與老闆。
  if (!(await worklogNotificationsEnabled(input.tenantId))) return 0
  const boss = await loadConfiguredBossEmpId(input.tenantId)
  const bossAudience = await bossNotificationRecipients(input.tenantId, boss, [input.employeeId])
  const recipients = Array.from(
    new Set(
      [input.managerEmpId, ...bossAudience].filter(
        (id): id is string => !!id && id.toLowerCase() !== input.employeeId.toLowerCase(),
      ),
    ),
  )
  if (recipients.length === 0) return 0
  const msg = interviewMessage({ name: input.employeeName, kind: input.kind, trigger: input.trigger, refDates: input.refDates })
  return enqueue({
    tenantId: input.tenantId,
    employeeIds: recipients,
    type: "worklog_interview",
    title: msg.title,
    body: msg.body,
    payload: {
      interviewId: input.interviewId,
      employeeId: input.employeeId,
      kind: input.kind,
      trigger: input.trigger,
      refDates: input.refDates,
      recipientRole: "manager",
    },
  })
}

async function employeeName(tenantId: string, employeeId: string): Promise<string> {
  const { data } = await supabaseAdmin.from("employees").select("name").eq("tenant_id", tenantId).eq("id", employeeId).maybeSingle()
  return ((data as { name?: string | null } | null)?.name ?? "").trim() || "同仁"
}

/**
 * 建面談紀錄（冪等）：同人同類日期有交集、未結案（pending／scheduled）的已存在 → 回原本那筆（created=false，不再通知）。
 * 同時建立：日期完全相同 → 部分唯一索引擋下第二筆（23505）→ 回第一筆；日期只是有交集 → 寫入後 resolveInterviewRace
 * 把較晚那筆改成 cancelled、回較早那筆。只有真的留下來的新紀錄才通知主管與老闆（通知失敗只記 log）。
 */
export async function createWorklogInterview(input: {
  tenantId: string
  employeeId: string
  kind: WorklogInterviewKind
  trigger: WorklogInterviewTrigger
  refDates: string[]
}): Promise<{ interview: WorklogInterview; created: boolean }> {
  const refDates = Array.from(new Set(input.refDates)).sort()
  const prior = await findOverlappingInterview(input.tenantId, input.employeeId, input.kind, refDates)
  if (prior) return { interview: toInterview(prior), created: false }
  const managerEmpId = await managerOfEmployee(input.tenantId, input.employeeId).catch(() => null)
  const { data, error } = await supabaseAdmin
    .from("worklog_interviews")
    .insert({
      tenant_id: input.tenantId,
      employee_id: input.employeeId,
      kind: input.kind,
      ref_dates: refDates,
      trigger: input.trigger,
      status: "pending",
      manager_emp_id: managerEmpId,
    })
    .select(INTERVIEW_COLS)
    .single()
  if (error?.code === "23505") {
    const raced = await findOverlappingInterview(input.tenantId, input.employeeId, input.kind, refDates)
    if (raced) return { interview: toInterview(raced), created: false }
  }
  if (error || !data) throw new Error(`worklog (insert interview): ${error?.message}`)
  const interview = toInterview(data as Row)
  const earlier = await resolveInterviewRace(input.tenantId, interview)
  if (earlier) return { interview: earlier, created: false }
  try {
    await notifyWorklogInterview({
      tenantId: input.tenantId,
      employeeId: input.employeeId,
      employeeName: await employeeName(input.tenantId, input.employeeId),
      interviewId: interview.id,
      kind: input.kind,
      trigger: input.trigger,
      refDates,
      managerEmpId,
    })
  } catch (err) {
    logger.warn({ err, tenantId: input.tenantId, interviewId: interview.id }, "worklog interview notify failed (record saved)")
  }
  return { interview, created: true }
}

/* ── 後台列表 ───────────────────────────────────────────────────────── */

export interface EmployeeLite {
  id: string
  name: string
  emp_no: string | null
  dept_id: string | null
  status: string | null
}

/** 範圍內（scope ∩ empId ∩ deptId）的員工；`activeOnly` 只回在職。 */
export async function scopedEmployees(
  tenantId: string,
  scope: WorklogScope,
  filters: { empId?: string; deptId?: string; activeOnly?: boolean },
): Promise<EmployeeLite[]> {
  if (!scope.all && scope.employeeIds.length === 0) return []
  let q = supabaseAdmin.from("employees").select("id, name, emp_no, dept_id, status").eq("tenant_id", tenantId)
  if (!scope.all) q = q.in("id", scope.employeeIds)
  if (filters.empId) q = q.eq("id", filters.empId)
  if (filters.deptId) q = q.eq("dept_id", filters.deptId)
  if (filters.activeOnly) q = q.eq("status", "active")
  const { data, error } = await q
  if (error) throw new Error(`worklog (employees): ${error.message}`)
  return ((data ?? []) as Row[]).map((e) => ({
    id: String(e.id),
    name: String(e.name ?? ""),
    emp_no: (e.emp_no as string | null) ?? null,
    dept_id: (e.dept_id as string | null) ?? null,
    status: (e.status as string | null) ?? null,
  }))
}

export async function deptNames(tenantId: string): Promise<Map<string, string>> {
  const { data, error } = await supabaseAdmin.from("departments").select("id, name").eq("tenant_id", tenantId)
  if (error) throw new Error(`worklog (departments): ${error.message}`)
  return new Map(((data ?? []) as Row[]).map((d) => [String(d.id), String(d.name ?? "")]))
}

/**
 * 已完成（done）的 daily 面談涵蓋的日子：employeeId → Set<date>。overdue-scan 用來把「面談過、仍未補寫」的舊日期
 * 從新一段缺寫裡扣掉（見 services/worklog-jobs.ts）。
 */
export async function doneDailyInterviewDates(tenantId: string, employeeIds: string[]): Promise<Map<string, Set<string>>> {
  const out = new Map<string, Set<string>>()
  if (employeeIds.length === 0) return out
  const { data, error } = await supabaseAdmin
    .from("worklog_interviews")
    .select("employee_id, ref_dates")
    .eq("tenant_id", tenantId)
    .eq("kind", "daily")
    .eq("status", "done")
    .in("employee_id", employeeIds)
  if (error) throw new Error(`worklog (done interviews): ${error.message}`)
  for (const r of (data ?? []) as Row[]) {
    const set = out.get(String(r.employee_id)) ?? new Set<string>()
    for (const d of arr<string>(r.ref_dates)) set.add(d)
    out.set(String(r.employee_id), set)
  }
  return out
}

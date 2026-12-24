/**
 * 工作日誌＋每週工作計畫（2026-12-07）共用型別與純函式。
 *
 * - api：`apps/api/src/services/worklog-status.ts` 算出 `WorklogPrompt` 放進打卡 201 回應。
 * - web：ESS 打卡後彈窗依 `promptActions` 決定按鈕，`promptTitle`／`promptMessage` 給文案。
 *
 * 純函式、零相依；測試在 `__tests__/worklog.test.ts`。
 */

export type WorklogPromptKind =
  | "daily_today" // 下班打卡：提醒寫今天的日誌
  | "daily_overdue" // 上班打卡：昨天（或更早）的日誌還沒寫，請補寫
  | "daily_last_chance" // 下班打卡：有缺寫日已是 D+1（最後機會）→ 只給「現在填寫」或「明早至主管辦公室」
  | "weekly_monday" // 週一下班：提醒填本週計畫
  | "weekly_last_chance" // 週二（或之後）下班：計畫仍未交 → 只給「現在填寫」或「明早至主管辦公室」

export interface WorklogPrompt {
  kind: WorklogPromptKind
  /** 相關日期 YYYY-MM-DD（每週計畫時為空陣列） */
  dates: string[]
  /** 每週計畫用，週一日期 YYYY-MM-DD */
  weekStart: string | null
  /** 對話框沒有「稍後」選項時為 true */
  mustChoose: boolean
}

export interface WorkLogItem {
  project_id: string | null
  project_code: string | null
  project_name: string | null
  note: string
  hours?: number | null
}

export interface WorkLog {
  work_date: string
  content: string
  items: WorkLogItem[]
  filled_late: boolean
  filled_in_meeting: boolean
  submitted_at: string | null
  updated_at: string | null
}

export interface PlanTask {
  text: string
  done: boolean
}

export interface PlanProjectItem {
  project_id: string
  code: string
  name: string
  tasks: PlanTask[]
}

export interface PlanTodo {
  text: string
  done: boolean
  due?: string | null
}

export interface WorkPlan {
  week_start: string
  project_items: PlanProjectItem[]
  todos: PlanTodo[]
  filled_late: boolean
  filled_in_meeting: boolean
  submitted_at: string | null
  updated_at: string | null
}

export type WeeklyPlanState = "not_due" | "monday" | "last_chance" | "overdue" | "done"

export interface WorklogStatus {
  /** 模組關閉或資料表不存在時為 false，其他欄位一律回空值 */
  enabled: boolean
  /** 近 14 天有上班打卡但沒寫日誌的日期，新到舊排列 */
  missingDates: string[]
  consecutiveMissing: number
  /** 本週週一 */
  weekStart: string
  weeklyPlanRequired: boolean
  weeklyPlanSubmitted: boolean
  weeklyState: WeeklyPlanState
  /** 本人尚未結案的面談紀錄數 */
  pendingInterviews: number
}

export type WorklogInterviewKind = "daily" | "weekly"
export type WorklogInterviewTrigger = "chose_office" | "overdue_2days"
export type WorklogInterviewStatus = "pending" | "scheduled" | "done" | "cancelled"

export interface WorklogInterview {
  id: string
  employee_id: string
  employee_name?: string
  employee_code?: string
  kind: WorklogInterviewKind
  ref_dates: string[]
  trigger: WorklogInterviewTrigger
  status: WorklogInterviewStatus
  manager_emp_id: string | null
  scheduled_at: string | null
  note: string | null
  completed_at: string | null
  created_at: string
}

export type WorklogPromptAction = "fill_now" | "later" | "office"

/** 對話框按鈕：最後機會只給「現在填寫」「明早至主管辦公室」，其他給「現在填寫」「稍後」。 */
export function promptActions(p: WorklogPrompt): WorklogPromptAction[] {
  return p.mustChoose ? ["fill_now", "office"] : ["fill_now", "later"]
}

/** 按鈕中文標籤。 */
export function promptActionLabel(a: WorklogPromptAction): string {
  switch (a) {
    case "fill_now":
      return "現在填寫"
    case "later":
      return "稍後"
    case "office":
      return "明早至主管辦公室填寫"
  }
}

function mmdd(date: string): string {
  const m = /^\d{4}-(\d{2})-(\d{2})$/.exec(date)
  if (!m) return date
  return `${Number(m[1])}/${Number(m[2])}`
}

function datesText(dates: string[]): string {
  if (dates.length === 0) return ""
  return [...dates].sort().map(mmdd).join("、")
}

export function promptTitle(p: WorklogPrompt): string {
  switch (p.kind) {
    case "daily_today":
      return "記得寫今天的工作日誌"
    case "daily_overdue":
      return "工作日誌尚未填寫"
    case "daily_last_chance":
      return "工作日誌最後補寫機會"
    case "weekly_monday":
      return "填寫本週工作計畫"
    case "weekly_last_chance":
      return "本週工作計畫尚未填寫"
  }
}

export function promptMessage(p: WorklogPrompt): string {
  const d = datesText(p.dates)
  switch (p.kind) {
    case "daily_today":
      return "下班前花一分鐘記錄今天做了哪些工作（可選專案）。"
    case "daily_overdue":
      return d ? `${d} 的工作日誌還沒寫，請補寫。` : "有工作日誌還沒寫，請補寫。"
    case "daily_last_chance":
      return d
        ? `${d} 的工作日誌仍未填寫，今天是最後補寫機會。請現在填寫，或明早至主管辦公室填寫。`
        : "工作日誌仍未填寫，今天是最後補寫機會。請現在填寫，或明早至主管辦公室填寫。"
    case "weekly_monday":
      return "請填寫本週工作計畫：本週要推進的專案與待辦事項。"
    case "weekly_last_chance":
      return "本週工作計畫仍未填寫。請現在填寫，或明早至主管辦公室填寫。"
  }
}

/** 模組開關 key（tenants.features.adminModules.worklog）與 ESS 分頁 key。 */
export const WORKLOG_MODULE_KEY = "worklog"

/**
 * 工作日誌模組是否開啟（API 與 web 共用同一個讀法）。
 *
 * 與公務車（必須明確 true）不同：工作日誌**預設開**——`adminModules.worklog` 沒設＝開，只有明確 `false` 才關。
 * 這是「程式預設」，不需要在 tenants.features 寫資料列（業主要求亞斯特正式租戶預設開）。
 */
export function isWorklogModuleEnabled(features: Record<string, unknown> | null | undefined): boolean {
  const raw = features?.adminModules
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return true
  return (raw as Record<string, unknown>)[WORKLOG_MODULE_KEY] !== false
}

/**
 * 工作日誌的主動通知是否開啟（2026-12-25 業主：先暫停）。**預設暫停**——只有 `features.worklog.notificationsEnabled === true`
 * 才開；與模組開關分開，暫停時日誌／計畫／面談頁面照常可用。暫停＝打卡後不跳填寫提示、週二不發計畫提醒、
 * 不自動建面談紀錄、面談不通知主管與老闆。
 */
export function isWorklogNotificationsEnabled(features: Record<string, unknown> | null | undefined): boolean {
  const raw = features?.worklog
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false
  return (raw as Record<string, unknown>).notificationsEnabled === true
}

/**
 * 同一次打卡有多個提示時的顯示順序（2026-12-07 驗收）：所有「最後機會」（mustChoose）在前，其餘依
 * weekly_monday → daily_today；上班卡只有 daily_overdue。API 的 `worklogPrompts` 依此排序，`worklogPrompt`＝第一個。
 */
export const WORKLOG_PROMPT_PRIORITY: readonly WorklogPromptKind[] = [
  "daily_last_chance",
  "weekly_last_chance",
  "daily_overdue",
  "weekly_monday",
  "daily_today",
]

/** 依 WORKLOG_PROMPT_PRIORITY 排序（不改原陣列）。 */
export function sortWorklogPrompts(prompts: readonly WorklogPrompt[]): WorklogPrompt[] {
  const rank = (p: WorklogPrompt) => {
    const i = WORKLOG_PROMPT_PRIORITY.indexOf(p.kind)
    return i < 0 ? WORKLOG_PROMPT_PRIORITY.length : i
  }
  return [...prompts].sort((a, b) => rank(a) - rank(b))
}

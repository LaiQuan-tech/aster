/**
 * permissions — 角色權限的單一來源（2026-12-27 業主決策：總務行政角色、
 * 會計／HR 可見範圍、權限總覽頁可編輯）。
 *
 * 模型：角色 × 功能（capability）× 等級（none 看不到／view 只能看／
 * edit 可編輯／approve 可審核）。預設值寫在這裡（DEFAULT_PERMISSION_MATRIX），
 * 租戶在權限總覽頁改過的存 tenants.features.permissionMatrix（只存與預設不同的格子），
 * 讀的時候疊上去——API 守門（middleware/capability.ts）、後台選單
 * （web lib/admin-nav.ts）與權限總覽頁都讀同一份，不再各寫一套。
 *
 * 防呆（不可被設定改掉）：
 *   • platform_admin（老闆／平台管理員）永遠全部 approve，矩陣裡鎖定。
 *   • admin.permissions（改權限本身）只有 platform_admin／hr_admin 可持有，
 *     其他角色存了也不生效（讀的時候夾掉），避免把改權限的權力外放。
 *   • 「不能把自己或最後一位管理員鎖死」在 API 寫入端檢查
 *     （routes/permissions.ts），這裡只負責讀法。
 *
 * 會計／HR 最小權限建議（預設值即建議，管理員可在權限總覽調整）：
 *   • 會計：財務（請款放款、費用、名冊）與專案可編輯；人事只看基本資料
 *     （姓名／部門／匯款帳戶，供付款對象辨識），不看薪資、考核、招募與
 *     身分證／地址／生日等個資；不看專案分潤比例與獎金池。
 *   • HR：人事、薪資、招募、考核可編輯；專案只看進度，不看分潤比例；
 *     放款金額明細不看（finance.disbursements 預設 none，老闆／會計處理）。
 *   • 總務行政：只操作總務區（公務車、值日／總機、公告與公司資訊），
 *     不看薪資／財務／人事明細（員工基本資料唯讀，供排值日辨識）。
 */

export const PERMISSION_ROLES = [
  "platform_admin",
  "hr_admin",
  "accountant",
  "general_affairs",
  "manager",
  "employee",
] as const
export type PermissionRole = (typeof PERMISSION_ROLES)[number]

export const PERMISSION_ROLE_LABELS: Record<PermissionRole, string> = {
  platform_admin: "老闆／平台管理員",
  hr_admin: "HR",
  accountant: "會計",
  general_affairs: "總務行政",
  manager: "主管",
  employee: "員工",
}

export const PERMISSION_LEVELS = ["none", "view", "edit", "approve"] as const
export type PermissionLevel = (typeof PERMISSION_LEVELS)[number]
export const PERMISSION_LEVEL_LABELS: Record<PermissionLevel, string> = {
  none: "看不到",
  view: "只能看",
  edit: "可編輯",
  approve: "可審核",
}
const LEVEL_RANK: Record<PermissionLevel, number> = { none: 0, view: 1, edit: 2, approve: 3 }

export interface CapabilityDef {
  key: string
  label: string
  group: string
  desc: string
}

export const CAPABILITIES: readonly CapabilityDef[] = [
  { key: "hr.employees", label: "員工主檔與組織表", group: "人資", desc: "員工資料、部門與組織圖；會計／總務的「只能看」只含姓名、部門與匯款帳戶，不含個資明細" },
  { key: "hr.attendance", label: "出勤與假別", group: "人資", desc: "打卡紀錄、出勤統計表、假別餘額與核銷" },
  { key: "hr.payroll", label: "薪資與月結發薪", group: "人資", desc: "薪資結構、薪資單、所得稅代扣設定、月結鎖定" },
  { key: "hr.recruitment", label: "招募", group: "人資", desc: "職缺、候選人、面試；錄用後由 HR 手動建檔，不自動建員工" },
  { key: "hr.kpi", label: "績效考核與考核獎金", group: "人資", desc: "考核範本、評分、定案與考核連動獎金設定" },
  { key: "finance.disbursements", label: "請款與放款（含金額明細）", group: "會計", desc: "請款單、放款單與金額明細；HR 預設看不到，避免人事與金流混在一起" },
  { key: "finance.expenses", label: "費用、報銷與預支", group: "會計", desc: "費用與給付、報銷核銷、預支" },
  { key: "finance.directory", label: "客戶／廠商名冊", group: "會計", desc: "客戶檔、廠商名冊與名片批次建檔；有往來紀錄的客戶不可刪除" },
  { key: "projects.view", label: "專案進度與任務", group: "專案", desc: "專案列表、看板、任務、留言與客戶進度頁" },
  { key: "projects.profitShare", label: "專案分潤比例與獎金池", group: "專案", desc: "分潤趴數、獎金池、毛利；預設只有老闆與該案負責人，HR／會計看不到" },
  { key: "general.vehicles", label: "公務車", group: "總務", desc: "車輛主檔、預約、用車紀錄、保養提醒" },
  { key: "general.duty", label: "值日／總機", group: "總務", desc: "值日排班、換班與總機輪值" },
  { key: "general.announcements", label: "公告與公司資訊", group: "總務", desc: "公告發布、公司資訊維護" },
  { key: "review.approve", label: "審核中心簽核", group: "審核", desc: "表單簽核、放款審核等依簽核流程指派的關卡" },
  { key: "admin.settings", label: "公司與系統設定", group: "管理", desc: "模組開關、規則參數、進階功能" },
  { key: "admin.permissions", label: "權限總覽與調整", group: "管理", desc: "看與改這張權限矩陣；只有老闆／平台管理員與 HR 可持有" },
  { key: "admin.audit", label: "稽核紀錄與備份", group: "管理", desc: "稽核 log、資料快照備份" },
] as const

export type CapabilityKey = (typeof CAPABILITIES)[number]["key"]
const CAPABILITY_KEYS = new Set(CAPABILITIES.map((c) => c.key))
export function isCapabilityKey(key: string): key is CapabilityKey {
  return CAPABILITY_KEYS.has(key as CapabilityKey)
}

type RoleLevels = Partial<Record<PermissionRole, PermissionLevel>>

/** 預設矩陣（platform_admin 不列：一律 approve 且鎖定）。 */
export const DEFAULT_PERMISSION_MATRIX: Record<string, RoleLevels> = {
  "hr.employees": { hr_admin: "edit", accountant: "view", general_affairs: "view", manager: "view", employee: "none" },
  "hr.attendance": { hr_admin: "edit", accountant: "view", general_affairs: "none", manager: "view", employee: "none" },
  "hr.payroll": { hr_admin: "edit", accountant: "none", general_affairs: "none", manager: "none", employee: "none" },
  "hr.recruitment": { hr_admin: "edit", accountant: "none", general_affairs: "none", manager: "view", employee: "none" },
  "hr.kpi": { hr_admin: "edit", accountant: "none", general_affairs: "none", manager: "approve", employee: "none" },
  "finance.disbursements": { hr_admin: "none", accountant: "edit", general_affairs: "none", manager: "none", employee: "none" },
  "finance.expenses": { hr_admin: "edit", accountant: "edit", general_affairs: "none", manager: "view", employee: "none" },
  "finance.directory": { hr_admin: "edit", accountant: "edit", general_affairs: "none", manager: "view", employee: "view" },
  "projects.view": { hr_admin: "edit", accountant: "edit", general_affairs: "none", manager: "edit", employee: "view" },
  "projects.profitShare": { hr_admin: "none", accountant: "none", general_affairs: "none", manager: "none", employee: "none" },
  "general.vehicles": { hr_admin: "edit", accountant: "none", general_affairs: "edit", manager: "view", employee: "view" },
  "general.duty": { hr_admin: "edit", accountant: "none", general_affairs: "edit", manager: "view", employee: "view" },
  "general.announcements": { hr_admin: "edit", accountant: "view", general_affairs: "edit", manager: "view", employee: "view" },
  "review.approve": { hr_admin: "approve", accountant: "approve", general_affairs: "none", manager: "approve", employee: "none" },
  "admin.settings": { hr_admin: "edit", accountant: "none", general_affairs: "none", manager: "none", employee: "none" },
  "admin.permissions": { hr_admin: "edit", accountant: "none", general_affairs: "none", manager: "none", employee: "none" },
  "admin.audit": { hr_admin: "view", accountant: "none", general_affairs: "none", manager: "none", employee: "none" },
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v)
}
function isLevel(v: unknown): v is PermissionLevel {
  return typeof v === "string" && (PERMISSION_LEVELS as readonly string[]).includes(v)
}
function isRole(v: string): v is PermissionRole {
  return (PERMISSION_ROLES as readonly string[]).includes(v)
}

/** tenants.features.permissionMatrix 的覆寫格子（只認已知 capability／role／level）。 */
export function permissionOverridesOf(features: unknown): Record<string, RoleLevels> {
  const raw = isRecord(features) ? features.permissionMatrix : null
  if (!isRecord(raw)) return {}
  const out: Record<string, RoleLevels> = {}
  for (const [cap, roles] of Object.entries(raw)) {
    if (!isCapabilityKey(cap) || !isRecord(roles)) continue
    const cells: RoleLevels = {}
    for (const [role, level] of Object.entries(roles)) {
      if (isRole(role) && role !== "platform_admin" && isLevel(level)) cells[role] = level
    }
    if (Object.keys(cells).length > 0) out[cap] = cells
  }
  return out
}

/** 某角色對某功能的等級（套覆寫＋防呆夾制）。未知角色／功能一律 none。 */
export function permissionLevel(features: unknown, role: string | null | undefined, capability: string): PermissionLevel {
  if (!role || !isCapabilityKey(capability)) return "none"
  if (role === "platform_admin") return "approve"
  if (!isRole(role)) return "none"
  const override = permissionOverridesOf(features)[capability]?.[role]
  const level = override ?? DEFAULT_PERMISSION_MATRIX[capability]?.[role] ?? "none"
  // 改權限的權力不外放：只有 HR（與鎖定的 platform_admin）可持有。
  if (capability === "admin.permissions" && role !== "hr_admin") return "none"
  return level
}

export function canPermission(
  features: unknown,
  role: string | null | undefined,
  capability: string,
  min: PermissionLevel,
): boolean {
  return LEVEL_RANK[permissionLevel(features, role, capability)] >= LEVEL_RANK[min]
}

/** 完整矩陣（權限總覽頁用）：每格含等級、是否被改過、是否鎖定。 */
export function permissionMatrix(features: unknown): Array<{
  capability: CapabilityDef
  cells: Record<PermissionRole, { level: PermissionLevel; overridden: boolean; locked: boolean }>
}> {
  const overrides = permissionOverridesOf(features)
  return CAPABILITIES.map((capability) => {
    const cells = {} as Record<PermissionRole, { level: PermissionLevel; overridden: boolean; locked: boolean }>
    for (const role of PERMISSION_ROLES) {
      cells[role] = {
        level: permissionLevel(features, role, capability.key),
        overridden: overrides[capability.key]?.[role] !== undefined,
        locked: role === "platform_admin" || (capability.key === "admin.permissions" && role !== "hr_admin"),
      }
    }
    return { capability, cells }
  })
}

/**
 * 把一格設定寫回 features.permissionMatrix（回新物件，不改原值）：
 * 與預設相同就移除覆寫，存的永遠只有「改過的格子」。
 */
export function withPermissionOverride(
  features: unknown,
  capability: string,
  role: string,
  level: PermissionLevel,
): Record<string, unknown> {
  const base = isRecord(features) ? { ...features } : {}
  const overrides = permissionOverridesOf(features)
  if (!isCapabilityKey(capability) || !isRole(role) || role === "platform_admin") return base
  const cells = { ...(overrides[capability] ?? {}) }
  if (level === (DEFAULT_PERMISSION_MATRIX[capability]?.[role] ?? "none")) delete cells[role]
  else cells[role] = level
  if (Object.keys(cells).length > 0) overrides[capability] = cells
  else delete overrides[capability]
  if (Object.keys(overrides).length > 0) base.permissionMatrix = overrides
  else delete base.permissionMatrix
  return base
}

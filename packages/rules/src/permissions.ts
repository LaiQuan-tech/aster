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
 *   • 會計：財務（請款放款、費用、名冊）、專案與出勤月表可編輯；人事只看基本資料
 *     （姓名／部門／匯款帳戶，供付款對象辨識），不看薪資、考核、招募與
 *     身分證／地址／生日等個資；不看專案分潤比例與獎金池。
 *   • HR 管理員：全後台（人事、薪資、招募、考核、請款放款金額明細皆可編輯，
 *     2026-12-28 業主：管理員應全看）；只有分潤趴數預設不看（老闆收權）。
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
  { key: "hr.attendance", label: "出勤與假別", group: "人資", desc: "打卡紀錄、出勤統計表、班別行事曆、假別餘額與核銷；員工看自己的、主管看部屬的不受影響" },
  { key: "hr.payroll", label: "薪資與月結發薪", group: "人資", desc: "薪資結構、薪資單、所得稅代扣、月結鎖定，以及獎金、三節與加班超額的發放；員工看自己的薪資單不受影響" },
  { key: "hr.recruitment", label: "招募", group: "人資", desc: "職缺、候選人、面試；錄用後由 HR 手動建檔，不自動建員工" },
  { key: "hr.kpi", label: "績效考核與考核獎金", group: "人資", desc: "考核範本、評分、定案與考核連動獎金設定；被指定的考核人照樣能評分" },
  { key: "finance.disbursements", label: "請款與放款（含金額明細）", group: "會計", desc: "請款、入帳、放款單與金額明細；「可審核」才能跳過簽核強制付款。被指定簽核的人、專案負責人看自己的案子不受影響" },
  { key: "finance.expenses", label: "費用、報銷與預支", group: "會計", desc: "報銷核銷、預支撥款與核銷；員工報自己的帳不受影響" },
  { key: "finance.directory", label: "客戶／廠商名冊", group: "會計", desc: "客戶檔、廠商名冊與匯款帳戶、公司主體；名稱清單全公司都看得到，「看不到」是指匯款帳戶等明細" },
  { key: "projects.view", label: "專案進度與任務", group: "專案", desc: "專案資料、任務、留言與客戶進度連結；基本資料全公司都看得到。專案負責人與部門主管改自己案子的權限另依專案身分，不受影響" },
  { key: "projects.profitShare", label: "專案分潤比例與獎金池", group: "專案", desc: "分潤趴數、獎金池、毛利；預設只有老闆與該案負責人，HR／會計看不到" },
  { key: "general.vehicles", label: "公務車", group: "總務", desc: "車輛主檔、預約、用車紀錄、保養提醒" },
  { key: "general.duty", label: "值日／總機", group: "總務", desc: "值日排班、換班與總機輪值" },
  { key: "general.announcements", label: "公告與公司資訊", group: "總務", desc: "公告發布、公司資訊維護" },
  { key: "review.approve", label: "審核中心簽核", group: "審核", desc: "表單簽核、放款審核；能不能簽由簽核流程指派的人決定" },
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

/**
 * 預設矩陣（platform_admin 不列：一律 approve 且鎖定）。
 *
 * 2026-12-28：預設值＝**各角色在程式裡實際做得到的事**（角色守門），不是「建議值」。矩陣真正接上 API 之後，
 * 預設值寫低了就會把原本能做事的人擋掉，所以下列幾格往上修正成現況：
 * 會計的出勤（出勤月表核准一直是會計在做）、HR 的稽核備份（可手動備份）、HR 的放款（可強制付款＝approve），
 * 以及全公司本來就能看的公務車／值日／專案基本資料／名冊（none 改 view）。
 */
export const DEFAULT_PERMISSION_MATRIX: Record<string, RoleLevels> = {
  "hr.employees": { hr_admin: "edit", accountant: "view", general_affairs: "view", manager: "view", employee: "none" },
  "hr.attendance": { hr_admin: "edit", accountant: "edit", general_affairs: "none", manager: "view", employee: "none" },
  "hr.payroll": { hr_admin: "edit", accountant: "none", general_affairs: "none", manager: "none", employee: "none" },
  "hr.recruitment": { hr_admin: "edit", accountant: "none", general_affairs: "none", manager: "none", employee: "none" },
  "hr.kpi": { hr_admin: "edit", accountant: "none", general_affairs: "none", manager: "edit", employee: "none" },
  "finance.disbursements": { hr_admin: "approve", accountant: "edit", general_affairs: "none", manager: "none", employee: "none" },
  "finance.expenses": { hr_admin: "edit", accountant: "edit", general_affairs: "none", manager: "none", employee: "none" },
  "finance.directory": { hr_admin: "edit", accountant: "edit", general_affairs: "view", manager: "view", employee: "view" },
  "projects.view": { hr_admin: "edit", accountant: "edit", general_affairs: "view", manager: "edit", employee: "view" },
  "projects.profitShare": { hr_admin: "none", accountant: "none", general_affairs: "none", manager: "none", employee: "none" },
  "general.vehicles": { hr_admin: "edit", accountant: "view", general_affairs: "edit", manager: "view", employee: "view" },
  "general.duty": { hr_admin: "edit", accountant: "view", general_affairs: "edit", manager: "view", employee: "view" },
  "general.announcements": { hr_admin: "edit", accountant: "view", general_affairs: "edit", manager: "view", employee: "view" },
  "review.approve": { hr_admin: "approve", accountant: "approve", general_affairs: "none", manager: "approve", employee: "none" },
  "admin.settings": { hr_admin: "edit", accountant: "none", general_affairs: "none", manager: "none", employee: "none" },
  "admin.permissions": { hr_admin: "edit", accountant: "none", general_affairs: "none", manager: "none", employee: "none" },
  "admin.audit": { hr_admin: "edit", accountant: "none", general_affairs: "none", manager: "none", employee: "none" },
}

/**
 * 每一格「可以改成哪些等級」。**只列改了真的有作用的等級**；沒列在這裡的格子＝尚未開放調整（鎖定，
 * 畫面標示、API 拒絕、讀的時候忽略舊覆寫），不再出現「改了顯示已生效、其實沒作用」。
 *
 * 有角色守門的功能（薪資、費用…）矩陣只能收緊，所以選項最高只到預設值；只靠矩陣守門的功能
 * （公務車、值日、公告、放款）才列得出比預設高的選項。全公司都讀得到的功能沒有「看不到」這個選項。
 */
const ADJUSTABLE_LEVELS: Record<string, Partial<Record<PermissionRole, readonly PermissionLevel[]>>> = {
  "hr.employees": {
    hr_admin: ["none", "view", "edit"],
    accountant: ["none", "view"],
    general_affairs: ["none", "view"],
    manager: ["none", "view"],
  },
  "hr.attendance": { hr_admin: ["none", "view", "edit"], accountant: ["none", "view", "edit"] },
  "hr.payroll": { hr_admin: ["none", "view", "edit"] },
  "hr.recruitment": { hr_admin: ["none", "view", "edit"] },
  "hr.kpi": { hr_admin: ["none", "view", "edit"] },
  "finance.disbursements": {
    hr_admin: ["none", "view", "edit", "approve"],
    accountant: ["none", "view", "edit", "approve"],
    general_affairs: ["none", "view", "edit"],
    manager: ["none", "view", "edit"],
  },
  "finance.expenses": { hr_admin: ["none", "view", "edit"], accountant: ["none", "view", "edit"] },
  "finance.directory": { hr_admin: ["none", "view", "edit"], accountant: ["none", "view", "edit"] },
  "projects.view": {
    hr_admin: ["view", "edit"],
    accountant: ["view", "edit"],
    general_affairs: ["view", "edit"],
    manager: ["view", "edit"],
    employee: ["view", "edit"],
  },
  "projects.profitShare": { hr_admin: ["none", "view"] },
  "general.vehicles": allRoles(["view", "edit"]),
  "general.duty": allRoles(["view", "edit"]),
  "general.announcements": allRoles(["view", "edit"]),
  "admin.settings": { hr_admin: ["none", "view", "edit"] },
  "admin.permissions": { hr_admin: ["none", "view", "edit"] },
  "admin.audit": { hr_admin: ["none", "view", "edit"] },
}

function allRoles(levels: readonly PermissionLevel[]): Partial<Record<PermissionRole, readonly PermissionLevel[]>> {
  return { hr_admin: levels, accountant: levels, general_affairs: levels, manager: levels, employee: levels }
}

/** 這一格能選的等級；空陣列＝不能調整。 */
export function permissionOptions(capability: string, role: string): readonly PermissionLevel[] {
  return isRole(role) ? (ADJUSTABLE_LEVELS[capability]?.[role] ?? []) : []
}

/** 金流、薪資、獎金與「改權限」本身：只有老闆／平台管理員能改這幾列（routes/permissions.ts 守門）。 */
export const BOSS_ONLY_CAPABILITIES: ReadonlySet<string> = new Set([
  "hr.payroll",
  "hr.kpi",
  "finance.disbursements",
  "finance.expenses",
  "finance.directory",
  "projects.profitShare",
  "admin.permissions",
])

/** 不能調整的格子要寫明原因；可調整回 null。 */
export function permissionLockReason(capability: string, role: string): string | null {
  if (role === "platform_admin") return "老闆／平台管理員固定全開"
  if (permissionOptions(capability, role).length > 0) return null
  if (capability === "admin.permissions") return "只有老闆／平台管理員與 HR 可以持有"
  if (capability === "review.approve") return "尚未開放調整：能不能簽由簽核流程指派的人決定"
  return "尚未開放調整"
}

/** 舊覆寫套到現在的選項：沒有這個等級就取不超過它的最高選項；連最低都超過就取最低。鎖定格子回 null（用預設）。 */
function clampToOptions(options: readonly PermissionLevel[], level: PermissionLevel): PermissionLevel | null {
  if (options.length === 0) return null
  const allowed = options.filter((o) => LEVEL_RANK[o] <= LEVEL_RANK[level])
  return allowed.length > 0 ? allowed[allowed.length - 1] : options[0]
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
  // 改權限的權力不外放（只有 HR 可持有）與尚未開放調整的格子：選項是空的，存了也不生效。
  const effective = override ? clampToOptions(permissionOptions(capability, role), override) : null
  return effective ?? DEFAULT_PERMISSION_MATRIX[capability]?.[role] ?? "none"
}

export function canPermission(
  features: unknown,
  role: string | null | undefined,
  capability: string,
  min: PermissionLevel,
): boolean {
  return LEVEL_RANK[permissionLevel(features, role, capability)] >= LEVEL_RANK[min]
}

export interface PermissionCell {
  level: PermissionLevel
  overridden: boolean
  locked: boolean
  /** 可以選的等級（鎖定＝空）。 */
  options: readonly PermissionLevel[]
  /** 鎖定原因（白話）；可調整為 null。 */
  lockReason: string | null
}

/** 完整矩陣（權限總覽頁用）：每格含等級、是否被改過、能選哪些等級、是否鎖定與原因。 */
export function permissionMatrix(features: unknown): Array<{
  capability: CapabilityDef
  cells: Record<PermissionRole, PermissionCell>
}> {
  return CAPABILITIES.map((capability) => {
    const cells = {} as Record<PermissionRole, PermissionCell>
    for (const role of PERMISSION_ROLES) {
      const level = permissionLevel(features, role, capability.key)
      const lockReason = permissionLockReason(capability.key, role)
      cells[role] = {
        level,
        overridden: lockReason === null && level !== (DEFAULT_PERMISSION_MATRIX[capability.key]?.[role] ?? "none"),
        locked: lockReason !== null,
        options: lockReason === null ? permissionOptions(capability.key, role) : [],
        lockReason,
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

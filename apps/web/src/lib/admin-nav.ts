/**
 * 後台（/admin）導覽的單一來源（純函式、無 React；全部有 vitest）。
 *
 * 2026-09 後台簡化：側欄 48 項收成 9 個分區（ADMIN_SECTIONS；2026-12-27 改角色分區：首頁／審核中心／人資／會計／專案／總務／管理，
 * 總務同日新增：公務車由管理區搬入，值日／總機與公告與資訊由人資區搬入，給總務職位集中管理），每區用分頁（ADMIN_TABS）
 * 切換，既有網址全部保留；7 個沒在用的模組（ADMIN_MODULES）預設不列在分頁列與首頁，
 * 「管理 → 站台設定 → 進階功能」把 tenants.features.adminModules[key] 勾成 true 才出現，直開網址不擋
 * （AdminShell 用 tabsForSection(…, { includeTab }) 把它塞回分頁列並標「未啟用」）。
 *
 * 這個檔案負責：
 *   - `ADMIN_SECTIONS`／`ADMIN_TABS`：分區與分頁的 key／label／href／title／desc
 *     （key 與 href 是其他工作包的依賴，**不要改名**）。
 *   - `ADMIN_ROUTES`：由分頁攤平的路由表；`resolveAdminPath()` 依 pathname 決定分區、分頁、
 *     頁首標題／說明、內容寬度、是否 detail 頁（動態子路徑）與返回鍵目標。
 *   - `tabsForSection()`／`subTabsFor()`：AdminShell 分頁列。2026-12-27 選單合併：有 children 的
 *     tab 左欄只列父項一列，子分頁在頁面頂部頁籤列（桌機＋手機）；tabsForSection 回傳的父項
 *     children 已逐 child 守門（module／hrOnly／personal／groupOverview／groupFinancials／會計範圍），
 *     父項可見＝至少一 child 可見，父項 href＝第一個可見 child。會計範圍的 tabs 清單可存父項 key
 *     （整個群組）或子分頁 key（只開那一頁）；舊分頁 key 保留成子分頁 key，不因合併擴權。
 *   - `searchAdminNav()`：側欄搜尋只搜葉頁（子分頁直達），同名同址去重。
 *   - `adminModulesOf()`／`isModuleEnabled()`：隱藏模組開關的讀法。
 *   - `ADMIN_REDIRECTS`：舊網址轉址；apps/web/next.config.ts 維持同一份（單元測試對照）。
 *   - 角色導覽（2026-09-23 W4 會計角色）：`RoleNavConfig`／`ACCOUNTANT_DEFAULT_NAV`／
 *     `roleNavOf(role, features)`／`sectionsForRole()`／`tabsForSection(…, { roleNav })`——
 *     會計預設看審核中心、會計區（不含款項往來）、專案區的專案、人資區的員工與出勤統計表；
 *     管理區只剩個人頁「AI 連接」（2026-12-27 選項清單頁移除、改各表單就地維護，站台頁一併移除），
 *     範圍可由 tenants.features.roles.accountant 覆蓋（管理 → 進階功能）。這只是導覽可見性，
 *     真正的守門在 API（requireFinance／canSeeBonus）。
 *   - `isAdminPathAllowed({ pathname, roleNav, modules })`（2026-09-23 驗收修正）：直開網址時
 *     這個角色能不能看這一頁；AdminShell 不渲染未開放的頁、首頁卡片依它隱藏。HR 一律 true。
 *   - `AdminTab.hrOnly`（2026-10-11 集團總覽起；集團總覽 2026-10-27 已移到首頁、獎金分潤同日改為頁內區塊守門，目前帶這個旗標的是月結發薪、特殊假別、法規與未核准加班等子分頁）：只給 HR／平台管理員的分頁。帶了 roleNav（會計）就一律不列，
 *     即使租戶自訂的會計範圍沒限縮該分區的分頁；直開網址同樣走 isAdminPathAllowed 擋掉。
 *   - `AdminTab.groupFinancials`（2026-10-26 老闆與一般 HR 分開）：集團財務頁的旗標（原用於集團總覽，之後是獎金分潤；2026-10-27 集團總覽移到首頁、獎金分潤總表改在頁內區塊守門，目前沒有分頁帶這個旗標，機制保留）。只有 /me.canSeeGroupFinancials
 *     （老闆／platform_admin／被授權的 HR）才列、直開才放行——tabsForSection／isAdminPathAllowed 帶
 *     `canSeeGroupFinancials: false` 時剔除。讀 /me 走 canSeeGroupFinancialsOf（舊 API 缺欄位時退回 HR 角色）。
 *     API 守門在 routes/bonus-sheet.ts 的專案獎金總表端點（403 group_financials_forbidden）。
 *   - 集團總覽（2026-10-27 起不是分頁；2026-12-27 業主：首頁要一目瞭然）：首頁只留精簡版，完整內容在獨立頁
 *     /admin/group-overview，側欄第二項（navItemsFor）。只給 /me.canSeeGroupOverview（在職 platform_admin），
 *     直開由 isAdminPathAllowed 帶 canSeeGroupOverview 擋下；API 守門在 routes/group-overview.ts（403 group_overview_forbidden）。
 */

import {
  ACCOUNTANT_DEFAULT_SCOPE,
  CAPABILITIES,
  LEGACY_FINANCE_TAB_EXPANSIONS,
  LEGACY_TAB_ALIASES,
  accountantNavScope,
  canPermission,
  type PermissionLevel,
} from "@hr/rules";
import { moduleValueEnabled } from "./ess-tabs";

export { LEGACY_TAB_ALIASES };

/**
 * 這一頁的 API 要的權限（@hr/rules 權限矩陣的功能 key＋最低等級，與 API middleware/capability.ts 的 requireCapability 同一格）。
 * 2026-12-28：管理員（HR）預設可看「請款與放款（含金額明細）」；被權限總覽改掉的角色 API 會 403，左選單照列會點進去載入失敗。
 * 帶了 `can`（capabilityCheckOf）的呼叫端會把沒權限的頁從選單拿掉、直開擋下；管理員在「管理 → 權限總覽」開放後自動出現。
 */
export interface NavCapabilityNeed {
  capability: string;
  min: PermissionLevel;
}

/** 登入者有沒有某功能的某等級（AdminShell 用 capabilityCheckOf 組好傳進來）。 */
export type CapabilityCheck = (capability: string, min: PermissionLevel) => boolean;

/**
 * 登入者的權限查詢：讀 tenants.features.permissionMatrix 覆寫＋預設（@hr/rules canPermission）。
 * 老闆（features.approval.fallbackApproverEmpId 本人）視同全開，與 API callerCapability 同一條規則（API 另要求在職，停用的帳號進不來後台）。
 */
export function capabilityCheckOf(
  me: { id: string; role: string } | null | undefined,
  features: Record<string, unknown> | null | undefined,
): CapabilityCheck {
  const bossId = (features?.approval as { fallbackApproverEmpId?: unknown } | null | undefined)?.fallbackApproverEmpId;
  const isBoss = !!me && typeof bossId === "string" && bossId.toLowerCase() === me.id.toLowerCase();
  return (capability, min) => isBoss || canPermission(features, me?.role, capability, min);
}

/** 這幾格調成「看不到」→ 對應頁面從選單拿掉、直開擋下；「只能看」時頁面照開，寫入由 API 擋（403 帶白話說明）。 */
const viewOf = (capability: string): NavCapabilityNeed => ({ capability, min: "view" });
const NEEDS_EMPLOYEES = viewOf("hr.employees");
const NEEDS_ATTENDANCE = viewOf("hr.attendance");
const NEEDS_PAYROLL = viewOf("hr.payroll");
const NEEDS_DISBURSEMENTS_VIEW = viewOf("finance.disbursements");
const NEEDS_DIRECTORY = viewOf("finance.directory");
const NEEDS_SETTINGS = viewOf("admin.settings");
const NEEDS_AUDIT = viewOf("admin.audit");

export type AdminSectionKey = "home" | "review" | "hr" | "finance" | "projects" | "generalAffairs" | "admin";

export type AdminModuleKey =
  | "recruitment"
  | "kpi"
  | "ai"
  | "knowledge"
  | "dashboard"
  | "employeeMail"
  | "attendanceSettlement"
  | "vehicles"
  | "worklog";

/** tenants.features.adminModules：module key → 是否列在導覽；缺席＝隱藏。 */
export type AdminModulesConfig = Partial<Record<AdminModuleKey, boolean>>;

/** 分區圖示名稱（SVG 定義在 components/AdminShell.tsx 的 ADMIN_ICONS）。 */
export type AdminIconName = AdminSectionKey | "groupOverview";

export interface AdminSection {
  key: AdminSectionKey;
  label: string;
  icon: AdminIconName;
  /** 進入分區時開的第一個分頁。 */
  href: string;
  desc: string;
}

/** 側欄的一項：分區，或集團總覽（獨立頁，不是分區：會計可用範圍設定不會列到它）。 */
export type AdminNavItem = Omit<AdminSection, "key"> & { key: AdminIconName };

/** detail 頁（/admin/projects/[id] 這類動態子路徑）的頁首設定。 */
export interface AdminDetailDef {
  title: string;
  narrow?: boolean;
  /** 返回鍵目標；省略＝去掉最後一段。放款單明細回「放款紀錄」檢視（帶 query），不是同路徑的請款主檢視。 */
  parent?: string;
}

export interface AdminSubTab {
  key: string;
  label: string;
  href: string;
  /** 頁首 h1；省略＝label。 */
  title?: string;
  desc?: string;
  /** 內容區用 max-w-4xl（表單型頁面）取代 max-w-7xl。 */
  narrow?: boolean;
  /** 隱藏模組子分頁（工作日誌、結算作業…）：features.adminModules[module] === true 才列。省略＝跟父項走。 */
  module?: AdminModuleKey;
  /** 只給 HR／平台管理員的子分頁（特殊假別、法規…）：帶了 roleNav 就不列、直開擋下。省略＝跟父項走。 */
  hrOnly?: boolean;
  /** 集團財務子分頁：只給 /me.canSeeGroupFinancials。省略＝跟父項走。 */
  groupFinancials?: boolean;
  /** 集團收支子分頁：只給在職平台管理員（/me.canSeeGroupOverview）。省略＝跟父項走。 */
  groupOverview?: boolean;
  /** 個人設定子分頁：任何能進後台的角色都列、直開都放行。省略＝跟父項走。 */
  personal?: boolean;
  /** 這一頁的 API 要的權限矩陣等級（見 NavCapabilityNeed）。省略＝跟父項走。 */
  needs?: NavCapabilityNeed;
  detail?: AdminDetailDef;
}

export interface AdminTab {
  key: string;
  label: string;
  href: string;
  title?: string;
  desc?: string;
  narrow?: boolean;
  /** 隱藏模組：features.adminModules[module] === true 才列在分頁列。 */
  module?: AdminModuleKey;
  /** 只給 HR／平台管理員（roleNav 為 null）：帶了 roleNav 的角色（會計）不列、直開網址也不放行。 */
  hrOnly?: boolean;
  /** 集團財務頁（2026-10-26）：只給 /me.canSeeGroupFinancials（老闆／platform_admin／授權 HR）。 */
  groupFinancials?: boolean;
  /** 集團收支頁（2026-12-27 款項往來）：只給在職平台管理員（/me.canSeeGroupOverview），與集團總覽、API 同一條規則。 */
  groupOverview?: boolean;
  /** 個人設定頁（2026-11-02 AI 連接）：管的是登入者自己的東西，任何能進後台的角色都列、直開都放行（不受會計範圍限縮）。 */
  personal?: boolean;
  /** 這一頁的 API 要的權限矩陣等級（見 NavCapabilityNeed）：帶了 `can` 的呼叫端沒權限就不列、直開擋下。 */
  needs?: NavCapabilityNeed;
  detail?: AdminDetailDef;
  /** 有子分頁時，路由由子分頁產生（tab 本身的 href 應等於第一個子分頁的 href）。 */
  children?: AdminSubTab[];
}

export interface AdminRoute {
  /** 路徑前綴（`/admin/projects` 也涵蓋 `/admin/projects/[id]`）。 */
  prefix: string;
  /** 有 pattern 的路由優先於前綴比對（例如專案申請單）。 */
  pattern?: RegExp;
  /** 只在精準相符時命中（首頁 /admin）。 */
  exact?: boolean;
  section: AdminSectionKey;
  /** 分頁 key；null＝首頁。 */
  tab: string | null;
  sub?: string;
  /** 頁首 h1；空字串＝首頁（AdminShell 不畫頁首）。 */
  title: string;
  desc?: string;
  narrow?: boolean;
  module?: AdminModuleKey;
  /** 子分頁／分頁旗標（child 優先、省略跟父項）：isHrOnlyAdminPath 等逐頁守門用。 */
  hrOnly?: boolean;
  groupFinancials?: boolean;
  groupOverview?: boolean;
  personal?: boolean;
  needs?: NavCapabilityNeed;
  detail?: AdminDetailDef;
  /** 返回目標。detail 頁省略＝去掉最後一段（批次明細 /admin/bonus-runs/[id] 回 /admin/bonus-sheet）；非 detail 頁有設才有返回鍵。 */
  parent?: string;
}

export interface ResolvedAdminRoute {
  route: AdminRoute;
  section: AdminSectionKey;
  tab: string | null;
  sub: string | null;
  /** detail 頁用 detail.title，其餘用 route.title。 */
  title: string;
  /** detail 頁不帶 desc（動態說明由頁面的 DetailHeading 補）。 */
  desc?: string;
  narrow: boolean;
  module?: AdminModuleKey;
  /** 動態子路徑（path !== route.prefix 且該路由有 detail；pattern 路由一律視為 detail）。 */
  isDetail: boolean;
  /** 返回鍵目標：detail 才有，＝去掉最後一段。 */
  parentPath: string | null;
}

/* --------------------------------------------------------------- 分區 --- */

/**
 * 角色分區，順序＝側欄順序（會計的側欄把「會計」排在「人資」前面，見 sectionsForRole）：
 * 首頁／審核中心（置頂，人資與會計都要審各自的）／人資／會計（2026-12-28 起只剩財務總覽、請款、放款三項）／專案（案子狀態＋團隊分潤）／
 * 總務（2026-12-27 新增，放在專案與管理之間；管理是設定＋系統，放最後）／管理。
 * 總務區收公務車（原管理區）、值日／總機與公告與資訊（原人資區）、名冊（客戶／廠商／公司主體，2026-12-28 由會計區搬入）；
 * 知識庫、專屬 Email、行事曆等也屬總務範疇，但分別與文件制度、員工帳號、出勤規則綁在一起，先不搬（見各分頁原區）。
 * 網址都沒變；會計範圍設定裡的舊分區 key 由 @hr/rules 的 MERGED_ADMIN_SECTIONS 換過來，不擴權。
 * 可見範圍沿用既有權限：會計只看得到會計範圍內的分區與子分頁（人資區只開員工、出勤統計表），
 * HR／平台管理員看全部（款項往來等 groupOverview 頁仍只給平台管理員）。
 */
export const ADMIN_SECTIONS: readonly AdminSection[] = [
  { key: "home", label: "首頁", icon: "home", href: "/admin", desc: "待處理事項與公司總覽" },
  { key: "review", label: "審核中心", icon: "review", href: "/admin/review", desc: "待我處理的審核，一頁看清" },
  { key: "hr", label: "人資", icon: "hr", href: "/admin/employees", desc: "員工、組織圖、出勤、薪資、招募與考核" },
  { key: "finance", label: "會計", icon: "finance", href: "/admin/finance", desc: "財務總覽、請款、放款" },
  { key: "projects", label: "專案", icon: "projects", href: "/admin/projects", desc: "每個案子的狀態與團隊分潤" },
  { key: "generalAffairs", label: "總務", icon: "generalAffairs", href: "/admin/vehicles", desc: "公務車、值日／總機、公告與公司資訊、名冊" },
  { key: "admin", label: "管理", icon: "admin", href: "/admin/leave-types", desc: "出勤規則、站台設定、報表與系統維運" },
];

/* --------------------------------------------------------------- 分頁 --- */

/**
 * 各分區的分頁（順序＝分頁列順序）。title／desc 沿用各頁原本 <PageHeader> 的文案；
 * 有 children 的分頁其路由由子分頁產生。
 */
export const ADMIN_TABS: Readonly<Record<AdminSectionKey, readonly AdminTab[]>> = {
  home: [],
  review: [
    {
      // 2026-12-27 統一審核中心：表單簽核、放款、遲到決定等待我處理的都收在這裡（頁面 /admin/review）；
      // 原簽核頁保留為「簽核紀錄」子分頁（?status=all 看全部表單），舊網址 /admin/approvals 不變。
      key: "review",
      label: "審核中心",
      href: "/admin/review",
      title: "審核中心",
      desc: "待我處理的審核一頁看清：表單簽核、放款、遲到決定、出勤月表與其他待核准事項",
      children: [
        {
          key: "reviewAll",
          label: "全部審核",
          href: "/admin/review",
          title: "審核中心",
          desc: "待我處理的審核一頁看清：表單簽核、放款、遲到決定、出勤月表與其他待核准事項",
        },
        {
          key: "approvals",
          label: "簽核紀錄",
          href: "/admin/approvals?status=all",
          title: "簽核紀錄",
          desc: "待簽核、簽核中與歷史表單：批次核准／駁回、催簽、代理簽核、變更簽核人、註銷與匯出",
        },
      ],
    },
  ],
  hr: [
    {
      key: "employeeRecords",
      needs: NEEDS_EMPLOYEES,
      label: "員工",
      href: "/admin/employees",
      children: [
        {
          key: "employees",
          label: "員工",
          href: "/admin/employees",
          title: "員工主檔",
          desc: "帳號、組織、到離職、My Data、學歷證照、工作經歷與年資",
          // 2026-10-26 員工內頁 /admin/employees/[id]：列表按「編輯」改進內頁編輯（原本是列下方的行內表單）。
          detail: { title: "員工資料" },
        },
        {
          key: "departments",
          label: "部門與組織圖",
          href: "/admin/departments",
          desc: "維護單位名稱、上層單位與主管；右側同步顯示組織圖",
        },
        {
          key: "employeeMail",
          label: "專屬 Email",
          href: "/admin/employee-mail",
          title: "專屬 Email 配發",
          desc: "每位員工一個公司網域信箱：配發、匯出給郵件供應商建立、回填狀態",
          module: "employeeMail",
        },
      ],
    },
    {
      // 2026-12-27 業主追加：公司組織表放進人資區獨立入口（兩步直達）。
      // 原本埋在「員工 → 部門與組織圖」子分頁；現在人資區直接有「公司組織表」，
      // 直達部門頁的組織圖區塊（?view=org）。舊網址 /admin/org-chart 轉址保留。
      key: "orgChart",
      needs: NEEDS_EMPLOYEES,
      label: "公司組織表",
      href: "/admin/departments?view=org",
      title: "公司組織表",
      desc: "全公司部門與人員的組織圖；部門、主管與人員歸屬在這裡維護",
    },
    {
      key: "punchRecords",
      needs: NEEDS_ATTENDANCE,
      label: "打卡紀錄",
      href: "/admin/punch-records",
      children: [
        {
          key: "punches",
          label: "打卡紀錄",
          href: "/admin/punch-records",
          title: "打卡紀錄維護",
          // 2026-11-09 原「遲到說明」分頁（/admin/late-reports，key lateReports）併入成「遲到說明」檢視；舊網址走 ADMIN_REDIRECTS。
          desc: "查詢全公司打卡並進行補登；當日總覽看遲到原因與全勤決定，「遲到說明」檢視逐筆決定是否影響全勤",
        },
        {
          key: "late",
          label: "遲到說明",
          href: "/admin/punch-records?view=late",
          title: "遲到說明",
          desc: "逐筆決定遲到是否影響全勤；待決定的也收在審核中心",
        },
        {
          // 2026-12-07 工作日誌＋每週計畫：打卡紀錄頁的 ?view=worklog 檢視（帶 query 的子分頁，見 queryNavFor）。
          key: "worklog",
          label: "工作日誌",
          href: "/admin/punch-records?view=worklog",
          title: "工作日誌",
          desc: "員工每日工作日誌、每週工作計畫與缺寫面談紀錄：看誰沒寫、安排面談並記錄結果",
          module: "worklog",
        },
      ],
    },
    {
      key: "attendanceStatements",
      needs: NEEDS_ATTENDANCE,
      label: "發薪水",
      href: "/admin/attendance-statements",
      children: [
        {
          key: "statements",
          label: "發薪水",
          href: "/admin/attendance-statements",
          title: "發薪水",
          // 2026-11-09 原「出勤月表與月結」（/admin/attendance-sheets，key sheets）併入這頁；舊網址走 ADMIN_REDIRECTS。
          desc: "一頁完成發薪水：出勤確認（待確認批次、逐日出勤支出統計表）→薪資明細→結算執行、定案、寄薪資條、發放鎖定（2026-12-28 出勤統計表＋月結發薪合併）",
        },
        {
          // 分頁 key 原本也叫 settlement，跟月底核銷撞名才改。
          key: "attendanceSettlement",
          label: "結算作業",
          href: "/admin/attendance-settlement",
          desc: "依薪資年月、資料類型、結算狀態與截止日完成設定、全數拋轉與下載",
          module: "attendanceSettlement",
        },
      ],
    },
    {
      key: "leave",
      needs: NEEDS_ATTENDANCE,
      label: "假別管理",
      href: "/admin/leave-balances",
      children: [
        {
          key: "balances",
          label: "假別餘額",
          href: "/admin/leave-balances",
          title: "假別時數管理",
          desc: "一層頁籤：剩餘總覽（法定額度自動帶入）、特休到期、請假表、年度給假、月底核銷、颱風停班、特殊假確認；點員工進內頁可手動增減時數",
          detail: { title: "員工假別明細" },
        },
      ],
    },
    {
      key: "law",
      needs: NEEDS_SETTINGS,
      label: "法規",
      href: "/admin/law-tracking",
      children: [
        {
          // 2026-12-27 法規追蹤：記假標準、算薪邏輯（讀 @hr/rules 與現行規則）、法規更新紀錄（重用 law-watch，API requireHrAdmin → hrOnly）。唯讀。
          key: "lawTracking",
          label: "法規狀態",
          href: "/admin/law-tracking",
          title: "法規狀態",
          desc: "一眼確認系統符合法規、每月自動追蹤最新法規；有待確認事項才需要處理",
          hrOnly: true,
        },
      ],
    },
    {
      key: "recruitment",
      needs: viewOf("hr.recruitment"),
      label: "招募",
      href: "/admin/recruitment",
      desc: "職缺需求、職缺公告、人才庫、面試行事曆、錄用申請與通知狀態",
      module: "recruitment",
    },
    {
      key: "kpi",
      needs: viewOf("hr.kpi"),
      label: "績效考核",
      href: "/admin/kpi",
      desc: "設定考核範本、按期間指派考核、追蹤評分進度並定案",
      module: "kpi",
    },
    {
      key: "knowledge",
      label: "知識庫",
      href: "/admin/knowledge",
      desc: "把 SOP、規章、合約範本、專案文件放進來，用意思找、不用記關鍵字；AI 問答只依文件回答",
      module: "knowledge",
      children: [
        {
          key: "docs",
          label: "文件庫",
          href: "/admin/knowledge",
          title: "文件庫 · 語意搜尋",
          desc: "把 SOP、規章、合約範本、專案文件放進來，用意思找、不用記關鍵字",
        },
        {
          key: "ask",
          label: "AI 問答",
          href: "/admin/knowledge/ask",
          title: "AI 文件問答",
          desc: "只依知識庫裡的文件回答，每句附引用；文件裡沒有的會直說",
        },
      ],
    },
  ],
  finance: [
    {
      // 2026-12-27 業主：「讓老闆一進來就可以知道，哪個專案的進度，以及有哪些錢要去
      // 請款，哪些錢要付給廠商，跟公司團隊人員」＋會計申請、老闆在這裡確認放款。
      // 2026-12-28 業主：「改財務總覽」——原「老闆總覽」改名，key／網址不變。
      key: "overview",
      label: "財務總覽",
      href: "/admin/finance",
      title: "財務總覽",
      desc: "專案進度、待請款、待付廠商與團隊，一頁看清；待審核放款在這裡核准或退回",
      // 這頁一次讀應付與放款單（GET /disbursements、/disbursements/payables，只讀端點）；
      // 沒有「請款與放款」檢視權限的人進來會看到白話說明＋其餘區塊（2026-12-28 部分載入），選單先擋。
      needs: NEEDS_DISBURSEMENTS_VIEW,
    },
    {
      // 2026-12-28 業主：「剩下的合併功能，分請款跟放款兩個」。會計區左選單只剩財務總覽／請款／放款；
      // 原「請款與放款」（key disbursements：list／approvals／pivot）、款項往來（cashflow）、費用與給付（expenses）
      // 拆成這兩個父項的子分頁（頁面頂部頁籤列），網址全部不變：
      //   請款＝/admin/disbursements 的對照總表（預設）與應收催收檢視＋款項往來的收入（?dir=in）
      //   放款＝/admin/disbursements 的應付建單／放款紀錄檢視＋待簽核＋年度總覽＋費用與給付＋款項往來的匯出（?dir=out）
      // 同一個 pathname 分屬兩個父項，由 queryNavFor 依 query 判定目前是哪個父項／子分頁。
      // 權限不擴大：款項往來兩個子分頁仍是 hrOnly＋groupOverview（只給平台管理員）；費用與給付的 HR 區塊仍由頁內守門；
      // 會計範圍的舊 key（disbursements／list／receivables）由 @hr/rules 的 LEGACY_FINANCE_TAB_EXPANSIONS 換成這裡的子分頁 key。
      key: "billing",
      label: "請款",
      href: "/admin/disbursements",
      title: "請款",
      desc: "客戶請款、應收催收與未收款；集團每一筆收入",
      children: [
        {
          key: "ledger",
          needs: NEEDS_DISBURSEMENTS_VIEW,
          label: "客戶請款",
          href: "/admin/disbursements",
          title: "客戶請款",
          desc: "每個專案的客戶請款（期別／發票／入帳／未收）對照廠商付款（驗收／簽核／扣繳／實付）；已核准的放款單可打勾批次放款",
        },
        {
          // 舊網址 /admin/projects/receivables 轉到這裡（ADMIN_REDIRECTS）。
          key: "collection",
          needs: NEEDS_DISBURSEMENTS_VIEW,
          label: "應收催收",
          href: "/admin/disbursements?view=receivables",
          title: "應收催收",
          desc: "未收款與逾期的請款期別：催收、登記發票與入帳",
        },
        {
          // 款項往來（2026-12-27 業主：「集團專案每筆款項匯出＆收入的狀況」）的收入面；/admin/cashflow 不帶 dir 時也落在這裡（整張表）。
          // hrOnly 讓會計設定不列出來勾（勾了也開不了）。
          key: "cashflowIn",
          label: "款項往來（收入）",
          href: "/admin/cashflow?dir=in",
          title: "款項往來",
          desc: "集團每一筆收入與匯出",
          hrOnly: true,
          groupOverview: true,
        },
      ],
    },
    {
      key: "payout",
      label: "放款",
      href: "/admin/disbursements?view=payables",
      title: "放款",
      desc: "應付建單、放款紀錄、簽核、年度總覽、費用與給付；集團每一筆匯出",
      children: [
        {
          key: "payables",
          label: "應付建單",
          href: "/admin/disbursements?view=payables",
          title: "應付建單",
          desc: "未付的廠商期款：勾選期款建立放款單",
          needs: NEEDS_DISBURSEMENTS_VIEW,
        },
        {
          // 放款單明細 /admin/disbursements/[id] 歸在這個子分頁（resolveAdminPath 同前綴時 detail 路由優先）。
          key: "records",
          label: "放款紀錄",
          href: "/admin/disbursements?view=records",
          title: "放款紀錄",
          desc: "放款單篩選、匯出、新增匯款與送簽；已付但沒有匯款單的款項也列在這裡",
          detail: { title: "匯款單", parent: "/admin/disbursements?view=records" },
          needs: NEEDS_DISBURSEMENTS_VIEW,
        },
        {
          key: "approvals",
          label: "待簽核",
          href: "/admin/disbursements/approvals",
          title: "放款單簽核",
          desc: "送簽中的放款單：承辦主管 → 會計 → 老闆逐關簽核；輪到我簽的與全租戶待簽清單",
        },
        {
          key: "pivot",
          label: "年度總覽",
          href: "/admin/disbursements/pivot",
          title: "放款年度總覽",
          desc: "一眼看今年給每家廠商／付款公司／專案多少錢，年底報稅用；只算已匯款（不含草稿／作廢）",
          needs: NEEDS_DISBURSEMENTS_VIEW,
        },
        {
          // 2026-11-09「稅務申報／現金給付（三節獎金、加班超額另計）／報銷／預支」合併成「費用與給付」；
          // 舊網址轉到 ?section=tax／festival／overtime／advances（ADMIN_REDIRECTS）。HR 專屬區塊由頁內依權限隱藏。
          // 2026-12-28 併入「放款」成子分頁，網址與 key 不變。
          key: "expenses",
          needs: viewOf("finance.expenses"),
          label: "費用與給付",
          href: "/admin/expenses",
          title: "費用與給付",
          desc: "報銷月結、員工預支、稅務申報、三節獎金與加班超額另計",
        },
        {
          // 2026-12-28 業主：「超過40小時的C單，管理員要去哪看」——C單原本藏在費用與給付
          // 的「加班超額另計」區塊、畫面上不叫 C單，管理員找不到。給它自己的頁籤直達該區塊；
          // 區塊本身是 HR 專屬（金額不進薪資單），所以 hrOnly，會計不列。
          key: "overtimeC",
          needs: NEEDS_PAYROLL,
          label: "C單（超過40小時）",
          href: "/admin/expenses?section=overtime",
          title: "C單（超過40小時加班超額另計）",
          desc: "月加班超過40小時的人：超多少、金額多少、給付方式，在這裡看與標記付款",
          hrOnly: true,
        },
        {
          // 款項往來的匯出面（只給平台管理員，同請款的「款項往來（收入）」）。
          key: "cashflowOut",
          label: "款項往來（匯出）",
          href: "/admin/cashflow?dir=out",
          title: "款項往來",
          desc: "集團每一筆收入與匯出",
          hrOnly: true,
          groupOverview: true,
        },
      ],
    },
  ],
  projects: [
    {
      key: "projects",
      label: "專案",
      href: "/admin/projects",
      title: "專案與成員分潤",
      desc: "建立專案、指派成員與分潤比例／金額，並上傳專案文件。組員彼此看不到分潤，負責人與部門主管可見全部。",
      children: [
        {
          key: "projectList",
          label: "專案列表",
          href: "/admin/projects",
          title: "專案與成員分潤",
          desc: "建立專案、指派成員與分潤比例／金額，並上傳專案文件。組員彼此看不到分潤，負責人與部門主管可見全部。",
          detail: { title: "專案明細" },
        },
        {
          key: "board",
          label: "專案看板",
          href: "/admin/projects/board",
          title: "專案看板",
          desc: "每個案子的狀態一眼看清：拖曳卡片換欄，點卡片進專案明細分配團隊分潤",
        },
      ],
    },
    {
      // 2026-10-27 業主：「獎金季發放」併入「獎金分潤」，只留這一個分頁（key 沿用 bonus，會計可用範圍的既有設定照舊）。
      // 頁面分區塊各自守門（app/admin/bonus-sheet/page.tsx）：儀表板＋發放批次＝HR（API requireHrAdmin）；
      // 專案獎金總表＝看得到集團財務的 HR／平台管理員（API requireGroupFinancials），看不到的人整塊不畫。
      // 分頁顯示條件＝兩者聯集（＝原「獎金季發放」的條件），所以這裡不帶 hrOnly／groupFinancials。
      // 批次明細仍是 /admin/bonus-runs/[id]（ADMIN_ROUTES 的 pattern 路由，歸在這個分頁底下）。
      key: "bonus",
      needs: NEEDS_PAYROLL,
      label: "獎金分潤",
      href: "/admin/bonus-sheet",
      title: "獎金分潤",
      desc: "待補與待發批次在上，專案獎金總表在下",
    },
  ],
  generalAffairs: [
    {
      // 2026-12-27 業主：「把系統裡面公務車的這個功能擺到左邊選項中」＋左選單新增「總務」區（總管事物）：
      // 公務車由管理區搬入總務區並排第一，左欄點「總務」直達車輛頁，車輛／預約總覽／用車紀錄／設定在頁面頂部頁籤切換。
      // 模組關閉時公務車分頁不列、總務入口改走值日／總機（sectionsForRole）；/admin/vehicles* 頁面本身也由
      // app/admin/vehicles/layout.tsx 擋下（比其他隱藏模組嚴格）。
      key: "vehicles",
      needs: viewOf("general.vehicles"),
      label: "公務車",
      href: "/admin/vehicles",
      module: "vehicles",
      children: [
        {
          key: "list",
          label: "車輛",
          href: "/admin/vehicles",
          title: "公務車 · 車輛",
          desc: "車輛主檔、保養／保險／牌照稅到期與目前里程；改成維修中或停用時會列出受影響的預約",
          detail: { title: "車輛資料" },
        },
        {
          key: "bookings",
          label: "預約總覽",
          href: "/admin/vehicles/bookings",
          title: "公務車 · 預約總覽",
          desc: "全公司的用車預約；簽核本身在審核中心（種類選「公務車預約」），這裡可代為取消並通知本人",
        },
        {
          key: "trips",
          label: "用車紀錄",
          href: "/admin/vehicles/trips",
          title: "公務車 · 用車紀錄",
          desc: "取車／還車里程、車況照片、費用與報銷狀態；可更正里程（需填理由）",
          detail: { title: "用車紀錄" },
        },
        {
          key: "settings",
          label: "設定",
          href: "/admin/vehicles/settings",
          title: "公務車 · 設定",
          desc: "費用對應的報銷類別、到期提醒、單次預約上限與提前取車時間",
          narrow: true,
        },
      ],
    },
    {
      key: "duty",
      needs: viewOf("general.duty"),
      label: "值日／總機",
      href: "/admin/duty-rosters",
      title: "值日生／總機輪播排班",
      desc: "選參與者與起訖日一鍵輪播排班（只排工作日），點格子可換人；員工端首頁顯示今日值日與總機",
    },
    {
      key: "announceInfo",
      needs: viewOf("general.announcements"),
      label: "公告與資訊",
      href: "/admin/announcements",
      children: [
        {
          key: "announcements",
          label: "公告",
          href: "/admin/announcements",
          title: "公佈欄",
          desc: "發佈內部公告",
          detail: { title: "公告版本與簽收" },
        },
        {
          key: "companyInfo",
          label: "公司資訊頁",
          href: "/admin/company-info",
          title: "公司福利 / 職安資訊",
          desc: "長期有效的說明頁：員工在員工端「公司資訊」讀取。公告類請用公告。",
        },
      ],
    },
    {
      // 2026-12-28 業主：「名冊放到總務」——客戶／廠商／公司主體由會計區搬入總務區，網址與 key 不變。
      // 會計原本看得到名冊的仍看得到：@hr/rules 把 finance 裡的名冊 key 歸位到這一區，會計預設範圍的總務區只開名冊。
      key: "directory",
      needs: NEEDS_DIRECTORY,
      label: "名冊",
      href: "/admin/clients",
      children: [
        {
          key: "clients",
          label: "客戶",
          href: "/admin/clients",
          title: "客戶名冊",
          desc: "業主／開票對象；建案時可直接選用，發票聯式與付款方式會預填到新專案",
          // 2026-10-27 客戶內頁 /admin/clients/[id]（新增＝/admin/clients/new）：列表按「編輯」改進內頁，返回鍵回客戶列表。
          detail: { title: "客戶資料" },
        },
        {
          key: "vendors",
          label: "廠商",
          href: "/admin/vendors",
          title: "廠商名冊 · 名片建檔",
          desc: "往來廠商與窗口；拍名片自動帶入欄位，核對後建檔",
          // 2026-10-27 廠商內頁 /admin/vendors/[id]（新增＝/admin/vendors/new，名片建檔在新增頁）：返回鍵回廠商列表。
          detail: { title: "廠商資料" },
        },
        {
          key: "companies",
          label: "公司主體",
          href: "/admin/companies",
          title: "我方公司主體",
          desc: "開票／收款可能用不同主體（例如工程款與技師費分屬不同公司），下包分期的放款公司／收據抬頭會用到這裡的清單",
        },
      ],
    },
  ],
  admin: [
    {
      key: "attendanceRules",
      label: "出勤規則",
      href: "/admin/leave-types",
      children: [
        {
          key: "leaveTypes",
          needs: NEEDS_ATTENDANCE,
          label: "假別與簽核流程",
          href: "/admin/leave-types",
          desc: "維護假別並設定各申請類別的簽核者",
        },
        {
          key: "shifts",
          needs: NEEDS_ATTENDANCE,
          label: "班別",
          href: "/admin/shifts",
          desc: "設定上下班時間",
          narrow: true,
        },
        {
          key: "calendar",
          needs: NEEDS_ATTENDANCE,
          label: "行事曆",
          href: "/admin/calendar",
          title: "行事曆 / 假日表",
          desc: "維護年度工作日曆：一般工作日、例假日、國定假日；沒有覆寫的日期預設週六日為例假日、其餘為工作日",
        },
        {
          key: "rules",
          needs: NEEDS_SETTINGS,
          label: "規則參數",
          href: "/admin/module-settings",
          title: "規則參數",
          desc: "公司目前的設定和法規建議對照，要改哪一項就在那一列按「修改」",
        },
      ],
    },
    {
      // 2026-12-27 業主：「站台與內部連結」與「選項清單」頁移除（選項改各表單欄位旁就地維護），
      // 站台設定群組只剩員工端功能開放與進階功能；舊網址轉址見 ADMIN_REDIRECTS。
      key: "siteSettings",
      needs: NEEDS_SETTINGS,
      label: "站台設定",
      href: "/admin/module-settings/ess-tabs",
      children: [
        {
          key: "essTabs",
          label: "員工端功能開放",
          href: "/admin/module-settings/ess-tabs",
          desc: "依身分類別限縮員工端可見／可進入的分頁；未勾＝該類別看不到，直接打網址也會被擋。打卡首頁與公告一律開放。",
          narrow: true,
        },
        {
          key: "advanced",
          label: "進階功能",
          href: "/admin/settings/advanced",
          desc: "以下模組預設不在導覽列；勾選後出現在對應分區，子分頁在頁面頂部切換，未勾選仍可直接輸入網址開啟",
          narrow: true,
        },
      ],
    },
    {
      key: "aiAccess",
      label: "AI 連接",
      href: "/admin/settings/ai-access",
      title: "AI 連接（個人）",
      desc: "在 Claude、ChatGPT 等 AI 工具以你本人的身分操作系統：連接網址、個人存取金鑰、已授權的 AI 應用（隨時可撤銷）",
      narrow: true,
      personal: true,
    },
    {
      key: "reportCenter",
      label: "報表",
      href: "/admin/reports",
      children: [
        {
          key: "reports",
          label: "報表中心",
          href: "/admin/reports",
          desc: "出勤、請假/表單、薪資與人力快照報表：可篩選、可預覽表格、可下載 CSV。",
        },
        {
          // 2026-11 加班事前核准制：有加班分鐘、卻沒有已核准加班單的日子（GET /reports/unapproved-overtime）。
          // 權限同其他 HR 報表（API requireHrAdmin）→ hrOnly：會計即使自訂範圍含管理區也不列、直開擋下。
          key: "unapprovedOvertime",
          needs: NEEDS_ATTENDANCE,
          label: "未核准加班",
          href: "/admin/reports/unapproved-overtime",
          title: "未核准加班報表",
          desc: "有加班分鐘、但沒有事前核准加班單的日子（休息日／國定假日／例假／平日），依月份列出每位員工；可展開看每天明細、匯出 CSV。",
          hrOnly: true,
        },
        {
          key: "dashboard",
          needs: NEEDS_EMPLOYEES,
          label: "人力分析",
          href: "/admin/dashboard",
          desc: "全公司在職人數分析，支援自訂 widget 排版與個人化儲存。",
          module: "dashboard",
        },
      ],
    },
    {
      key: "systemOps",
      label: "系統維運",
      href: "/admin/audit-logs",
      children: [
        {
          key: "audit",
          needs: NEEDS_AUDIT,
          label: "稽核紀錄",
          href: "/admin/audit-logs",
          desc: "誰在什麼時候改了什麼。由資料庫層自動記錄，任何人（含系統管理員）都無法修改或刪除。",
        },
        {
          key: "backups",
          needs: NEEDS_AUDIT,
          label: "備份快照",
          href: "/admin/backups",
          title: "資料快照備份",
          desc: "每月 1 日 06:00 自動把上個月的全系統資料（人事／出勤／薪資／專案／放款／稽核 log）快照進私有儲存空間，作為 Final 版備查；也可隨時手動產生。",
        },
        {
          key: "notifications",
          needs: NEEDS_SETTINGS,
          label: "通知中心",
          href: "/admin/notifications",
          desc: "全租戶通知佇列、未讀狀態與提醒追蹤。",
        },
      ],
    },
    {
      // 2026-12-27 業主追加：權限總覽——所有角色 × 功能矩陣，管理員在此調整（即時生效、留稽核）。
      key: "permissions",
      needs: viewOf("admin.permissions"),
      label: "權限總覽",
      href: "/admin/permissions",
      title: "權限總覽",
      desc: "每個角色能看、能編輯、能審核什麼，一張表看清；管理員可直接調整，改完立即生效",
      hrOnly: true,
    },
    {
      key: "ai",
      label: "AI 助理",
      href: "/admin/ai",
      desc: "Gemini 依同租戶報表、偵測與通知資料產生月報摘要，也可用自然語言詢問 HR 資料。",
      module: "ai",
    },
  ],
};

/* ---------------------------------------------------------- 隱藏模組 --- */

export interface AdminModuleDef {
  key: AdminModuleKey;
  label: string;
  desc: string;
  href: string;
  section: AdminSectionKey;
}

/** 9 個預設隱藏的模組（「設定 → 進階功能」勾回；2026-11-05 加公務車、2026-12-07 加工作日誌）；每個都對到 ADMIN_ROUTES 裡一條帶 module 的路由。 */
export const ADMIN_MODULES: readonly AdminModuleDef[] = [
  {
    key: "recruitment",
    label: "招募",
    desc: "職缺需求、職缺公告、人才庫、面試行事曆、錄用申請與通知狀態",
    href: "/admin/recruitment",
    section: "hr",
  },
  {
    key: "kpi",
    label: "績效考核",
    desc: "設定考核範本、按期間指派考核、追蹤評分進度並定案",
    href: "/admin/kpi",
    section: "hr",
  },
  {
    key: "ai",
    label: "AI 助理",
    desc: "Gemini 依同租戶報表、偵測與通知資料產生月報摘要，也可用自然語言詢問 HR 資料",
    href: "/admin/ai",
    section: "admin",
  },
  {
    key: "knowledge",
    label: "知識庫",
    desc: "文件庫（語意搜尋）與 AI 文件問答",
    href: "/admin/knowledge",
    section: "hr",
  },
  {
    key: "dashboard",
    label: "人力分析",
    desc: "全公司在職人數分析，支援自訂 widget 排版與個人化儲存",
    href: "/admin/dashboard",
    section: "admin",
  },
  {
    key: "employeeMail",
    label: "專屬 Email 配發",
    desc: "每位員工一個公司網域信箱：配發、匯出給郵件供應商建立、回填狀態",
    href: "/admin/employee-mail",
    section: "hr",
  },
  {
    key: "attendanceSettlement",
    label: "結算作業",
    desc: "依薪資年月、資料類型、結算狀態與截止日完成設定、全數拋轉與下載",
    href: "/admin/attendance-settlement",
    section: "hr",
  },
  {
    key: "vehicles",
    label: "公務車",
    desc: "車輛主檔、預約、取還車紀錄、保養與到期提醒；開啟後出現在後台左選單「總務」區，關閉時後台與員工端的公務車頁面一併隱藏",
    href: "/admin/vehicles",
    section: "generalAffairs",
  },
  {
    key: "worklog",
    label: "工作日誌",
    desc: "員工下班打卡時提醒寫工作日誌、週一提醒填每週計畫；缺寫連續逾 2 日自動建面談紀錄。關閉時後台與員工端的工作日誌一併隱藏",
    href: "/admin/punch-records?view=worklog",
    section: "hr",
  },
];

const MODULE_KEY_SET: ReadonlySet<string> = new Set<string>(ADMIN_MODULES.map((m) => m.key));

function isModuleKey(key: string): key is AdminModuleKey {
  return MODULE_KEY_SET.has(key);
}

/* ---------------------------------------------------------------- 轉址 --- */

export interface AdminRedirect {
  source: string;
  destination: string;
}

/**
 * 舊網址轉址（表單紀錄併入簽核頁、組織圖併入部門頁）。next.config.ts 的 redirects() 必須
 * 是同一份（它不能 import 這個檔——Next 只單獨編譯 next.config.ts），測試會對照。
 */
export const ADMIN_REDIRECTS: readonly AdminRedirect[] = [
  { source: "/admin/form-records", destination: "/admin/approvals?status=all" },
  { source: "/admin/org-chart", destination: "/admin/departments" },
  // 2026-10-26 到職（報到管理）與生日紅包功能停用：舊網址導回員工主檔。
  { source: "/admin/onboarding", destination: "/admin/employees" },
  { source: "/admin/birthday-gifts", destination: "/admin/employees" },
  // 2026-10-27 專案看板停用：舊網址導回專案列表。
  { source: "/admin/projects/overview", destination: "/admin/projects" },
  // 2026-10-27 報表分頁（年度總表／印花稅／專案示警）停用：舊網址導回專案列表。
  { source: "/admin/projects/annual", destination: "/admin/projects" },
  { source: "/admin/projects/alerts", destination: "/admin/projects" },
  { source: "/admin/stamp-duty", destination: "/admin/projects" },
  // 2026-10-27 獎金季發放併入獎金分潤：批次列表舊網址導到合併頁（批次明細 /admin/bonus-runs/[id] 不轉）。
  { source: "/admin/bonus-runs", destination: "/admin/bonus-sheet" },
  // 2026-10-27「請款與未收款」併入「請款與放款」：舊網址導到新頁的「應收催收」子檢視。
  { source: "/admin/projects/receivables", destination: "/admin/disbursements?view=receivables" },
  // 2026-11-09「出勤月表與月結」併入「出勤統計表」：列表帶的 query（period／status／dept／anomaly）原樣帶過去；
  // 單張月表 → ?sheet=:id，新頁用 GET /attendance-sheets/:id 換成員工＋月份（通知信、站內通知的舊連結靠這條）。
  { source: "/admin/attendance-sheets", destination: "/admin/attendance-statements" },
  { source: "/admin/attendance-sheets/:id", destination: "/admin/attendance-statements?sheet=:id" },
  // 2026-11-09「遲到說明」分頁併入打卡紀錄的「遲到說明」檢視（帶的 query 原樣保留）。
  { source: "/admin/late-reports", destination: "/admin/punch-records?view=late" },
  // 2026-11-09「薪資單」併入「月結發薪」（帶的 period 等 query 原樣保留；Next 轉址預設帶過去）。
  { source: "/admin/payslips", destination: "/admin/attendance-statements" },
  // 2026-12-28「月結發薪」併入「發薪水」一頁（出勤確認→結算→發放鎖定）；舊網址轉過來，query 原樣保留。
  { source: "/admin/payroll", destination: "/admin/attendance-statements" },
  // 2026-11-09 稅務申報／三節獎金／加班超額另計／預支併入「費用與給付」的對應區塊（其他 query 原樣保留）。
  { source: "/admin/payroll-tax", destination: "/admin/expenses?section=tax" },
  { source: "/admin/festival-bonuses", destination: "/admin/expenses?section=festival" },
  { source: "/admin/overtime-settlements", destination: "/admin/expenses?section=overtime" },
  { source: "/admin/advances", destination: "/admin/expenses?section=advances" },
  // 2026-12-27 業主：「站台與內部連結」頁移除（資料保留在 tenants.branding／features）。
  { source: "/admin/company-space", destination: "/admin" },
  // 2026-12-27 業主：「選項清單」頁移除，改在各表單欄位旁就地維護（components/ManageOptions.tsx）。
  { source: "/admin/option-lists", destination: "/admin/clients" },
  { source: "/admin/settings/law-watch", destination: "/admin/law-tracking?view=updates" },
  // 2026-12-28 假別管理兩層頁籤合併成一層：月底核銷／特殊假別（颱風停班）併入假別時數管理頁籤。
  { source: "/admin/leave-settlement", destination: "/admin/leave-balances?tab=settlement" },
  { source: "/admin/special-leave-days", destination: "/admin/leave-balances?tab=typhoon" },
];

/* ------------------------------------------------------------- 路由表 --- */

/** 集團總覽。 */
export const GROUP_OVERVIEW_PATH = "/admin/group-overview";

const HOME_ROUTE: AdminRoute = { prefix: "/admin", exact: true, section: "home", tab: null, title: "" };

function routesOfTab(section: AdminSectionKey, tab: AdminTab): AdminRoute[] {
  if (tab.children && tab.children.length > 0) {
    return tab.children.map<AdminRoute>((child) => {
      const module = child.module ?? tab.module;
      const hrOnly = child.hrOnly ?? tab.hrOnly;
      const groupFinancials = child.groupFinancials ?? tab.groupFinancials;
      const groupOverview = child.groupOverview ?? tab.groupOverview;
      const personal = child.personal ?? tab.personal;
      const needs = child.needs ?? tab.needs;
      return {
        section,
        tab: tab.key,
        // 帶 query 的子分頁（遲到 ?view=late、工作日誌 ?view=worklog、簽核紀錄 ?status=all）：
        // 路由前綴只比 pathname，同路徑多條路由時 resolveAdminPath 取第一條（主檢視），
        // 目前檢視是哪個子分頁由 queryNavFor 依 query 判定。
        prefix: normalizeAdminPath(child.href),
        sub: child.key,
        title: child.title ?? child.label,
        ...(child.desc !== undefined ? { desc: child.desc } : {}),
        ...((child.narrow ?? tab.narrow) ? { narrow: true } : {}),
        ...(module ? { module } : {}),
        ...(hrOnly ? { hrOnly: true } : {}),
        ...(groupFinancials ? { groupFinancials: true } : {}),
        ...(groupOverview ? { groupOverview: true } : {}),
        ...(personal ? { personal: true } : {}),
        ...(needs ? { needs } : {}),
        ...(child.detail ? { detail: child.detail } : {}),
      };
    });
  }
  return [
    {
      section,
      tab: tab.key,
      prefix: normalizeAdminPath(tab.href),
      title: tab.title ?? tab.label,
      ...(tab.desc !== undefined ? { desc: tab.desc } : {}),
      ...(tab.narrow ? { narrow: true } : {}),
      ...(tab.module ? { module: tab.module } : {}),
      ...(tab.hrOnly ? { hrOnly: true } : {}),
      ...(tab.groupFinancials ? { groupFinancials: true } : {}),
      ...(tab.groupOverview ? { groupOverview: true } : {}),
      ...(tab.personal ? { personal: true } : {}),
      ...(tab.needs ? { needs: tab.needs } : {}),
      ...(tab.detail ? { detail: tab.detail } : {}),
    },
  ];
}

/**
 * 全部路由：首頁（精準）＋各分頁攤平（有 children 的分頁每個子分頁一條）＋pattern 路由
 * （專案申請單 /admin/projects/[id]/application，前綴比對會被專案明細搶走，所以用 pattern）。
 */
export const ADMIN_ROUTES: readonly AdminRoute[] = [
  HOME_ROUTE,
  {
    // 集團總覽：側欄第二項（navItemsFor），沒有分頁列；只給平台管理員（isGroupOverviewAdminPath）。
    prefix: GROUP_OVERVIEW_PATH,
    section: "home",
    tab: null,
    title: "集團總覽",
    desc: "全集團的款項、專案、人員與發薪，以及各公司明細",
  },
  ...ADMIN_SECTIONS.flatMap((section) => ADMIN_TABS[section.key].flatMap((tab) => routesOfTab(section.key, tab))),
  {
    pattern: /^\/admin\/projects\/[^/]+\/application$/,
    prefix: "/admin/projects",
    section: "projects",
    tab: "projects",
    sub: "projectList",
    title: "專案申請單",
    detail: { title: "專案申請單" },
  },
  {
    // 獎金批次明細（2026-10-27 併入「獎金分潤」）：網址保留，導覽與返回鍵歸在獎金分潤底下。
    pattern: /^\/admin\/bonus-runs\/[^/]+$/,
    prefix: "/admin/bonus-runs",
    section: "projects",
    tab: "bonus",
    title: "獎金批次",
    detail: { title: "獎金批次" },
    parent: "/admin/bonus-sheet",
  },
];

/** 去 query／hash／尾斜線；空字串回 "/"。 */
export function normalizeAdminPath(pathname: string): string {
  const noQuery = pathname.split(/[?#]/, 1)[0] ?? "";
  const trimmed = noQuery.length > 1 ? noQuery.replace(/\/+$/, "") : noQuery;
  return trimmed || "/";
}

function matchesRoute(path: string, route: AdminRoute): boolean {
  if (route.exact) return path === route.prefix;
  return path === route.prefix || path.startsWith(`${route.prefix}/`);
}

/**
 * 依 pathname 找對應路由：pattern 優先 → 最長前綴（子路徑以最長前綴優先，
 * 不會被 `/admin/projects` 搶走）；`/admin` 只在精準相符時是首頁；未知路徑 → 首頁路由（title ""）。
 * `isDetail`＝該路由有 detail 且 path !== prefix（pattern 路由一律是 detail）；`parentPath`＝去掉最後一段。
 */
export function resolveAdminPath(pathname: string): ResolvedAdminRoute {
  const path = normalizeAdminPath(pathname);
  let route = ADMIN_ROUTES.find((candidate) => candidate.pattern?.test(path));
  if (!route) {
    for (const candidate of ADMIN_ROUTES) {
      if (candidate.pattern || !matchesRoute(path, candidate)) continue;
      // 同前綴多條路由（/admin/disbursements 分屬請款、放款的四個檢視）：主頁取第一條；
      // 動態子路徑（放款單明細）取有 detail 的那條，頁首與返回鍵才對得上。
      const better =
        !route ||
        candidate.prefix.length > route.prefix.length ||
        (candidate.prefix === route.prefix && path !== candidate.prefix && !!candidate.detail && !route.detail);
      if (better) route = candidate;
    }
  }
  if (!route) route = HOME_ROUTE;
  const isDetail = !!route.detail && path !== route.prefix;
  const detail = isDetail ? route.detail : undefined;
  const parentPath = isDetail
    ? (route.parent ?? route.detail?.parent ?? path.slice(0, path.lastIndexOf("/")))
    : (route.parent ?? null);
  return {
    route,
    section: route.section,
    tab: route.tab,
    sub: route.sub ?? null,
    title: detail ? detail.title : route.title,
    ...(!detail && route.desc !== undefined ? { desc: route.desc } : {}),
    narrow: (detail ? (detail.narrow ?? route.narrow) : route.narrow) ?? false,
    ...(route.module ? { module: route.module } : {}),
    isDetail,
    parentPath,
  };
}

/**
 * 帶 query 的子分頁／分頁（href 含「?」，例如遲到說明 /admin/punch-records?view=late）：
 * pathname 相同、而且 href 的每個 query 參數都與目前網址相符時，回傳那個 tab 與子分頁；
 * 否則 null（照 resolveAdminPath 的結果）。AdminShell 用它決定子分頁列哪個亮、頁首標題與說明。
 * 路由表本身只比 pathname，所以這類子分頁的路由永遠解析成同路徑的主檢視。
 */
export function queryNavFor(
  section: AdminSectionKey,
  pathname: string,
  search: string | URLSearchParams | null | undefined,
): { tab: AdminTab; sub: AdminSubTab | null } | null {
  const path = normalizeAdminPath(pathname);
  const current = search instanceof URLSearchParams ? search : new URLSearchParams(search ?? "");
  const matches = (href: string): boolean => {
    const q = href.indexOf("?");
    if (q < 0 || normalizeAdminPath(href.slice(0, q)) !== path) return false;
    let ok = true;
    new URLSearchParams(href.slice(q + 1)).forEach((value, key) => {
      if (current.get(key) !== value) ok = false;
    });
    return ok;
  };
  for (const tab of ADMIN_TABS[section] ?? []) {
    for (const child of tab.children ?? []) if (matches(child.href)) return { tab, sub: child };
    if (matches(tab.href)) return { tab, sub: null };
  }
  return null;
}

/** queryNavFor 的舊介面：只回 tab（工作日誌曾是帶 query 的分頁，現在是子分頁，一樣找得到）。 */
export function queryTabFor(section: AdminSectionKey, pathname: string, search: string | URLSearchParams | null | undefined): AdminTab | null {
  return queryNavFor(section, pathname, search)?.tab ?? null;
}

/** pathname 所屬分區（未知路徑＝首頁）。 */
export function sectionForPath(pathname: string): AdminSection {
  const key = resolveAdminPath(pathname).section;
  return ADMIN_SECTIONS.find((section) => section.key === key) ?? ADMIN_SECTIONS[0];
}

/** 返回鍵目標：detail 頁（去掉最後一段）與有設 parent 的頁，其餘 null。 */
export function parentPathFor(pathname: string): string | null {
  return resolveAdminPath(pathname).parentPath;
}

/* ---------------------------------------------------------- 模組開關 --- */

/** 沒有 module key（一般分頁）→ 永遠啟用；有 key → 必須明確為 true（預設開的模組例外：沒設定＝開）。 */
export function isModuleEnabled(modules: AdminModulesConfig | null | undefined, key?: AdminModuleKey): boolean {
  if (!key) return true;
  // 預設開的模組（工作日誌，2026-12-07）：沒設定＝開，明確 false 才關（lib/ess-tabs.ts DEFAULT_ON_MODULES）。
  return moduleValueEnabled(key, modules?.[key]);
}

/** 從 tenants.features 讀 adminModules：只收認得的 key 且值是 boolean，其餘忽略；沒有／格式不對 → {}。 */
export function adminModulesOf(features: Record<string, unknown> | null | undefined): AdminModulesConfig {
  const raw = features?.adminModules;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: AdminModulesConfig = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value === "boolean" && isModuleKey(key)) out[key] = value;
  }
  return out;
}

/* ---------------------------------------------------------- 角色導覽 --- */

/**
 * 某個角色的後台可見範圍（2026-09-23 W4）。null＝全部（HR／平台管理員）。
 *   sections  可見分區（順序不拘，輸出永遠照 ADMIN_SECTIONS；home 永遠可見）
 *   tabs      分區 key → 可見分頁 key 清單；分區沒列＝該區全部分頁（module 開關照舊套用）
 */
export interface RoleNavConfig {
  sections: AdminSectionKey[];
  tabs: Partial<Record<AdminSectionKey, string[]>>;
}

/**
 * 會計預設範圍（業主決策 3＋2026-12-27 角色分區＋2026-12-28 會計選單合併）：審核中心（要審放款／月表／報銷）、
 * 會計區財務總覽／請款／放款（不含款項往來兩個子分頁）、總務區只開名冊（由會計區搬入）、專案區的專案（不含獎金分潤）、
 * 人資區只開員工與出勤統計表兩個子分頁（不放大成整個群組）；管理區一頁都不開，只剩個人頁
 * 「AI 連接」（personal，任何角色都有；選項清單頁 2026-12-27 移除、改就地維護）。
 * tenants.features.roles.accountant 可整鍵覆蓋（roleNavOf，舊分區 key 由 @hr/rules 對照，不擴權）。
 */
export const ACCOUNTANT_DEFAULT_NAV = ACCOUNTANT_DEFAULT_SCOPE as RoleNavConfig;

const SECTION_KEY_SET: ReadonlySet<string> = new Set<string>(ADMIN_SECTIONS.map((s) => s.key));

function isSectionKey(key: string): key is AdminSectionKey {
  return SECTION_KEY_SET.has(key);
}

/**
 * 角色 → 導覽範圍：hr_admin／platform_admin（與任何非會計角色）→ null（全部）；
 * accountant → tenants.features.roles.accountant（格式不對的部分退回預設）→ 沒設定＝ACCOUNTANT_DEFAULT_NAV。
 * 讀法（含舊分區、舊分頁 key 的對照）在 @hr/rules 的 accountantNavScope，與 API 共用；這裡只留認得的分區並照側欄排序。
 */
/** 總務行政預設範圍（2026-12-27）：只進總務區＋人資區的公司組織表（唯讀辨識人員），其餘不列。 */
export const GENERAL_AFFAIRS_DEFAULT_NAV: RoleNavConfig = {
  sections: ["home", "generalAffairs", "hr", "admin"],
  tabs: {
    generalAffairs: ["vehicles", "duty", "announceInfo"],
    hr: ["orgChart"],
    admin: [],
  },
};

export function roleNavOf(role: string | null | undefined, features: Record<string, unknown> | null | undefined): RoleNavConfig | null {
  if (role === "general_affairs") return GENERAL_AFFAIRS_DEFAULT_NAV;
  if (role !== "accountant") return null;
  const scope = accountantNavScope(features);
  if (scope === ACCOUNTANT_DEFAULT_SCOPE) return ACCOUNTANT_DEFAULT_NAV;
  const tabs: RoleNavConfig["tabs"] = {};
  for (const [key, value] of Object.entries(scope.tabs)) if (isSectionKey(key)) tabs[key] = value;
  const order: AdminSectionKey[] = ["home", "review", "finance", "projects", "hr", "generalAffairs", "admin"];
  return { sections: order.filter((key) => scope.sections.includes(key)), tabs };
}

/* ------------------------------------------------------ 分頁列與首頁 --- */

export interface TabsForSectionOpts {
  /** 目前所在分頁 key：強制保留（直開隱藏模組／未開放網址時列上看得到自己，AdminShell 標「未啟用」／「未開放」）。 */
  includeTab?: string | null;
  /** 目前所在子分頁 key：跟 includeTab 一起強制保留那個子分頁（其餘子分頁照常守門）。 */
  includeSub?: string | null;
  roleNav?: RoleNavConfig | null;
  /** false＝看不到集團財務（剔除 groupFinancials 分頁／子分頁）；省略＝不判斷（相容舊呼叫端）。 */
  canSeeGroupFinancials?: boolean;
  /** false＝不是平台管理員（剔除 groupOverview 分頁／子分頁）；省略＝不判斷。 */
  canSeeGroupOverview?: boolean;
  /** 權限矩陣查詢（capabilityCheckOf）：帶了就剔除沒有權限的頁；省略＝不判斷。 */
  can?: CapabilityCheck;
}

interface NavGate {
  allowedSet: ReadonlySet<string> | null;
  restricted: boolean;
  modules: AdminModulesConfig | null | undefined;
  canSeeGroupFinancials?: boolean;
  canSeeGroupOverview?: boolean;
  can?: CapabilityCheck;
}

function gateOf(section: AdminSectionKey, modules: AdminModulesConfig | null | undefined, opts?: TabsForSectionOpts): NavGate {
  const allowed = opts?.roleNav?.tabs[section];
  return {
    allowedSet: allowed ? new Set(allowed) : null,
    restricted: !!opts?.roleNav,
    modules,
    canSeeGroupFinancials: opts?.canSeeGroupFinancials,
    canSeeGroupOverview: opts?.canSeeGroupOverview,
    can: opts?.can,
  };
}

function needsMet(can: CapabilityCheck | undefined, needs: NavCapabilityNeed | undefined): boolean {
  return !can || !needs || can(needs.capability, needs.min);
}

/** 旗標守門（module／hrOnly／groupFinancials／groupOverview）：child 旗標省略時跟父項走。 */
function flagsVisible(
  gate: NavGate,
  flags: { module?: AdminModuleKey; hrOnly?: boolean; groupFinancials?: boolean; groupOverview?: boolean; needs?: NavCapabilityNeed },
): boolean {
  // 集團收支頁對其他人連直開網址（includeTab）都不列：這一頁沒有「請管理者開放」這回事。
  if (gate.canSeeGroupOverview === false && flags.groupOverview) return false;
  if (!isModuleEnabled(gate.modules, flags.module)) return false;
  if (gate.restricted && flags.hrOnly) return false;
  if (gate.canSeeGroupFinancials === false && flags.groupFinancials) return false;
  return needsMet(gate.can, flags.needs);
}

function childVisible(gate: NavGate, tab: AdminTab, child: AdminSubTab): boolean {
  const flags = {
    module: child.module ?? tab.module,
    hrOnly: child.hrOnly ?? tab.hrOnly,
    groupFinancials: child.groupFinancials ?? tab.groupFinancials,
    groupOverview: child.groupOverview ?? tab.groupOverview,
    needs: child.needs ?? tab.needs,
  };
  if (!flagsVisible(gate, flags)) return false;
  if (!gate.allowedSet) return true;
  if ((child.personal ?? tab.personal) === true) return true;
  // 會計範圍存父項 key＝整個群組；存子分頁 key＝只開那一頁（舊分頁 key 就是子分頁 key，不擴權）。
  return gate.allowedSet.has(tab.key) || gate.allowedSet.has(child.key);
}

function leafVisible(gate: NavGate, tab: AdminTab): boolean {
  if (!flagsVisible(gate, tab)) return false;
  if (!gate.allowedSet) return true;
  return gate.allowedSet.has(tab.key) || tab.personal === true;
}

/**
 * 分區的可見分頁（左欄／手機分頁列只列父項一列）：
 *   - 有 children 的 tab：children 逐一守門（module／hrOnly／personal／groupOverview／
 *     groupFinancials／會計範圍的父項或子分頁 key），父項可見＝至少一 child 可見，
 *     回傳的父項 children 只剩可見的、href 改成第一個可見 child（點父項直達那頁）。
 *   - 葉分頁照舊：module 未啟用、hrOnly 遇受限角色、會計範圍沒列 → 剔除。
 *   - `includeTab`／`includeSub`（目前所在頁）強制保留，讓直開隱藏模組／未開放給該角色的
 *     網址時列上仍看得到自己（AdminShell 會標「未啟用」／「未開放」）；groupOverview 例外，
 *     對非平台管理員連強制保留都不列。順序照表。
 */
export function tabsForSection(
  section: AdminSectionKey,
  modules: AdminModulesConfig | null | undefined,
  opts?: TabsForSectionOpts,
): AdminTab[] {
  const gate = gateOf(section, modules, opts);
  const keep = opts?.includeTab ?? null;
  const keepSub = opts?.includeSub ?? null;
  const out: AdminTab[] = [];
  for (const tab of ADMIN_TABS[section]) {
    if (tab.children && tab.children.length > 0) {
      const visible = tab.children.filter(
        (child) =>
          !(gate.canSeeGroupOverview === false && (child.groupOverview ?? tab.groupOverview)) &&
          (childVisible(gate, tab, child) || (tab.key === keep && child.key === keepSub)),
      );
      if (visible.length > 0) {
        out.push({ ...tab, href: visible[0].href, children: visible });
      } else if (tab.key === keep && !(gate.canSeeGroupOverview === false && tab.groupOverview)) {
        out.push(tab);
      }
      continue;
    }
    if (tab.key === keep) {
      if (!(gate.canSeeGroupOverview === false && tab.groupOverview)) out.push(tab);
    } else if (leafVisible(gate, tab)) {
      out.push(tab);
    }
  }
  return out;
}

/**
 * /me 的 canSeeGroupFinancials（2026-10-26）。舊版 API 沒有這個欄位 → 退回改版前的規則（HR／平台管理員），
 * 免得前端先上線時 HR 的獎金分潤入口消失；新 API 一定會回布林。
 */
export function canSeeGroupFinancialsOf(me: { role: string; canSeeGroupFinancials?: boolean } | null | undefined): boolean {
  if (!me) return false;
  if (typeof me.canSeeGroupFinancials === "boolean") return me.canSeeGroupFinancials;
  return me.role === "hr_admin" || me.role === "platform_admin";
}

/** 這個網址是不是只給在職 platform_admin 的集團頁（集團總覽明細、款項往來）。 */
export function isGroupOverviewAdminPath(pathname: string): boolean {
  const { route } = resolveAdminPath(pathname);
  return route.prefix === GROUP_OVERVIEW_PATH || route.groupOverview === true;
}

/**
 * 看不看得到集團總覽：角色必須是 platform_admin（旗標錯置時不放行 HR），且 /me.canSeeGroupOverview 不是 false；
 * 舊 API 沒有這個欄位時只看角色（真正的防線是 API 的 403）。
 */
export function canSeeGroupOverviewOf(me: { role: string; canSeeGroupOverview?: boolean } | null | undefined): boolean {
  return me?.role === "platform_admin" && me.canSeeGroupOverview !== false;
}

/** 這個網址是不是集團財務頁（分頁／子分頁帶 groupFinancials；detail／子路徑跟著走）。 */
export function isGroupFinancialsAdminPath(pathname: string): boolean {
  const resolved = resolveAdminPath(normalizeAdminPath(pathname));
  if (resolved.route.exact || resolved.tab === null) return false;
  return resolved.route.groupFinancials === true;
}

/** 「會計可用範圍」設定列出來給人勾的一頁（葉分頁或子分頁；父項只當分組標籤）。 */
export interface ConfigurableRoleTab {
  key: string;
  label: string;
  href: string;
  /** 所屬父項（子分頁才有）；勾選狀態要連父項 key 一起看（存父項＝整個群組都開）。 */
  parentKey?: string;
  parentLabel?: string;
}

/**
 * 「會計可用範圍」設定（管理 → 站台設定 → 進階功能）列出來給人勾的頁：逐頁（葉分頁＋子分頁），
 * **排除 `hrOnly`**（月結發薪、特殊假別、法規、未核准加班、款項往來）。hrOnly 的頁只要帶了
 * roleNav 就一律不列、直開網址也不放行（見 tabsForSection／isAdminPathAllowed），勾了也無效，
 * 列出來只會誤導人以為能開放給會計。順序照表。
 */
export function configurableTabsForRole(section: AdminSectionKey): ConfigurableRoleTab[] {
  const out: ConfigurableRoleTab[] = [];
  for (const tab of ADMIN_TABS[section]) {
    if (tab.children && tab.children.length > 0) {
      for (const child of tab.children) {
        if (child.hrOnly ?? tab.hrOnly) continue;
        out.push({ key: child.key, label: child.label, href: child.href, parentKey: tab.key, parentLabel: tab.label });
      }
    } else if (!tab.hrOnly) {
      out.push({ key: tab.key, label: tab.label, href: tab.href });
    }
  }
  return out;
}

/**
 * 「會計可用範圍」勾／取消一頁（或整個父項）後，該分區存起來的 key 清單（照表順序，一律存葉 key）：
 *   • 只算可勾選的頁（configurableTabsForRole，排除 hrOnly）；
 *   • `current` 是這個分區目前存的清單，undefined＝沒有 tabs 鍵＝該區全部，先展開成完整清單再加減；
 *     存的是父項 key 先展開成它的子分頁，取消其中一頁才不會把整個群組關掉；
 *   • 清單裡殘留的 hrOnly 或不認得的 key 順手丟掉；勾一個不可勾選的 key 不會加進去。
 */
export function nextRoleTabs(
  section: AdminSectionKey,
  current: readonly string[] | undefined,
  tabKey: string,
  enabled: boolean,
): string[] {
  const leaves = configurableTabsForRole(section);
  const all = leaves.map((leaf) => leaf.key);
  const expand = (key: string): string[] => {
    const aliased = LEGACY_TAB_ALIASES[key] ?? key;
    if (all.includes(aliased)) return [aliased];
    // 2026-12-28 會計選單合併：會計區的舊 key（disbursements／list）換成它拆出去的子分頁。
    if (section === "finance" && Object.prototype.hasOwnProperty.call(LEGACY_FINANCE_TAB_EXPANSIONS, aliased)) {
      return LEGACY_FINANCE_TAB_EXPANSIONS[aliased].filter((k) => all.includes(k));
    }
    return leaves.filter((leaf) => leaf.parentKey === aliased).map((leaf) => leaf.key);
  };
  const base = new Set((current ?? all).flatMap(expand));
  for (const key of expand(tabKey)) {
    if (enabled) base.add(key);
    else base.delete(key);
  }
  return all.filter((key) => base.has(key));
}

/**
 * 「會計可用範圍」勾／取消整個分區。勾回來存成空清單＝一頁都還沒開，由人逐項勾：
 * 角色分區一區涵蓋很多頁，不列 tabs（＝全部分頁）會一次開放員工資料、薪資等。
 */
export function toggleRoleSection(nav: RoleNavConfig, key: AdminSectionKey, enabled: boolean): RoleNavConfig {
  const tabs = { ...nav.tabs };
  if (enabled) tabs[key] = [];
  else delete tabs[key];
  return { sections: enabled ? [...new Set([...nav.sections, key])] : nav.sections.filter((k) => k !== key), tabs };
}

/**
 * 某分頁的子分頁（頁面頂部頁籤列）。帶 opts（modules／roleNav／旗標）時逐 child 守門，
 * 只回可見的（includeSub 強制保留目前那個）；沒帶 opts 回全部（測試與靜態查詢用）。
 * 沒有 children／找不到 → []。
 */
export function subTabsFor(
  section: AdminSectionKey,
  tab: string | null | undefined,
  modules?: AdminModulesConfig | null,
  opts?: TabsForSectionOpts,
): AdminSubTab[] {
  if (!tab) return [];
  const found = ADMIN_TABS[section].find((candidate) => candidate.key === tab);
  if (!found?.children) return [];
  if (modules === undefined && opts === undefined) return [...found.children];
  return tabsForSection(section, modules ?? null, { ...opts, includeTab: tab }).find((t) => t.key === tab)?.children ?? [];
}

/**
 * 某角色可見的分區（順序照側欄）：null＝全部（HR／平台管理員，人資區在會計區前面）；
 * 總務區入口平常直達公務車，公務車模組未開啟時改走該區第一個可見分頁（值日／總機），
 * 不會點進被 vehicles/layout.tsx 擋下的頁面。
 * 有限縮（會計）時會計區排到人資區前面，每個分區的 href 改成該角色在該區**第一個可見分頁**
 * （會計的人資區入口是 /admin/employees、管理區入口是 /admin/settings/ai-access）；
 * 一個分頁都不剩的分區不列。home 永遠在。
 */
export function sectionsForRole(roleNav: RoleNavConfig | null | undefined, modules?: AdminModulesConfig | null, can?: CapabilityCheck): AdminSection[] {
  if (!roleNav && can) {
    // 權限總覽把整區的頁都關掉 → 那一區不列；第一頁被關掉 → 入口改走第一個看得到的頁。
    return ADMIN_SECTIONS.flatMap((section) => {
      if (section.key === "home") return [section];
      const first = tabsForSection(section.key, modules ?? null, { can })[0];
      return first ? [first.href === section.href ? section : { ...section, href: first.href }] : [];
    });
  }
  if (!roleNav) {
    return ADMIN_SECTIONS.map((section) => {
      if (section.key !== "generalAffairs") return section;
      const first = tabsForSection("generalAffairs", modules ?? null)[0];
      return first && first.href !== section.href ? { ...section, href: first.href } : section;
    });
  }
  const allowed = new Set<AdminSectionKey>(["home", ...roleNav.sections]);
  const order: AdminSectionKey[] = ["home", "review", "finance", "projects", "hr", "generalAffairs", "admin"];
  const out: AdminSection[] = [];
  for (const key of order) {
    const section = ADMIN_SECTIONS.find((s) => s.key === key);
    if (!section || !allowed.has(key)) continue;
    if (key === "home") {
      out.push(section);
      continue;
    }
    const first = tabsForSection(key, modules ?? null, { roleNav, can })[0];
    if (!first) continue;
    out.push(first.href === section.href ? section : { ...section, href: first.href });
  }
  return out;
}

const GROUP_OVERVIEW_NAV: AdminNavItem = {
  key: "groupOverview",
  label: "集團總覽",
  icon: "groupOverview",
  href: GROUP_OVERVIEW_PATH,
  desc: "全集團的款項、專案、人員與各公司明細",
};

/** 側欄（桌機與手機選單共用）：該角色的分區；平台管理員在首頁後面多一項「集團總覽」。 */
export function navItemsFor(roleNav: RoleNavConfig | null | undefined, modules: AdminModulesConfig | null | undefined, canSeeGroupOverview: boolean, can?: CapabilityCheck): AdminNavItem[] {
  const [home, ...rest] = sectionsForRole(roleNav, modules, can);
  return canSeeGroupOverview ? [home, GROUP_OVERVIEW_NAV, ...rest] : [home, ...rest];
}

/** 目前網址在側欄要亮哪一項。 */
export function activeNavKey(pathname: string): AdminNavItem["key"] {
  const { route, section } = resolveAdminPath(pathname);
  return route.prefix === GROUP_OVERVIEW_PATH ? "groupOverview" : section;
}

/** 側欄搜尋的一筆結果（葉頁直達）。 */
export interface AdminNavSearchItem {
  sectionLabel: string;
  /** 所屬父項名稱（子分頁才有）；搜尋比對與副標都用它。 */
  parentLabel?: string;
  label: string;
  href: string;
}

/**
 * 側欄搜尋：只搜葉頁（葉分頁＋子分頁，父項不另外列——搜父項名稱會命中它的子分頁，
 * 副標顯示「分區／父項」），同名同址去重（例如父項與第一個子分頁同名同址只出現一次）。
 * 傳入的 tabs 應該已經是該角色可見的（tabsForSection 的結果，children 已守門）。
 */
/** 搜尋同義詞：使用者打的口語 → 選單正式名稱（2026-12-28 入口盤點補）。 */
const SEARCH_SYNONYMS: ReadonlyArray<readonly [string, string]> = [
  ["薪資", "發薪水"], ["月結", "發薪水"], ["薪資單", "發薪水"], ["出勤統計", "發薪水"],
  ["勞健保", "員工"], ["眷屬", "員工"], ["名片", "廠商"], ["催收", "應收催收"],
  ["組織圖", "公司組織表"], ["權限", "權限總覽"], ["備份", "備份快照"], ["稽核", "稽核紀錄"],
  ["颱風", "假別"], ["核銷", "假別"], ["特休", "假別"], ["加班", "C單"],
  ["分潤", "獎金分潤"], ["看板", "專案看板"], ["車", "公務車"], ["值日", "值日／總機"],
];

export function searchAdminNav(
  query: string,
  sections: ReadonlyArray<{ label: string; tabs: readonly AdminTab[] }>,
): AdminNavSearchItem[] {
  const q = query.trim();
  if (!q) return [];
  const seen = new Set<string>();
  const out: AdminNavSearchItem[] = [];
  const push = (item: AdminNavSearchItem) => {
    const dedupeKey = `${item.label}\n${item.href}`;
    if (seen.has(dedupeKey)) return;
    const syn = SEARCH_SYNONYMS.filter(([from]) => from.includes(q) || q.includes(from)).map(([, to]) => to);
    const hit = (text?: string) => !!text && (text.includes(q) || syn.some((to) => text.includes(to) || to.includes(text)));
    if (!hit(item.label) && !hit(item.parentLabel) && !hit(item.sectionLabel)) return;
    seen.add(dedupeKey);
    out.push(item);
  };
  for (const section of sections) {
    for (const tab of section.tabs) {
      if (tab.children && tab.children.length > 0) {
        for (const child of tab.children) {
          push({ sectionLabel: section.label, parentLabel: tab.label, label: child.label, href: child.href });
        }
      } else {
        push({ sectionLabel: section.label, label: tab.label, href: tab.href });
      }
    }
  }
  return out;
}

/* ---------------------------------------------------------- 路徑守門 --- */

/**
 * 這個網址是不是「HR 限定頁」：解析到的分頁／子分頁帶 `hrOnly`（detail／子路徑跟著走）。
 * 未知路徑、首頁 → false。用來決定直開被擋時要說「此頁僅限 HR／管理者」，而不是「此頁未開放給會計」
 * （後者暗示可以請 HR 在「進階功能」開放，但 HR 限定頁開不了）。
 */
export function isHrOnlyAdminPath(pathname: string): boolean {
  const resolved = resolveAdminPath(normalizeAdminPath(pathname));
  if (resolved.route.exact || resolved.tab === null) return false;
  if (resolved.route.hrOnly === true) return true;
  // 同路徑靠 query 分頁的 HR 限定子分頁（C單 /admin/expenses?section=overtime）：
  // 路徑本身解析到費用與給付，要再看 query 指到的子分頁。
  const query = pathname.includes("?") ? pathname.slice(pathname.indexOf("?") + 1) : "";
  if (!query) return false;
  const sub = queryNavFor(resolved.section, normalizeAdminPath(pathname), query)?.sub;
  return sub?.hrOnly === true;
}

/** 直開被擋時整頁顯示的標題與說明。HR 限定頁一律是「此頁僅限 HR／管理者」；其餘是「此頁未開放給{角色}」。 */
export function offLimitsCopy(opts: {
  pathname: string;
  roleLabel: string;
  /** false＝看不到集團財務：集團財務頁改說「僅限老闆與授權人員」（2026-10-26）。省略＝舊文案。 */
  canSeeGroupFinancials?: boolean;
}): { title: string; body: string } {
  if (isGroupOverviewAdminPath(opts.pathname)) {
    return { title: "此頁僅限平台管理員", body: "集團收支只開放給平台管理員，無法開放給其他角色。" };
  }
  if (opts.canSeeGroupFinancials === false && isGroupFinancialsAdminPath(opts.pathname)) {
    return {
      title: "此頁僅限老闆與授權人員",
      body: "集團財務只開放給老闆與經老闆授權的人員；需要的話請老闆到員工資料開啟「可看集團財務」。",
    };
  }
  if (isHrOnlyAdminPath(opts.pathname)) {
    return {
      title: "此頁僅限 HR／管理者",
      body: "這個功能只開放給 HR 與管理者，無法在「設定 → 進階功能」開放給其他角色。",
    };
  }
  return {
    title: `此頁未開放給${opts.roleLabel}`,
    body: `這個功能不在${opts.roleLabel}的後台範圍內；需要的話請 HR 到「設定 → 進階功能」調整可用範圍。`,
  };
}

/** 這個網址的頁，權限矩陣夠不夠開。帶 query 的看那個檢視；同路徑多個檢視又沒帶 query → 任一夠就放行。 */
function pathNeedsMet(pathname: string, can: CapabilityCheck | undefined): boolean {
  if (!can) return true;
  const path = normalizeAdminPath(pathname);
  const { route, section, tab } = resolveAdminPath(path);
  if (route.exact || tab === null) return true;
  const query = pathname.includes("?") ? pathname.slice(pathname.indexOf("?") + 1) : "";
  const byQuery = query ? queryNavFor(section, path, query) : null;
  if (byQuery) return needsMet(can, byQuery.sub?.needs ?? byQuery.tab.needs);
  const samePath = ADMIN_ROUTES.filter((r) => !r.pattern && r.prefix === route.prefix && r.section === section);
  if (route.pattern || path !== route.prefix || samePath.length === 0) {
    return needsMet(can, route.needs ?? ADMIN_TABS[section].find((t) => t.key === tab)?.needs);
  }
  return samePath.some((r) => needsMet(can, r.needs));
}

/** 被「權限總覽」關掉的頁：直開時整頁顯示的說明（其他原因被擋的見 offLimitsCopy）。 */
export const MATRIX_OFF_LIMITS_COPY = {
  title: "你的角色目前不能看這一頁",
  body: "這一頁已在「管理 → 權限總覽」設定為你的角色看不到；需要的話請老闆或管理員開放。",
} as const;

/**
 * 這個角色能不能開這個後台網址。AdminShell 對回 false 的路徑不渲染 children、改畫
 * 「此頁未開放給會計」；首頁的卡片也用它決定要不要畫。逐 child 守門：
 *   - `roleNav` 為 null（HR／平台管理員）→ 一律 true（groupOverview／groupFinancials 旗標除外）：
 *     隱藏模組「直接輸入網址可開」是既有行為，不擋 HR。
 *   - `/admin` 首頁永遠 true；personal 頁（AI 連接）任何角色都 true。
 *   - 其餘先解析所屬分區／分頁／子分頁（detail 與 pattern 路由跟著父分頁走；帶 query 的
 *     子分頁如 ?view=worklog 依 query 判定，pathname 可帶 query 傳入），分區要在
 *     roleNav.sections，該子分頁（或葉分頁）要在 tabsForSection 的可見清單裡。
 *     同路徑多個子分頁（打卡／遲到／工作日誌）沒帶 query 時，任一可見就放行（同一頁）。
 *   - 找不到路由的未知路徑 → false。
 * 這只是導覽層的守門，真正的防線仍在 API（requireFinance／requireHrAdmin）。
 */
export function isAdminPathAllowed(opts: {
  pathname: string;
  roleNav: RoleNavConfig | null | undefined;
  modules?: AdminModulesConfig | null;
  /** false＝看不到集團財務：集團財務頁一律不放行（HR 也一樣）；省略＝不判斷（相容舊呼叫端）。 */
  canSeeGroupFinancials?: boolean;
  /** false＝不是平台管理員：集團總覽明細頁不放行（HR 也一樣）；省略＝不判斷。 */
  canSeeGroupOverview?: boolean;
  /** 權限矩陣查詢（capabilityCheckOf）：這一頁需要的等級不夠就不放行；省略＝不判斷。 */
  can?: CapabilityCheck;
}): boolean {
  const { roleNav } = opts;
  if (opts.canSeeGroupOverview === false && isGroupOverviewAdminPath(opts.pathname)) return false;
  if (opts.canSeeGroupFinancials === false && isGroupFinancialsAdminPath(opts.pathname)) return false;
  if (!pathNeedsMet(opts.pathname, opts.can)) return false;
  if (!roleNav) return true;
  const path = normalizeAdminPath(opts.pathname);
  if (path === "/admin") return true;
  const resolved = resolveAdminPath(path);
  // 未知路徑會退回首頁路由（exact），但 path 不是 /admin → 不放行。
  if (resolved.route.exact || resolved.tab === null) return false;
  if (resolved.route.personal === true) return true;
  if (!roleNav.sections.includes(resolved.section)) return false;
  const visibleTabs = tabsForSection(resolved.section, opts.modules ?? null, { roleNav });
  const subVisible = (tabKey: string, subKey: string): boolean =>
    visibleTabs.some((tab) => tab.key === tabKey && !!tab.children?.some((child) => child.key === subKey));
  // 帶 query 的子分頁可能屬於同分區的另一個父項（/admin/disbursements?view=payables 是放款、不帶 query 是請款），
  // 所以依 query 判定到哪個父項／子分頁就查那一個，不是 pathname 解析到的父項。
  const query = opts.pathname.includes("?") ? opts.pathname.slice(opts.pathname.indexOf("?") + 1) : "";
  const queryNav = query ? queryNavFor(resolved.section, path, query) : null;
  if (queryNav?.sub) return subVisible(queryNav.tab.key, queryNav.sub.key);
  const visibleTab = visibleTabs.find((tab) => tab.key === resolved.tab);
  // 同路徑的子分頁（打卡紀錄三檢視；請款與放款頁的四個檢視分屬兩個父項）：沒帶 query 分不出是哪個檢視，任一可見就放行。
  const samePathSubs = ADMIN_TABS[resolved.section].flatMap((tab) =>
    (tab.children ?? [])
      .filter((child) => normalizeAdminPath(child.href) === resolved.route.prefix)
      .map((child) => ({ tab: tab.key, sub: child.key })),
  );
  if (samePathSubs.length > 1) return samePathSubs.some((s) => subVisible(s.tab, s.sub));
  if (!visibleTab) return false;
  if (!visibleTab.children || visibleTab.children.length === 0) return true;
  return visibleTab.children.some((child) => child.key === resolved.sub);
}

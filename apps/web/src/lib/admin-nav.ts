/**
 * 後台（/admin）導覽的單一來源（純函式、無 React；全部有 vitest）。
 *
 * 2026-09 後台簡化：側欄 48 項收成 9 個分區（ADMIN_SECTIONS），每區用分頁（ADMIN_TABS）
 * 切換，既有網址全部保留；7 個沒在用的模組（ADMIN_MODULES）預設不列在分頁列與首頁，
 * 「設定 → 進階功能」把 tenants.features.adminModules[key] 勾成 true 才出現，直開網址不擋
 * （AdminShell 用 tabsForSection(…, { includeTab }) 把它塞回分頁列並標「未啟用」）。
 *
 * 這個檔案負責：
 *   - `ADMIN_SECTIONS`／`ADMIN_TABS`：分區與分頁的 key／label／href／title／desc
 *     （key 與 href 是其他工作包的依賴，**不要改名**）。
 *   - `ADMIN_ROUTES`：由分頁攤平的路由表；`resolveAdminPath()` 依 pathname 決定分區、分頁、
 *     頁首標題／說明、內容寬度、是否 detail 頁（動態子路徑）與返回鍵目標。
 *   - `tabsForSection()`／`subTabsFor()`：AdminShell 分頁列。
 *   - `adminModulesOf()`／`isModuleEnabled()`：隱藏模組開關的讀法。
 *   - `ADMIN_REDIRECTS`：舊網址轉址；apps/web/next.config.ts 維持同一份（單元測試對照）。
 *   - 角色導覽（2026-09-23 W4 會計角色）：`RoleNavConfig`／`ACCOUNTANT_DEFAULT_NAV`／
 *     `roleNavOf(role, features)`／`sectionsForRole()`／`tabsForSection(…, { roleNav })`——
 *     會計只看得到「專案與財務／出勤統計表／費用與給付／員工」，以及「設定」裡的「選項清單」
 *     （2026-10-10：客戶分類的管理權限比照客戶名冊的寫入，會計也能管），範圍可由
 *     tenants.features.roles.accountant 覆蓋（設定 → 進階功能）。這只是導覽可見性，
 *     真正的守門在 API（requireFinance／canSeeBonus）。
 *   - `isAdminPathAllowed({ pathname, roleNav, modules })`（2026-09-23 驗收修正）：直開網址時
 *     這個角色能不能看這一頁；AdminShell 不渲染未開放的頁、首頁卡片依它隱藏。HR 一律 true。
 *   - `AdminTab.hrOnly`（2026-10-11 集團總覽起；集團總覽 2026-10-27 已移到首頁、獎金分潤同日改為頁內區塊守門，目前帶這個旗標的是月結發薪與未核准加班報表）：只給 HR／平台管理員的分頁。帶了 roleNav（會計）就一律不列，
 *     即使租戶自訂的會計範圍沒限縮該分區的分頁；直開網址同樣走 isAdminPathAllowed 擋掉。
 *   - `AdminTab.groupFinancials`（2026-10-26 老闆與一般 HR 分開）：集團財務頁的旗標（原用於集團總覽，之後是獎金分潤；2026-10-27 集團總覽移到首頁、獎金分潤總表改在頁內區塊守門，目前沒有分頁帶這個旗標，機制保留）。只有 /me.canSeeGroupFinancials
 *     （老闆／platform_admin／被授權的 HR）才列、直開才放行——tabsForSection／isAdminPathAllowed 帶
 *     `canSeeGroupFinancials: false` 時剔除。讀 /me 走 canSeeGroupFinancialsOf（舊 API 缺欄位時退回 HR 角色）。
 *     API 守門在 routes/bonus-sheet.ts 的專案獎金總表端點（403 group_financials_forbidden）。
 *   - 集團總覽（2026-10-27 起不是分頁；2026-12-27 業主：首頁要一目瞭然）：首頁只留精簡版，完整內容在獨立頁
 *     /admin/group-overview（側欄不列，由首頁「看明細」進入）。只給 /me.canSeeGroupOverview（在職 platform_admin），
 *     直開由 isAdminPathAllowed 帶 canSeeGroupOverview 擋下；API 守門在 routes/group-overview.ts（403 group_overview_forbidden）。
 */

import { moduleValueEnabled } from "./ess-tabs";

export type AdminSectionKey =
  | "home"
  | "finance"
  | "approvals"
  | "attendance"
  | "payroll"
  | "people"
  | "announce"
  | "settings"
  | "system";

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
export type AdminIconName = AdminSectionKey;

export interface AdminSection {
  key: AdminSectionKey;
  label: string;
  icon: AdminIconName;
  /** 進入分區時開的第一個分頁。 */
  href: string;
  desc: string;
}

/** detail 頁（/admin/projects/[id] 這類動態子路徑）的頁首設定。 */
export interface AdminDetailDef {
  title: string;
  narrow?: boolean;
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
  /** 集團收支頁（2026-12-27 款項往來）：只給在職平台管理員（/me.canSeeGroupOverview），與首頁集團狀況、API 同一條規則。 */
  groupOverview?: boolean;
  /** 個人設定頁（2026-11-02 AI 連接）：管的是登入者自己的東西，任何能進後台的角色都列、直開都放行（不受會計範圍限縮）。 */
  personal?: boolean;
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

/** 9 個分區，順序＝側欄順序。 */
export const ADMIN_SECTIONS: readonly AdminSection[] = [
  { key: "home", label: "首頁", icon: "home", href: "/admin", desc: "老闆數字與需要處理的事項" },
  { key: "finance", label: "專案與財務", icon: "finance", href: "/admin/projects", desc: "專案、請款放款、獎金與名冊" },
  { key: "approvals", label: "假單與簽核", icon: "approvals", href: "/admin/approvals", desc: "簽核表單、假別餘額與月底核銷" },
  { key: "attendance", label: "出勤", icon: "attendance", href: "/admin/punch-records", desc: "打卡紀錄與遲到說明、出勤統計表與月表簽核、值日" },
  { key: "payroll", label: "薪資與費用", icon: "payroll", href: "/admin/payroll", desc: "月結發薪、費用與給付（報銷、預支、稅務、現金給付）" },
  { key: "people", label: "人員", icon: "people", href: "/admin/employees", desc: "員工主檔與部門組織圖" },
  { key: "announce", label: "公告與資訊", icon: "announce", href: "/admin/announcements", desc: "公告與公司資訊頁" },
  { key: "settings", label: "設定", icon: "settings", href: "/admin/leave-types", desc: "假別、班別、行事曆、規則參數與站台" },
  { key: "system", label: "系統", icon: "system", href: "/admin/reports", desc: "報表、稽核紀錄、備份與通知" },
];

/* --------------------------------------------------------------- 分頁 --- */

/**
 * 各分區的分頁（順序＝分頁列順序）。title／desc 沿用各頁原本 <PageHeader> 的文案；
 * 有 children 的分頁其路由由子分頁產生。
 */
export const ADMIN_TABS: Readonly<Record<AdminSectionKey, readonly AdminTab[]>> = {
  home: [],
  finance: [
    {
      key: "projects",
      label: "專案",
      href: "/admin/projects",
      title: "專案與成員分潤",
      desc: "建立專案、指派成員與分潤比例／金額，並上傳專案文件。組員彼此看不到分潤，負責人與部門主管可見全部。",
      detail: { title: "專案明細" },
    },
    {
      // 2026-10-27 業主：「請款與未收款」併入「放款」→ 一個分頁「請款與放款」。分頁 key 沿用 disbursements
      // （租戶自訂的會計範圍存的是 key，沿用才不會讓會計的分頁消失；舊 key receivables 見 LEGACY_TAB_ALIASES）。
      // 舊網址 /admin/projects/receivables 轉到 ?view=receivables（ADMIN_REDIRECTS）。
      key: "disbursements",
      label: "請款與放款",
      href: "/admin/disbursements",
      title: "請款與放款",
      desc: "客戶請款（期別／發票／入帳／未收）與廠商付款（驗收／簽核／扣繳／實付）同一頁對照；已核准的放款單可打勾批次放款",
      children: [
        {
          key: "list",
          label: "請款與放款",
          href: "/admin/disbursements",
          title: "請款與放款",
          desc: "客戶請款（期別／發票／入帳／未收）與廠商付款（驗收／簽核／扣繳／實付）同一頁對照；已核准的放款單可打勾批次放款",
          detail: { title: "匯款單" },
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
        },
      ],
    },
    {
      // 2026-12-27 業主：「集團專案每筆款項匯出＆收入的狀況」。hrOnly 讓會計設定不列出來勾（勾了也開不了）。
      key: "cashflow",
      label: "款項往來",
      href: "/admin/cashflow",
      title: "款項往來",
      desc: "集團每一筆收入與匯出",
      hrOnly: true,
      groupOverview: true,
    },
    {
      // 2026-10-27 業主：「獎金季發放」併入「獎金分潤」，只留這一個分頁（key 沿用 bonus，會計可用範圍的既有設定照舊）。
      // 頁面分區塊各自守門（app/admin/bonus-sheet/page.tsx）：儀表板＋發放批次＝HR（API requireHrAdmin）；
      // 專案獎金總表＝看得到集團財務的 HR／平台管理員（API requireGroupFinancials），看不到的人整塊不畫。
      // 分頁顯示條件＝兩者聯集（＝原「獎金季發放」的條件），所以這裡不帶 hrOnly／groupFinancials。
      // 批次明細仍是 /admin/bonus-runs/[id]（ADMIN_ROUTES 的 pattern 路由，歸在這個分頁底下）。
      key: "bonus",
      label: "獎金分潤",
      href: "/admin/bonus-sheet",
      title: "獎金分潤",
      desc: "上方是季發放儀表板與發放批次（試算、送審、核准、發放、匯出）；下方是專案獎金總表（管理檢視／公司格式，公司格式的期別就是發放批次）",
    },
    {
      key: "directory",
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
  approvals: [
    {
      key: "approvals",
      label: "簽核",
      href: "/admin/approvals",
      title: "簽核",
      desc: "待簽核、簽核中與歷史表單：批次核准／駁回、催簽、代理簽核、變更簽核人、註銷與匯出",
    },
    {
      key: "balances",
      label: "假別餘額",
      href: "/admin/leave-balances",
      title: "假別時數管理",
      desc: "剩餘總覽（一人一列）、特殊假確認、餘額明細、年度給假；點員工進內頁可手動增減時數",
      detail: { title: "員工假別明細" },
    },
    {
      key: "settlement",
      label: "月底核銷",
      href: "/admin/leave-settlement",
      title: "假單月底核銷",
      desc: "每月月底檢視當月已核准假單、核對憑證，逐筆或整批標記已核銷",
    },
    {
      // 2026-12-27 法規追蹤：記假標準、算薪邏輯（讀 @hr/rules 與現行規則）、法規更新紀錄（重用 law-watch，API requireHrAdmin → hrOnly）。唯讀。
      key: "lawTracking",
      label: "法規追蹤",
      href: "/admin/law-tracking",
      title: "法規追蹤",
      desc: "系統現在照什麼標準記假、算薪水，以及每月自動查法規的紀錄；這裡只供查看，不會更改任何設定",
      hrOnly: true,
    },
  ],
  attendance: [
    {
      key: "punches",
      label: "打卡紀錄",
      href: "/admin/punch-records",
      title: "打卡紀錄維護",
      // 2026-11-09 原「遲到說明」分頁（/admin/late-reports，key lateReports）併入成「遲到說明」檢視；舊網址走 ADMIN_REDIRECTS。
      desc: "查詢全公司打卡並進行補登；當日總覽看遲到原因與全勤決定，「遲到說明」檢視逐筆決定是否影響全勤",
    },
    {
      key: "statements",
      label: "出勤統計表",
      href: "/admin/attendance-statements",
      title: "出勤統計表",
      // 2026-11-09 原「出勤月表與月結」（/admin/attendance-sheets，key sheets）併入這頁；舊網址走 ADMIN_REDIRECTS。
      desc: "依月份與部門看全員月表狀態、異常與月結進度，點員工即看出勤統計表（出勤／請假單／支出表）並核准／退回／重開；可產生月表、匯出整批 Excel",
    },
    {
      key: "duty",
      label: "值日／總機",
      href: "/admin/duty-rosters",
      title: "值日生／總機輪播排班",
      desc: "選參與者與起訖日一鍵輪播排班（只排工作日），點格子可換人；員工端首頁顯示今日值日與總機",
    },
    {
      key: "settlement",
      label: "結算作業",
      href: "/admin/attendance-settlement",
      desc: "依薪資年月、資料類型、結算狀態與截止日完成設定、全數拋轉與下載",
      module: "attendanceSettlement",
    },
    {
      // 2026-11-17 業主：打卡紀錄維護最右邊新增「特殊假別」（颱風假等，有薪／無薪；API requireHrAdmin → hrOnly）。
      key: "special",
      label: "特殊假別",
      href: "/admin/special-leave-days",
      title: "特殊假別",
      desc: "颱風假、停班等特定日期設為有薪或無薪：當天不算曠職、遲到早退，不影響全勤；無薪依時薪扣當日工時",
      hrOnly: true,
    },
    {
      // 2026-12-07 工作日誌＋每週計畫：頁面是打卡紀錄頁的 ?view=worklog 檢視（帶 query 的分頁，見 queryTabFor）。
      key: "worklog",
      label: "工作日誌",
      href: "/admin/punch-records?view=worklog",
      title: "工作日誌",
      desc: "員工每日工作日誌、每週工作計畫與缺寫面談紀錄：看誰沒寫、安排面談並記錄結果",
      module: "worklog",
    },
  ],
  payroll: [
    {
      // 2026-11-09「薪資資料與執行」＋「薪資單」合併成「月結發薪」（舊網址 /admin/payslips 轉址過來）；
      // 員工薪資保險資料搬到員工內頁的「薪資」分頁。
      key: "payroll",
      label: "月結發薪",
      href: "/admin/payroll",
      title: "月結發薪",
      desc: "當月每位員工還有什麼沒就緒，逐一處理；執行薪資、核對定案、寄送薪資條，全部就緒才完成發薪並鎖定",
      // 頁內 API（薪資執行、薪資單、月結鎖定）皆 HR 限定：會計預設與自訂範圍都不列、直開擋下。
      hrOnly: true,
    },
    {
      // 2026-11-09「稅務申報／現金給付（三節獎金、加班超額另計）／報銷／預支」合併成「費用與給付」；
      // 舊網址轉到 ?section=tax／festival／overtime／advances（ADMIN_REDIRECTS）。HR 專屬區塊由頁內依權限隱藏。
      key: "expenses",
      label: "費用與給付",
      href: "/admin/expenses",
      title: "費用與給付",
      desc: "報銷月結、員工預支、稅務申報、三節獎金與加班超額另計",
    },
  ],
  people: [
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
      key: "recruitment",
      label: "招募",
      href: "/admin/recruitment",
      desc: "職缺需求、職缺公告、人才庫、面試行事曆、錄用申請與通知狀態",
      module: "recruitment",
    },
    {
      key: "kpi",
      label: "績效考核",
      href: "/admin/kpi",
      desc: "設定考核範本、按期間指派考核、追蹤評分進度並定案",
      module: "kpi",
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
  announce: [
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
  settings: [
    {
      key: "leaveTypes",
      label: "假別與簽核流程",
      href: "/admin/leave-types",
      desc: "維護假別並設定各申請類別的簽核者",
    },
    {
      key: "shifts",
      label: "班別",
      href: "/admin/shifts",
      desc: "設定上下班時間",
      narrow: true,
    },
    {
      key: "calendar",
      label: "行事曆",
      href: "/admin/calendar",
      title: "行事曆 / 假日表",
      desc: "維護年度工作日曆：一般工作日、例假日、國定假日；沒有覆寫的日期預設週六日為例假日、其餘為工作日",
    },
    {
      key: "rules",
      label: "規則參數",
      href: "/admin/module-settings",
      title: "規則參數",
      desc: "差勤參數、勞健保費率、規則版本、表單參數與原始 JSON",
    },
    {
      // 2026-12-24 法規更新監測（API requireHrAdmin → hrOnly）。唯讀提醒，不改費率或計薪。
      key: "lawWatch",
      label: "法規更新",
      href: "/admin/settings/law-watch",
      desc: "系統定期查官方法規網站，有變動會通知；只作提醒，不會自動改費率、假別或計薪",
      hrOnly: true,
    },
    {
      key: "essTabs",
      label: "員工端功能開放",
      href: "/admin/module-settings/ess-tabs",
      desc: "依身分類別限縮員工端可見／可進入的分頁；未勾＝該類別看不到，直接打網址也會被擋。打卡首頁與公告一律開放。",
      narrow: true,
    },
    {
      key: "site",
      label: "站台與內部連結",
      href: "/admin/company-space",
      desc: "站台名稱、品牌色、員工入口／管理後台路徑，以及員工端「更多」頁的內部連結",
      narrow: true,
    },
    {
      key: "optionLists",
      label: "選項清單",
      href: "/admin/option-lists",
      desc: "後台各處「分類」類下拉的選項（目前：客戶名冊的客戶分類、專案申請單設計內容的科別），可自行新增、改名、調整順序；用過的選項只能停用，沒用過的才能刪除",
      narrow: true,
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
      // 2026-11-05 公務車管理：沒有「行政／總務」分區，業主指示放在模組設定（規則參數／進階功能）所在的「設定」分區。
      // 模組關閉時分頁不列；/admin/vehicles* 頁面本身也由 app/admin/vehicles/layout.tsx 擋下（比其他隱藏模組嚴格）。
      key: "vehicles",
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
          desc: "全公司的用車預約；簽核本身在「假單與簽核」（種類選「公務車預約」），這裡可代為取消並通知本人",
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
      key: "advanced",
      label: "進階功能",
      href: "/admin/settings/advanced",
      desc: "以下模組預設不在導覽列；勾選後出現在對應分區的分頁列，未勾選仍可直接輸入網址開啟",
      narrow: true,
    },
  ],
  system: [
    {
      key: "reports",
      label: "報表中心",
      href: "/admin/reports",
      desc: "出勤、請假/表單、薪資與人力快照報表：可篩選、可預覽表格、可下載 CSV。",
    },
    {
      // 2026-11 加班事前核准制：有加班分鐘、卻沒有已核准加班單的日子（GET /reports/unapproved-overtime）。
      // 權限同其他 HR 報表（API requireHrAdmin）→ hrOnly：會計即使自訂範圍含系統分區也不列、直開擋下。
      key: "unapprovedOvertime",
      label: "未核准加班",
      href: "/admin/reports/unapproved-overtime",
      title: "未核准加班報表",
      desc: "有加班分鐘、但沒有事前核准加班單的日子（休息日／國定假日／例假／平日），依月份列出每位員工；可展開看每天明細、匯出 CSV。",
      hrOnly: true,
    },
    {
      key: "dashboard",
      label: "人力分析",
      href: "/admin/dashboard",
      desc: "全公司在職人數分析，支援自訂 widget 排版與個人化儲存。",
      module: "dashboard",
    },
    {
      key: "audit",
      label: "稽核紀錄",
      href: "/admin/audit-logs",
      desc: "誰在什麼時候改了什麼。由資料庫層自動記錄，任何人（含系統管理員）都無法修改或刪除。",
    },
    {
      key: "backups",
      label: "備份快照",
      href: "/admin/backups",
      title: "資料快照備份",
      desc: "每月 1 日 06:00 自動把上個月的全系統資料（人事／出勤／薪資／專案／放款／稽核 log）快照進私有儲存空間，作為 Final 版備查；也可隨時手動產生。",
    },
    {
      key: "notifications",
      label: "通知中心",
      href: "/admin/notifications",
      desc: "全租戶通知佇列、未讀狀態與提醒追蹤。",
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
    section: "people",
  },
  {
    key: "kpi",
    label: "績效考核",
    desc: "設定考核範本、按期間指派考核、追蹤評分進度並定案",
    href: "/admin/kpi",
    section: "people",
  },
  {
    key: "ai",
    label: "AI 助理",
    desc: "Gemini 依同租戶報表、偵測與通知資料產生月報摘要，也可用自然語言詢問 HR 資料",
    href: "/admin/ai",
    section: "system",
  },
  {
    key: "knowledge",
    label: "知識庫",
    desc: "文件庫（語意搜尋）與 AI 文件問答",
    href: "/admin/knowledge",
    section: "announce",
  },
  {
    key: "dashboard",
    label: "人力分析",
    desc: "全公司在職人數分析，支援自訂 widget 排版與個人化儲存",
    href: "/admin/dashboard",
    section: "system",
  },
  {
    key: "employeeMail",
    label: "專屬 Email 配發",
    desc: "每位員工一個公司網域信箱：配發、匯出給郵件供應商建立、回填狀態",
    href: "/admin/employee-mail",
    section: "people",
  },
  {
    key: "attendanceSettlement",
    label: "結算作業",
    desc: "依薪資年月、資料類型、結算狀態與截止日完成設定、全數拋轉與下載",
    href: "/admin/attendance-settlement",
    section: "attendance",
  },
  {
    key: "vehicles",
    label: "公務車",
    desc: "車輛主檔、預約、取還車紀錄、保養與到期提醒；關閉時後台與員工端的公務車頁面一併隱藏",
    href: "/admin/vehicles",
    section: "settings",
  },
  {
    key: "worklog",
    label: "工作日誌",
    desc: "員工下班打卡時提醒寫工作日誌、週一提醒填每週計畫；缺寫連續逾 2 日自動建面談紀錄。關閉時後台與員工端的工作日誌一併隱藏",
    href: "/admin/punch-records?view=worklog",
    section: "attendance",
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
  { source: "/admin/payslips", destination: "/admin/payroll" },
  // 2026-11-09 稅務申報／三節獎金／加班超額另計／預支併入「費用與給付」的對應區塊（其他 query 原樣保留）。
  { source: "/admin/payroll-tax", destination: "/admin/expenses?section=tax" },
  { source: "/admin/festival-bonuses", destination: "/admin/expenses?section=festival" },
  { source: "/admin/overtime-settlements", destination: "/admin/expenses?section=overtime" },
  { source: "/admin/advances", destination: "/admin/expenses?section=advances" },
];

/* ------------------------------------------------------------- 路由表 --- */

/** 集團總覽明細頁。 */
export const GROUP_OVERVIEW_PATH = "/admin/group-overview";

const HOME_ROUTE: AdminRoute = { prefix: "/admin", exact: true, section: "home", tab: null, title: "" };

function routesOfTab(section: AdminSectionKey, tab: AdminTab): AdminRoute[] {
  const base = { section, tab: tab.key, ...(tab.module ? { module: tab.module } : {}) };
  if (tab.children && tab.children.length > 0) {
    return tab.children.map<AdminRoute>((child) => ({
      ...base,
      prefix: child.href,
      sub: child.key,
      title: child.title ?? child.label,
      ...(child.desc !== undefined ? { desc: child.desc } : {}),
      ...((child.narrow ?? tab.narrow) ? { narrow: true } : {}),
      ...(child.detail ? { detail: child.detail } : {}),
    }));
  }
  return [
    {
      ...base,
      prefix: tab.href,
      title: tab.title ?? tab.label,
      ...(tab.desc !== undefined ? { desc: tab.desc } : {}),
      ...(tab.narrow ? { narrow: true } : {}),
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
    // 集團總覽明細：不在分頁列與側欄，由首頁「看明細」進入；只給平台管理員（isGroupOverviewAdminPath）。
    prefix: GROUP_OVERVIEW_PATH,
    section: "home",
    tab: null,
    title: "集團總覽",
    desc: "各公司收入、支出、毛利與人事成本的完整明細",
    parent: "/admin",
  },
  ...ADMIN_SECTIONS.flatMap((section) => ADMIN_TABS[section.key].flatMap((tab) => routesOfTab(section.key, tab))),
  {
    pattern: /^\/admin\/projects\/[^/]+\/application$/,
    prefix: "/admin/projects",
    section: "finance",
    tab: "projects",
    title: "專案申請單",
    detail: { title: "專案申請單" },
  },
  {
    // 獎金批次明細（2026-10-27 併入「獎金分潤」）：網址保留，導覽與返回鍵歸在獎金分潤底下。
    pattern: /^\/admin\/bonus-runs\/[^/]+$/,
    prefix: "/admin/bonus-runs",
    section: "finance",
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
      if (!route || candidate.prefix.length > route.prefix.length) route = candidate;
    }
  }
  if (!route) route = HOME_ROUTE;
  const isDetail = !!route.detail && path !== route.prefix;
  const detail = isDetail ? route.detail : undefined;
  const parentPath = isDetail ? (route.parent ?? path.slice(0, path.lastIndexOf("/"))) : (route.parent ?? null);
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
 * 帶 query 的分頁（href 含「?」，例如工作日誌 /admin/punch-records?view=worklog）：pathname 相同、
 * 而且 href 的每個 query 參數都與目前網址相符時，回傳那個分頁；否則 null（照 resolveAdminPath 的結果）。
 * AdminShell 用它決定分頁列哪個亮、頁首標題與說明。路由表本身只比 pathname，所以這類分頁的路由永遠解析成同路徑的主分頁。
 */
export function queryTabFor(section: AdminSectionKey, pathname: string, search: string | URLSearchParams | null | undefined): AdminTab | null {
  const path = normalizeAdminPath(pathname);
  const current = search instanceof URLSearchParams ? search : new URLSearchParams(search ?? "");
  for (const tab of ADMIN_TABS[section] ?? []) {
    const q = tab.href.indexOf("?");
    if (q < 0) continue;
    if (normalizeAdminPath(tab.href.slice(0, q)) !== path) continue;
    const want = new URLSearchParams(tab.href.slice(q + 1));
    let ok = true;
    want.forEach((value, key) => {
      if (current.get(key) !== value) ok = false;
    });
    if (ok) return tab;
  }
  return null;
}

/** pathname 所屬分區（未知路徑＝首頁）。 */
export function sectionForPath(pathname: string): AdminSection {
  const key = resolveAdminPath(pathname).section;
  return ADMIN_SECTIONS.find((section) => section.key === key) ?? ADMIN_SECTIONS[0];
}

/** 返回鍵目標：detail 頁（去掉最後一段）與有設 parent 的頁（集團總覽 → 首頁），其餘 null。 */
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
 * 會計預設範圍（業主決策 3）：專案與財務（發票／請款／入帳／放款／複委託付款；**不含**
 * 獎金分潤／獎金批次）、出勤統計表（含月表簽核）、費用與給付（報銷、預支；**不含**月結發薪，稅務／現金給付區塊頁內隱藏）、
 * 員工基本資料、設定區的「選項清單」（2026-10-10）。tenants.features.roles.accountant 可整鍵覆蓋（roleNavOf）。
 */
export const ACCOUNTANT_DEFAULT_NAV: RoleNavConfig = {
  sections: ["home", "finance", "attendance", "payroll", "people", "settings"],
  tabs: {
    finance: ["projects", "disbursements", "directory"],
    attendance: ["statements"],
    // 2026-11-09 報銷、預支併入「費用與給付」：會計看得到這一頁，HR 專屬區塊（稅務、現金給付）由頁內依權限隱藏。
    payroll: ["expenses"],
    people: ["employees"],
    // 設定區只開「選項清單」：客戶分類的管理權限比照客戶名冊的寫入（API 是 requireFinance 層）。
    settings: ["optionLists"],
  },
};

/**
 * 已合併掉的舊分頁 key → 現在承接它的分頁 key。租戶自訂的會計範圍（tenants.features.roles.accountant）
 * 存的是分頁 key，合併後舊 key 要換成新 key，不然勾過舊分頁的會計會看不到合併後的頁。
 * 2026-10-27：receivables（請款與未收款）併入 disbursements（請款與放款）。
 * 2026-11-09：sheets（出勤月表與月結）併入 statements（出勤統計表）；advances（預支）併入 expenses（費用與給付）。
 *   payslips（薪資單）併入 payroll（月結發薪，HR 限定）、tax（稅務申報）與 cash（現金給付）併入 expenses 的 HR 專屬區塊，
 *   同 lateReports **刻意不設別名**：對應過去會把只勾過 HR 專屬功能的自訂角色放大成可見頁，舊 key 直接丟棄。
 * lateReports（遲到說明）併入打卡紀錄，但**刻意不設別名**：打卡紀錄是整頁打卡資料，把只勾遲到說明的自訂角色放大成它會越權，舊 key 直接丟棄。
 */
export const LEGACY_TAB_ALIASES: Readonly<Record<string, string>> = {
  receivables: "disbursements",
  sheets: "statements",
  advances: "expenses",
};

const SECTION_KEY_SET: ReadonlySet<string> = new Set<string>(ADMIN_SECTIONS.map((s) => s.key));

function isSectionKey(key: string): key is AdminSectionKey {
  return SECTION_KEY_SET.has(key);
}

/** 只收認得的分區 key（去重、補 home）；tabs 只收認得的分區且值是字串陣列。 */
function sanitizeRoleNav(raw: { sections?: unknown; tabs?: unknown }, fallback: RoleNavConfig): RoleNavConfig {
  const sections = new Set<AdminSectionKey>(["home"]);
  if (Array.isArray(raw.sections)) {
    for (const key of raw.sections) if (typeof key === "string" && isSectionKey(key)) sections.add(key);
  } else {
    for (const key of fallback.sections) sections.add(key);
  }
  const tabs: Partial<Record<AdminSectionKey, string[]>> = {};
  if (raw.tabs && typeof raw.tabs === "object" && !Array.isArray(raw.tabs)) {
    for (const [key, value] of Object.entries(raw.tabs as Record<string, unknown>)) {
      if (!isSectionKey(key) || !Array.isArray(value)) continue;
      const keys = value.filter((v): v is string => typeof v === "string").map((v) => LEGACY_TAB_ALIASES[v] ?? v);
      tabs[key] = [...new Set(keys)];
    }
  }
  return { sections: ADMIN_SECTIONS.map((s) => s.key).filter((k) => sections.has(k)), tabs };
}

/**
 * 角色 → 導覽範圍：hr_admin／platform_admin（與任何非會計角色）→ null（全部）；
 * accountant → tenants.features.roles.accountant（格式不對的部分退回預設）→ 沒設定＝ACCOUNTANT_DEFAULT_NAV。
 */
export function roleNavOf(role: string | null | undefined, features: Record<string, unknown> | null | undefined): RoleNavConfig | null {
  if (role !== "accountant") return null;
  const roles = features?.roles;
  const raw = roles && typeof roles === "object" && !Array.isArray(roles) ? (roles as Record<string, unknown>).accountant : null;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return ACCOUNTANT_DEFAULT_NAV;
  return sanitizeRoleNav(raw as { sections?: unknown; tabs?: unknown }, ACCOUNTANT_DEFAULT_NAV);
}

/* ------------------------------------------------------ 分頁列與首頁 --- */

/**
 * 分區的可見分頁：module 未啟用的剔除；`roleNav` 有列這個分區時只留清單內的分頁；
 * `hrOnly` 的分頁只要帶了 `roleNav`（＝受限角色，目前是會計）就剔除；
 * `includeTab`（目前所在分頁 key）強制保留，讓直開隱藏模組／未開放給該角色的網址時
 * 分頁列仍看得到自己（AdminShell 會標「未啟用」／「未開放」）。順序照表。
 */
export function tabsForSection(
  section: AdminSectionKey,
  modules: AdminModulesConfig | null | undefined,
  opts?: {
    includeTab?: string | null;
    roleNav?: RoleNavConfig | null;
    /** false＝看不到集團財務（剔除 groupFinancials 分頁）；省略＝不判斷（相容舊呼叫端）。 */
    canSeeGroupFinancials?: boolean;
    /** false＝不是平台管理員（剔除 groupOverview 分頁）；省略＝不判斷。 */
    canSeeGroupOverview?: boolean;
  },
): AdminTab[] {
  const keep = opts?.includeTab ?? null;
  const allowed = opts?.roleNav?.tabs[section];
  const allowedSet = allowed ? new Set(allowed) : null;
  const restricted = !!opts?.roleNav;
  const noGroupFinancials = opts?.canSeeGroupFinancials === false;
  return ADMIN_TABS[section].filter(
    (tab) =>
      // 集團收支頁對其他人連直開網址（includeTab）都不列：這一頁沒有「請管理者開放」這回事。
      !(opts?.canSeeGroupOverview === false && tab.groupOverview) &&
      (tab.key === keep ||
        (isModuleEnabled(modules, tab.module) &&
          (!allowedSet || allowedSet.has(tab.key) || tab.personal === true) &&
          !(restricted && tab.hrOnly) &&
          !(noGroupFinancials && tab.groupFinancials))),
  );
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
  const { route, section, tab } = resolveAdminPath(pathname);
  return route.prefix === GROUP_OVERVIEW_PATH || ADMIN_TABS[section].find((t) => t.key === tab)?.groupOverview === true;
}

/**
 * 看不看得到集團總覽：角色必須是 platform_admin（旗標錯置時不放行 HR），且 /me.canSeeGroupOverview 不是 false；
 * 舊 API 沒有這個欄位時只看角色（真正的防線是 API 的 403）。
 */
export function canSeeGroupOverviewOf(me: { role: string; canSeeGroupOverview?: boolean } | null | undefined): boolean {
  return me?.role === "platform_admin" && me.canSeeGroupOverview !== false;
}

/** 這個網址是不是集團財務頁（分頁帶 groupFinancials；detail／子路徑跟著父分頁走）。 */
export function isGroupFinancialsAdminPath(pathname: string): boolean {
  const resolved = resolveAdminPath(normalizeAdminPath(pathname));
  if (resolved.route.exact || resolved.tab === null) return false;
  return ADMIN_TABS[resolved.section].find((tab) => tab.key === resolved.tab)?.groupFinancials === true;
}

/**
 * 「會計可用範圍」設定（設定 → 進階功能）列出來給人勾的分頁：**排除 `hrOnly`**（目前是財務分區的獎金分潤）。
 * hrOnly 的分頁只要帶了 roleNav 就一律不列、直開網址也不放行（見 tabsForSection／isAdminPathAllowed），
 * 勾了也無效，列出來只會誤導人以為能開放給會計。順序照表。
 */
export function configurableTabsForRole(section: AdminSectionKey): AdminTab[] {
  return ADMIN_TABS[section].filter((tab) => !tab.hrOnly);
}

/**
 * 「會計可用範圍」勾／取消單一分頁後，該分區存起來的分頁清單（照表順序）：
 *   • 只算可勾選的分頁（configurableTabsForRole，排除 hrOnly）；
 *   • `current` 是這個分區目前存的清單，undefined＝沒有 tabs 鍵＝該區全部分頁，先展開成完整清單再加減；
 *   • 清單裡殘留的 hrOnly 或不認得的 key 順手丟掉；勾一個不可勾選的 key（例如 bonusSheet）不會加進去。
 */
export function nextRoleTabs(
  section: AdminSectionKey,
  current: readonly string[] | undefined,
  tabKey: string,
  enabled: boolean,
): string[] {
  const all = configurableTabsForRole(section).map((tab) => tab.key);
  // 已合併掉的舊 key（例如 receivables）先換成承接它的分頁，存回去時才不會被當成不認得的 key 丟掉。
  const base = current ? current.map((key) => LEGACY_TAB_ALIASES[key] ?? key) : all;
  return enabled ? all.filter((key) => base.includes(key) || key === tabKey) : all.filter((key) => base.includes(key) && key !== tabKey);
}

/** 某分頁的子分頁（沒有 children／找不到 → []）。 */
export function subTabsFor(section: AdminSectionKey, tab: string | null | undefined): AdminSubTab[] {
  if (!tab) return [];
  return [...(ADMIN_TABS[section].find((candidate) => candidate.key === tab)?.children ?? [])];
}

/**
 * 某角色可見的分區（順序照側欄）：null＝全部。有限縮時每個分區的 href 改成該角色
 * 在該區**第一個可見分頁**（會計的「薪資與費用」入口是 /admin/expenses 而不是 /admin/payroll）；
 * 一個分頁都不剩的分區不列。home 永遠在。
 */
export function sectionsForRole(roleNav: RoleNavConfig | null | undefined, modules?: AdminModulesConfig | null): AdminSection[] {
  if (!roleNav) return [...ADMIN_SECTIONS];
  const allowed = new Set<AdminSectionKey>(["home", ...roleNav.sections]);
  const out: AdminSection[] = [];
  for (const section of ADMIN_SECTIONS) {
    if (!allowed.has(section.key)) continue;
    if (section.key === "home") {
      out.push(section);
      continue;
    }
    const first = tabsForSection(section.key, modules ?? null, { roleNav })[0];
    if (!first) continue;
    out.push(first.href === section.href ? section : { ...section, href: first.href });
  }
  return out;
}

/* ---------------------------------------------------------- 路徑守門 --- */

/**
 * 這個網址是不是「HR 限定頁」：解析到的分頁帶 `hrOnly`（detail／子路徑跟著父分頁走）。
 * 未知路徑、首頁 → false。用來決定直開被擋時要說「此頁僅限 HR／管理者」，而不是「此頁未開放給會計」
 * （後者暗示可以請 HR 在「進階功能」開放，但 HR 限定頁開不了）。
 */
export function isHrOnlyAdminPath(pathname: string): boolean {
  const resolved = resolveAdminPath(normalizeAdminPath(pathname));
  if (resolved.route.exact || resolved.tab === null) return false;
  return ADMIN_TABS[resolved.section].find((tab) => tab.key === resolved.tab)?.hrOnly === true;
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

/**
 * 這個角色能不能開這個後台網址（2026-09-23 正式站驗收：會計直開 /admin/bonus-runs 只得到
 * 403 toast＋空殼頁、直開 /admin/payroll 整頁照常渲染）。AdminShell 對回 false 的路徑不渲染
 * children、改畫「此頁未開放給會計」；首頁的老闆看板卡片也用它決定要不要畫。
 *
 *   - `roleNav` 為 null（HR／平台管理員與其他非會計角色）→ 一律 true：隱藏模組「直接輸入
 *     網址可開」是既有行為，不擋 HR。
 *   - `/admin` 首頁永遠 true。
 *   - 其餘路徑先用 resolveAdminPath 對回所屬分區／分頁（detail 頁 /admin/projects/[id]、
 *     pattern 路由 /admin/projects/[id]/application 都跟著父分頁走），分區要在 roleNav.sections、
 *     分頁要在 tabsForSection(…, { roleNav }) 的可見清單（分區沒列 tabs＝該區全部分頁，
 *     module 開關照舊套用）。等於分頁 href、或以 `href + "/"` 開頭的子路徑都算該分頁。
 *   - 找不到路由的未知路徑 → false。
 *
 * 這只是導覽層的守門（少掉 403 toast 與空殼頁），真正的防線仍在 API（requireFinance／requireHrAdmin）。
 */
export function isAdminPathAllowed(opts: {
  pathname: string;
  roleNav: RoleNavConfig | null | undefined;
  modules?: AdminModulesConfig | null;
  /** false＝看不到集團財務：集團財務頁一律不放行（HR 也一樣）；省略＝不判斷（相容舊呼叫端）。 */
  canSeeGroupFinancials?: boolean;
  /** false＝看不到集團總覽：明細頁不放行（HR 也一樣）；省略＝不判斷。 */
  canSeeGroupOverview?: boolean;
}): boolean {
  const { roleNav } = opts;
  if (opts.canSeeGroupOverview === false && isGroupOverviewAdminPath(opts.pathname)) return false;
  if (opts.canSeeGroupFinancials === false && isGroupFinancialsAdminPath(opts.pathname)) return false;
  if (!roleNav) return true;
  const path = normalizeAdminPath(opts.pathname);
  if (path === "/admin") return true;
  const resolved = resolveAdminPath(path);
  // 未知路徑會退回首頁路由（exact），但 path 不是 /admin → 不放行。
  if (resolved.route.exact || resolved.tab === null) return false;
  if (ADMIN_TABS[resolved.section].find((tab) => tab.key === resolved.tab)?.personal === true) return true;
  if (!roleNav.sections.includes(resolved.section)) return false;
  return tabsForSection(resolved.section, opts.modules ?? null, { roleNav }).some((tab) => tab.key === resolved.tab);
}

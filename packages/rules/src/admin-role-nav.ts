/**
 * 會計（employees.role='accountant'）在後台看得到的分區與分頁：tenants.features.roles.accountant 的讀法。
 * 純函式，web（lib/admin-nav.ts roleNavOf）與 API（services/boss-summary.ts）共用這一份，兩端對同一筆設定的解讀才會一致。
 *
 * 2026-12-27 左選單改角色分區：首頁（老闆總覽）／審核中心（置頂，人資與會計都要審各自的）／
 * 人資（hr：員工、組織圖、出勤、薪資、招募、考核）／會計（finance，key 沿用：財務總覽、請款、放款）／專案（projects：案子狀態＋團隊分潤，含獎金分潤）／
 * 總務（generalAffairs：2026-12-27 新增，公務車由管理區、值日／總機與公告與資訊由人資區搬入）／管理（admin：設定＋系統）。
 * 搬家前勾過的設定（settings／admin 裡的公務車、hr／attendance／announce 裡的值日與公告、
 * 整個人資區或管理區開放）讀的時候歸位到 generalAffairs 分區，看得到的頁不變、不擴權；
 * 2026-12-28 會計選單合併：會計區只剩財務總覽（overview，原老闆總覽）／請款（billing）／放款（payout）；
 * 原「請款與放款」（disbursements：list／approvals／pivot）、款項往來（cashflow）、費用與給付（expenses）
 * 拆進請款與放款的子分頁，名冊（directory）搬到總務區。舊 key 讀的時候換算（LEGACY_FINANCE_TAB_EXPANSIONS、
 * 名冊歸位到 generalAffairs），看得到的頁不變、不擴權；會計預設範圍的總務區只開名冊。
 * 有 children 的 tab 左欄只列父項，子分頁在頁面頂部；tabs 清單的 key 可以是父項（整個群組）
 * 或單一子分頁／葉分頁 key。舊分頁 key 全部保留成子分頁 key（employees、statements…），
 * 父項 key 刻意不與子分頁同名（員工群組 employeeRecords、子分頁 employees），
 * 所以舊設定只開原本那一頁，不因合併放大成整個群組。
 * 例外：站台與內部連結（site）與選項清單（optionLists）頁 2026-12-27 移除（選項改各表單
 * 就地維護），對照表不列這兩個 key——舊設定勾過它們，換算後就是沒開，不補別的頁。
 *
 * 租戶存的是舊分區 key（approvals／attendance／attendanceApprovals／payroll／people／
 * peoplePayroll／announce／settings／system），讀的時候才換成新分區（不跑 migration），
 * 規則只有一條：**合併前看得到哪幾頁，合併後就是那幾頁**。
 *   • 舊分區沒列 tabs＝當時該區的全部分頁 → 展開成明確清單，不會變成新分區的全部分頁。
 *   • 舊分區沒開 → 它的 tabs 不算數。
 *   • 搬家的頁（簽核紀錄 approvals → 審核中心、費用與給付 expenses → 會計、專案／獎金分潤 → 專案區）用 "section/key"
 *     標明新家，只開那一頁，不順帶開放新分區的其他頁。
 *   • HR 限定頁（月結發薪、特殊假別、法規、未核准加班）不列入對照：會計本來就看不到，
 *     對過來只會留下放寬的機會。
 */

export interface AccountantNavScope {
  /** 可見分區 key（含 home）。 */
  sections: string[];
  /** 分區 key → 可見分頁 key（父項或子分頁）；分區沒列＝該區全部分頁。 */
  tabs: Record<string, string[]>;
}

/** 現行分區 key。 */
export const ADMIN_SECTION_KEYS: readonly string[] = ["home", "review", "hr", "finance", "projects", "generalAffairs", "admin"];

/**
 * 舊分區 key → 承接它的新分區（section＝主要新家，tabs 清單為空時分區仍保留），
 * 以及它原本的分頁（舊分頁 key → 新分頁 key；搬到別區的寫 "新分區/新key"）。
 * 兩個舊分區都有 settlement：月底核銷沿用，結算作業改叫 attendanceSettlement。
 */
export const MERGED_ADMIN_SECTIONS: Readonly<Record<string, { section: string; tabs: Readonly<Record<string, string>> }>> = {
  approvals: {
    section: "hr",
    tabs: { approvals: "review/approvals", balances: "balances", settlement: "balances" }, // 2026-12-28 月底核銷併入假別頁籤
  },
  attendance: {
    section: "hr",
    tabs: { punches: "punches", statements: "statements", worklog: "worklog", settlement: "attendanceSettlement", duty: "generalAffairs/duty" },
  },
  attendanceApprovals: {
    section: "hr",
    tabs: {
      approvals: "review/approvals",
      punches: "punches",
      statements: "statements",
      worklog: "worklog",
      balances: "balances",
      settlement: "balances",
      attendanceSettlement: "attendanceSettlement",
      duty: "generalAffairs/duty",
    },
  },
  payroll: {
    section: "finance",
    tabs: { expenses: "expenses" },
  },
  people: {
    section: "hr",
    tabs: { employees: "employees", departments: "departments", recruitment: "recruitment", kpi: "kpi", employeeMail: "employeeMail" },
  },
  peoplePayroll: {
    section: "hr",
    tabs: {
      employees: "employees",
      departments: "departments",
      recruitment: "recruitment",
      kpi: "kpi",
      employeeMail: "employeeMail",
      expenses: "finance/expenses",
    },
  },
  announce: {
    section: "hr",
    tabs: { announcements: "generalAffairs/announcements", companyInfo: "generalAffairs/companyInfo", knowledge: "knowledge" },
  },
  settings: {
    section: "admin",
    tabs: {
      leaveTypes: "leaveTypes",
      shifts: "shifts",
      calendar: "calendar",
      rules: "rules",
      essTabs: "essTabs",
      aiAccess: "aiAccess",
      vehicles: "generalAffairs/vehicles", // 2026-12-27 公務車搬入總務區
      advanced: "advanced",
    },
  },
  system: {
    section: "admin",
    tabs: { reports: "reports", dashboard: "dashboard", audit: "audit", backups: "backups", notifications: "notifications", ai: "ai" },
  },
};

/**
 * 已合併掉的舊分頁 key → 現在承接它的分頁 key（存的是分頁 key，不換的話勾過舊分頁的會計會看不到合併後的頁）。
 * 2026-10-27：receivables（請款與未收款）併入 disbursements（請款與放款）。
 * 2026-11-09：sheets（出勤月表與月結）併入 statements（出勤統計表）；advances（預支）併入 expenses（費用與給付）。
 *   payslips（薪資單）併入 payroll（月結發薪，HR 限定）、tax（稅務申報）與 cash（現金給付）併入 expenses 的 HR 專屬區塊，
 *   同 lateReports **刻意不設別名**：對應過去會把只勾過 HR 專屬功能的自訂角色放大成可見頁，舊 key 直接丟棄。
 * lateReports（遲到說明）併入打卡紀錄，但**刻意不設別名**：打卡紀錄是整頁打卡資料，把只勾遲到說明的自訂角色放大成它會越權，舊 key 直接丟棄。
 */
/**
 * 2026-12-28 會計選單合併：會計區（finance）已拆掉的舊分頁 key → 承接它的子分頁 key（一對多，只在 finance 分區套用）。
 *   disbursements（原「請款與放款」父項＝整個群組）→ 對照／應收催收／應付建單／放款紀錄／待簽核／年度總覽，
 *     **不含**費用與給付（expenses 原本是另一個 key）與款項往來（平台管理員限定）。
 *   list（原「請款與放款」主頁，含四個檢視）→ 那四個檢視；approvals／pivot／expenses 的 key 沿用。
 */
export const LEGACY_FINANCE_TAB_EXPANSIONS: Readonly<Record<string, readonly string[]>> = {
  disbursements: ["ledger", "collection", "payables", "records", "approvals", "pivot"],
  list: ["ledger", "collection", "payables", "records"],
};

/** 2026-12-28 名冊從會計區搬到總務區：finance 裡的這些 key 讀的時候歸位到 generalAffairs。 */
const DIRECTORY_TAB_KEYS: readonly string[] = ["directory", "clients", "vendors", "companies"];

export const LEGACY_TAB_ALIASES: Readonly<Record<string, string>> = {
  receivables: "disbursements",
  sheets: "statements",
  advances: "expenses",
  // 2026-12-27 選項清單改在各表單就地維護；設定區只剩每個人都有的「AI 連接」。
  optionLists: "aiAccess",
};

/**
 * 沒設定時的會計範圍（業主決策 3；各分頁的理由見 web lib/admin-nav.ts ACCOUNTANT_DEFAULT_NAV）。
 * 2026-12-27 角色分區：審核中心（review 父項，含全部審核＋簽核紀錄：會計要審放款／月表／報銷）、
 * 會計區（不含款項往來）、專案區只開專案（不含獎金分潤）、人資區只開員工與出勤統計表兩個子分頁；
 * 管理區一頁都不開（admin: []，選項清單頁移除後只剩個人頁「AI 連接」，personal 任何角色都有）。
 */
export const ACCOUNTANT_DEFAULT_SCOPE: AccountantNavScope = {
  sections: ["home", "review", "finance", "projects", "hr", "generalAffairs", "admin"],
  tabs: {
    review: ["review"],
    // 2026-12-28：財務總覽＋請款＋放款（父項＝整個群組；款項往來子分頁是平台管理員限定，會計仍看不到）。
    finance: ["overview", "billing", "payout"],
    projects: ["projects"],
    hr: ["employees", "statements"],
    // 名冊 2026-12-28 搬到總務區：會計照舊看得到名冊，總務區其他頁不開。
    generalAffairs: ["directory"],
    admin: [],
  },
};

/**
 * 父項 key → 子分頁 key（與 web lib/admin-nav.ts ADMIN_TABS 的 children 對照；這裡只列
 * 有 children 的父項）。accountantTabAllowed 查父項時，任一子分頁有開就算有開；
 * 查子分頁時，存的是父項也算有開。hrOnly 子分頁（special、lawTracking、lawWatch、
 * unapprovedOvertime）列在這裡只影響「父項算不算有開」，逐頁守門在 web 端依旗標擋。
 */
export const ADMIN_TAB_CHILDREN: Readonly<Record<string, readonly string[]>> = {
  review: ["reviewAll", "approvals"],
  employeeRecords: ["employees", "departments", "employeeMail"],
  punchRecords: ["punches", "late", "worklog"],
  attendanceStatements: ["statements", "attendanceSettlement"],
  leave: ["balances"], // 2026-12-28 一層頁籤
  law: ["lawTracking", "lawWatch"],
  announceInfo: ["announcements", "companyInfo"],
  knowledge: ["docs", "ask"],
  billing: ["ledger", "collection", "cashflowIn"],
  payout: ["payables", "records", "approvals", "pivot", "expenses", "overtimeC", "cashflowOut"],
  projects: ["projectList", "board"],
  directory: ["clients", "vendors", "companies"],
  attendanceRules: ["leaveTypes", "shifts", "calendar", "rules"],
  siteSettings: ["essTabs", "advanced"],
  vehicles: ["list", "bookings", "trips", "settings"],
  reportCenter: ["reports", "unapprovedOvertime", "dashboard"],
  systemOps: ["audit", "backups", "notifications"],
};

/** 有設定但沒帶 sections 時的分區清單。用最舊的 key：當時這種設定不含「假單與簽核」，照同一套對照展開才不會多出來。 */
const SECTIONS_WHEN_MISSING: readonly string[] = ["home", "finance", "attendance", "payroll", "people", "settings"];

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

/** 只讀物件自己的鍵（設定值是任意字串，"constructor" 之類不可以命中原型）。 */
function own<T>(map: Readonly<Record<string, T>>, key: string): T | undefined {
  return Object.prototype.hasOwnProperty.call(map, key) ? map[key] : undefined;
}

const strings = (v: unknown[]): string[] => v.filter((x): x is string => typeof x === "string");
const currentTabKey = (key: string): string => own(LEGACY_TAB_ALIASES, key) ?? key;

/** "section/key" → [section, key]；沒有斜線＝留在主要新家。 */
function splitTarget(target: string, fallbackSection: string): [string, string] {
  const slash = target.indexOf("/");
  return slash > 0 ? [target.slice(0, slash), target.slice(slash + 1)] : [fallbackSection, target];
}

/** 會計區的舊分頁 key 換成現行子分頁 key（一對多）；現行 key 原樣保留，重跑結果不變。 */
function expandFinanceTabs(keys: readonly string[]): string[] {
  return [...new Set(keys.flatMap((key) => own(LEGACY_FINANCE_TAB_EXPANSIONS, key) ?? [key]))];
}

/**
 * tenants.features → 會計的可見範圍（一律是現行分區 key）。沒設定或格式不對 → ACCOUNTANT_DEFAULT_SCOPE。
 * 對已經是新 key 的設定再跑一次結果不變，設定頁存回去的就是這個結果。
 * 新舊 key 混在一起時不可以比舊 key 寬：新分區明列的 tabs 與舊分區展開的清單取交集。
 */
export function accountantNavScope(features: unknown): AccountantNavScope {
  const roles = isRecord(features) ? features.roles : null;
  const raw = isRecord(roles) ? roles.accountant : null;
  if (!isRecord(raw)) return ACCOUNTANT_DEFAULT_SCOPE;

  const hasSections = Array.isArray(raw.sections);
  const listed = new Set(hasSections ? strings(raw.sections as unknown[]) : SECTIONS_WHEN_MISSING);
  const rawTabs = new Map<string, string[]>();
  if (isRecord(raw.tabs)) {
    for (const [section, value] of Object.entries(raw.tabs)) {
      if (Array.isArray(value)) rawTabs.set(section, [...new Set(strings(value).map(currentTabKey))]);
    }
  }

  // 舊分區展開成新分區的分頁（搬家的頁進它自己的新家）。分兩類：
  //   main＝舊分區是新分區的前身（attendance/people/announce→hr、settings/system→admin），
  //         它列的頁就是新分區當時的範圍，新分區明列時以明列為準、沒明列時以它為準；
  //   cross＝搬到別區的頁（approvals→review、expenses→finance），跟新分區明列的頁聯集，不互相限縮。
  const PREDECESSORS: Record<string, readonly string[]> = {
    hr: ["approvals", "attendance", "attendanceApprovals", "people", "peoplePayroll", "announce"],
    admin: ["settings", "system"],
  };
  const sections = new Set<string>(["home"]);
  const legacyMain = new Map<string, string[]>();
  const legacyCross = new Map<string, string[]>();
  const addLegacy = (section: string, key: string, source: string) => {
    sections.add(section);
    const map = PREDECESSORS[section]?.includes(source) ? legacyMain : legacyCross;
    map.set(section, [...new Set([...(map.get(section) ?? []), key])]);
  };
  for (const section of listed) {
    const merged = own(MERGED_ADMIN_SECTIONS, section);
    if (!merged) {
      if (ADMIN_SECTION_KEYS.includes(section)) sections.add(section);
      continue;
    }
    sections.add(merged.section);
    if (!legacyMain.has(merged.section) && PREDECESSORS[merged.section]?.includes(section)) {
      legacyMain.set(merged.section, []);
    }
    const before = rawTabs.get(section);
    const targets = before
      ? before.map((key) => own(merged.tabs, key)).filter((key): key is string => key !== undefined)
      : Object.values(merged.tabs);
    for (const target of targets) {
      const [targetSection, targetKey] = splitTarget(target, merged.section);
      addLegacy(targetSection, targetKey, section);
    }
  }

  // 現行分區明列的 tabs：沒列在 sections 的不算數（sections 缺席的舊設定例外，取交集限縮）；
  // 與舊分區展開重疊時取交集，不可以比舊 key 寬。搬家的 key（hr 裡的 approvals／expenses、
  // hr 裡的值日／公告、admin 裡的公務車 vehicles 與其子分頁 list／bookings／trips／settings）先歸位到總務區。
  const explicit = new Map<string, string[]>();
  /** explicit 來自「有列在 sections 的分區」的目標分區（搬家的頁歸位後，分區也要跟著開）。 */
  const explicitListed = new Set<string>();
  for (const section of ADMIN_SECTION_KEYS) {
    const keys = rawTabs.get(section);
    if (!keys) continue;
    // 明列了 tabs 的分區就算 key 全部歸位到別區（finance 只列 projects），原分區也要留空清單，
    // 不可以因為沒有 tabs 鍵變成整區開放。
    if (listed.has(section)) {
      if (!explicit.has(section)) explicit.set(section, []);
      explicitListed.add(section);
    }
    for (const key of keys) {
      const [targetSection, targetKey] =
        section === "hr" && key === "settlement"
          ? ["hr", "balances"] // 2026-12-28 月底核銷併入假別頁籤
          : section === "hr" && key === "approvals"
            ? ["review", "approvals"]
          : section === "hr" && key === "expenses"
            ? ["finance", "expenses"]
            : section === "finance" && (key === "projects" || key === "bonus")
              ? ["projects", key]
              : section === "finance" && DIRECTORY_TAB_KEYS.includes(key)
              ? ["generalAffairs", key] // 2026-12-28 名冊搬入總務區
              : section === "hr" && ["duty", "announceInfo", "announcements", "companyInfo"].includes(key)
                ? ["generalAffairs", key]
                : section === "admin" && ["vehicles", "list", "bookings", "trips", "settings"].includes(key)
                  ? ["generalAffairs", key]
                  : [section, key];
      explicit.set(targetSection, [...new Set([...(explicit.get(targetSection) ?? []), targetKey])]);
      if (listed.has(section)) {
        sections.add(targetSection);
        explicitListed.add(targetSection);
      }
    }
  }

  // sections 缺席的舊設定：tabs 裡沒被預設清單涵蓋的舊分區 key（attendanceApprovals／
  // peoplePayroll…）是當時寫的限縮清單，照對照歸位後一樣取交集，不可以當成沒寫而放寬。
  if (!hasSections) {
    for (const [section, keys] of rawTabs) {
      if (listed.has(section)) continue;
      const merged = own(MERGED_ADMIN_SECTIONS, section);
      if (!merged) continue;
      for (const key of keys) {
        const target = own(merged.tabs, key);
        if (!target) continue;
        const [targetSection, targetKey] = splitTarget(target, merged.section);
        explicit.set(targetSection, [...new Set([...(explicit.get(targetSection) ?? []), targetKey])]);
      }
    }
  }

  // 舊設定整個會計區開放（finance 列了、沒列 tabs）時，專案與獎金分潤當時也在會計區裡：
  // 專案區沒被明列就補上這兩頁，不多不少。明列了專案區（哪怕 tabs 空）就照明列的，不補。
  if (listed.has("finance") && !rawTabs.has("finance") && !listed.has("projects")) {
    sections.add("projects");
    if (!explicit.has("projects")) explicit.set("projects", ["projects", "bonus"]);
    explicitListed.add("projects");
  }

  // 同理，整個人資區／管理區開放（列了、沒列 tabs、也沒有舊分區限縮）時，值日／公告與公務車
  // 當時分別在人資區與管理區裡：總務區沒被明列就補上那幾頁，不多不少。明列了總務區（哪怕 tabs 空）
  // 就照明列的，不補；有舊分區（attendance／announce／settings…）限縮時，搬家的頁已由舊對照歸位，不再補。
  const supplementGeneralAffairs = (keys: string[]) => {
    sections.add("generalAffairs");
    explicit.set("generalAffairs", [...new Set([...(explicit.get("generalAffairs") ?? []), ...keys])]);
    explicitListed.add("generalAffairs");
  };
  if (listed.has("hr") && !rawTabs.has("hr") && !listed.has("generalAffairs") && !legacyMain.has("hr")) {
    supplementGeneralAffairs(["duty", "announceInfo"]);
  }
  if (listed.has("admin") && !rawTabs.has("admin") && !listed.has("generalAffairs") && !legacyMain.has("admin")) {
    supplementGeneralAffairs(["vehicles"]);
  }

  // 2026-12-28 名冊搬到總務區：整個會計區開放（列了、沒列 tabs）時名冊當時在會計區裡。
  // 總務區沒被明列就補上名冊，不多不少（同上面值日／公告、公務車的補法）。明列了總務區就照明列的，不補：
  // 換算結果存回去後總務區一定是明列的，之後在設定頁取消名冊才不會每次讀取又被補回來。
  if (listed.has("finance") && !rawTabs.has("finance") && !listed.has("generalAffairs")) {
    supplementGeneralAffairs(["directory"]);
  }

  const tabs: Record<string, string[]> = {};
  for (const section of sections) {
    if (section === "home") continue;
    const main = legacyMain.get(section);
    const cross = legacyCross.get(section) ?? [];
    const mine = explicit.get(section);
    let keys: string[] | undefined;
    if ((listed.has(section) || explicitListed.has(section)) && mine) {
      // 明列為準，搬家頁聯集（正式站 finance 明列三頁＋payroll 的 expenses）。
      keys = [...new Set([...mine, ...cross])];
    } else if (!hasSections && mine && main) {
      // sections 缺席的舊設定：明列的是限縮清單，跟前身分區展開的範圍取交集。
      keys = [...new Set([...main.filter((key) => mine.includes(key)), ...cross])];
    } else if (listed.has(section) && !mine && !main) {
      keys = undefined; // 明列整個分區、沒列 tabs＝整區開放（跨區搬家頁本來就在區內）
    } else if (main || cross.length > 0) {
      keys = [...new Set([...(main ?? []), ...cross])];
    } else if (!listed.has(section)) {
      keys = []; // 只因舊分區的主要新家被加進來、實際一頁都沒開（payroll 只列 HR 限定頁）→ 空清單，不是整區
    }
    if (keys) tabs[section] = section === "finance" ? expandFinanceTabs(keys) : keys;
  }
  return { sections: [...sections], tabs };
}

/**
 * 會計能不能看某個後台分頁（section 用現行 key；tab 可以是父項或子分頁 key）。
 * 分區沒列 tabs＝該區全部；列了的話：存了這個 key、存了它的父項（查子分頁時），
 * 或存了它的任一子分頁（查父項時）都算有開。舊 key 先換成現行 key 再比。
 */
export function accountantTabAllowed(features: unknown, section: string, tab: string): boolean {
  const scope = accountantNavScope(features);
  if (!scope.sections.includes(section)) return false;
  const listed = own(scope.tabs, section);
  if (!listed) return true;
  const current = currentTabKey(tab);
  // 會計區的舊 key（disbursements／list）查的是它拆出去的那幾頁：任一頁有開就算有開。
  const keys = section === "finance" ? (own(LEGACY_FINANCE_TAB_EXPANSIONS, current) ?? [current]) : [current];
  return keys.some((key) => {
    if (listed.includes(key)) return true;
    const children = own(ADMIN_TAB_CHILDREN, key);
    if (children) return children.some((child) => listed.includes(child));
    return Object.entries(ADMIN_TAB_CHILDREN).some(([parent, subs]) => subs.includes(key) && listed.includes(parent));
  });
}

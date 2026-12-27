/**
 * 會計（employees.role='accountant'）在後台看得到的分區與分頁：tenants.features.roles.accountant 的讀法。
 * 純函式，web（lib/admin-nav.ts roleNavOf）與 API（services/boss-summary.ts）共用這一份，兩端對同一筆設定的解讀才會一致。
 *
 * 2026-12-27 側欄合併：「假單與簽核」＋「出勤」→「出勤與簽核」；「薪資與費用」＋「人員」→「人事與薪資」。
 * 租戶存的是舊分區 key，讀的時候才換成新分區（不跑 migration），規則只有一條：**合併前看得到哪幾個分頁，合併後就是那幾個**。
 *   • 舊分區沒列 tabs＝當時該區的全部分頁 → 展開成明確清單，不會變成新分區的全部分頁。
 *   • 舊分區沒開 → 它的 tabs 不算數。
 * 新分區用新的 key，所以一看 key 就知道這筆設定是合併前還是合併後存的。
 */

export interface AccountantNavScope {
  /** 可見分區 key（含 home）。 */
  sections: string[];
  /** 分區 key → 可見分頁 key；分區沒列＝該區全部分頁。 */
  tabs: Record<string, string[]>;
}

/**
 * 舊分區 key → 承接它的新分區，以及它原本的分頁（舊分頁 key → 新分頁 key）。
 * 兩個舊分區都有 settlement：月底核銷沿用，結算作業改叫 attendanceSettlement。
 * HR 限定的分頁（法規追蹤、特殊假別、月結發薪）不列：會計本來就看不到，對過來只會留下放寬的機會。
 */
export const MERGED_ADMIN_SECTIONS: Readonly<Record<string, { section: string; tabs: Readonly<Record<string, string>> }>> = {
  approvals: {
    section: "attendanceApprovals",
    tabs: { approvals: "approvals", balances: "balances", settlement: "settlement" },
  },
  attendance: {
    section: "attendanceApprovals",
    tabs: { punches: "punches", statements: "statements", worklog: "worklog", settlement: "attendanceSettlement", duty: "duty" },
  },
  payroll: {
    section: "peoplePayroll",
    tabs: { expenses: "expenses" },
  },
  people: {
    section: "peoplePayroll",
    tabs: { employees: "employees", departments: "departments", recruitment: "recruitment", kpi: "kpi", employeeMail: "employeeMail" },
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
export const LEGACY_TAB_ALIASES: Readonly<Record<string, string>> = {
  receivables: "disbursements",
  sheets: "statements",
  advances: "expenses",
  // 2026-12-27 選項清單改在各表單就地維護；設定區只剩每個人都有的「AI 連接」。
  optionLists: "aiAccess",
};

/** 沒設定時的會計範圍（業主決策 3；各分頁的理由見 web lib/admin-nav.ts ACCOUNTANT_DEFAULT_NAV）。 */
export const ACCOUNTANT_DEFAULT_SCOPE: AccountantNavScope = {
  sections: ["home", "finance", "attendanceApprovals", "peoplePayroll", "settings"],
  tabs: {
    finance: ["overview", "projects", "disbursements", "directory"],
    attendanceApprovals: ["statements"],
    peoplePayroll: ["employees", "expenses"],
    settings: ["aiAccess"],
  },
};

/** 有設定但沒帶 sections 時的分區清單。用合併前的 key：當時這種設定不含「假單與簽核」，照同一套對照展開才不會多出來。 */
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

/**
 * tenants.features → 會計的可見範圍（一律是合併後的分區 key）。沒設定或格式不對 → ACCOUNTANT_DEFAULT_SCOPE。
 * 對已經是新 key 的設定再跑一次結果不變，設定頁存回去的就是這個結果。
 */
export function accountantNavScope(features: unknown): AccountantNavScope {
  const roles = isRecord(features) ? features.roles : null;
  const raw = isRecord(roles) ? roles.accountant : null;
  if (!isRecord(raw)) return ACCOUNTANT_DEFAULT_SCOPE;

  const listed = new Set(Array.isArray(raw.sections) ? strings(raw.sections) : SECTIONS_WHEN_MISSING);
  const rawTabs = new Map<string, string[]>();
  if (isRecord(raw.tabs)) {
    for (const [section, value] of Object.entries(raw.tabs)) {
      if (Array.isArray(value)) rawTabs.set(section, [...new Set(strings(value).map(currentTabKey))]);
    }
  }

  // 舊分區展開成新分區的分頁。
  const sections = new Set<string>(["home"]);
  const fromLegacy = new Map<string, string[]>();
  for (const section of listed) {
    const merged = own(MERGED_ADMIN_SECTIONS, section);
    sections.add(merged ? merged.section : section);
    if (!merged) continue;
    const before = rawTabs.get(section);
    const visible = before
      ? before.map((key) => own(merged.tabs, key)).filter((key): key is string => key !== undefined)
      : Object.values(merged.tabs);
    fromLegacy.set(merged.section, [...new Set([...(fromLegacy.get(merged.section) ?? []), ...visible])]);
  }

  // 新舊 key 混在一起時不可以比舊 key 寬；沒列在 sections 的分區，留著的 tabs 不算數。
  const tabs: Record<string, string[]> = {};
  for (const section of sections) {
    const explicit = rawTabs.get(section);
    const legacy = fromLegacy.get(section);
    let keys: string[] | undefined;
    if (listed.has(section)) keys = explicit ?? legacy;
    else if (!Array.isArray(raw.sections) && explicit) keys = legacy?.filter((key) => explicit.includes(key));
    else keys = legacy;
    if (keys) tabs[section] = keys;
  }
  return { sections: [...sections], tabs };
}

/** 會計能不能看某個後台分頁（section／tab 用合併後的 key）。 */
export function accountantTabAllowed(features: unknown, section: string, tab: string): boolean {
  const scope = accountantNavScope(features);
  if (!scope.sections.includes(section)) return false;
  return own(scope.tabs, section)?.includes(currentTabKey(tab)) ?? true;
}

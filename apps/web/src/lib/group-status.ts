/**
 * 平台管理員的首頁、集團總覽與「款項往來」（/admin/cashflow）的讀取與純函式。
 * 口徑見 apps/api/src/services/group-status.ts、cashflow.ts 檔頭；兩支都是唯讀、只給在職 platform_admin。
 * 有 vitest（lib/__tests__/group-status.test.ts）。
 */
import { apiFetch } from "./api-client";
import { DISBURSEMENT_STATUS_LABELS } from "./disbursements-api";
import { RECEIVABLE_STATE_LABELS } from "./projects-ext-api";
import type { OverviewDay, PunchOverview } from "./punch-overview";

export type CashflowStatus = "received" | "unbilled" | "billed" | "invoiced" | "overdue" | "draft" | "pending_approval" | "approved" | "paid";

export interface CashflowRow {
  id: string;
  direction: "in" | "out";
  /** null＝沒有日期。 */
  date: string | null;
  status: CashflowStatus;
  companyId: string;
  companyName: string;
  projects: Array<{ id: string; code: string | null; name: string }>;
  item: string;
  party: string;
  /** 收入＝未稅；匯出＝代扣前；null＝金額還沒定。 */
  amount: number | null;
  withheld: number;
  overdueDays: number | null;
  affiliate: boolean;
  /** 計入合計（已收／已匯款、有日期、不是關係企業往來）。 */
  counted: boolean;
  ref: { type: "project" | "disbursement"; id: string };
}

export interface AttentionProject {
  id: string;
  code: string | null;
  name: string;
  companyName: string;
  contractAmount: number | null;
  receivedPct: number | null;
  overdueDays: number | null;
}

export interface PayrollPeriod {
  period: string;
  people: number;
  drafts: number;
  gross: number;
  net: number;
}

export interface AttendanceStatus {
  dayOff: string | null;
  expected: number;
  arrived: number;
  onLeave: number;
  late: number;
  absent: number;
  notYet: number;
  holidayWork: number;
}

const DAY_OFF_LABEL: Partial<Record<OverviewDay["dayType"], string>> = { rest_day: "休息日", regular_leave: "例假", fixed_holiday: "國定假日" };

/** 打卡紀錄當日總覽 → 首頁的今天出缺勤；規則同 apps/api/src/services/group-status.ts attendanceStatus（HR 打不了 group-status）。 */
export function attendanceOf(overview: Pick<PunchOverview, "employees" | "stats" | "today">): AttendanceStatus {
  const types = overview.employees.flatMap((e) => e.days.filter((d) => d.date === overview.today).map((d) => d.dayType));
  const s = overview.stats[overview.today];
  return {
    dayOff: types.length > 0 && types.every((t) => t !== "workday") ? (types.map((t) => DAY_OFF_LABEL[t]).find(Boolean) ?? "休假日") : null,
    expected: s?.expected ?? 0,
    arrived: s?.arrived ?? 0,
    onLeave: s?.onLeave ?? 0,
    late: s?.late ?? 0,
    absent: s?.absent ?? 0,
    notYet: s?.notYet ?? 0,
    holidayWork: s?.holidayWork ?? 0,
  };
}

export interface PeriodMoney {
  received: number;
  paidOut: number;
  /** 付給關係企業的，不在 paidOut 裡。 */
  affiliatePaidOut: number;
  qualityIssues: number;
}

export interface PendingOut {
  approved: { count: number; amount: number };
  pendingApproval: { count: number; amount: number };
}

/** null＝讀不到；pendingOut 沒要求就沒有這個欄位。 */
export interface GroupMoney {
  period: { year: number; month: number | null };
  money: PeriodMoney | null;
  pendingOut?: PendingOut | null;
}

/** 與年度／月份無關的幾塊；每一塊 null＝那一塊讀不到（不是 0）。 */
export interface GroupStatus {
  today: string;
  multiCompany: boolean;
  projects: { active: number; attention: AttentionProject[] } | null;
  attendance: AttendanceStatus | null;
  payroll: { latest: PayrollPeriod | null; previous: PayrollPeriod | null } | null;
  recent: CashflowRow[] | null;
}

export interface Cashflow {
  period: { year: number; month: number | null };
  today: string;
  companies: Array<{ id: string; name: string }>;
  rows: CashflowRow[];
  outsideOpen: { count: number; amount: number };
}

const companyQuery = (companyId?: string | null) => (companyId ? `&companyId=${companyId}` : "");
const periodQuery = (year: number, month: number | null) => `?year=${year}${month === null ? "" : `&month=${month}`}`;

/** `pending`：要不要一起查待匯出（與期間無關，拿到一次就不用再查）。以下三支的 `companyId`＝只看那家公司，省略＝全集團。 */
export function getGroupMoney(year: number, month: number | null, pending: boolean, companyId?: string | null): Promise<GroupMoney> {
  return apiFetch<GroupMoney>(`/dashboard/group-money${periodQuery(year, month)}${pending ? "&pending=1" : ""}${companyQuery(companyId)}`);
}

export function getGroupStatus(companyId?: string | null): Promise<GroupStatus> {
  return apiFetch<GroupStatus>(`/dashboard/group-status${companyId ? `?companyId=${companyId}` : ""}`);
}

export function getCashflow(year: number, month: number | null, companyId?: string | null): Promise<Cashflow> {
  return apiFetch<Cashflow>(`/dashboard/cashflow${periodQuery(year, month)}${companyQuery(companyId)}`);
}

/* ------------------------------------------------------------- 款項 --- */

/** 狀態文字沿用請款、放款頁的說法。 */
export function cashflowStatusLabel(r: Pick<CashflowRow, "status" | "overdueDays">): string {
  switch (r.status) {
    case "received":
      return "已收";
    case "overdue":
      return `逾期 ${r.overdueDays ?? 0} 天`;
    case "approved":
      return "已核准待匯款";
    case "unbilled":
    case "billed":
    case "invoiced":
      return RECEIVABLE_STATE_LABELS[r.status];
    default:
      return DISBURSEMENT_STATUS_LABELS[r.status];
  }
}

/** 連到原單據。 */
export function cashflowHref(r: Pick<CashflowRow, "ref">): string {
  if (!r.ref.id) return "/admin/disbursements";
  return r.ref.type === "disbursement" ? `/admin/disbursements/${r.ref.id}` : `/admin/projects/${r.ref.id}`;
}

export function cashflowProjectText(r: Pick<CashflowRow, "projects">): string {
  if (r.projects.length === 0) return "未分攤專案";
  return r.projects.length === 1 ? r.projects[0].name : `${r.projects[0].name} 等 ${r.projects.length} 案`;
}

export type CashflowStatusFilter = "received" | "open" | "overdue" | "payable" | "paid" | "draft";

export const CASHFLOW_STATUS_FILTERS: ReadonlyArray<{ key: CashflowStatusFilter; label: string; statuses: readonly CashflowStatus[] }> = [
  { key: "received", label: "已收", statuses: ["received"] },
  { key: "open", label: "未收（含逾期）", statuses: ["unbilled", "billed", "invoiced", "overdue"] },
  { key: "overdue", label: "逾期", statuses: ["overdue"] },
  { key: "payable", label: "待匯出（待簽核、已核准）", statuses: ["pending_approval", "approved"] },
  { key: "paid", label: "已匯款", statuses: ["paid"] },
  { key: "draft", label: "放款草稿", statuses: ["draft"] },
];

export interface CashflowFilters {
  dir: "" | "in" | "out";
  status: "" | CashflowStatusFilter;
  companyId: string;
  projectId: string;
  keyword: string;
}

export const EMPTY_CASHFLOW_FILTERS: CashflowFilters = { dir: "", status: "", companyId: "", projectId: "", keyword: "" };

/** 網址上的篩選（首頁帶過來、或這一頁自己寫的）；不認得的值當沒帶。關鍵字可能是人名或公司名，不進網址。 */
export function readCashflowFilters(search: string): CashflowFilters {
  const q = new URLSearchParams(search);
  const dir = q.get("dir");
  const status = CASHFLOW_STATUS_FILTERS.find((f) => f.key === q.get("status"))?.key;
  return { ...EMPTY_CASHFLOW_FILTERS, dir: dir === "in" || dir === "out" ? dir : "", status: status ?? "", companyId: q.get("company") ?? "", projectId: q.get("project") ?? "" };
}

/** 目前的期間與篩選 → 網址 query（不含「?」）；關鍵字不寫。 */
export function cashflowSearch(period: { year: number; month: number | null }, f: CashflowFilters): string {
  const q = new URLSearchParams({ year: String(period.year) });
  if (period.month !== null) q.set("month", String(period.month));
  if (f.dir) q.set("dir", f.dir);
  if (f.status) q.set("status", f.status);
  if (f.companyId) q.set("company", f.companyId);
  if (f.projectId) q.set("project", f.projectId);
  return q.toString();
}

export function filterCashflow(rows: readonly CashflowRow[], f: CashflowFilters): CashflowRow[] {
  const statuses = CASHFLOW_STATUS_FILTERS.find((s) => s.key === f.status)?.statuses;
  const kw = f.keyword.trim().toLowerCase();
  return rows.filter(
    (r) =>
      (!f.dir || r.direction === f.dir) &&
      (!statuses || statuses.includes(r.status)) &&
      (!f.companyId || r.companyId === f.companyId) &&
      (!f.projectId || r.projects.some((p) => p.id === f.projectId)) &&
      (!kw || [r.party, r.item, r.companyName, ...r.projects.flatMap((p) => [p.name, p.code ?? ""])].some((t) => t.toLowerCase().includes(kw))),
  );
}

/** 有沒有套用任何篩選（看篩選值本身，不看下拉選項裡找不找得到）。 */
export const hasCashflowFilter = (f: CashflowFilters): boolean => !!(f.dir || f.status || f.companyId || f.projectId || f.keyword.trim());

/** 選中的那一項不在這個期間的選項裡 → 補在最前面，下拉才不會變成顯示「全部」。 */
export function keepSelectedOption(options: Array<{ id: string; label: string }>, id: string, label: string, loaded = true): Array<{ id: string; label: string }> {
  return !id || options.some((o) => o.id === id) ? options : [{ id, label: loaded ? `${label}（這個期間沒有）` : label }, ...options];
}

/**
 * 填了入帳金額、沒填入帳日的收款。首頁與應收頁的規則是「有入帳日才算收到」，所以仍把它算在未收款，
 * 這一頁則列成已收、沒有日期；只依目前選的公司、專案、關鍵字算，不受狀態篩選影響。
 */
export function undatedReceivedOf(rows: readonly CashflowRow[], f: CashflowFilters): { count: number; amount: number } {
  if (f.dir === "out") return { count: 0, amount: 0 };
  const hit = filterCashflow(rows, { ...f, dir: "in", status: "received" }).filter((r) => r.date === null);
  return { count: hit.length, amount: hit.reduce((s, r) => s + cents(r.amount), 0) / 100 };
}

const cents = (n: number | null) => Math.round((n ?? 0) * 100);

/** 目前清單的合計（只算 counted：已收、已匯款且有日期，不含關係企業往來）。 */
export function sumCashflow(rows: readonly CashflowRow[]): {
  income: number;
  expense: number;
  net: number;
  hasAffiliate: boolean;
  /** 清單裡還沒收、還沒匯出（待簽核＋已核准）的金額；不在合計內。 */
  openIn: number;
  payableOut: number;
} {
  const sum = (dir: "in" | "out") => rows.reduce((s, r) => (r.counted && r.direction === dir ? s + cents(r.amount) : s), 0);
  const pending = (key: CashflowStatusFilter) => filterCashflow(rows, { ...EMPTY_CASHFLOW_FILTERS, status: key }).reduce((s, r) => s + cents(r.amount), 0) / 100;
  const income = sum("in");
  const expense = sum("out");
  return { income: income / 100, expense: expense / 100, net: (income - expense) / 100, hasAffiliate: rows.some((r) => r.affiliate), openIn: pending("open"), payableOut: pending("payable") };
}

export function cashflowProjectOptions(rows: readonly CashflowRow[]): Array<{ id: string; label: string }> {
  const seen = new Map<string, string>();
  for (const r of rows) for (const p of r.projects) seen.set(p.id, [p.code, p.name].filter(Boolean).join(" "));
  return [...seen].map(([id, label]) => ({ id, label })).sort((a, b) => a.label.localeCompare(b.label, "zh-Hant"));
}

/** 文字格開頭是公式字元時加單引號，Excel 才不會當公式執行。 */
const safeText = (t: string) => (/^[=+\-@\t\r]/.test(t) ? `'${t}` : t);

/** 匯出 CSV 的內容（畫面上目前篩選到的列）。 */
export function cashflowCsvMatrix(rows: readonly CashflowRow[]): string[][] {
  return [
    ["日期", "收／付", "公司", "專案", "期別或項目", "對象", "金額（收入未稅、匯出代扣前）", "代扣", "狀態", "計入合計", "關係企業往來"],
    ...rows.map((r) => [
      r.date ?? "沒有日期",
      r.direction === "in" ? "收" : "付",
      safeText(r.companyName),
      safeText(r.projects.map((p) => [p.code, p.name].filter(Boolean).join(" ")).join("、")),
      safeText(r.item),
      safeText(r.party),
      r.amount === null ? "金額未定" : String(r.amount),
      String(r.withheld),
      cashflowStatusLabel(r),
      r.counted ? "是" : "否",
      r.affiliate ? "是" : "",
    ]),
  ];
}

/* ------------------------------------------------------------- 薪資 --- */

export const periodLabel = (period: string) => `${Number(period.slice(0, 4))} 年 ${Number(period.slice(5, 7))} 月`;

/** 一期的狀態，沿用薪資頁的說法（草稿／已定案；系統沒有「已發放」這個狀態）。 */
export function payrollStateLabel(p: PayrollPeriod): string {
  if (p.drafts === 0) return "已定案";
  return p.drafts === p.people ? "草稿" : `草稿 ${p.drafts} 張`;
}

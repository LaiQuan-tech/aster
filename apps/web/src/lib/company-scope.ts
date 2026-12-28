"use client";

/**
 * 後台「公司切換」（側欄左下角）目前看哪一家公司。只是檢視篩選，不是權限：資料範圍與守門都在 API。
 *
 *   const { companyId, companyName, companies } = useCompanyScope();   // companyId null＝全集團
 *   setCompanyScope(id | null);                                        // 切換（會記在這台瀏覽器）
 *   useOnCompanyChange(() => 清掉勾選);                                 // 使用中切換時跑，掛載時不跑
 *
 * - 記在 localStorage，key 帶員工列 id（/me 的 id；每個租戶各自一列，所以同時分開使用者與租戶）。
 * - 選的公司已被刪除、或停用且沒有任何資料 → 回全集團。只有一家公司時沒有東西可切，一律全集團。
 * - AdminShell 在有套用的頁面會等名冊驗證完才畫內容，頁面拿到的 companyId 一定存在（不會拿舊 id 去打 API）。
 *   名冊讀不到 → 先看全集團，不清掉使用者記住的選擇。
 * - 歸屬口徑（同集團總覽）：專案沒填公司＝預設公司；放款看付款公司；員工沒指派＝不屬於任何公司，只在全集團看得到。
 * 只依賴 api-client 與只依賴它的快取（ess-state 登出時會呼叫 resetCompanyScope，不能把 projects-ext-api 拉進員工端）。
 */
import { useEffect, useRef, useSyncExternalStore } from "react";
import { getDirectoryCached } from "./directory-cache";
import { clearPageCache } from "./page-cache";

export interface ScopeCompany {
  id: string;
  name: string;
  isDefault?: boolean;
  isActive?: boolean;
  usage?: { total?: number };
}

export interface CompanyScopeState {
  /** 名冊已驗證，或沒有記住的選擇（不用等）。 */
  ready: boolean;
  /** null＝全集團。 */
  companyId: string | null;
  /** 目前選的公司名稱；全集團＝null。 */
  companyName: string | null;
  /** 名冊全部公司（含停用）；還沒讀到＝空。 */
  companies: ScopeCompany[];
}

export const GROUP_LABEL = "全集團";
const EMPTY: CompanyScopeState = { ready: false, companyId: null, companyName: null, companies: [] };
export const companyScopeKey = (ownerId: string) => `aster:company-scope:${ownerId}`;

/** 切換清單：啟用中的照名冊順序，停用但仍有資料的排最後；停用又沒資料的不列。 */
export function switchableCompanies(companies: readonly ScopeCompany[]): ScopeCompany[] {
  const inactive = (c: ScopeCompany) => c.isActive === false;
  return [...companies.filter((c) => !inactive(c)), ...companies.filter((c) => inactive(c) && (c.usage?.total ?? 0) > 0)];
}

/** 記住的選擇還能不能用；不能用（被刪、只剩一家）→ null。 */
export function validSelection(companies: readonly ScopeCompany[], id: string | null): string | null {
  const options = switchableCompanies(companies);
  return id && options.length > 1 && options.some((c) => c.id === id) ? id : null;
}

/** 這筆存的公司（沒填＝預設公司）是不是目前選的公司；全集團一律 true。 */
export function belongsToCompany(scope: Pick<CompanyScopeState, "companyId" | "companies">, stored: string | null | undefined): boolean {
  if (!scope.companyId) return true;
  return (stored || scope.companies.find((c) => c.isDefault)?.id) === scope.companyId;
}

/** 目前公司的員工 id；全集團＝null（不篩）。沒指派公司的人不屬於任何公司。 */
export function companyStaffIds(employees: readonly { id: string; company_id?: string | null }[], companyId: string | null): Set<string> | null {
  return companyId ? new Set(employees.filter((e) => e.company_id === companyId).map((e) => e.id)) : null;
}

/* ------------------------------------------------------------ 共用狀態 --- */

let state: CompanyScopeState = EMPTY;
let ownerId: string | null = null;
let seq = 0;
const listeners = new Set<() => void>();

function set(next: CompanyScopeState) {
  state = next;
  for (const notify of listeners) notify();
}

function readStored(owner: string): string | null {
  try {
    return localStorage.getItem(companyScopeKey(owner));
  } catch {
    return null;
  }
}

function writeStored(owner: string, id: string | null) {
  try {
    if (id) localStorage.setItem(companyScopeKey(owner), id);
    else localStorage.removeItem(companyScopeKey(owner));
  } catch {
    /* 無痕模式：這次有效，重新整理後回全集團 */
  }
}

function apply(companies: ScopeCompany[], wanted: string | null) {
  const companyId = validSelection(companies, wanted);
  if (companyId !== state.companyId) clearPageCache(); // 換公司：上一家的列表不留著先畫
  set({ ready: true, companyId, companyName: companies.find((c) => c.id === companyId)?.name ?? null, companies });
  return companyId;
}

/** 重讀公司名冊（進後台、打開切換清單、存完公司主體時）。進後台用 60 秒內的共用名冊，其餘帶 fresh 重抓。失敗保留現狀。 */
export async function refreshCompanyScope(opts: { fresh?: boolean } = { fresh: true }): Promise<void> {
  const owner = ownerId;
  if (!owner) return;
  const mine = ++seq;
  try {
    const { companies } = await getDirectoryCached<{ companies: ScopeCompany[] }>("/companies", opts);
    if (mine !== seq || owner !== ownerId) return;
    const wanted = state.companyId ?? readStored(owner);
    if (wanted && apply(companies, wanted) === null) writeStored(owner, null);
    else if (!wanted) apply(companies, null);
  } catch {
    if (mine === seq && owner === ownerId && !state.ready) set({ ...state, ready: true });
  }
}

/** AdminShell 用：確定是誰之後載入他記住的公司。同一人重複呼叫不重打。 */
export function startCompanyScope(owner: string) {
  if (owner === ownerId) return;
  ownerId = owner;
  set({ ...EMPTY, ready: readStored(owner) === null });
  void refreshCompanyScope({ fresh: false });
}

/** 切換公司；null＝全集團。名冊裡沒有的 id 不採用。 */
export function setCompanyScope(id: string | null) {
  if (!ownerId) return;
  writeStored(ownerId, apply(state.companies, id));
}

/** 登出：清掉記憶體裡的狀態；記住的選擇依人分開存，不影響下一位。 */
export function resetCompanyScope() {
  ownerId = null;
  seq += 1;
  set(EMPTY);
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};

export function useCompanyScope(): CompanyScopeState {
  return useSyncExternalStore(subscribe, () => state, () => EMPTY);
}

/** 此刻選的公司。存檔後重抓清單用：存檔途中換了公司，也要抓新的那家，不能用存檔當下記住的。 */
export const currentCompanyId = (): string | null => state.companyId;

/** 停在頁面上切換公司時執行（清勾選、關面板）；第一次掛載不執行。 */
export function useOnCompanyChange(callback: (companyId: string | null) => void) {
  const { companyId } = useCompanyScope();
  const last = useRef(companyId);
  const latest = useRef(callback);
  latest.current = callback;
  useEffect(() => {
    if (last.current === companyId) return;
    last.current = companyId;
    latest.current(companyId);
  }, [companyId]);
}

/* ------------------------------------------------------------ 套用範圍 --- */

/** 會依公司切換篩選的頁（只有列表頁本身，內頁不算）。頁首在這些頁標出目前是哪家公司；其他頁不標，免得誤會有篩選。 */
const SCOPED_PATHS = new Set([
  "/admin/finance",
  "/admin/projects",
  "/admin/cashflow",
  "/admin/disbursements",
  "/admin/disbursements/approvals",
  "/admin/employees",
  "/admin/punch-records",
  "/admin/attendance-statements",
  "/admin/approvals",
  "/admin/payroll",
]);

const trimSlash = (pathname: string) => (pathname.length > 1 ? pathname.replace(/\/+$/, "") : pathname);

export const isCompanyScopedPath = (pathname: string): boolean => SCOPED_PATHS.has(trimSlash(pathname));

/** 要等名冊驗證完才畫內容的頁：上面那些＋首頁（公司總覽）。 */
export const waitsForCompanyScope = (pathname: string): boolean => trimSlash(pathname) === "/admin" || isCompanyScopedPath(pathname);

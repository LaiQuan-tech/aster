/**
 * 後台員工／部門清單的跨頁快取（GET /employees、GET /departments）。
 *
 * 以前後台每換一頁就重抓一次全員清單（28 個頁面各自 getEmployees／getDepartments）。現在：
 *   - TTL 60 秒＋in-flight 去重（同時多個元件要只打一支）；
 *   - 本分頁任何寫入（apiFetch 的非 GET 請求，見 api-client onApiMutation）→ 立刻失效，下一次讀取重抓；
 *     所以新增／編輯／停用員工、改部門、匯入之後，下拉選單馬上看得到；
 *   - 登出（ess-state resetEssState）清空，不會跨使用者／租戶。
 * 別的使用者在別台電腦改的，最多 60 秒後跟上。每次回傳深拷貝（structuredClone），呼叫端就地排序或改某個員工物件的欄位
 * 都不會汙染快取（2026-12-17：以前只拷陣列，改元素物件會改到快取）。
 * 只依賴 api-client（型別從 admin-api 取，編譯後不會把 admin-api 拉進 ESS 頁）。
 */
import { apiFetch, onApiMutation } from "./api-client";
import type { Department, Employee } from "./admin-api";

export const DIRECTORY_TTL_MS = 60_000;

interface Entry<T> {
  at: number;
  p: Promise<T>;
}

let generation = 0;
let employees: Entry<{ employees: Employee[] }> | null = null;
let departments: Entry<{ departments: Department[] }> | null = null;

export function clearDirectoryCache() {
  generation += 1;
  employees = null;
  departments = null;
}

onApiMutation(clearDirectoryCache);

function cached<T>(
  get: () => Entry<T> | null,
  set: (e: Entry<T> | null) => void,
  fetcher: () => Promise<T>,
): Promise<T> {
  const hit = get();
  if (hit && Date.now() - hit.at < DIRECTORY_TTL_MS) return hit.p;
  const gen = generation;
  const p = fetcher();
  const entry = { at: Date.now(), p };
  set(entry);
  p.catch(() => {
    // 失敗不快取（下次重試）。
    if (gen === generation && get() === entry) set(null);
  });
  return p;
}

export async function getEmployeesCached(): Promise<{ employees: Employee[] }> {
  const res = await cached(
    () => employees,
    (e) => (employees = e),
    () => apiFetch<{ employees: Employee[] }>("/employees"),
  );
  return structuredClone(res);
}

export async function getDepartmentsCached(): Promise<{ departments: Department[] }> {
  const res = await cached(
    () => departments,
    (e) => (departments = e),
    () => apiFetch<{ departments: Department[] }>("/departments"),
  );
  return structuredClone(res);
}

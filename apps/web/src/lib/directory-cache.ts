/**
 * 後台選項清單的跨頁快取：員工、部門、廠商、公司、客戶、假別、班別、專案設定、簽核流程、費用類別、租戶設定。
 *
 * 以前後台每換一頁就重抓一次全員清單（28 個頁面各自 getEmployees／getDepartments）。現在以網址為 key：
 *   - TTL 60 秒＋in-flight 去重（同時多個元件要只打一支）；
 *   - 本分頁任何寫入（apiFetch 的非 GET 請求，見 api-client onApiMutation）→ 立刻失效，下一次讀取重抓；
 *     所以新增／編輯／停用員工、改部門、匯入之後，下拉選單馬上看得到；
 *   - 登出（ess-state resetEssState）清空，不會跨使用者／租戶。
 * 別的使用者在別台電腦（或別的分頁）改的，最多 60 秒後跟上；要馬上看到的地方帶 `fresh`。
 * 每次回傳深拷貝（structuredClone），呼叫端就地排序或改某個員工物件的欄位都不會汙染快取
 * （2026-12-17：以前只拷陣列，改元素物件會改到快取）。
 * 只放選項清單，不放金額與簽核狀態的清單（那些用 lib/page-cache.ts，一定會背景重抓）。帶關鍵字的搜尋不要走這裡。
 * 只依賴 api-client（型別從 admin-api 取，編譯後不會把 admin-api 拉進 ESS 頁）。
 */
import { apiFetch, onApiMutation } from "./api-client";
import type { Department, Employee } from "./admin-api";

export const DIRECTORY_TTL_MS = 60_000;

interface Entry {
  at: number;
  p: Promise<unknown>;
}

const entries = new Map<string, Entry>();

export function clearDirectoryCache() {
  entries.clear();
}

onApiMutation(clearDirectoryCache);

/** 讀一份選項清單。`fresh`＝不用快取、重抓並換掉快取（例：在別的分頁新增後回來按重新整理）。 */
export async function getDirectoryCached<T>(path: string, opts: { fresh?: boolean; ttlMs?: number } = {}): Promise<T> {
  let entry = opts.fresh ? undefined : entries.get(path);
  if (!entry || Date.now() - entry.at >= (opts.ttlMs ?? DIRECTORY_TTL_MS)) {
    const created: Entry = { at: Date.now(), p: apiFetch<T>(path) };
    entry = created;
    entries.set(path, created);
    // 失敗不快取（下次重試）。
    created.p.catch(() => {
      if (entries.get(path) === created) entries.delete(path);
    });
  }
  return structuredClone((await entry.p) as T);
}

export const getEmployeesCached = () => getDirectoryCached<{ employees: Employee[] }>("/employees");

export const getDepartmentsCached = () => getDirectoryCached<{ departments: Department[] }>("/departments");

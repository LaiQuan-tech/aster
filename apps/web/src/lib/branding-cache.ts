"use client";

/**
 * GET /api/tenant/branding 的模組層快取（in-flight 去重），從 ess-state 拆出來的最小模組。
 *
 * 根 layout 的 TenantBranding 每一頁都會掛（含 /login、/privacy、/terms 等公開頁），以前經由 ess-state
 * 把整份 ess-api／late-reports-api／payroll-periods-api 拉進所有頁面的首載 JS。這裡只依賴 api-client，
 * 而 TenantBranding 也改成用到時才 dynamic import 本檔，公開頁首載不含 api-client／auth-js。
 *
 * 快取語意與搬家前完全相同：直到 reset（登出）或 invalidate（後台改站台設定）前只抓一次；
 * 同時多個呼叫只打一次；reset 之後還在途的回應丟棄、不寫回快取。ess-state 從這裡 re-export
 * getBrandingCached，所以 TenantBranding 與 AdminShell／EssShell 仍共用同一份快取，整頁只打一次 branding。
 */
import { apiFetch } from "./api-client";
import type { BrandingResponse } from "./ess-api";

let generation = 0;
let brandingCache: BrandingResponse | null = null;
let brandingInflight: Promise<BrandingResponse> | null = null;

/** GET /api/tenant/branding，快取到 reset 為止；in-flight 去重。 */
export function getBrandingCached(): Promise<BrandingResponse> {
  if (brandingCache) return Promise.resolve(brandingCache);
  if (!brandingInflight) {
    const gen = generation;
    const p = apiFetch<BrandingResponse>("/api/tenant/branding")
      .then((res) => {
        if (gen === generation) {
          brandingCache = res;
          brandingInflight = null;
        }
        return res;
      })
      .catch((err) => {
        if (gen === generation) brandingInflight = null;
        throw err;
      });
    brandingInflight = p;
  }
  return brandingInflight;
}

/** 清掉快取（下次呼叫重抓）；在途的那一支照樣會寫回（同 ess-state 舊版 invalidateBranding 的行為）。 */
export function clearBrandingCache() {
  brandingCache = null;
  brandingInflight = null;
}

/** 登出：清快取並作廢在途回應。 */
export function resetBrandingCache() {
  generation += 1;
  clearBrandingCache();
}

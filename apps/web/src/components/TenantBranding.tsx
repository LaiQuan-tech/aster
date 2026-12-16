"use client";

import { useEffect } from "react";

/**
 * 根 layout 掛的品牌套用：GET /api/tenant/branding → `--brand` 與 document.title。
 * 走 lib/branding-cache 的 getBrandingCached（ess-state 也 re-export 同一份；共用快取＋in-flight 去重）：
 * 後面 AdminShell／EssShell 的 useEssState 直接命中，整頁只打一次。
 * 用 dynamic import：根 layout（每一頁、含 /privacy、/terms 等公開頁）的首載 JS 不含 api-client／auth-js；
 * 登入後的頁面這些模組本來就在首載裡，import() 直接命中同一個模組實例（同一份快取）。
 */
export function TenantBranding() {
  useEffect(() => {
    let active = true;
    import("@/lib/branding-cache")
      .then((m) => m.getBrandingCached())
      .then((res) => {
        if (!active) return;
        const primaryColor = res.branding?.primaryColor;
        const appName = res.branding?.appName;
        if (primaryColor) {
          document.documentElement.style.setProperty("--brand", primaryColor);
        }
        if (appName) {
          document.title = appName;
        }
      })
      .catch(() => {
        /* Unauthenticated pages keep the default brand. */
      });
    return () => {
      active = false;
    };
  }, []);

  return null;
}

import type { NextConfig } from "next";
import { resolve } from "node:path";
import dotenv from "dotenv";

// Next.js 只讀取 apps/web/ 自己的 .env，不會往上找 monorepo 根目錄。
// apps/api 與 apps/worker 都載入 repo 根的同一份 .env（見 api/src/index.ts），
// web 沿用同樣來源，避免同一組憑證維護兩份。
// 用 process.cwd()（next dev/build 時為 apps/web）而非 import.meta.url——
// next.config.ts 會被編譯成 CJS，ESM-only 的 import.meta 在其中無法執行。
// 線上（Vercel）由平台注入環境變數，讀不到此檔也不影響。
dotenv.config({ path: resolve(process.cwd(), "../../.env") });

/**
 * 後台舊網址轉址（2026-09 後台簡化：表單紀錄併入簽核頁、組織圖併入部門頁）。
 * 必須與 src/lib/admin-nav.ts 的 ADMIN_REDIRECTS 一致——Next 只單獨編譯 next.config.ts，
 * 相對 import 的 .ts 檔在執行期會 Cannot find module，所以這裡不能直接 import，
 * 改由 src/lib/__tests__/admin-nav.test.ts 對照兩份。permanent:false（307）：舊頁面
 * 刪除前後都還能回頭調整，瀏覽器不會把轉址快取死。
 */
const ADMIN_REDIRECTS = [
  { source: "/admin/form-records", destination: "/admin/approvals?status=all" },
  { source: "/admin/org-chart", destination: "/admin/departments" },
  { source: "/admin/onboarding", destination: "/admin/employees" },
  { source: "/admin/birthday-gifts", destination: "/admin/employees" },
  { source: "/admin/projects/overview", destination: "/admin/projects" },
  { source: "/admin/projects/annual", destination: "/admin/projects" },
  { source: "/admin/projects/alerts", destination: "/admin/projects" },
  { source: "/admin/stamp-duty", destination: "/admin/projects" },
  { source: "/admin/bonus-runs", destination: "/admin/bonus-sheet" },
  { source: "/admin/projects/receivables", destination: "/admin/disbursements?view=receivables" },
  { source: "/admin/attendance-sheets", destination: "/admin/attendance-statements" },
  { source: "/admin/attendance-sheets/:id", destination: "/admin/attendance-statements?sheet=:id" },
  { source: "/admin/late-reports", destination: "/admin/punch-records?view=late" },
  { source: "/admin/payslips", destination: "/admin/attendance-statements" },
  { source: "/admin/payroll", destination: "/admin/attendance-statements" },
  { source: "/admin/payroll-tax", destination: "/admin/expenses?section=tax" },
  { source: "/admin/festival-bonuses", destination: "/admin/expenses?section=festival" },
  { source: "/admin/overtime-settlements", destination: "/admin/expenses?section=overtime" },
  { source: "/admin/advances", destination: "/admin/expenses?section=advances" },
  { source: "/admin/company-space", destination: "/admin" },
  { source: "/admin/option-lists", destination: "/admin/clients" },
  { source: "/admin/settings/law-watch", destination: "/admin/law-tracking?view=updates" },
  { source: "/admin/leave-settlement", destination: "/admin/leave-balances?tab=settlement" },
  { source: "/admin/special-leave-days", destination: "/admin/leave-balances?tab=typhoon" },
];

const nextConfig: NextConfig = {
  // 預覽部署（不同網域）用：API_PROXY_TARGET 設定時，把 /api-proxy/* 同網域轉發到正式 API，
  // 繞過 API 的 CORS 白名單（只放行正式前台網域）。正式站未設此變數，不受影響。
  async rewrites() {
    const target = process.env.API_PROXY_TARGET?.replace(/\/+$/, "");
    if (!target) return [];
    return [{ source: "/api-proxy/:path*", destination: `${target}/:path*` }];
  },
  async redirects() {
    return ADMIN_REDIRECTS.map((redirect) => ({ ...redirect, permanent: false }));
  },
  // AI 連接的 OAuth 同意頁與高風險操作確認頁（2026-11-02）不得被別的網站嵌在 iframe 裡（防點擊劫持騙按「同意／確認執行」）。
  async headers() {
    return [
      // 業主要求前後台不再被搜尋引擎收錄（2026-12-05）：全站加 X-Robots-Tag。
      // Next 的 `/:path*` 是「零個以上」路徑段，根路徑 `/` 也涵蓋（已以 next start + curl -I / 實測）。
      // app/robots.ts 刻意 Allow（讓 Google 讀得到 noindex 才會下架），另有 root layout metadata.robots（<meta name="robots" content="noindex…">）。
      {
        source: "/:path*",
        headers: [{ key: "X-Robots-Tag", value: "noindex, nofollow, noarchive" }],
      },
      ...["/oauth/:path*", "/mcp/:path*"].map((source) => ({
        source,
        headers: [
          { key: "X-Frame-Options", value: "DENY" },
          { key: "Content-Security-Policy", value: "frame-ancestors 'none'" },
          { key: "Referrer-Policy", value: "no-referrer" },
        ],
      })),
    ];
  },
};

export default nextConfig;

import type { MetadataRoute } from "next";

// 內部系統不給搜尋引擎收錄（2026-12-05 業主要求）。刻意「允許爬取」：robots.txt 若 Disallow，
// Googlebot 讀不到頁面上的 noindex（meta 與 X-Robots-Tag），已收錄網址反而下不了架。
// 真正擋收錄的是 root layout metadata.robots 與 next.config.ts 的 X-Robots-Tag，兩者務必保留。
export default function robots(): MetadataRoute.Robots {
  return {
    rules: { userAgent: "*", allow: "/" },
  };
}

import type { MetadataRoute } from "next";

// 內部系統，全站禁止搜尋引擎爬取（2026-12-05 業主要求）。
export default function robots(): MetadataRoute.Robots {
  return {
    rules: { userAgent: "*", disallow: "/" },
  };
}

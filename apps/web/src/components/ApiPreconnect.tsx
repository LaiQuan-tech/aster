"use client";

import { preconnect } from "react-dom";
import { apiOriginOf } from "@/lib/api-origin";

const API_ORIGIN = apiOriginOf(process.env.NEXT_PUBLIC_API_URL);

/**
 * 先跟 API 主機建好連線（DNS＋TLS），第一支請求不必再等。apiFetch 是跨網域、不帶 cookie 的 fetch，
 * 所以要用 crossOrigin="anonymous" 的那一條連線。Next 的 metadata 不支援 preconnect，照官方做法用 ReactDOM.preconnect。
 */
export function ApiPreconnect() {
  if (API_ORIGIN) preconnect(API_ORIGIN, { crossOrigin: "anonymous" });
  return null;
}

import type { Metadata, Viewport } from "next";
import type { CSSProperties } from "react";
import { ApiPreconnect } from "@/components/ApiPreconnect";
import { RocDateGuard } from "@/components/RocDateGuard";
import { TenantBranding } from "@/components/TenantBranding";
// import { FloatingAiChat } from "@/components/FloatingAiChat"; // 暫時隱藏，見下方 body
import "./globals.css";

/**
 * White-label branding. The server layout injects a safe default, then
 * TenantBranding fetches GET /api/tenant/branding in the browser after the
 * Supabase session is available and updates --brand + document.title globally.
 */
interface Branding {
  brandColor: string;
  title: string;
}

function getBranding(): Branding {
  return {
    brandColor: "#1F4E79",
    title: "亞斯特設計顧問 數位化系統",
  };
}

const branding = getBranding();

export const metadata: Metadata = {
  title: branding.title,
  description: "亞斯特設計顧問 數位化系統 — 資料電子化、獎金自動分配、專案進度追蹤與人事差勤",
  manifest: "/manifest.webmanifest",
  // 內部系統，不給搜尋引擎收錄（2026-12-05 業主要求）；搭配 app/robots.ts 與 next.config.ts 的 X-Robots-Tag。
  robots: {
    index: false,
    follow: false,
    nocache: true,
    googleBot: { index: false, follow: false },
  },
  appleWebApp: {
    capable: true,
    statusBarStyle: "default",
    title: "亞斯特",
  },
  icons: {
    icon: [
      { url: "/favicon.ico" },
      { url: "/icon-192.png", sizes: "192x192", type: "image/png" },
      { url: "/icon-512.png", sizes: "512x512", type: "image/png" },
    ],
    apple: [{ url: "/apple-touch-icon.png", sizes: "180x180", type: "image/png" }],
  },
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
  themeColor: branding.brandColor,
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  // Inject the tenant brand colour as a CSS custom property on <html> so any
  // component can colour itself with var(--brand) — the proof that white-label
  // theming flows from a single source.
  const brandStyle = { ["--brand" as string]: branding.brandColor } as CSSProperties;

  return (
    <html lang="zh-Hant" style={brandStyle}>
      <body>
        <ApiPreconnect />
        <TenantBranding />
        {children}
        <RocDateGuard />
        {/* 右下角 AI 小助手先隱藏（2026-12-03 業主要求）；要恢復把下一行的註解拿掉即可。 */}
        {/* <FloatingAiChat /> */}
      </body>
    </html>
  );
}

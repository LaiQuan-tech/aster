import Link from "next/link";
import type { ReactNode } from "react";

/**
 * 隱私權政策（/privacy）與服務條款（/terms）共用的版面（2026-12-07）。
 * 公開頁、不需登入：LINE 官方帳號啟用 Messaging API 時要填這兩個網址，登入頁底部也連過來。
 */
export const LEGAL_COMPANY = "亞斯特設計顧問有限公司";
export const LEGAL_ADDRESS = "新北市三重區新北大道2段260號5樓之2";
export const LEGAL_EFFECTIVE = "2026 年 12 月 7 日";

export function LegalPage({ title, children }: { title: string; children: ReactNode }) {
  return (
    <main className="ios-auth min-h-dvh bg-[var(--ios-bg)] px-4 py-8">
      <article className="ios-card mx-auto w-full max-w-2xl rounded-[20px] bg-white p-6 shadow-sm sm:p-10">
        <h1 className="mb-1 text-[26px] font-bold leading-tight tracking-tight" style={{ color: "var(--brand)" }}>
          {title}
        </h1>
        <p className="mb-8 text-sm text-gray-500">
          {LEGAL_COMPANY} · 生效日 {LEGAL_EFFECTIVE}
        </p>
        <div className="space-y-6 text-[15px] leading-7 text-gray-800">{children}</div>
        <nav className="mt-10 flex flex-wrap gap-x-5 gap-y-2 border-t border-gray-100 pt-6 text-sm">
          <Link href="/privacy" className="hover:underline" style={{ color: "var(--brand)" }}>
            隱私權政策
          </Link>
          <Link href="/terms" className="hover:underline" style={{ color: "var(--brand)" }}>
            服務條款
          </Link>
          <Link href="/login" className="hover:underline" style={{ color: "var(--brand)" }}>
            回登入頁
          </Link>
        </nav>
      </article>
    </main>
  );
}

export function LegalSection({ heading, children }: { heading: string; children: ReactNode }) {
  return (
    <section>
      <h2 className="mb-2 text-[17px] font-semibold text-gray-900">{heading}</h2>
      <div className="space-y-2">{children}</div>
    </section>
  );
}

export function LegalList({ items }: { items: ReactNode[] }) {
  return (
    <ul className="list-disc space-y-1 pl-5">
      {items.map((item, i) => (
        <li key={i}>{item}</li>
      ))}
    </ul>
  );
}

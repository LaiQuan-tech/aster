"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";
import { useSession } from "@/lib/use-session";
import { googleReturnError, setLoginNotice } from "@/lib/google-login";

/**
 * Entry point: bounce to /ess when signed in, otherwise to /login. Kept as a
 * tiny client redirect so it reuses the same persisted Supabase session.
 */
export default function Home() {
  const { session, loading } = useSession();
  const router = useRouter();

  useEffect(() => {
    if (loading) return;
    // Redirect URL 沒放行 /login 時，Supabase 會把 Google 登入的錯誤帶回首頁：轉給登入頁顯示。
    const problem = session ? null : googleReturnError(window.location.search, window.location.hash);
    if (problem) setLoginNotice(problem);
    router.replace(session ? "/ess" : "/login");
  }, [loading, session, router]);

  return (
    <main className="min-h-dvh flex items-center justify-center">
      <p className="text-gray-500">載入中…</p>
    </main>
  );
}

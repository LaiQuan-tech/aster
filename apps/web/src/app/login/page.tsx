"use client";

import { useEffect, useState, type FormEvent } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { safeNextPath } from "@/lib/mcp-safety";
import { getSupabaseBrowser } from "@/lib/supabase-browser";
import { authErrorMessage, validateLoginInput } from "@/lib/auth-error-messages";
import { getMe } from "@/lib/ess-api";
import {
  GOOGLE_FAILED,
  GOOGLE_NOT_EMPLOYEE,
  googleLoginEnabled,
  googleRedirectTo,
  googleReturnError,
  isGoogleSession,
  isNotEmployee,
  takeLoginNotice,
} from "@/lib/google-login";
import { useSession } from "@/lib/use-session";

const REMEMBER_KEY = "aster_login";

export default function LoginPage() {
  const router = useRouter();
  const { session, loading } = useSession();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [remember, setRemember] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  // 登入後要回去的站內頁：只收同源的 /oauth/consent、/mcp/confirm/<id>、/ess、/admin 底下（lib/mcp-safety.ts），其他一律回 /ess。
  const nextPath = (): string => {
    if (typeof window === "undefined") return "/ess";
    return safeNextPath(new URLSearchParams(window.location.search).get("next"), window.location.origin) ?? "/ess";
  };

  // 別的頁把非員工登出後導來這裡：顯示原因。
  useEffect(() => {
    const notice = takeLoginNotice();
    if (notice) setError(notice);
  }, []);

  // Already signed in → skip the form. Google 登入的人先確認是員工，不是就登出；
  // 用密碼登入的直接進去，由 AuthGate 確認。
  useEffect(() => {
    if (loading) return;
    const fromGoogle = new URLSearchParams(window.location.search).get("google") === "1";
    if (!session) {
      if (fromGoogle) setError((prev) => prev ?? googleReturnError(window.location.search, window.location.hash));
      return;
    }
    if (!fromGoogle && !isGoogleSession(session)) {
      router.replace(nextPath());
      return;
    }
    let active = true;
    (async () => {
      let problem: string | null = null;
      try {
        await getMe();
      } catch (err) {
        problem = isNotEmployee(err) ? GOOGLE_NOT_EMPLOYEE : GOOGLE_FAILED;
      }
      if (!active) return;
      if (!problem) {
        router.replace(nextPath());
        return;
      }
      setError(problem);
      await getSupabaseBrowser()
        .auth.signOut({ scope: "local" })
        .catch(() => undefined);
    })();
    return () => {
      active = false;
    };
  }, [loading, session, router]);

  async function onGoogle() {
    setError(null);
    setSubmitting(true);
    try {
      const { error: oauthError } = await getSupabaseBrowser().auth.signInWithOAuth({
        provider: "google",
        options: { redirectTo: googleRedirectTo(window.location.origin, nextPath()), queryParams: { prompt: "select_account" } },
      });
      if (oauthError) setError(GOOGLE_FAILED);
    } catch {
      setError(GOOGLE_FAILED);
    } finally {
      setSubmitting(false);
    }
  }

  // 若之前勾選「記住帳號」，載入時自動帶入 email 並勾起。
  // 只存 { email }；舊版曾把密碼明碼一起存進 localStorage，讀到舊格式
  // 立刻改寫成只剩 email（主動把密碼清掉）。
  useEffect(() => {
    try {
      const saved = localStorage.getItem(REMEMBER_KEY);
      if (saved) {
        const parsed = JSON.parse(saved) as { email?: string; password?: string };
        if (parsed.email) setEmail(parsed.email);
        setRemember(true);
        if ("password" in parsed) {
          localStorage.setItem(REMEMBER_KEY, JSON.stringify({ email: parsed.email ?? "" }));
        }
      }
    } catch {
      /* 壞資料忽略 */
      try {
        localStorage.removeItem(REMEMBER_KEY);
      } catch {
        /* ignore */
      }
    }
  }, []);

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    // 登入只認 Email：員工編號、舊的 demo 帳號這類不像 Email 的輸入，在這裡就用中文擋下，不打到 Supabase
    // （以前打過去會回英文的 "Invalid login credentials"）。表單是 noValidate，必填檢查也在這裡。
    const check = validateLoginInput(email, password);
    if (!check.ok) {
      setError(check.error);
      return;
    }
    setSubmitting(true);
    try {
      const supabase = getSupabaseBrowser();
      const { error: signInError } = await supabase.auth.signInWithPassword({
        email: check.email,
        password,
      });
      if (signInError) {
        setError(authErrorMessage(signInError, "sign-in"));
        return;
      }
      // 記住帳號：勾選則只存 email 到 localStorage（絕不存密碼），取消則清除。
      try {
        if (remember) {
          localStorage.setItem(REMEMBER_KEY, JSON.stringify({ email: check.email }));
        } else {
          localStorage.removeItem(REMEMBER_KEY);
        }
      } catch {
        /* localStorage 不可用時略過 */
      }
      router.replace(nextPath());
    } catch (err) {
      setError(authErrorMessage(err, "sign-in"));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <main className="ios-auth min-h-dvh flex items-center justify-center bg-[var(--ios-bg)] p-4">
      <form
        onSubmit={onSubmit}
        noValidate
        className="ios-card w-full max-w-sm rounded-[20px] bg-white p-8 shadow-sm"
      >
        <h1
          className="text-[28px] font-bold leading-tight tracking-tight mb-1"
          style={{ color: "var(--brand)" }}
        >
          員工登入
        </h1>
        <p className="text-sm text-gray-500 mb-6">亞斯特設計顧問 數位化系統</p>

        <label className="block text-[13px] font-medium text-gray-600 mb-1.5" htmlFor="email">
          Email
        </label>
        <input
          id="email"
          type="email"
          inputMode="email"
          autoComplete="username"
          autoCapitalize="none"
          spellCheck={false}
          required
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          className="block w-full rounded-xl border border-gray-300 bg-white px-3.5 py-3 mb-4 text-base focus:outline-none sm:text-[15px]"
        />

        <div className="mb-1.5 flex items-center justify-between">
          <label className="block text-[13px] font-medium text-gray-600" htmlFor="password">
            密碼
          </label>
          <Link href="/forgot-password" className="text-xs hover:underline" style={{ color: "var(--brand)" }}>
            忘記密碼？
          </Link>
        </div>
        <input
          id="password"
          type="password"
          autoComplete="current-password"
          required
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          className="block w-full rounded-xl border border-gray-300 bg-white px-3.5 py-3 mb-4 text-base focus:outline-none sm:text-[15px]"
        />

        <label className="mb-4 flex items-center gap-2 text-sm text-gray-600 select-none cursor-pointer">
          <input
            type="checkbox"
            checked={remember}
            onChange={(e) => setRemember(e.target.checked)}
            className="h-4 w-4 rounded border-gray-300 accent-[var(--brand)]"
          />
          記住帳號
        </label>

        {error && (
          <p className="text-sm text-red-600 mb-4" role="alert">
            {error}
          </p>
        )}

        <button
          type="submit"
          disabled={submitting}
          className="w-full min-h-12 rounded-xl py-3 text-base font-semibold text-white shadow-[0_1px_2px_rgba(0,0,0,0.08)] transition duration-200 ease-out hover:brightness-[1.06] active:scale-[0.98] disabled:opacity-50"
          style={{ backgroundColor: "var(--brand)" }}
        >
          {submitting ? "登入中…" : "登入"}
        </button>

        {googleLoginEnabled(process.env.NEXT_PUBLIC_GOOGLE_LOGIN) && (
          <button
            type="button"
            disabled={submitting}
            onClick={() => void onGoogle()}
            className="mt-3 w-full min-h-12 rounded-xl border border-gray-300 bg-white py-3 text-base font-medium text-gray-700 transition active:scale-[0.98] disabled:opacity-50"
          >
            使用 Google 帳號登入
          </button>
        )}

        <p className="mt-6 text-center text-xs text-gray-400">
          <Link href="/privacy" className="hover:underline">
            隱私權政策
          </Link>
          <span className="mx-2">·</span>
          <Link href="/terms" className="hover:underline">
            服務條款
          </Link>
        </p>
      </form>
    </main>
  );
}

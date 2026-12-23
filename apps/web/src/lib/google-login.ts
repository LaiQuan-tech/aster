/**
 * Google 登入（2026-12-24；預設關）。`NEXT_PUBLIC_GOOGLE_LOGIN=true` 才顯示按鈕。
 * 只有已存在的員工帳號進得來：真正的管制在 Supabase（關閉新用戶註冊）與 API（沒有租戶一律 403）；
 * 這裡負責把非員工登出並講清楚原因——登入頁、AuthGate、AI 授權頁都走同一套判斷，不管 Google 把人送回哪一頁。
 * 不提供「限制網域」：只在前端擋沒有作用，而員工多用 gmail，要限制請用上面兩道。
 */
import type { Session } from "@supabase/auth-js";
import { getSupabaseBrowser } from "@/lib/supabase-browser";

export function googleLoginEnabled(flag: string | undefined): boolean {
  return flag === "true" || flag === "1";
}

/** 登入完要回到的登入頁網址（帶 google=1，登入頁據此檢查是不是員工；next 之後仍由 safeNextPath 驗）。 */
export function googleRedirectTo(origin: string, next: string): string {
  return `${origin}/login?${new URLSearchParams({ google: "1", next }).toString()}`;
}

export const GOOGLE_NOT_EMPLOYEE = "這個帳號不是公司員工帳號，無法登入。請改用 HR 登記的 Email 登入，或請 HR 確認你的登入 Email。";
export const GOOGLE_FAILED = "Google 登入沒有完成，請再試一次或改用 Email 登入。";

/** Google／Supabase 帶著錯誤回來（使用者取消、關閉註冊…）：網址有 error 就回中文，沒有回 null。 */
export function googleReturnError(search: string, hash: string): string | null {
  for (const raw of [search.replace(/^\?/, ""), hash.replace(/^#/, "")]) {
    const params = new URLSearchParams(raw);
    if (!params.get("error") && !params.get("error_code")) continue;
    return params.get("error_code") === "signup_disabled" ? GOOGLE_NOT_EMPLOYEE : GOOGLE_FAILED;
  }
  return null;
}

/** GET /me 的結果 → 是不是「確定不是員工」。網路錯誤不算，要讓人重試。 */
export function isNotEmployee(err: unknown): boolean {
  const status = (err as { status?: number } | null)?.status;
  return status === 403 || status === 404;
}

/** 這次登入是不是走 Google（看 access token 的 amr；沒有 amr 才看帳號的 provider）。 */
export function isGoogleSession(session: Session): boolean {
  try {
    const payload = session.access_token.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/");
    const amr = (JSON.parse(atob(payload)) as { amr?: Array<{ method?: string }> }).amr;
    if (Array.isArray(amr) && amr.length > 0) return amr.some((a) => a?.method === "oauth");
  } catch {
    /* 解不開就看 provider */
  }
  return session.user?.app_metadata?.provider === "google";
}

/**
 * GET /me 失敗時要不要把人登出：
 *   沒有租戶（403 no_tenant）→ 不管怎麼登入的都進不來，登出；
 *   有租戶但沒有員工列（404）→ 只登出 Google 登入的；用密碼登入的平台帳號本來就允許沒有員工列。
 */
export function shouldRejectAccount(err: unknown, session: Session): boolean {
  if ((err as { code?: string } | null)?.code === "no_tenant") return true;
  return isGoogleSession(session) && isNotEmployee(err);
}

const NOTICE_KEY = "aster:login-notice";

/** 登出前留給登入頁顯示的說明（sessionStorage，只認得下面兩句，看一次就清掉）。 */
export function setLoginNotice(message: string): void {
  try {
    window.sessionStorage.setItem(NOTICE_KEY, message);
  } catch {
    /* 無痕模式等：忽略 */
  }
}

export function takeLoginNotice(): string | null {
  try {
    const message = window.sessionStorage.getItem(NOTICE_KEY);
    window.sessionStorage.removeItem(NOTICE_KEY);
    return message === GOOGLE_NOT_EMPLOYEE || message === GOOGLE_FAILED ? message : null;
  } catch {
    return null;
  }
}

/** 非員工：留下說明並登出這台裝置；登出後各頁自己會導去 /login。 */
export async function rejectAccount(): Promise<void> {
  setLoginNotice(GOOGLE_NOT_EMPLOYEE);
  await getSupabaseBrowser()
    .auth.signOut({ scope: "local" })
    .catch(() => undefined);
}

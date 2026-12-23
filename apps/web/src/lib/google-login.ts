/**
 * Google 登入（2026-12-24；預設關）。`NEXT_PUBLIC_GOOGLE_LOGIN=true` 才顯示按鈕。
 * 只有已存在的員工帳號進得來：Google 回來後問 GET /me，沒有租戶（403 no_tenant）或沒有員工列（404）→ 登出並說明。
 * `NEXT_PUBLIC_GOOGLE_LOGIN_DOMAINS`（選用，逗號分隔）只在登入頁擋網域；沒設＝不限制（員工多用 gmail）。
 */
export function googleLoginEnabled(flag: string | undefined): boolean {
  return flag === "true" || flag === "1";
}

export function domainAllowed(email: string | null | undefined, domains: string | undefined): boolean {
  const list = (domains ?? "")
    .split(",")
    .map((d) => d.trim().replace(/^@/, "").toLowerCase())
    .filter(Boolean);
  if (list.length === 0) return true;
  const domain = (email ?? "").toLowerCase().split("@").pop() ?? "";
  return !!email && list.includes(domain);
}

/** 登入完要回到的登入頁網址（帶 google=1，登入頁據此檢查是不是員工；next 之後仍由 safeNextPath 驗）。 */
export function googleRedirectTo(origin: string, next: string): string {
  return `${origin}/login?${new URLSearchParams({ google: "1", next }).toString()}`;
}

export const GOOGLE_NOT_EMPLOYEE = "這個 Google 帳號不是公司員工帳號。請改用 HR 登記的 Email 登入，或請 HR 確認你的登入 Email。";
export const GOOGLE_DOMAIN_BLOCKED = "公司不允許用這個網域的 Google 帳號登入，請改用公司指定的帳號。";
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

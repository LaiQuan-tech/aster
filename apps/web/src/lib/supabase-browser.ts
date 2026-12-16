"use client";

import { AuthClient, type GoTrueClient } from "@supabase/auth-js";

/**
 * Browser-side Supabase auth client (singleton).
 *
 * Employee accounts are created by HR in the back office; the ESS uses
 * email+password sign-in via Supabase Auth. The session is persisted and the
 * access token auto-refreshed so apiClient can read a fresh token on every call.
 *
 * 只載入 auth-js（不載整包 supabase-js：Postgrest／Realtime／Functions／Storage 全站用不到，
 * 每頁省約 30 KB gz）。Storage 只有兩處簽名網址上傳，用到時才 dynamic import（見 uploadToSignedUrl）。
 *
 * 相容性（勿改）：以下設定逐項照 supabase-js 2.x `createClient()` 內部 `_initSupabaseAuthClient` 的組法，
 * 讓已登入使用者的 localStorage session 原樣沿用、不會被登出：
 *   - storageKey = `sb-<網址主機名第一段>-auth-token`（supabase-js 的預設值）
 *   - url = `<SUPABASE_URL>/auth/v1`、headers 帶 apikey 與 `Authorization: Bearer <anon>`
 *   - persistSession／autoRefreshToken／detectSessionInUrl = true、flowType = implicit
 * 新舊兩邊讀同一份 session（含 token refresh）的證據見 lib/__tests__/supabase-browser.test.ts。
 */
const SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL ?? "";
const SUPABASE_ANON_KEY = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ?? "";

/** supabase-js 的 validateSupabaseUrl：去空白、補結尾斜線。 */
function baseUrlOf(supabaseUrl: string): URL {
  const trimmed = supabaseUrl.trim();
  if (!trimmed) throw new Error("supabaseUrl is required.");
  if (!/^https?:\/\//i.test(trimmed)) throw new Error("Invalid supabaseUrl: Must be a valid HTTP or HTTPS URL.");
  return new URL(trimmed.endsWith("/") ? trimmed : `${trimmed}/`);
}

/** supabase-js 預設的 localStorage key（`sb-<project-ref>-auth-token`）。 */
export function supabaseStorageKey(supabaseUrl: string): string {
  return `sb-${baseUrlOf(supabaseUrl).hostname.split(".")[0]}-auth-token`;
}

/** 與 supabase-js createClient() 內 auth client 相同的建構參數。 */
export function authClientOptions(supabaseUrl: string, anonKey: string) {
  if (!anonKey) throw new Error("supabaseKey is required.");
  return {
    url: new URL("auth/v1", baseUrlOf(supabaseUrl)).href,
    headers: { Authorization: `Bearer ${anonKey}`, apikey: `${anonKey}` },
    storageKey: supabaseStorageKey(supabaseUrl),
    autoRefreshToken: true,
    persistSession: true,
    detectSessionInUrl: true,
    flowType: "implicit" as const,
    hasCustomAuthorizationHeader: false,
  };
}

export interface SupabaseBrowser {
  auth: GoTrueClient;
}

let client: SupabaseBrowser | null = null;

export function getSupabaseBrowser(): SupabaseBrowser {
  if (client) return client;
  client = { auth: new AuthClient(authClientOptions(SUPABASE_URL, SUPABASE_ANON_KEY)) };
  return client;
}

/**
 * 簽名網址直傳 Storage（等同 supabase-js `storage.from(bucket).uploadToSignedUrl(...)`）。
 * storage-js 只在真的要上傳時才載入。請求一樣帶 apikey 與「目前登入者的 access token（沒有就用 anon）」，
 * 與 supabase-js 的 fetchWithAuth 相同。
 */
export async function uploadToSignedUrl(
  bucket: string,
  path: string,
  token: string,
  body: File | Blob,
  options: { contentType?: string },
): Promise<{ error: { message: string } | null }> {
  const { StorageClient } = await import("@supabase/storage-js");
  const auth = getSupabaseBrowser().auth;
  const fetchWithAuth: typeof fetch = async (input, init) => {
    const { data } = await auth.getSession();
    const accessToken = data.session?.access_token ?? SUPABASE_ANON_KEY;
    const headers = new Headers(init?.headers);
    if (!headers.has("apikey")) headers.set("apikey", SUPABASE_ANON_KEY);
    if (!headers.has("Authorization")) headers.set("Authorization", `Bearer ${accessToken}`);
    return fetch(input, { ...init, headers });
  };
  const storage = new StorageClient(new URL("storage/v1", baseUrlOf(SUPABASE_URL)).href, {}, fetchWithAuth);
  const { error } = await storage.from(bucket).uploadToSignedUrl(path, token, body, options);
  return { error: error ? { message: error.message } : null };
}

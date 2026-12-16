/**
 * 登入 session 相容性：根 layout 從整包 supabase-js 換成只用 auth-js 之後，
 * 已登入使用者 localStorage 裡的 session 必須原樣讀得到（不能被登出），token refresh 的請求與寫回也要一致。
 *
 * 作法：同一份假 localStorage／假 fetch 底下，拿「舊：supabase-js createClient().auth」與
 * 「新：new AuthClient(authClientOptions(...))」互相讀寫比對。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createClient } from "@supabase/supabase-js";
import { AuthClient, type GoTrueClient } from "@supabase/auth-js";
import { authClientOptions, supabaseStorageKey } from "../supabase-browser";

const URL_ = "https://abcdefghijklmnop.supabase.co";
const ANON = "anon-key-for-test";
const KEY = "sb-abcdefghijklmnop-auth-token";

function b64url(o: unknown) {
  return Buffer.from(JSON.stringify(o)).toString("base64url");
}
function jwt(sub: string, exp: number) {
  return `${b64url({ alg: "HS256", typ: "JWT" })}.${b64url({ sub, exp, aud: "authenticated", role: "authenticated" })}.sig`;
}
const user = { id: "u-1", aud: "authenticated", role: "authenticated", email: "a@example.test", app_metadata: {}, user_metadata: {}, created_at: "2026-01-01T00:00:00Z" };
function tokenResponse(tag: string, expiresIn = 3600) {
  const exp = Math.floor(Date.now() / 1000) + expiresIn;
  return { access_token: jwt(`u-1`, exp) + tag, token_type: "bearer", expires_in: expiresIn, expires_at: exp, refresh_token: `refresh-${tag}`, user };
}

let store: Map<string, string>;
let calls: { url: string; method: string; body: string | null; headers: Record<string, string> }[];
let respond: (url: string) => unknown;

function headersObj(h: HeadersInit | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  new Headers(h).forEach((v, k) => (out[k] = v));
  return out;
}

const clients: { stopAutoRefresh: () => Promise<void> | void }[] = [];
function oldAuth() {
  const c = createClient(URL_, ANON, { auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true } }).auth;
  clients.push(c);
  return c;
}
function newAuth() {
  const c = new AuthClient(authClientOptions(URL_, ANON));
  clients.push(c);
  return c;
}

beforeEach(() => {
  store = new Map();
  calls = [];
  respond = () => ({});
  const listeners = { addEventListener() {}, removeEventListener() {} };
  vi.stubGlobal("window", { ...listeners, location: { href: "https://hr.example.test/ess", hash: "", search: "" } });
  vi.stubGlobal("document", { ...listeners, visibilityState: "visible" });
  vi.stubGlobal("BroadcastChannel", undefined);
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
    setItem: (k: string, v: string) => void store.set(k, String(v)),
    removeItem: (k: string) => void store.delete(k),
    clear: () => store.clear(),
    key: (i: number) => [...store.keys()][i] ?? null,
    get length() {
      return store.size;
    },
  });
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    calls.push({ url, method: init?.method ?? "GET", body: typeof init?.body === "string" ? init.body : null, headers: headersObj(init?.headers) });
    return new Response(JSON.stringify(respond(url)), { status: 200, headers: { "content-type": "application/json" } });
  });
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(async () => {
  for (const c of clients.splice(0)) await c.stopAutoRefresh();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("supabase-browser：auth-js 設定與 supabase-js createClient 相同", () => {
  it("storageKey 沿用 supabase-js 預設 sb-<project-ref>-auth-token", () => {
    expect(supabaseStorageKey(URL_)).toBe(KEY);
    expect(supabaseStorageKey(`${URL_}/`)).toBe(KEY);
    const o = oldAuth() as unknown as Record<string, unknown>;
    const n = newAuth() as unknown as Record<string, unknown>;
    for (const k of ["storageKey", "url", "persistSession", "autoRefreshToken", "detectSessionInUrl", "flowType", "hasCustomAuthorizationHeader"]) {
      expect(n[k], k).toEqual(o[k]);
    }
    expect(n.storageKey).toBe(KEY);
    const oh = o.headers as Record<string, string>;
    const nh = n.headers as Record<string, string>;
    expect(nh.apikey).toBe(oh.apikey);
    expect(nh.Authorization).toBe(oh.Authorization);
  });

  it("舊版（supabase-js）登入後寫的 session，新版（auth-js）讀得到同一份", async () => {
    respond = () => tokenResponse("A");
    const o = oldAuth();
    const { error } = await o.signInWithPassword({ email: "a@example.test", password: "pw" });
    expect(error).toBeNull();
    const signIn = calls.find((c) => c.url.includes("/token?grant_type=password"))!;
    expect(signIn.url).toBe(`${URL_}/auth/v1/token?grant_type=password`);
    expect([...store.keys()]).toEqual([KEY]);
    const raw = store.get(KEY);

    calls = [];
    const n = newAuth();
    const { data } = await n.getSession();
    expect(data.session?.access_token).toBe(JSON.parse(raw!).access_token);
    expect(data.session?.refresh_token).toBe("refresh-A");
    expect(data.session?.user.id).toBe("u-1");
    expect(calls).toEqual([]); // 未過期：純讀 localStorage，不打網路
    expect(store.get(KEY)).toBe(raw); // 不改寫
  });

  it("新版登入寫的 session，舊版也讀得到（雙向相容，回退部署也不會登出）", async () => {
    respond = () => tokenResponse("B");
    const n = newAuth();
    await n.signInWithPassword({ email: "a@example.test", password: "pw" });
    const signIn = calls.find((c) => c.url.includes("grant_type=password"))!;
    expect(signIn.url).toBe(`${URL_}/auth/v1/token?grant_type=password`);
    expect(signIn.headers.apikey).toBe(ANON);
    const raw = store.get(KEY)!;
    const o = oldAuth();
    const { data } = await o.getSession();
    expect(data.session?.access_token).toBe(JSON.parse(raw).access_token);
    expect(data.session?.refresh_token).toBe("refresh-B");
  });

  it("token 過期時，新舊兩邊送出相同的 refresh 請求、寫回相同的 session", async () => {
    const past = Math.floor(Date.now() / 1000) - 60;
    const expired = JSON.stringify({ ...tokenResponse("OLD"), access_token: jwt("u-1", past), expires_at: past, expires_in: -60 });
    const refreshed = tokenResponse("NEW");
    respond = (url) => (url.includes("grant_type=refresh_token") ? refreshed : {});

    const run = async (make: () => GoTrueClient) => {
      store.clear();
      store.set(KEY, expired);
      calls = [];
      const c = make();
      const { data } = await c.getSession();
      const req = calls.filter((x) => x.url.includes("grant_type=refresh_token"));
      return { token: data.session?.access_token, req: req.map((r) => ({ url: r.url, method: r.method, body: r.body, apikey: r.headers.apikey })), saved: JSON.parse(store.get(KEY)!) };
    };
    const a = await run(() => oldAuth() as unknown as GoTrueClient);
    const b = await run(newAuth);
    expect(a.req).toHaveLength(1);
    expect(a.req[0].url).toBe(`${URL_}/auth/v1/token?grant_type=refresh_token`);
    expect(JSON.parse(a.req[0].body!)).toEqual({ refresh_token: "refresh-OLD" });
    expect(b.req).toEqual(a.req);
    expect(a.token).toBe(refreshed.access_token);
    expect(b.token).toBe(a.token);
    expect(b.saved).toEqual(a.saved);
    expect(b.saved.refresh_token).toBe("refresh-NEW");
  });

  it("簽名網址上傳：網址與帶的 apikey／Authorization 和 supabase-js storage 相同", async () => {
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", URL_);
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_ANON_KEY", ANON);
    vi.resetModules();
    const mod = await import("../supabase-browser");
    respond = (url) => (url.includes("grant_type=password") ? tokenResponse("U") : { Key: "bucket/p/file.pdf" });
    await mod.getSupabaseBrowser().auth.signInWithPassword({ email: "a@example.test", password: "pw" });
    clients.push(mod.getSupabaseBrowser().auth);
    const file = new File([new Uint8Array([1, 2, 3])], "a.pdf", { type: "application/pdf" });

    calls = [];
    const r1 = await mod.uploadToSignedUrl("docs", "p/file.pdf", "tok", file, { contentType: "application/pdf" });
    const mine = calls.filter((c) => c.url.includes("/storage/v1/"));

    calls = [];
    const legacy = createClient(URL_, ANON);
    clients.push(legacy.auth);
    const r2 = await legacy.storage.from("docs").uploadToSignedUrl("p/file.pdf", "tok", file, { contentType: "application/pdf" });
    const theirs = calls.filter((c) => c.url.includes("/storage/v1/"));

    expect(r1.error).toBeNull();
    expect(r2.error).toBeNull();
    expect(mine).toHaveLength(1);
    expect(mine[0].url).toBe(theirs[0].url);
    expect(mine[0].method).toBe(theirs[0].method);
    expect(mine[0].headers.apikey).toBe(theirs[0].headers.apikey);
    expect(mine[0].headers.authorization).toBe(theirs[0].headers.authorization);
    expect(mine[0].headers.authorization).toBe(`Bearer ${JSON.parse(store.get(KEY)!).access_token}`);
    expect(mine[0].headers["x-upsert"]).toBe(theirs[0].headers["x-upsert"]);
  });
});

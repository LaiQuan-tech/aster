"use client";

/**
 * ESS 共用頁框（由 app/ess/layout.tsx 掛，包住所有 /ess/** 頁面）。
 *
 * - 手機（<lg）：頂部列（返回鍵／頁標題／登入者姓名／後台 pill）＋固定底部分頁列
 *   「打卡・請假・（簽核）・通知・更多」，內容區 `.pb-tabbar` 預留底列高度。
 *   頁標題預設照路由表；頁面可用 `useEssPageTitle`（components/ess-page-title.tsx）依頁內狀態覆寫，
 *   例如 /ess/requests 依申請種類顯示「補卡申請」（2026-10-12）。
 * - 桌機（lg+）：頂部列左 appName、中同一組項目水平導覽、右「姓名」＋「後台」＋「登出」；無底列。
 * - 右上角：姓名（/me 回來才顯示，點了進「更多」的帳號卡）一律顯示；「後台」只給
 *   isAdmin（hr_admin／platform_admin／accountant，lib/roles.ts）的帳號，一般員工看不到。
 * - 頁面 gate：依 routeForPath(pathname).key 對 /me 的 essTabs 判斷，一律 optimistic
 *   （/me 未回先渲染），確定不允許才換成「此帳號未開放此功能」。home／更多／公告不 gate。
 * - 徽章：簽核＝待簽申請單＋（老闆）待決定的遲到說明（lib/ess-badges.ts；紅色，99+；後台 AdminShell 仍只算
 *   申請單）、通知＝未讀數（API 沒回就不顯示）。
 * - ToastProvider 放在這裡，頁面用 useToast()。
 * - 所有共用資料走 useEssState()（模組層快取），換頁不重打 /me／branding。
 */
import { useCallback, useState, type CSSProperties, type ReactNode } from "react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { getSupabaseBrowser } from "@/lib/supabase-browser";
import { approvalsBadgeCount } from "@/lib/ess-badges";
import { resolveEssHeaderTitle, type EssTitleOverride } from "@/lib/ess-page-title";
import { resetEssState, useEssState } from "@/lib/ess-state";
import {
  ALWAYS_VISIBLE_TAB_KEYS,
  bottomTabs,
  isBottomRootPath,
  isEssTabModuleEnabled,
  parentPathFor,
  routeForPath,
  type BottomTab,
  type BottomTabKey,
} from "@/lib/ess-tabs";
import { Button, buttonClass, Icon, ToastProvider, type IconName } from "@/components/ess-ui";
import { EssPageTitleContext } from "@/components/ess-page-title";

const DEFAULT_APP_NAME = "亞斯特設計顧問 數位化系統";

const TAB_ICON: Partial<Record<BottomTabKey, IconName>> = {
  home: "stamp",
  requests: "leave",
  approvals: "check",
  notifications: "bell",
  more: "more",
};

/** iOS 的 tinted 按鈕：品牌色字＋12% 品牌色底（取代原本的品牌色外框）。 */
const TINT_PILL: CSSProperties = {
  color: "var(--brand)",
  backgroundColor: "color-mix(in srgb, var(--brand) 12%, white)",
};

function fmtBadge(n: number): string {
  return n > 99 ? "99+" : String(n);
}

function Badge({ count, label, inline }: { count: number; label: string; inline?: boolean }) {
  if (count <= 0) return null;
  return (
    <span
      className={
        inline
          ? "ml-1.5 inline-flex min-w-[1.25rem] items-center justify-center rounded-full bg-[var(--ios-red)] px-1.5 text-xs font-semibold leading-5 text-white"
          : "absolute -right-2 -top-1 inline-flex min-w-[1.125rem] items-center justify-center rounded-full bg-[var(--ios-red)] px-1 text-[10px] font-semibold leading-[1.125rem] text-white"
      }
      aria-label={`${count} ${label}`}
    >
      {fmtBadge(count)}
    </span>
  );
}

/** 登出：清共用快取 → Supabase signOut → /login。給 shell（桌機）與「更多」頁共用。 */
export async function essLogout(router: { replace: (href: string) => void }) {
  resetEssState();
  try {
    await getSupabaseBrowser().auth.signOut();
  } finally {
    router.replace("/login");
  }
}

function GatePanel() {
  return (
    <div className="flex min-h-[50dvh] flex-col items-center justify-center gap-4 p-6 text-center">
      <h1 className="text-[22px] font-bold tracking-tight text-gray-900">此帳號未開放此功能</h1>
      <p className="text-gray-500">請聯絡人資調整可用功能，或返回打卡首頁。</p>
      <Link href="/ess" className={buttonClass("primary", "md")} style={{ backgroundColor: "var(--brand)" }}>
        回首頁
      </Link>
    </div>
  );
}

export function EssShell({ children }: { children: ReactNode }) {
  const pathname = usePathname() ?? "/ess";
  const router = useRouter();
  const state = useEssState();
  const [loggingOut, setLoggingOut] = useState(false);
  // 頁面覆寫的頂部列標題（useEssPageTitle 設定；綁 pathname，見 lib/ess-page-title.ts）。
  const [titleOverride, setTitleOverride] = useState<EssTitleOverride | null>(null);

  const route = routeForPath(pathname);
  const tabs = bottomTabs({
    essTabs: state.essTabs,
    isManager: state.isManager,
    pendingApprovals: state.pendingApprovals,
    isBoss: state.isBoss,
  });

  // active：home 精準 /ess，其餘 prefix；不在底列上的路徑（含 /ess/more 與未知）全算「更多」。
  const routeKey: BottomTabKey = route.key ?? "more";
  const activeKey: BottomTabKey = tabs.some((t) => t.key === routeKey) ? routeKey : "more";

  // gate：optimistic——只有 /me 已回（essTabs 是陣列）且明確不含這個 key 才擋。
  // 模組開關（2026-11-05 公務車）：features 已回且該分頁的模組沒開 → 一樣擋（features 未回前不擋，避免閃一下）。
  const gated =
    route.key !== null &&
    !ALWAYS_VISIBLE_TAB_KEYS.has(route.key) &&
    ((state.essTabs !== null && !state.essTabs.includes(route.key)) ||
      (state.loaded && !isEssTabModuleEnabled(route.key, state.features)));

  const appName = state.branding?.appName ?? DEFAULT_APP_NAME;
  const userName = state.me?.name?.trim() ?? "";
  const { title, isAppName: isHomeTitle } = resolveEssHeaderTitle({
    pathname,
    override: titleOverride,
    routeTitle: route.title,
    appName,
  });
  const showBack = !isBottomRootPath(pathname);
  const brandStyle = state.branding?.primaryColor
    ? ({ ["--brand" as string]: state.branding.primaryColor } as CSSProperties)
    : undefined;

  const onLogout = useCallback(async () => {
    setLoggingOut(true);
    await essLogout(router);
  }, [router]);

  const badgeFor = (key: BottomTabKey, inline = false) => {
    if (key === "approvals") return <Badge count={approvalsBadgeCount(state)} label="件待簽核" inline={inline} />;
    if (key === "notifications") return <Badge count={state.unreadNotifications} label="則未讀通知" inline={inline} />;
    return null;
  };

  const desktopTab = (tab: BottomTab) => {
    const active = tab.key === activeKey;
    return (
      <Link
        key={tab.key}
        href={tab.href}
        aria-current={active ? "page" : undefined}
        className={`inline-flex items-center whitespace-nowrap rounded-[8px] px-3.5 py-1.5 text-sm font-medium transition-all duration-200 ease-out ${
          active
            ? "bg-white text-gray-900 shadow-[0_1px_3px_rgba(0,0,0,0.12),0_1px_1px_rgba(0,0,0,0.04)]"
            : "text-gray-600 hover:text-gray-900"
        }`}
      >
        {tab.label}
        {badgeFor(tab.key, true)}
      </Link>
    );
  };

  return (
    <div style={brandStyle} className="ess-shell min-h-dvh">
      <ToastProvider>
        <header className="ios-glass no-print safe-t sticky top-0 z-40 border-b border-black/[0.08]">
          {/* 手機頂部列 */}
          <div className="flex h-12 items-center gap-2 px-2 lg:hidden">
            <div className="flex min-w-12 shrink-0 items-center">
              {showBack && (
                <button
                  type="button"
                  onClick={() => router.push(parentPathFor(pathname))}
                  aria-label="返回"
                  className="-ml-1 flex h-11 w-11 items-center justify-center rounded-full transition-opacity active:opacity-50"
                  style={{ color: "var(--brand)" }}
                >
                  <Icon name="back" className="h-6 w-6" />
                </button>
              )}
            </div>
            <h1
              className={`min-w-0 flex-1 truncate text-center text-[17px] font-semibold tracking-tight ${
                isHomeTitle ? "" : "text-gray-900"
              }`}
              style={isHomeTitle ? { color: "var(--brand)" } : undefined}
            >
              {title}
            </h1>
            <div className="flex min-w-12 shrink-0 items-center justify-end gap-1.5">
              {userName && (
                <Link
                  href="/ess/more"
                  className="max-w-[4.5rem] truncate text-sm font-medium text-gray-700"
                  aria-label={`我的帳號：${userName}`}
                >
                  {userName}
                </Link>
              )}
              {state.isAdmin && (
                <Link
                  href="/admin"
                  className="rounded-full px-2.5 py-1 text-xs font-semibold"
                  style={TINT_PILL}
                >
                  後台
                </Link>
              )}
            </div>
          </div>

          {/* 桌機頂部導覽 */}
          <div className="mx-auto hidden h-[60px] max-w-6xl items-center gap-4 px-4 lg:flex">
            <Link href="/ess" className="min-w-0 shrink-0 truncate text-[17px] font-semibold tracking-tight" style={{ color: "var(--brand)" }}>
              {appName}
            </Link>
            <nav
              className="flex min-w-0 flex-1 justify-center"
              aria-label="員工功能切換"
            >
              <div className="inline-flex max-w-full flex-wrap justify-center gap-0.5 rounded-[10px] bg-black/[0.06] p-[3px]">
                {tabs.map(desktopTab)}
              </div>
            </nav>
            <div className="flex shrink-0 items-center gap-2">
              {userName && (
                <Link
                  href="/ess/more"
                  className="max-w-[10rem] truncate text-sm font-medium text-gray-700 hover:underline"
                  aria-label={`我的帳號：${userName}`}
                >
                  {userName}
                </Link>
              )}
              {state.isAdmin && (
                <Link
                  href="/admin"
                  className="rounded-full px-3 py-1.5 text-sm font-semibold transition-[filter] hover:brightness-95"
                  style={TINT_PILL}
                >
                  後台
                </Link>
              )}
              <Button variant="ghost" size="sm" onClick={onLogout} loading={loggingOut}>
                登出
              </Button>
            </div>
          </div>
        </header>

        <EssPageTitleContext.Provider value={setTitleOverride}>
          <main
            className={`pb-tabbar mx-auto w-full px-3 pt-4 sm:px-4 ${route.wide ? "max-w-6xl" : "max-w-3xl"}`}
          >
            {gated ? <GatePanel /> : children}
          </main>
        </EssPageTitleContext.Provider>

        {/* 手機底部分頁列 */}
        <nav
          className="ios-glass no-print safe-b fixed inset-x-0 bottom-0 z-40 border-t border-black/[0.1] lg:hidden"
          aria-label="員工功能切換"
        >
          <ul className="flex items-stretch">
            {tabs.map((tab) => {
              const active = tab.key === activeKey;
              return (
                <li key={tab.key} className="min-w-0 flex-1">
                  <Link
                    href={tab.href}
                    aria-current={active ? "page" : undefined}
                    className={`flex min-h-14 flex-col items-center justify-center gap-0.5 px-1 pb-1 pt-1.5 text-[11px] font-medium transition-colors duration-200 ${
                      active ? "" : "text-gray-500"
                    }`}
                    style={active ? { color: "var(--brand)" } : undefined}
                  >
                    <span className="relative">
                      <Icon name={TAB_ICON[tab.key] ?? "more"} className="h-6 w-6" />
                      {badgeFor(tab.key)}
                    </span>
                    <span className="truncate">{tab.label}</span>
                  </Link>
                </li>
              );
            })}
          </ul>
        </nav>
      </ToastProvider>
    </div>
  );
}

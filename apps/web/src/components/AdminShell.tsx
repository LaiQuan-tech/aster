"use client";

/**
 * 後台共用頁框（由 app/admin/layout.tsx 掛，包住所有 /admin 底下的頁面）。
 *
 * - 桌機（md+）：左側固定側欄列該角色可見的分區（lib/admin-nav.ts 的 navItemsFor，HR 是全部 7 個，平台管理員再加「集團總覽」），
 *   每個分區可折疊展開子選項（＝原內容區頂部的分頁，2026-12-27 業主指定移入左選單）；目前所在分區自動展開、
 *   目前分頁高亮，有 children 的分頁在展開時再列一層子分頁。折疊狀態存 localStorage。
 *   內容區頂部不再畫分頁列（與左選單重複）；手機版保留頂部橫捲分頁列（抽屜只有分區，靠分頁列切換）。
 * - 手機（<md）：頂列「漢堡／頁標題／員工端」＋橫捲 tab 列（＋子分頁列）；漢堡開 BottomSheet
 *   抽屜列同一份清單，pathname 一變就自動關。
 * - 頁首（h1／desc／返回鍵）由這裡依路由表畫，頁面本身不再放 PageHeader；detail 頁
 *   （/admin/projects/[id] 等）的 h1 用 detail.title，動態標題由頁面的 DetailHeading 補。
 *   首頁（title ""）不畫頁首。
 * - 隱藏模組（features.adminModules）未啟用的分頁不列在 tab 列；直開網址仍可用，該 tab 會被
 *   塞回列上並標「未啟用」。
 * - 角色範圍（W4，2026-09-23）：會計（employees.role='accountant'）的側欄只列開放的分區、
 *   分頁列只列開放的分頁（lib/admin-nav.ts 的 roleNavOf／sectionsForRole／tabsForSection；
 *   範圍可在「設定 → 進階功能 → 會計可用範圍」調整）。直開未開放的網址（2026-09-23 驗收修正）：
 *   isAdminPathAllowed 回 false 就不渲染 children，改畫整頁「此頁未開放給會計」（HR 限定頁，例如獎金分潤，
 *   改說「此頁僅限 HR／管理者」，見 offLimitsCopy）＋回首頁——以前照常
 *   渲染該頁，結果是 403 toast＋空殼頁（bonus-runs）或整頁正常（payroll）。HR／平台管理員不受影響
 *   （隱藏模組直開網址仍可用）。真正的防線仍在 API（requireFinance／requireHrAdmin），這裡只是
 *   導覽層守門，別把它當安全邊界。
 * - 共用資料（appName／features／待簽筆數）走 useEssState()（模組層快取，換頁不重打）；
 *   ToastProvider 在最外層，頁面用 useToast()。
 * - 「出勤與簽核」的待簽筆數：側欄與「簽核」分頁都有。側欄那個只在點進去就是簽核頁時才畫（看不到簽核的角色不顯示）。
 * - 「出勤與簽核」的「打卡紀錄」分頁徽章「尚未決定 N」（2026-11-09 遲到說明併入打卡紀錄）：只在這個分區、且
 *   GET /late-reports?period=本月&decision=undecided 回 canDecide（老闆）時顯示；N＝本月還能決定的筆數
 *   （排除自己的、已鎖定的，規則同 lib/ess-badges.ts）。決定後 late-bits 廣播 LATE_REPORTS_CHANGED_EVENT → 重抓。
 * - 保留 `admin-shell` class：globals.css 的手機表格 min-width 與列印隱藏 aside/header 都靠它。
 */
import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import type { Me } from "@/lib/admin-api";
import { useEssState } from "@/lib/ess-state";
import {
  ADMIN_TABS,
  activeNavKey,
  adminModulesOf,
  canSeeGroupOverviewOf,
  isAdminPathAllowed,
  canSeeGroupFinancialsOf,
  isModuleEnabled,
  navItemsFor,
  offLimitsCopy,
  queryTabFor,
  resolveAdminPath,
  roleNavOf,
  subTabsFor,
  tabsForSection,
  type AdminIconName,
  type AdminModulesConfig,
  type AdminNavItem,
  type AdminSubTab,
  type AdminTab,
  type RoleNavConfig,
} from "@/lib/admin-nav";
import { BottomSheet, Button, Icon, Pill, ToastProvider } from "@/components/ess-ui";
import { essLogout } from "@/components/EssShell";
import { getLateReports } from "@/lib/late-reports-api";
import { countPendingLateReports } from "@/lib/ess-badges";
import { LATE_REPORTS_CHANGED_EVENT, periodOf } from "@/lib/late-reason";
import { CompanyScopeBadge, CompanySwitcher } from "@/components/CompanySwitcher";
import { isCompanyScopedPath, startCompanyScope, useCompanyScope, waitsForCompanyScope } from "@/lib/company-scope";

/** 後台使用說明書（靜態站，aster-admin-guide 專案）。 */
const ADMIN_GUIDE_URL = "https://aster-admin-guide.vercel.app"

const DEFAULT_APP_NAME = "亞斯特設計顧問 數位化系統";

/* ------------------------------------------------------------- icons --- */

/** 側欄各項的 inline SVG 路徑（24×24、stroke＝currentColor）；首頁的分區入口也用這組。 */
export const ADMIN_ICONS: Record<AdminIconName, ReactNode> = {
  home: (
    <>
      <path d="M3 11l9-8 9 8" />
      <path d="M5 10v10h14V10" />
      <path d="M10 20v-6h4v6" />
    </>
  ),
  groupOverview: (
    <>
      <path d="M4 21V5a1 1 0 0 1 1-1h8a1 1 0 0 1 1 1v16" />
      <path d="M14 10h5a1 1 0 0 1 1 1v10" />
      <path d="M2 21h20" />
      <path d="M8 8h2M8 12h2M8 16h2" />
    </>
  ),
  finance: (
    <>
      <rect x="3" y="7" width="18" height="13" rx="2" />
      <path d="M8 7V5a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
      <path d="M3 12h18" />
    </>
  ),
  attendanceApprovals: (
    <>
      <rect x="5" y="4" width="14" height="17" rx="2" />
      <path d="M9 4V3h6v1" />
      <path d="M9 13l2 2 4-4" />
    </>
  ),
  peoplePayroll: (
    <>
      <circle cx="9" cy="8" r="3.5" />
      <path d="M2.5 20a6.5 6.5 0 0 1 13 0" />
      <path d="M16 4.5a3.5 3.5 0 0 1 0 7" />
      <path d="M21.5 20a6.5 6.5 0 0 0-4.5-6.2" />
    </>
  ),
  announce: (
    <>
      <path d="M3 10v4a1 1 0 0 0 1 1h3l6 4V5L7 9H4a1 1 0 0 0-1 1z" />
      <path d="M17 9a4 4 0 0 1 0 6" />
    </>
  ),
  settings: (
    <>
      <path d="M4 6h10M18 6h2M4 12h2M10 12h10M4 18h10M18 18h2" />
      <circle cx="16" cy="6" r="2" />
      <circle cx="8" cy="12" r="2" />
      <circle cx="16" cy="18" r="2" />
    </>
  ),
  system: (
    <>
      <ellipse cx="12" cy="5" rx="8" ry="3" />
      <path d="M4 5v14c0 1.7 3.6 3 8 3s8-1.3 8-3V5" />
      <path d="M4 12c0 1.7 3.6 3 8 3s8-1.3 8-3" />
    </>
  ),
};

/** 分區圖示（傳 className 時請自帶尺寸，預設 h-5 w-5）。 */
export function SectionIcon({ name, className = "h-5 w-5" }: { name: AdminIconName; className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
      focusable="false"
    >
      {ADMIN_ICONS[name]}
    </svg>
  );
}

function MenuIcon({ className = "h-6 w-6" }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
      focusable="false"
    >
      <path d="M4 7h16M4 12h16M4 17h16" />
    </svg>
  );
}

function ChevronIcon({ open, className = "h-4 w-4" }: { open: boolean; className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round"
      className={`${className} transition-transform ${open ? "rotate-90" : ""}`} aria-hidden="true" focusable="false">
      <path d="M9 6l6 6-6 6" />
    </svg>
  );
}

/** 桌機側欄折疊狀態的 localStorage key（存展開中的分區 key 陣列）。 */
const NAV_OPEN_KEY = "aster-admin-nav-open";

/* ------------------------------------------------------------- parts --- */

function Badge({ count, label, className = "" }: { count: number; label: string; className?: string }) {
  if (count <= 0) return null;
  return (
    <span
      className={`inline-flex min-w-[1.25rem] items-center justify-center rounded-full bg-red-500 px-1.5 text-xs font-semibold leading-5 text-white ${className}`}
      aria-label={`${count} ${label}`}
    >
      {count > 99 ? "99+" : String(count)}
    </span>
  );
}

/** 「出勤與簽核」分區的 href 是這頁＝這個角色看得到簽核（sectionsForRole 會把 href 換成第一個可見分頁）。 */
const APPROVALS_HREF = "/admin/approvals";

/** iOS tinted 按鈕：品牌色字＋12% 品牌色底（原本是品牌色外框；名稱沿用）。 */
const BRAND_OUTLINE: CSSProperties = {
  borderColor: "transparent",
  color: "var(--brand)",
  backgroundColor: "color-mix(in srgb, var(--brand) 12%, white)",
};

/** iPad 側欄／子分頁選中態：品牌色字／圖示＋12% 品牌色淡底（不再是品牌色實心底＋白字）。 */
const SIDEBAR_ACTIVE: CSSProperties = {
  color: "var(--brand)",
  backgroundColor: "color-mix(in srgb, var(--brand) 12%, transparent)",
};

/** 分區分頁列（桌機在內容區頁首、手機在頂列）；detail 頁父分頁算 active；未啟用模組標「未啟用」。 */
/**
 * `allowedTabKeys` null＝不限縮（HR／平台管理員）；有值時不在集合裡的分頁只會因為
 * 「直開網址」才被 tabsForSection 的 includeTab 塞回列上，標「未開放給會計」。
 * `restricted`＝登入者是受限角色（會計，roleNav 不為 null）：HR 限定（hrOnly）的分頁同樣只會因為直開網址
 * 才出現在列上，標「僅限 HR／管理者」（不是「未開放給會計」——那暗示請 HR 勾選就能開）。
 */
/** 本月老闆還能決定的遲到說明筆數（只在 enabled＝分頁列有「打卡紀錄」時抓；不是老闆或失敗＝0）。 */
function useMonthLateUndecided(enabled: boolean): number {
  const [count, setCount] = useState(0);
  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    const load = () => {
      getLateReports({ period: periodOf(), decision: "undecided" })
        .then((res) => {
          if (!cancelled) setCount(countPendingLateReports({ ...res, lateReports: res.lateReports.filter((r) => !r.own) }, null));
        })
        .catch(() => !cancelled && setCount(0));
    };
    load();
    window.addEventListener(LATE_REPORTS_CHANGED_EVENT, load);
    return () => {
      cancelled = true;
      window.removeEventListener(LATE_REPORTS_CHANGED_EVENT, load);
    };
  }, [enabled]);
  return enabled ? count : 0;
}

/** 分頁列放不下時：目前分頁捲進畫面，還有內容的那一側淡出，讓人知道可以左右滑。 */
function useTabScroll(activeKey: string | null, tabCount: number) {
  const ref = useRef<HTMLElement>(null);
  const [more, setMore] = useState({ left: false, right: false });
  useEffect(() => {
    const nav = ref.current;
    if (!nav) return;
    const measure = () => {
      const left = nav.scrollLeft > 4;
      const right = nav.scrollLeft + nav.clientWidth < nav.scrollWidth - 4;
      setMore((prev) => (prev.left === left && prev.right === right ? prev : { left, right }));
    };
    const reveal = () => {
      // 直接改 scrollLeft：scrollIntoView 會連整頁一起捲。
      const active = nav.querySelector<HTMLElement>('[aria-current="page"]');
      if (active) {
        const offset = active.getBoundingClientRect().left - nav.getBoundingClientRect().left;
        nav.scrollLeft += offset - (nav.clientWidth - active.offsetWidth) / 2;
      }
      measure();
    };
    reveal();
    nav.addEventListener("scroll", measure, { passive: true });
    const observer = new ResizeObserver(reveal);
    observer.observe(nav);
    // 徽章的數字晚一點才載入，會把後面的分頁往右推。
    for (const tab of nav.children) observer.observe(tab);
    return () => {
      nav.removeEventListener("scroll", measure);
      observer.disconnect();
    };
  }, [activeKey, tabCount]);
  const mask = `linear-gradient(to right, ${more.left ? "transparent, #000 40px" : "#000, #000"}, ${more.right ? "#000 calc(100% - 40px), transparent" : "#000"})`;
  const style: CSSProperties | undefined = more.left || more.right ? { maskImage: mask, WebkitMaskImage: mask } : undefined;
  return { ref, style };
}

function TabBar({
  tabs,
  activeKey,
  modules,
  allowedTabKeys,
  restricted,
  badges,
}: {
  tabs: AdminTab[];
  activeKey: string | null;
  modules: AdminModulesConfig;
  allowedTabKeys: ReadonlySet<string> | null;
  restricted: boolean;
  /** 分頁 key → 徽章（例：punches →「尚未決定 3」）。 */
  badges?: Readonly<Record<string, ReactNode>>;
}) {
  const { ref, style } = useTabScroll(activeKey, tabs.length);
  return (
    <nav
      ref={ref}
      style={style}
      aria-label="分區分頁"
      className="ios-segmented -mx-3 flex gap-0.5 overflow-x-auto px-3 md:mx-0 md:inline-flex md:max-w-full md:rounded-[10px] md:bg-black/[0.06] md:p-[3px]"
    >
      {tabs.map((tab) => {
        const active = tab.key === activeKey;
        const disabled = !isModuleEnabled(modules, tab.module);
        const hrOnly = !disabled && restricted && tab.hrOnly === true;
        const offLimits = !disabled && !hrOnly && !!allowedTabKeys && !allowedTabKeys.has(tab.key);
        return (
          <Link
            key={tab.key}
            href={tab.href}
            aria-current={active ? "page" : undefined}
            className={`inline-flex shrink-0 items-center whitespace-nowrap rounded-[8px] px-3.5 py-1.5 text-sm font-medium transition-all ${
              active ? "bg-white text-gray-900 shadow-[0_1px_3px_rgba(0,0,0,0.12),0_1px_1px_rgba(0,0,0,0.04)]" : "text-gray-600 hover:text-gray-900"
            }`}
          >
            {tab.label}
            {badges?.[tab.key]}
            {disabled && (
              <Pill tone="gray" className="ml-1.5">
                未啟用
              </Pill>
            )}
            {hrOnly && (
              <Pill tone="gray" className="ml-1.5">
                僅限 HR／管理者
              </Pill>
            )}
            {offLimits && (
              <Pill tone="gray" className="ml-1.5">
                未開放給會計
              </Pill>
            )}
          </Link>
        );
      })}
    </nav>
  );
}

function SubTabBar({ subTabs, activeKey }: { subTabs: AdminSubTab[]; activeKey: string | null }) {
  return (
    <nav aria-label="子分頁" className="mt-3 flex flex-wrap gap-2">
      {subTabs.map((sub) => {
        const active = sub.key === activeKey;
        return (
          <Link
            key={sub.key}
            href={sub.href}
            aria-current={active ? "page" : undefined}
            className={`shrink-0 whitespace-nowrap rounded-full px-3 py-1 text-xs transition-colors ${
              active
                ? "font-semibold"
                : "bg-white font-medium text-gray-600 shadow-[0_0_0_1px_rgba(0,0,0,0.06)] hover:bg-gray-100 hover:text-gray-900"
            }`}
            style={active ? SIDEBAR_ACTIVE : undefined}
          >
            {sub.label}
          </Link>
        );
      })}
    </nav>
  );
}

function BackLink({ href, label }: { href: string; label: string }) {
  return (
    <Link href={href} className="inline-flex min-h-9 items-center gap-1 text-sm text-gray-500 hover:text-gray-800">
      <Icon name="back" className="h-4 w-4" />
      返回{label}
    </Link>
  );
}

/** 返回鍵文字：回父分頁（「返回專案」「返回放款作業」）；父路徑本身是 detail 時回它的標題（「返回專案明細」）。 */
function backLabelFor(parentPath: string): string {
  const parent = resolveAdminPath(parentPath);
  if (parent.isDetail) return parent.title;
  const tab = parent.tab ? ADMIN_TABS[parent.section].find((t) => t.key === parent.tab) : undefined;
  const sub = parent.sub ? tab?.children?.find((c) => c.key === parent.sub) : undefined;
  return (sub?.label ?? tab?.label ?? parent.title) || "首頁";
}

/* ------------------------------------------------------------- shell --- */

export function AdminShell({ me, children }: { me: Me; children: ReactNode }) {
  const pathname = usePathname() ?? "/admin";
  const router = useRouter();
  const state = useEssState();
  // 抽屜記「在哪個 pathname 打開」：導頁後 pathname 不同即視為關閉，不需要 effect。
  const [drawerPath, setDrawerPath] = useState<string | null>(null);
  const [loggingOut, setLoggingOut] = useState(false);

  const resolved = resolveAdminPath(pathname);
  // 帶 query 的分頁（工作日誌 /admin/punch-records?view=worklog，2026-12-07）：分頁列亮它、頁首用它的標題與說明。
  // AdminShell 只在 AdminGate 拿到 /me 之後才渲染（不會在預渲染時呼叫），不需另包 Suspense。
  const searchParams = useSearchParams();
  const queryTab = queryTabFor(resolved.section, pathname, searchParams?.toString() ?? "");
  const activeTabKey = queryTab?.key ?? resolved.tab;
  const pageTitle = queryTab ? (queryTab.title ?? queryTab.label) : resolved.title;
  const pageDesc = queryTab ? queryTab.desc : resolved.desc;
  const modules = adminModulesOf(state.features);
  // W4：角色範圍。roleNav 為 null＝不限縮（HR／平台管理員與其他角色）。
  const roleNav = roleNavOf(me.role, state.features);
  const canSeeGroupOverview = canSeeGroupOverviewOf(me);
  const navItems: AdminNavItem[] = navItemsFor(roleNav, modules, canSeeGroupOverview);
  const activeNav = activeNavKey(pathname);
  // 集團財務頁（獎金分潤）只給老闆／platform_admin／授權 HR（/me.canSeeGroupFinancials，2026-10-26）。
  // 集團總覽 /admin/group-overview 只給在職 platform_admin（/me.canSeeGroupOverview）：側欄不列、直開也擋。
  const canSeeGroupFinancials = canSeeGroupFinancialsOf(me);
  const tabs = tabsForSection(resolved.section, modules, { includeTab: activeTabKey, roleNav, canSeeGroupFinancials, canSeeGroupOverview });
  const allowedTabKeys = roleNav?.tabs[resolved.section]
    ? new Set<string>(roleNav.tabs[resolved.section] as string[])
    : null;
  const subTabs = subTabsFor(resolved.section, resolved.tab);
  const lateUndecided = useMonthLateUndecided(tabs.some((tab) => tab.key === "punches"));
  const tabBadges: Record<string, ReactNode> = {
    approvals: <Badge count={state.pendingApprovals} label="張待簽核" className="ml-1.5" />,
    ...(lateUndecided > 0 && {
      punches: <span className="ml-1.5 rounded-full bg-amber-100 px-2 py-0.5 text-xs font-medium text-amber-800">尚未決定 {lateUndecided}</span>,
    }),
  };
  // 直開未開放給這個角色的網址：不渲染頁面本體（見檔頭說明）。HR／平台管理員永遠 true。
  const pathAllowed = isAdminPathAllowed({ pathname, roleNav, modules, canSeeGroupFinancials, canSeeGroupOverview });
  const roleLabel = me.role === "accountant" ? "會計" : "此角色";
  // 直開被擋的整頁說明：HR 限定頁（獎金分潤）說「此頁僅限 HR／管理者」，其餘說「此頁未開放給{角色}」。
  const offLimits = offLimitsCopy({ pathname, roleLabel, canSeeGroupFinancials });
  const isHome = resolved.title === "";
  const appName = state.branding?.appName ?? DEFAULT_APP_NAME;
  const brandStyle = state.branding?.primaryColor
    ? ({ ["--brand" as string]: state.branding.primaryColor } as CSSProperties)
    : undefined;
  const drawerOpen = drawerPath === pathname;
  // 桌機側欄折疊：預設只展開目前分區；使用者手動開關的記在 localStorage，換分區時目前分區強制展開。
  const [openSections, setOpenSections] = useState<ReadonlySet<string>>(() => new Set([resolved.section]));
  useEffect(() => {
    try {
      const saved = JSON.parse(window.localStorage.getItem(NAV_OPEN_KEY) ?? "[]") as unknown;
      if (Array.isArray(saved)) {
        setOpenSections(new Set([...saved.filter((k): k is string => typeof k === "string"), resolved.section]));
      }
    } catch { /* localStorage 不可用就用預設 */ }
    // 只在掛載時讀一次；resolved.section 由下面 effect 保證展開。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => {
    setOpenSections((prev) => (prev.has(resolved.section) ? prev : new Set([...prev, resolved.section])));
  }, [resolved.section]);
  // 兩步到達輔助：側欄搜尋框跨分區篩子選項（打字＋點結果＝兩步），不用先想它在哪個大選項底下。
  const [navQuery, setNavQuery] = useState("");
  const navMatches = navQuery.trim()
    ? navItems.flatMap((section) =>
        section.key === "home" || section.key === "groupOverview"
          ? [{ sectionLabel: "", label: section.label, href: section.href }].filter((item) => item.label.includes(navQuery.trim()))
          : tabsForSection(section.key, modules, { roleNav, canSeeGroupFinancials, canSeeGroupOverview })
              .flatMap((tab) => [
                { sectionLabel: section.label, label: tab.label, href: tab.href },
                ...(tab.children ?? []).map((sub) => ({ sectionLabel: `${section.label}／${tab.label}`, label: sub.label, href: sub.href })),
              ])
              .filter((item) => item.label.includes(navQuery.trim()) || item.sectionLabel.includes(navQuery.trim())),
      )
    : null;
  const toggleSection = (key: string) => {
    setOpenSections((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key); else next.add(key);
      try { window.localStorage.setItem(NAV_OPEN_KEY, JSON.stringify([...next])); } catch { /* 忽略 */ }
      return next;
    });
  };
  const backLabel = resolved.parentPath ? backLabelFor(resolved.parentPath) : null;
  const closeDrawer = () => setDrawerPath(null);

  // 公司切換（左下角）：只是檢視篩選。有套用的頁等名冊驗證完才畫，頁面拿到的公司一定存在。
  useEffect(() => startCompanyScope(me.id), [me.id]);
  const companyScope = useCompanyScope();
  const showCompany = pathAllowed && !resolved.isDetail && isCompanyScopedPath(pathname);
  const waitCompany = !companyScope.ready && waitsForCompanyScope(pathname);
  const canManageCompanies = isAdminPathAllowed({ pathname: "/admin/companies", roleNav, modules, canSeeGroupFinancials, canSeeGroupOverview: canSeeGroupOverviewOf(me) });

  async function onLogout() {
    setLoggingOut(true);
    await essLogout(router);
  }

  const userCard = (
    <>
      <p className="truncate text-sm font-medium text-gray-800">{me.name}</p>
      <p className="truncate text-xs text-gray-400">{[me.empNo, me.email].filter(Boolean).join(" · ") || "—"}</p>
    </>
  );

  return (
    <ToastProvider>
      <div className="admin-shell min-h-dvh md:flex" style={brandStyle}>
        {/* 桌機側欄 */}
        <aside className="ios-glass hidden md:sticky md:top-0 md:flex md:h-dvh md:w-60 md:shrink-0 md:flex-col md:border-r md:border-black/[0.06]">
          <div className="px-5 pb-3 pt-5">
            <Link href="/admin" className="block truncate text-[17px] font-semibold leading-snug tracking-tight" style={{ color: "var(--brand)" }}>
              {appName}
            </Link>
          </div>
          <div className="px-3 pb-2">
            <input
              type="search"
              value={navQuery}
              onChange={(e) => setNavQuery(e.target.value)}
              placeholder="搜尋功能…"
              aria-label="搜尋功能"
              className="h-9 w-full rounded-[10px] bg-black/[0.05] px-3 text-sm text-gray-800 outline-none placeholder:text-gray-400 focus:bg-black/[0.07]"
            />
          </div>
          <nav aria-label="後台分區" className="min-h-0 flex-1 space-y-0.5 overflow-y-auto px-3 pb-3">
            {navMatches !== null ? (
              navMatches.length === 0 ? (
                <p className="px-3 py-2 text-sm text-gray-400">找不到「{navQuery.trim()}」</p>
              ) : (
                <ul className="space-y-0.5" aria-label="搜尋結果">
                  {navMatches.map((item) => (
                    <li key={item.href + item.label}>
                      <Link href={item.href} onClick={() => setNavQuery("")} className="block rounded-[8px] px-3 py-2 transition-colors hover:bg-gray-100">
                        <span className="block truncate text-sm font-medium text-gray-800">{item.label}</span>
                        <span className="block truncate text-xs text-gray-400">{item.sectionLabel}</span>
                      </Link>
                    </li>
                  ))}
                </ul>
              )
            ) : navItems.map((section) => {
              const active = section.key === activeNav;
              const sectionTabs = section.key === "home" || section.key === "groupOverview" ? [] : tabsForSection(section.key, modules, {
                includeTab: active ? activeTabKey : null,
                roleNav,
                canSeeGroupFinancials,
                canSeeGroupOverview,
              });
              const open = openSections.has(section.key) && sectionTabs.length > 0;
              const sectionAllowed = section.key !== "groupOverview" && roleNav?.tabs[section.key] ? new Set<string>(roleNav.tabs[section.key] as string[]) : null;
              return (
                <div key={section.key}>
                  <div
                    className={`flex min-h-10 items-center rounded-[10px] pr-1 text-[15px] transition-colors ${
                      active ? "font-semibold" : "font-medium text-gray-700 hover:bg-gray-100"
                    }`}
                    style={active ? SIDEBAR_ACTIVE : undefined}
                  >
                    <Link
                      href={section.href}
                      aria-current={active && !activeTabKey ? "page" : undefined}
                      onClick={() => { if (sectionTabs.length > 0 && !openSections.has(section.key)) toggleSection(section.key); }}
                      className="flex min-w-0 flex-1 items-center gap-3 px-3 py-2"
                    >
                      <SectionIcon name={section.icon} className="h-5 w-5 shrink-0" />
                      <span className="truncate">{section.label}</span>
                      {section.href === APPROVALS_HREF && (
                        <Badge count={state.pendingApprovals} label="張待簽核" className="ml-auto" />
                      )}
                    </Link>
                    {sectionTabs.length > 0 && (
                      <button
                        type="button"
                        onClick={() => toggleSection(section.key)}
                        aria-expanded={open}
                        aria-label={`${open ? "收合" : "展開"}「${section.label}」子選項`}
                        className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-gray-400 hover:bg-black/[0.05] hover:text-gray-700"
                      >
                        <ChevronIcon open={open} />
                      </button>
                    )}
                  </div>
                  {open && (
                    <ul className="mb-1 ml-[1.65rem] space-y-0.5 border-l border-black/[0.07] pl-2 pt-0.5" aria-label={`${section.label}子選項`}>
                      {sectionTabs.map((tab) => {
                        const tabActive = active && tab.key === activeTabKey;
                        const disabled = !isModuleEnabled(modules, tab.module);
                        const hrOnly = !disabled && roleNav !== null && tab.hrOnly === true;
                        const offLimits = !disabled && !hrOnly && !!sectionAllowed && !sectionAllowed.has(tab.key);
                        return (
                          <li key={tab.key}>
                            <Link
                              href={tab.href}
                              aria-current={tabActive && !resolved.sub ? "page" : undefined}
                              className={`flex min-h-9 items-center rounded-[8px] px-2.5 py-1.5 text-sm transition-colors ${
                                tabActive ? "font-semibold" : "font-medium text-gray-600 hover:bg-gray-100 hover:text-gray-900"
                              }`}
                              style={tabActive ? SIDEBAR_ACTIVE : undefined}
                            >
                              <span className="truncate">{tab.label}</span>
                              {tabBadges[tab.key]}
                              {disabled && <Pill tone="gray" className="ml-1.5">未啟用</Pill>}
                              {hrOnly && <Pill tone="gray" className="ml-1.5">僅限 HR／管理者</Pill>}
                              {offLimits && <Pill tone="gray" className="ml-1.5">未開放給會計</Pill>}
                            </Link>
                            {/* 兩下原則：子分頁直接攤平列出，展開大選項後點子分頁即直達，不需先點分頁再點子分頁。 */}
                            {(tab.children?.length ?? 0) > 0 && (
                              <ul className="ml-3 space-y-0.5 border-l border-black/[0.07] pl-2 pt-0.5" aria-label={`${tab.label}子分頁`}>
                                {tab.children!.map((sub) => {
                                  const subActive = sub.key === resolved.sub;
                                  return (
                                    <li key={sub.key}>
                                      <Link
                                        href={sub.href}
                                        aria-current={subActive ? "page" : undefined}
                                        className={`flex min-h-8 items-center rounded-[8px] px-2.5 py-1 text-[13px] transition-colors ${
                                          subActive ? "font-semibold" : "font-medium text-gray-500 hover:bg-gray-100 hover:text-gray-900"
                                        }`}
                                        style={subActive ? SIDEBAR_ACTIVE : undefined}
                                      >
                                        <span className="truncate">{sub.label}</span>
                                      </Link>
                                    </li>
                                  );
                                })}
                              </ul>
                            )}
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </div>
              );
            })}
          </nav>
          <div className="border-t border-black/[0.06] px-4 py-4">
            {userCard}
            <CompanySwitcher canManage={canManageCompanies} className="mt-3" />
            <Link
              href="/ess"
              className="mt-3 flex min-h-10 items-center justify-center rounded-xl border text-sm font-medium"
              style={BRAND_OUTLINE}
            >
              員工端
            </Link>
            <a
              href={ADMIN_GUIDE_URL}
              target="_blank"
              rel="noopener noreferrer"
              className="mt-2 flex min-h-10 items-center justify-center rounded-xl text-sm font-medium text-gray-600 hover:bg-gray-50"
            >
              使用說明
            </a>
            <Button variant="ghost" size="sm" block className="mt-2 text-gray-600" onClick={onLogout} loading={loggingOut}>
              <Icon name="logout" className="h-4 w-4" />
              登出
            </Button>
          </div>
        </aside>

        <div className="min-w-0 flex-1">
          {/* 手機頂列：漢堡／標題／員工端 ＋ 分頁列 ＋ 子分頁列 */}
          <header className="ios-glass no-print sticky top-0 z-40 border-b border-black/[0.06] md:hidden">
            <div className="flex h-12 items-center gap-2 px-2">
              <button
                type="button"
                onClick={() => setDrawerPath(pathname)}
                aria-label="功能選單"
                aria-expanded={drawerOpen}
                className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-gray-700 active:bg-gray-100"
              >
                <MenuIcon />
              </button>
              <div className="flex min-w-0 flex-1 flex-col items-center">
                <h1
                  className={`max-w-full truncate text-center text-base font-semibold ${showCompany ? "leading-5" : ""} ${isHome ? "" : "text-gray-800"}`}
                  style={isHome ? { color: "var(--brand)" } : undefined}
                >
                  {isHome ? appName : pageTitle}
                </h1>
                {showCompany && <CompanyScopeBadge className="!py-0 !text-[11px] leading-[18px]" />}
              </div>
              <Link href="/ess" className="shrink-0 rounded-full border px-2.5 py-1 text-xs font-medium" style={BRAND_OUTLINE}>
                員工端
              </Link>
            </div>
            {tabs.length >= 2 && (
              <div className="px-3 pb-2">
                <TabBar tabs={tabs} activeKey={activeTabKey} modules={modules} allowedTabKeys={allowedTabKeys} restricted={roleNav !== null} badges={tabBadges} />
              </div>
            )}
            {subTabs.length > 0 && (
              <div className="px-3 pb-2">
                <SubTabBar subTabs={subTabs} activeKey={resolved.sub} />
              </div>
            )}
          </header>

          <div className={`w-full px-4 py-4 md:py-5 lg:px-6 ${resolved.narrow ? "max-w-4xl" : ""}`}>
            {!pathAllowed ? (
              <main className="py-12 text-center" aria-labelledby="admin-off-limits-title">
                <h1 id="admin-off-limits-title" className="text-xl font-bold text-gray-900">
                  {offLimits.title}
                </h1>
                <p className="mt-2 text-sm text-gray-500">{offLimits.body}</p>
                <Link
                  href="/admin"
                  className="mt-6 inline-flex min-h-10 items-center justify-center rounded-xl px-5 text-sm font-medium text-white"
                  style={{ backgroundColor: "var(--brand)" }}
                >
                  回首頁
                </Link>
              </main>
            ) : (
              <>
                {/* 桌機頁首：返回鍵／h1／desc／分頁列；首頁整塊不畫 */}
                {!isHome && (
                  <header className="no-print mb-5 hidden md:block">
                    {resolved.parentPath && backLabel !== null && (
                      <div className="mb-2">
                        <BackLink href={resolved.parentPath} label={backLabel} />
                      </div>
                    )}
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                      <h1 className="text-[28px] font-bold leading-tight tracking-tight text-gray-900">{pageTitle}</h1>
                      {showCompany && <CompanyScopeBadge className="!text-sm" />}
                    </div>
                    {pageDesc && <p className="mt-1 text-[15px] text-gray-500">{pageDesc}</p>}
                    {/* 分頁／子分頁已移入左選單子選項（2026-12-27），桌機頁首不再重複畫分頁列；手機版保留頂部分頁列。 */}
                  </header>
                )}
                {resolved.parentPath && backLabel !== null && (
                  <div className="no-print mb-3 md:hidden">
                    <BackLink href={resolved.parentPath} label={backLabel} />
                  </div>
                )}
                <main className="space-y-4 pb-24 md:space-y-6">{waitCompany ? <p className="text-sm text-gray-500">載入中…</p> : children}</main>
              </>
            )}
          </div>
        </div>

        {/* 手機抽屜：與側欄同一份清單＋使用者卡＋員工端＋登出 */}
        <BottomSheet open={drawerOpen} onClose={closeDrawer} title="功能選單">
          <nav aria-label="後台分區">
            <ul className="ios-card divide-y divide-black/[0.08] overflow-hidden rounded-2xl bg-white">
              {navItems.map((section) => {
                const active = section.key === activeNav;
                return (
                  <li key={section.key}>
                    <Link
                      href={section.href}
                      onClick={closeDrawer}
                      aria-current={active ? "page" : undefined}
                      className={`flex min-h-14 items-center gap-3 px-4 py-2 transition-colors ${active ? "bg-gray-100" : "active:bg-gray-100"}`}
                      style={active ? { color: "var(--brand)" } : undefined}
                    >
                      <SectionIcon name={section.icon} className={`h-6 w-6 shrink-0 ${active ? "" : "text-gray-500"}`} />
                      <span className="min-w-0 flex-1">
                        <span className={`flex items-center text-base font-medium ${active ? "" : "text-gray-800"}`}>
                          {section.label}
                          {section.href === APPROVALS_HREF && (
                            <Badge count={state.pendingApprovals} label="張待簽核" className="ml-1.5" />
                          )}
                        </span>
                        <span className="block truncate text-[13px] text-gray-500">{section.desc}</span>
                      </span>
                      <Icon name="chevron" className="h-4 w-4 shrink-0 text-[#c4c4c7]" />
                    </Link>
                  </li>
                );
              })}
            </ul>
          </nav>
          <div className="mt-4 border-t border-gray-100 pt-4">
            <div className="min-w-0">{userCard}</div>
            <CompanySwitcher inline canManage={canManageCompanies} onNavigate={closeDrawer} className="mt-4" />
            <Link
              href="/ess"
              onClick={closeDrawer}
              className="mt-4 flex min-h-11 items-center justify-center rounded-xl border text-sm font-medium"
              style={BRAND_OUTLINE}
            >
              員工端
            </Link>
            <a
              href={ADMIN_GUIDE_URL}
              target="_blank"
              rel="noopener noreferrer"
              onClick={closeDrawer}
              className="mt-3 flex min-h-11 items-center justify-center rounded-xl text-sm font-medium text-gray-600 hover:bg-gray-50"
            >
              使用說明
            </a>
            <Button variant="ghost" size="md" block className="mt-3 text-gray-600" onClick={onLogout} loading={loggingOut}>
              <Icon name="logout" className="h-5 w-5" />
              登出
            </Button>
          </div>
        </BottomSheet>
      </div>
    </ToastProvider>
  );
}

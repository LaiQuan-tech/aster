"use client";

/**
 * 後台共用頁框（由 app/admin/layout.tsx 掛，包住所有 /admin 底下的頁面）。
 *
 * - 桌機（md+）：左側固定側欄列該角色可見的角色分區（首頁／審核中心／人資／會計／專案／總務／管理，總務區含公務車、值日／總機、公告與資訊，
 *   lib/admin-nav.ts 的 navItemsFor；平台管理員在首頁後面多一項「集團總覽」，會計的側欄會計區
 *   排在人資區前面），每個分區可折疊展開父項分頁（有 children 的 tab 只列父項一列，
 *   2026-12-27 選單合併）；目前所在分區自動展開、目前父項高亮。子分頁在內容區頂部頁籤列
 *   切換（桌機＋手機都有）。折疊狀態存 localStorage。左下角公司切換（CompanySwitcher）
 *   是檢視篩選，套用的頁面標公司徽章、等公司名冊驗證完才畫。
 * - 手機（<md）：頂列「漢堡／頁標題／員工端」＋橫捲父項分頁列＋子分頁頁籤列；漢堡開 BottomSheet
 *   抽屜列與側欄同一份清單（公司切換也在抽屜裡），pathname 一變就自動關。
 * - 頁首（h1／desc／返回鍵）由這裡依路由表畫，頁面本身不再放 PageHeader；detail 頁
 *   （/admin/projects/[id] 等）的 h1 用 detail.title，動態標題由頁面的 DetailHeading 補。
 *   首頁（title ""）不畫頁首。
 * - 隱藏模組（features.adminModules）未啟用的分頁不列在 tab 列；直開網址仍可用，該 tab 會被
 *   塞回列上並標「未啟用」。
 * - 角色範圍（W4，2026-09-23）：會計（employees.role='accountant'）的側欄只列開放的分區、
 *   分頁列只列開放的分頁（lib/admin-nav.ts 的 roleNavOf／sectionsForRole／tabsForSection；
 *   範圍可在「管理 → 站台設定 → 進階功能 → 會計可用範圍」調整）。直開未開放的網址（2026-09-23 驗收修正）：
 *   isAdminPathAllowed 回 false 就不渲染 children，改畫整頁「此頁未開放給會計」（HR 限定頁，例如獎金分潤，
 *   改說「此頁僅限 HR／管理者」，見 offLimitsCopy）＋回首頁——以前照常
 *   渲染該頁，結果是 403 toast＋空殼頁（bonus-runs）或整頁正常（payroll）。HR／平台管理員不受影響
 *   （隱藏模組直開網址仍可用）。真正的防線仍在 API（requireFinance／requireHrAdmin），這裡只是
 *   導覽層守門，別把它當安全邊界。
 * - 共用資料（appName／features／待簽筆數）走 useEssState()（模組層快取，換頁不重打）；
 *   ToastProvider 在最外層，頁面用 useToast()。
 * - 審核中心徽章（分區列＋父項分頁）＝待我處理總數：表單待簽（ess-state pendingApprovals）＋
 *   放款輪到我（GET /disbursements/pending-approvals 計 mine）＋遲到未決定（GET /late-reports
 *   ?decision=undecided，canDecide 才計、排除自己與已鎖定）。後兩支 allSettled 平行抓、失敗該項 0，
 *   模組層快取 30 秒（換頁不重打；遲到決定廣播 LATE_REPORTS_CHANGED_EVENT 時清快取重抓）。
 *   原打卡紀錄「尚未決定」徽章已移除，避免與審核中心重複計數。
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
  MATRIX_OFF_LIMITS_COPY,
  capabilityCheckOf,
  isAdminPathAllowed,
  canSeeGroupFinancialsOf,
  isModuleEnabled,
  navItemsFor,
  offLimitsCopy,
  queryNavFor,
  searchAdminNav,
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
import { getUndecidedLateReports } from "@/lib/late-reports-api";
import { getMyPendingDisbursementsShared } from "@/lib/disbursements-api";
import { countPendingLateReports } from "@/lib/ess-badges";
import { LATE_REPORTS_CHANGED_EVENT } from "@/lib/late-reason";
import { CompanyScopeBadge, CompanySwitcher } from "@/components/CompanySwitcher";
import { isCompanyScopedPath, startCompanyScope, useCompanyScope, waitsForCompanyScope } from "@/lib/company-scope";

/** 後台使用說明書（靜態站，aster-admin-guide 專案，依角色分區，#錨點直達該角色區）。 */
const ADMIN_GUIDE_URL = "https://aster-guide-sigma.vercel.app";
/** 投影片與教學短片連結放在說明書頁首，後台只留一個入口。 */

/**
 * 說明書對應角色區：先看登入者角色（會計／總務／主管／老闆固定看自己那區），
 * HR／管理員再依目前分區對應（會計分區→會計區、總務分區→總務區、管理／專案→老闆區，其餘→HR 區）。
 */
export function guideLinkFor(role: string, section: string): { href: string; label: string } {
  const byRole: Record<string, [string, string]> = {
    accountant: ["accounting", "會計"],
    general_affairs: ["general", "總務"],
    manager: ["manager", "主管"],
    platform_admin: ["boss", "老闆"],
  };
  const bySection: Record<string, [string, string]> = {
    finance: ["accounting", "會計"],
    generalAffairs: ["general", "總務"],
    projects: ["boss", "老闆"],
    admin: ["boss", "老闆"],
  };
  const [anchor, name] = byRole[role] ?? bySection[section] ?? ["hr", "HR"];
  return { href: `${ADMIN_GUIDE_URL}/#${anchor}`, label: `使用說明書（${name}區）` };
}


const DEFAULT_APP_NAME = "亞斯特設計顧問 數位化系統";

/* ------------------------------------------------------------- icons --- */

/** 側欄各項（角色分區＋集團總覽）的 inline SVG 路徑（24×24、stroke＝currentColor）；首頁的分區入口也用這組。 */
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
  review: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M8.5 12.5l2.5 2.5 4.5-5" />
    </>
  ),
  hr: (
    <>
      <circle cx="9" cy="8" r="3.5" />
      <path d="M2.5 20a6.5 6.5 0 0 1 13 0" />
      <path d="M16 4.5a3.5 3.5 0 0 1 0 7" />
      <path d="M21.5 20a6.5 6.5 0 0 0-4.5-6.2" />
    </>
  ),
  projects: (
    <>
      <rect x="3" y="7" width="18" height="13" rx="2" />
      <path d="M8 7V5a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
      <path d="M3 13h18" />
    </>
  ),
  generalAffairs: (
    <>
      <rect x="6" y="4" width="12" height="17" rx="2" />
      <path d="M9.5 4.5a2.5 2.5 0 0 1 5 0" />
      <path d="M9.5 11h5M9.5 15h3.5" />
    </>
  ),
  admin: (
    <>
      <path d="M4 6h10M18 6h2M4 12h2M10 12h10M4 18h10M18 18h2" />
      <circle cx="16" cy="6" r="2" />
      <circle cx="8" cy="12" r="2" />
      <circle cx="16" cy="18" r="2" />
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

/** iOS tinted 按鈕：品牌色字＋12% 品牌色底（原本是品牌色外框；名稱沿用）。 */
const BRAND_OUTLINE: CSSProperties = {
  borderColor: "transparent",
  color: "var(--brand)",
  backgroundColor: "color-mix(in srgb, var(--brand) 12%, white)",
};

/** 每頁頁首的說明書連結：看不懂這頁就點它，開新分頁到對應角色區，不離開後台。 */
function GuideLink({ role, section, compact = false }: { role: string; section: string; compact?: boolean }) {
  const guide = guideLinkFor(role, section);
  return (
    <a
      href={guide.href}
      target="_blank"
      rel="noopener noreferrer"
      aria-label={`${guide.label}，開新分頁`}
      className={
        compact
          ? "shrink-0 rounded-full border px-2.5 py-1 text-xs font-medium"
          : "inline-flex min-h-9 shrink-0 items-center gap-1 rounded-full border px-3 py-1.5 text-sm font-medium"
      }
      style={BRAND_OUTLINE}
    >
      {compact ? "說明書" : guide.label}
      <span aria-hidden="true">↗</span>
    </a>
  );
}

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
/**
 * 審核中心徽章的另外兩項（放款輪到我＋遲到未決定）：allSettled 平行抓、失敗該項 0。
 * 模組層快取 30 秒＋in-flight 去重，換頁不重打；key 帶登入者 id，換帳號不串數字。
 * 遲到決定後 late-bits 廣播 LATE_REPORTS_CHANGED_EVENT → 清快取重抓。
 */
const REVIEW_BADGE_TTL_MS = 30_000;
let reviewBadgeCache: { meId: string; at: number; extra: number } | null = null;
let reviewBadgeInflight: { meId: string; p: Promise<number> } | null = null;

function fetchReviewBadgeExtra(meId: string): Promise<number> {
  if (reviewBadgeCache && reviewBadgeCache.meId === meId && Date.now() - reviewBadgeCache.at < REVIEW_BADGE_TTL_MS) {
    return Promise.resolve(reviewBadgeCache.extra);
  }
  if (reviewBadgeInflight?.meId !== meId) {
    const p = Promise.allSettled([
      getMyPendingDisbursementsShared(),
      getUndecidedLateReports(),
    ]).then(([disbursements, late]) => {
      const mine =
        disbursements.status === "fulfilled"
          ? disbursements.value.disbursements.filter((d) => d.mine).length
          : 0;
      const undecided =
        late.status === "fulfilled" ? countPendingLateReports(late.value, meId) : 0;
      const extra = mine + undecided;
      // 途中換了人或遲到剛決定（reviewBadgeInflight 已換掉）：這份不存。
      if (reviewBadgeInflight?.p === p) {
        reviewBadgeCache = { meId, at: Date.now(), extra };
        reviewBadgeInflight = null;
      }
      return extra;
    });
    reviewBadgeInflight = { meId, p };
    return p;
  }
  return reviewBadgeInflight.p;
}

function useReviewBadgeExtra(enabled: boolean, meId: string, pathname: string): number {
  const [extra, setExtra] = useState(0);
  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    const load = () => {
      void fetchReviewBadgeExtra(meId).then((value) => {
        if (!cancelled) setExtra(value);
      });
    };
    load();
    const onLateChanged = () => {
      reviewBadgeCache = null;
      reviewBadgeInflight = null;
      load();
    };
    window.addEventListener(LATE_REPORTS_CHANGED_EVENT, onLateChanged);
    return () => {
      cancelled = true;
      window.removeEventListener(LATE_REPORTS_CHANGED_EVENT, onLateChanged);
    };
    // pathname 變了才有機會重查快取是否過期；快取沒過期 fetchReviewBadgeExtra 直接回快取、不打 API。
  }, [enabled, meId, pathname]);
  return enabled ? extra : 0;
}

/**
 * 父項分頁的狀態標籤（未啟用／僅限 HR／未開放給會計）：看父項本身，也看目前所在的子分頁
 * （直開未開放的子分頁時父項要標出來）；父項平常可見（有可見子分頁）時不標未開放。
 */
function tabStatusPill(
  tab: AdminTab,
  opts: {
    modules: AdminModulesConfig;
    allowedTabKeys: ReadonlySet<string> | null;
    restricted: boolean;
    activeSub: AdminSubTab | null;
  },
): ReactNode {
  const sub = opts.activeSub;
  const disabled =
    !isModuleEnabled(opts.modules, tab.module) ||
    (sub !== null && !isModuleEnabled(opts.modules, sub.module ?? tab.module));
  if (disabled) return <Pill tone="gray" className="ml-1.5">未啟用</Pill>;
  const hrOnly = opts.restricted && (tab.hrOnly === true || sub?.hrOnly === true);
  if (hrOnly) return <Pill tone="gray" className="ml-1.5">僅限 HR／管理者</Pill>;
  const allowed = opts.allowedTabKeys;
  const offLimits =
    !!allowed &&
    tab.personal !== true &&
    sub?.personal !== true &&
    !allowed.has(tab.key) &&
    !(tab.children ?? []).some((child) => allowed.has(child.key));
  if (offLimits) return <Pill tone="gray" className="ml-1.5">未開放給會計</Pill>;
  return null;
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
  activeSub,
  modules,
  allowedTabKeys,
  restricted,
  badges,
}: {
  tabs: AdminTab[];
  activeKey: string | null;
  /** 目前所在子分頁（狀態標籤用）；只有 active 的父項會看它。 */
  activeSub: AdminSubTab | null;
  modules: AdminModulesConfig;
  allowedTabKeys: ReadonlySet<string> | null;
  restricted: boolean;
  /** 分頁 key → 徽章（例：review → 待處理總數）。 */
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
            {tabStatusPill(tab, { modules, allowedTabKeys, restricted, activeSub: active ? activeSub : null })}
          </Link>
        );
      })}
    </nav>
  );
}

/** 子分頁頁籤列（桌機在頁首下方、手機在頂列下方）：只列該角色可見的子分頁，直開未開放的那個會標出來。 */
function SubTabBar({
  subTabs,
  activeKey,
  parentTab,
  modules,
  allowedTabKeys,
  restricted,
}: {
  subTabs: AdminSubTab[];
  activeKey: string | null;
  parentTab: AdminTab | null;
  modules: AdminModulesConfig;
  allowedTabKeys: ReadonlySet<string> | null;
  restricted: boolean;
}) {
  return (
    <nav aria-label="子分頁" className="mt-3 flex flex-wrap gap-2">
      {subTabs.map((sub) => {
        const active = sub.key === activeKey;
        const disabled = !isModuleEnabled(modules, sub.module ?? parentTab?.module);
        const hrOnly = !disabled && restricted && (sub.hrOnly ?? parentTab?.hrOnly) === true;
        const offLimits =
          !disabled &&
          !hrOnly &&
          !!allowedTabKeys &&
          (sub.personal ?? parentTab?.personal) !== true &&
          !(parentTab && allowedTabKeys.has(parentTab.key)) &&
          !allowedTabKeys.has(sub.key);
        return (
          <Link
            key={sub.key}
            href={sub.href}
            aria-current={active ? "page" : undefined}
            className={`inline-flex shrink-0 items-center whitespace-nowrap rounded-full px-3 py-1 text-xs transition-colors ${
              active
                ? "font-semibold"
                : "bg-white font-medium text-gray-600 shadow-[0_0_0_1px_rgba(0,0,0,0.06)] hover:bg-gray-100 hover:text-gray-900"
            }`}
            style={active ? SIDEBAR_ACTIVE : undefined}
          >
            {sub.label}
            {disabled && <Pill tone="gray" className="ml-1.5">未啟用</Pill>}
            {hrOnly && <Pill tone="gray" className="ml-1.5">僅限 HR／管理者</Pill>}
            {offLimits && <Pill tone="gray" className="ml-1.5">未開放給會計</Pill>}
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
  // 帶 query 的返回目標（放款單明細 → 放款紀錄檢視）：依 query 判定是哪個子分頁。
  const q = parentPath.indexOf("?");
  const queryNav = q >= 0 ? queryNavFor(parent.section, parentPath, parentPath.slice(q + 1)) : null;
  if (queryNav) return queryNav.sub?.label ?? queryNav.tab.label;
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
  // 帶 query 的子分頁（遲到 ?view=late、工作日誌 ?view=worklog）：子分頁列亮它、頁首用它的標題與說明。
  // AdminShell 只在 AdminGate 拿到 /me 之後才渲染（不會在預渲染時呼叫），不需另包 Suspense。
  const searchParams = useSearchParams();
  const queryNav = queryNavFor(resolved.section, pathname, searchParams?.toString() ?? "");
  const activeTabKey = queryNav?.tab.key ?? resolved.tab;
  const activeSubKey = queryNav?.sub?.key ?? resolved.sub;
  const activeSub: AdminSubTab | null =
    queryNav?.sub ??
    (activeTabKey
      ? (ADMIN_TABS[resolved.section].find((t) => t.key === activeTabKey)?.children?.find((c) => c.key === activeSubKey) ?? null)
      : null);
  const pageTitle = queryNav?.sub ? (queryNav.sub.title ?? queryNav.sub.label) : resolved.title;
  const pageDesc = queryNav?.sub ? queryNav.sub.desc : resolved.desc;
  const modules = adminModulesOf(state.features);
  // W4：角色範圍。roleNav 為 null＝不限縮（HR／平台管理員與其他角色）。
  const roleNav = roleNavOf(me.role, state.features);
  const canSeeGroupOverview = canSeeGroupOverviewOf(me);
  // 權限總覽（矩陣）：沒有「只能看」以上權限的頁不列、直開擋下；真正的防線在 API 同一份矩陣。
  const can = capabilityCheckOf(me, state.features);
  const navItems: AdminNavItem[] = navItemsFor(roleNav, modules, canSeeGroupOverview, can);
  const activeNav = activeNavKey(pathname);
  // 集團財務頁（獎金分潤）只給老闆／platform_admin／授權 HR（/me.canSeeGroupFinancials，2026-10-26）。
  // 集團總覽 /admin/group-overview 只給在職 platform_admin（/me.canSeeGroupOverview）：側欄第二項，非平台管理員不列、直開也擋。
  const canSeeGroupFinancials = canSeeGroupFinancialsOf(me);
  const tabs = tabsForSection(resolved.section, modules, {
    includeTab: activeTabKey,
    includeSub: activeSubKey,
    roleNav,
    canSeeGroupFinancials,
    canSeeGroupOverview,
    can,
  });
  const allowedTabKeys = roleNav?.tabs[resolved.section]
    ? new Set<string>(roleNav.tabs[resolved.section] as string[])
    : null;
  const activeTab = tabs.find((tab) => tab.key === activeTabKey) ?? null;
  const subTabs = subTabsFor(resolved.section, activeTabKey, modules, {
    includeSub: activeSubKey,
    roleNav,
    canSeeGroupFinancials,
    canSeeGroupOverview,
    can,
  });
  // 審核中心徽章＝待我處理總數（表單待簽＋放款輪到我＋遲到未決定）；看不到審核中心就不抓。
  const reviewVisible = navItems.some((section) => section.key === "review");
  const reviewBadgeExtra = useReviewBadgeExtra(reviewVisible, me.id, pathname);
  const reviewBadgeCount = state.pendingApprovals + reviewBadgeExtra;
  const tabBadges: Record<string, ReactNode> = {
    review: <Badge count={reviewBadgeCount} label="件待處理" className="ml-1.5" />,
  };
  // 直開未開放給這個角色的網址：不渲染頁面本體（見檔頭說明）。HR／平台管理員永遠 true。
  const pathGate = { pathname: searchParams?.toString() ? `${pathname}?${searchParams.toString()}` : pathname, roleNav, modules, canSeeGroupFinancials, canSeeGroupOverview };
  const pathAllowed = isAdminPathAllowed({ ...pathGate, can });
  const roleLabel = me.role === "accountant" ? "會計" : me.role === "general_affairs" ? "總務行政" : "此角色";
  // 直開被擋的整頁說明：HR 限定頁（獎金分潤）說「此頁僅限 HR／管理者」，其餘說「此頁未開放給{角色}」。
  // 只差在權限總覽（其他規則都放行）→ 說是權限總覽關掉的。
  const offLimits = isAdminPathAllowed(pathGate) ? MATRIX_OFF_LIMITS_COPY : offLimitsCopy({ pathname, roleLabel, canSeeGroupFinancials });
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
  // 兩步到達輔助：側欄搜尋框跨分區搜葉頁（子分頁直達、同名同址去重），不用先想它在哪個大選項底下。
  const [navQuery, setNavQuery] = useState("");
  const navMatches = navQuery.trim()
    ? searchAdminNav(
        navQuery,
        navItems.map((section) =>
          section.key === "home" || section.key === "groupOverview"
            ? // 首頁與集團總覽沒有分頁列：搜尋結果直接列它們自己（集團總覽只有平台管理員的清單裡有）。
              { label: "", tabs: [{ key: section.key, label: section.label, href: section.href }] }
            : {
                label: section.label,
                tabs: tabsForSection(section.key, modules, { roleNav, canSeeGroupFinancials, canSeeGroupOverview, can }),
              },
        ),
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
  const canManageCompanies = isAdminPathAllowed({ pathname: "/admin/companies", roleNav, modules, canSeeGroupFinancials, canSeeGroupOverview: canSeeGroupOverviewOf(me), can });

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
        {/* 桌機側欄：角色分區（含總務區）＋集團總覽，父項一列 */}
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
                        <span className="block truncate text-xs text-gray-400">{item.parentLabel ? `${item.sectionLabel}／${item.parentLabel}` : item.sectionLabel}</span>
                      </Link>
                    </li>
                  ))}
                </ul>
              )
            ) : navItems.map((section) => {
              const active = section.key === activeNav;
              const sectionTabs = section.key === "home" || section.key === "groupOverview" ? [] : tabsForSection(section.key, modules, {
                includeTab: active ? activeTabKey : null,
                includeSub: active ? activeSubKey : null,
                roleNav,
                canSeeGroupFinancials,
                canSeeGroupOverview,
                can,
              });
              // 審核中心只有一個父項、跟分區同名：分區列本身就是入口，不再展開一列重複的。
              const expandable = sectionTabs.length > 0 && !(sectionTabs.length === 1 && sectionTabs[0].label === section.label);
              const open = openSections.has(section.key) && expandable;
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
                      onClick={() => { if (expandable && !openSections.has(section.key)) toggleSection(section.key); }}
                      className="flex min-w-0 flex-1 items-center gap-3 px-3 py-2"
                    >
                      <SectionIcon name={section.icon} className="h-5 w-5 shrink-0" />
                      <span className="truncate">{section.label}</span>
                      {section.key === "review" && (
                        <Badge count={reviewBadgeCount} label="件待處理" className="ml-auto" />
                      )}
                    </Link>
                    {expandable && (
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
                        return (
                          <li key={tab.key}>
                            <Link
                              href={tab.href}
                              aria-current={tabActive ? "page" : undefined}
                              className={`flex min-h-9 items-center rounded-[8px] px-2.5 py-1.5 text-sm transition-colors ${
                                tabActive ? "font-semibold" : "font-medium text-gray-600 hover:bg-gray-100 hover:text-gray-900"
                              }`}
                              style={tabActive ? SIDEBAR_ACTIVE : undefined}
                            >
                              <span className="truncate">{tab.label}</span>
                              {tabBadges[tab.key]}
                              {tabStatusPill(tab, {
                                modules,
                                allowedTabKeys: sectionAllowed,
                                restricted: roleNav !== null,
                                activeSub: tabActive ? activeSub : null,
                              })}
                            </Link>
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
              href={guideLinkFor(me.role, resolved.section).href}
              target="_blank"
              rel="noopener noreferrer"
              className="mt-2 flex min-h-10 items-center justify-center rounded-xl text-sm font-medium text-gray-600 hover:bg-gray-50"
            >
              使用說明書
            </a>
            <Button variant="ghost" size="sm" block className="mt-2 text-gray-600" onClick={onLogout} loading={loggingOut}>
              <Icon name="logout" className="h-4 w-4" />
              登出
            </Button>
          </div>
        </aside>

        <div className="min-w-0 flex-1">
          {/* 手機頂列：漢堡／標題／員工端 ＋ 父項分頁列 ＋ 子分頁頁籤列 */}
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
              <GuideLink role={me.role} section={resolved.section} compact />
              <Link href="/ess" className="shrink-0 rounded-full border px-2.5 py-1 text-xs font-medium" style={BRAND_OUTLINE}>
                員工端
              </Link>
            </div>
            {tabs.length >= 2 && (
              <div className="px-3 pb-2">
                <TabBar tabs={tabs} activeKey={activeTabKey} activeSub={activeSub} modules={modules} allowedTabKeys={allowedTabKeys} restricted={roleNav !== null} badges={tabBadges} />
              </div>
            )}
            {subTabs.length > 0 && (
              <div className="px-3 pb-2">
                <SubTabBar subTabs={subTabs} activeKey={activeSubKey} parentTab={activeTab} modules={modules} allowedTabKeys={allowedTabKeys} restricted={roleNav !== null} />
              </div>
            )}
          </header>

          <div className={`w-full px-4 py-4 md:py-5 lg:px-6 ${resolved.narrow ? "mx-auto max-w-4xl" : ""}`}>
            {!pathAllowed ? (
              <main className="py-12 text-center" aria-labelledby="admin-off-limits-title">
                <h1 id="admin-off-limits-title" className="text-xl font-bold text-gray-900">
                  {offLimits.title}
                </h1>
                <p className="mt-2 text-sm text-gray-500">{offLimits.body}</p>
                <div className="mt-6 flex flex-wrap items-center justify-center gap-3">
                  <Link
                    href="/admin"
                    className="inline-flex min-h-10 items-center justify-center rounded-xl px-5 text-sm font-medium text-white"
                    style={{ backgroundColor: "var(--brand)" }}
                  >
                    回首頁
                  </Link>
                  <GuideLink role={me.role} section={resolved.section} />
                </div>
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
                      <span className="ml-auto">
                        <GuideLink role={me.role} section={resolved.section} />
                      </span>
                    </div>
                    {pageDesc && <p className="mt-1 text-[15px] text-gray-500">{pageDesc}</p>}
                    {/* 父項在左選單一列；子分頁頁籤列在頁首下方（桌機＋手機都有，2026-12-27 選單合併）。 */}
                    {subTabs.length > 0 && (
                      <SubTabBar subTabs={subTabs} activeKey={activeSubKey} parentTab={activeTab} modules={modules} allowedTabKeys={allowedTabKeys} restricted={roleNav !== null} />
                    )}
                  </header>
                )}
                {resolved.parentPath && backLabel !== null && (
                  <div className="no-print mb-3 md:hidden">
                    <BackLink href={resolved.parentPath} label={backLabel} />
                  </div>
                )}
                {isHome && (
                  <div className="no-print mb-3 hidden justify-end md:flex">
                    <GuideLink role={me.role} section={resolved.section} />
                  </div>
                )}
                <main className="space-y-4 pb-24 md:space-y-6">{waitCompany ? <p className="text-sm text-gray-500">載入中…</p> : children}</main>
              </>
            )}
          </div>
        </div>

        {/* 手機抽屜：與側欄同一份清單（角色分區＋集團總覽）＋公司切換＋使用者卡＋員工端＋登出 */}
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
                          {section.key === "review" && (
                            <Badge count={reviewBadgeCount} label="件待處理" className="ml-1.5" />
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
              href={guideLinkFor(me.role, resolved.section).href}
              target="_blank"
              rel="noopener noreferrer"
              onClick={closeDrawer}
              className="mt-3 flex min-h-11 items-center justify-center rounded-xl text-sm font-medium text-gray-600 hover:bg-gray-50"
            >
              使用說明書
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

"use client";

/**
 * 「更多」頁（2026-12-27 員工角度重排）：
 *   ① 帳號卡置頂（姓名／工號／信箱＋後台＋登出，不用捲到底找登出）
 *   ② 「常用」四格（假別額度／薪資單／報銷／公告）第一眼直達
 *   ③ 其餘分組圖示列（差勤／公司／個人，久久看一次的收在個人）
 *   ④ 通知偏好預設收合（設定類、很少改；從首頁「去綁定 LINE」帶 #line 進來會自動展開）
 * 分組與可見性由 lib/ess-tabs.ts moreGroups 決定（essTabs 限縮、模組開關、底列不重列）。
 */
import { apiErrorMessage } from "@/lib/api-client";
import { useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEssState } from "@/lib/ess-state";
import { moreGroups, type EssTab, type EssTabKey } from "@/lib/ess-tabs";
import { Button, Card, Icon, Skeleton, type IconName } from "@/components/ess-ui";
import { essLogout } from "@/components/EssShell";
import {
  getNotifyChannels,
  putNotifyChannels,
  type NotifyChannelPrefs,
} from "@/lib/people-extras-api";
import { getLineBinding, type LineBindingStatus } from "@/lib/ess-api";
import { LineBindingBlock } from "./_components/LineBindingBlock";

/** tenants.features.internalLinks 的一筆（後台「模組設定」維護）。 */
interface InternalLink {
  name: string;
  url: string;
  enabled?: boolean;
  sort?: number;
}

/** 讀法沿用舊首頁：略過 enabled === false，依 sort 排序；格式不對就當沒有。 */
function internalLinksOf(features: Record<string, unknown> | null): InternalLink[] {
  const raw = features?.internalLinks;
  if (!Array.isArray(raw)) return [];
  return (raw as unknown[])
    .filter(
      (link): link is InternalLink =>
        !!link &&
        typeof link === "object" &&
        typeof (link as InternalLink).name === "string" &&
        typeof (link as InternalLink).url === "string",
    )
    .filter((link) => link.enabled !== false)
    .sort((a, b) => (a.sort ?? 0) - (b.sort ?? 0));
}

/** 每個入口的圖示與 iOS 語意色（圖示磚底色＝該色 12% 淡底、圖示＝該色）。 */
const TAB_VISUAL: Partial<Record<EssTabKey, { icon: IconName; color: string }>> = {
  balances: { icon: "leave", color: "var(--ios-green)" },
  payslips: { icon: "wallet", color: "var(--ios-blue)" },
  expenses: { icon: "receipt", color: "var(--ios-orange)" },
  announcements: { icon: "megaphone", color: "var(--ios-red)" },
  punches: { icon: "clock", color: "var(--ios-blue)" },
  sheet: { icon: "list", color: "var(--ios-green)" },
  worklog: { icon: "notebook", color: "var(--ios-orange)" },
  company: { icon: "building", color: "var(--ios-blue)" },
  jobs: { icon: "briefcase", color: "var(--ios-green)" },
  projects: { icon: "folder", color: "var(--ios-orange)" },
  vehicles: { icon: "car", color: "var(--ios-red)" },
  bonus: { icon: "coin", color: "var(--ios-orange)" },
  kpi: { icon: "chart", color: "var(--ios-blue)" },
  mydata: { icon: "user", color: "var(--ios-green)" },
};

function IconTile({ tabKey, size = "md" }: { tabKey: EssTabKey; size?: "md" | "lg" }) {
  const visual = TAB_VISUAL[tabKey] ?? { icon: "more" as IconName, color: "var(--brand)" };
  return (
    <span
      aria-hidden="true"
      className={`flex shrink-0 items-center justify-center ${size === "lg" ? "h-12 w-12 rounded-2xl" : "h-9 w-9 rounded-[10px]"}`}
      style={{ color: visual.color, backgroundColor: `color-mix(in srgb, ${visual.color} 12%, white)` }}
    >
      <Icon name={visual.icon} className={size === "lg" ? "h-6 w-6" : "h-5 w-5"} />
    </span>
  );
}

const rowCls =
  "flex min-h-[52px] items-center gap-3 px-1 py-2 text-base text-gray-800 active:bg-gray-50 sm:text-[15px]";

/**
 * 通知偏好（M13）：站內通知一律照收，這裡只管**外部通道**。預設收合（很少改的設定不佔版面）；
 * 網址帶 #line（首頁 LINE 綁定提示）進來時自動展開並捲到綁定區。
 *
 * LINE（2026-12-24 恢復）：伺服器設好 LINE 環境變數（GET /me/line-binding 回 available）才顯示開關與綁定；
 * 沒設好就跟以前一樣只有 Email。
 *
 * 語意是「只有明示關掉才停送」——所以沒設過的人顯示為開啟，存的是明確的
 * true／false。設定存在 `user_preferences` 的 `notify.channels.v1`，投遞端
 * （apps/api/src/services/notification-delivery.ts）在送出前過濾。
 */
function NotifyChannelCard() {
  const [open, setOpen] = useState(false);
  const [prefs, setPrefs] = useState<NotifyChannelPrefs | null>(null);
  const [saving, setSaving] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [line, setLine] = useState<LineBindingStatus | null>(null);

  useEffect(() => {
    if (window.location.hash === "#line") setOpen(true);
  }, []);

  useEffect(() => {
    let active = true;
    getNotifyChannels()
      .then((value) => {
        if (active) setPrefs(value);
      })
      .catch(() => {
        if (active) setPrefs({});
      });
    getLineBinding()
      .then((value) => {
        if (active && value?.available) setLine(value);
      })
      .catch(() => undefined); // 舊 API／未設定：不顯示 LINE
    return () => {
      active = false;
    };
  }, []);

  // #line 進來：展開後等綁定區出現再捲過去（只捲一次）。
  useEffect(() => {
    if (!open || !line || window.location.hash !== "#line") return;
    document.getElementById("line")?.scrollIntoView({ behavior: "smooth", block: "center" });
  }, [open, line]);

  async function toggle(channel: "email" | "line") {
    if (!prefs) return;
    const next = { ...prefs, [channel]: prefs[channel] === false };
    setPrefs(next);
    setSaving(channel);
    setError(null);
    try {
      await putNotifyChannels(next);
    } catch (err) {
      setPrefs(prefs); // 存不進去就退回原狀，別讓畫面說謊
      setError(apiErrorMessage(err, "儲存失敗"));
    } finally {
      setSaving(null);
    }
  }

  const rows: Array<{ key: "email" | "line"; label: string; hint: string }> = [
    { key: "email", label: "Email 通知", hint: "簽核、公告、提醒寄到你的公司信箱" },
    ...(line ? [{ key: "line" as const, label: "LINE 通知", hint: "綁定後，提醒會傳到你的 LINE" }] : []),
  ];
  const summary =
    prefs === null
      ? "載入中…"
      : rows.map((r) => `${r.label.replace(" 通知", "")} ${prefs[r.key] === false ? "關" : "開"}`).join(" · ");

  return (
    <Card>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="flex min-h-11 w-full items-center gap-3 text-left"
      >
        <span
          aria-hidden="true"
          className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[10px]"
          style={{ color: "var(--ios-red)", backgroundColor: "color-mix(in srgb, var(--ios-red) 12%, white)" }}
        >
          <Icon name="bell" className="h-5 w-5" />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block text-base font-medium text-gray-900 sm:text-[15px]">通知偏好</span>
          <span className="block truncate text-xs text-gray-400">{summary}</span>
        </span>
        <Icon name="chevron" className={`h-5 w-5 shrink-0 text-gray-300 transition-transform ${open ? "rotate-90" : ""}`} />
      </button>
      {open &&
        (prefs === null ? (
          <Skeleton lines={1} className="mt-3" />
        ) : (
          <>
            <ul className="mt-2 divide-y divide-gray-100 border-t border-gray-100">
              {rows.map((row) => {
                const on = prefs[row.key] !== false;
                return (
                  <li key={row.key} className="flex items-center justify-between gap-3 py-3">
                    <div className="min-w-0">
                      <p className="text-base text-gray-800 sm:text-sm">{row.label}</p>
                      <p className="mt-0.5 text-xs text-gray-400">{row.hint}</p>
                    </div>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={on}
                      aria-label={row.label}
                      disabled={saving === row.key}
                      onClick={() => void toggle(row.key)}
                      className={`relative h-7 w-12 shrink-0 rounded-full transition disabled:opacity-50 ${
                        on ? "bg-[var(--ios-green)]" : "bg-gray-200"
                      }`}
                    >
                      <span
                        className={`absolute top-1 h-5 w-5 rounded-full bg-white shadow transition-all ${
                          on ? "left-6" : "left-1"
                        }`}
                      />
                    </button>
                  </li>
                );
              })}
            </ul>
            {line && (
              <div id="line" className="scroll-mt-20">
                <LineBindingBlock status={line} onChange={setLine} />
              </div>
            )}
            {error && <p className="mt-2 text-sm text-red-600">{error}</p>}
            <p className="mt-3 text-xs text-gray-400">站內通知不受這裡影響，一律會收到。</p>
          </>
        ))}
    </Card>
  );
}

function GroupCard({ title, items }: { title: string; items: EssTab[] }) {
  return (
    <Card title={title}>
      <ul className="-my-1 divide-y divide-gray-100">
        {items.map((item) => (
          <li key={item.key}>
            <Link href={item.href} className={rowCls}>
              <IconTile tabKey={item.key} />
              <span className="min-w-0 flex-1 truncate">{item.label}</span>
              <Icon name="chevron" className="h-5 w-5 shrink-0 text-gray-300" />
            </Link>
          </li>
        ))}
      </ul>
    </Card>
  );
}

export default function EssMorePage() {
  const state = useEssState();
  const router = useRouter();
  const [loggingOut, setLoggingOut] = useState(false);

  const groups = moreGroups(state.essTabs, state.features);
  const common = groups.find((g) => g.title === "常用");
  const rest = groups.filter((g) => g.title !== "常用");
  const links = internalLinksOf(state.features);
  const me = state.me;

  async function onLogout() {
    setLoggingOut(true);
    await essLogout(router);
  }

  return (
    <div className="space-y-4">
      {/* 帳號卡置頂：我是誰、後台、登出都在第一眼 */}
      <Card>
        <div className="flex items-center gap-3">
          <span
            aria-hidden="true"
            className="flex h-12 w-12 shrink-0 items-center justify-center rounded-full text-lg font-semibold text-white"
            style={{ background: "linear-gradient(135deg, var(--brand), color-mix(in srgb, var(--brand) 55%, var(--ios-blue)))" }}
          >
            {me?.name?.trim().slice(0, 1) ?? "·"}
          </span>
          {state.loaded || me ? (
            <div className="min-w-0 flex-1">
              <p className="truncate text-[17px] font-semibold text-gray-900">{me?.name ?? "—"}</p>
              <p className="mt-0.5 truncate text-sm text-gray-500">
                {[me?.empNo, me?.email].filter(Boolean).join(" · ") || "—"}
              </p>
            </div>
          ) : (
            <Skeleton lines={2} className="flex-1" />
          )}
        </div>
        <div className="mt-4 flex gap-2">
          {state.isAdmin && (
            <Link
              href="/admin"
              className="flex min-h-11 flex-1 items-center justify-center rounded-xl text-sm font-semibold"
              style={{ color: "var(--brand)", backgroundColor: "color-mix(in srgb, var(--brand) 12%, white)" }}
            >
              後台管理
            </Link>
          )}
          <Button variant="ghost" size="md" block className="flex-1 bg-[var(--ios-fill)] text-gray-700" onClick={onLogout} loading={loggingOut}>
            <Icon name="logout" className="h-5 w-5" />
            登出
          </Button>
        </div>
      </Card>

      {/* 常用四格：每月都會看的，一眼直達 */}
      {common && common.items.length > 0 && (
        <Card title="常用">
          <ul className="grid grid-cols-4 gap-2">
            {common.items.map((item) => (
              <li key={item.key}>
                <Link
                  href={item.href}
                  className="flex min-h-[84px] flex-col items-center justify-center gap-2 rounded-2xl px-1 py-3 text-center transition active:bg-gray-50"
                >
                  <IconTile tabKey={item.key} size="lg" />
                  <span className="text-xs font-medium leading-tight text-gray-800">{item.label}</span>
                </Link>
              </li>
            ))}
          </ul>
        </Card>
      )}

      {rest.map((group) => (
        <GroupCard key={group.title} title={group.title} items={group.items} />
      ))}

      {links.length > 0 && (
        <Card title="內部連結">
          <ul className="-my-1 divide-y divide-gray-100">
            {links.map((link) => (
              <li key={`${link.name}-${link.url}`}>
                <a href={link.url} target="_blank" rel="noreferrer" className={rowCls}>
                  <span
                    aria-hidden="true"
                    className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[10px]"
                    style={{ color: "var(--ios-blue)", backgroundColor: "color-mix(in srgb, var(--ios-blue) 12%, white)" }}
                  >
                    <Icon name="link" className="h-5 w-5" />
                  </span>
                  <span className="min-w-0 flex-1 truncate">{link.name}</span>
                  <Icon name="chevron" className="h-5 w-5 shrink-0 text-gray-300" />
                </a>
              </li>
            ))}
          </ul>
        </Card>
      )}

      <NotifyChannelCard />
    </div>
  );
}

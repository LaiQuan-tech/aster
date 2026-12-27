"use client";

/**
 * 首頁小提示：公司開了 LINE 打卡提醒、本人還沒綁定 → 帶去「更多」綁定（2026-12-27）。
 * 公司沒開就完全不打 API；關閉後記在這台裝置（每人各記），不再出現。
 */
import { useEffect, useState } from "react";
import Link from "next/link";
import { getLineBinding } from "@/lib/ess-api";
import { useEssState } from "@/lib/ess-state";
import { browserStorage } from "@/lib/wfh-punch";

export const LINE_HINT_KEY = "ess.lineBindHint.dismissed";

/** tenants.features 裡的打卡提醒有開、而且會用 LINE 發。 */
export function lineRemindersOn(features: Record<string, unknown> | null): boolean {
  const cfg = features?.punchReminders as { enabled?: unknown; channels?: unknown } | undefined;
  return cfg?.enabled === true && Array.isArray(cfg.channels) && cfg.channels.includes("line");
}

export function LineBindHintCard({ onDismiss }: { onDismiss: () => void }) {
  return (
    <div className="flex items-center gap-3 rounded-2xl border border-gray-200 bg-white px-4 py-3 text-sm text-gray-700">
      <p className="min-w-0 flex-1">
        常忘記打卡？綁定 LINE，沒打卡時會提醒你。{" "}
        <Link href="/ess/more#line" className="font-medium underline" style={{ color: "var(--brand)" }}>
          去綁定
        </Link>
      </p>
      <button type="button" onClick={onDismiss} className="min-h-11 shrink-0 px-2 text-gray-500">
        不再提示
      </button>
    </div>
  );
}

export function LineBindHint() {
  const { features, me } = useEssState();
  const on = lineRemindersOn(features);
  const key = me ? `${LINE_HINT_KEY}.${me.id}` : null;
  const [show, setShow] = useState(false);

  useEffect(() => {
    if (!on || !key) return;
    let active = true;
    try {
      if (browserStorage()?.getItem(key)) return;
    } catch {
      // 讀不到裝置紀錄 → 照常提示
    }
    getLineBinding()
      .then((s) => active && setShow(s.available && !s.bound && s.remind === true))
      .catch(() => undefined); // 加分項，失敗就不提示
    return () => {
      active = false;
    };
  }, [on, key]);

  if (!on || !show || !key) return null;
  return (
    <LineBindHintCard
      onDismiss={() => {
        setShow(false);
        try {
          browserStorage()?.setItem(key, "1");
        } catch {
          // 存不進去 → 下次還會出現
        }
      }}
    />
  );
}

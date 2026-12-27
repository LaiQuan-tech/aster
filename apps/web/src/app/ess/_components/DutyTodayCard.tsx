"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { Card, Pill } from "@/components/ess-ui";
import { DUTY_LABEL, getDutyToday, type DutyToday } from "@/lib/people-extras-api";
import { getDutySwapOverview, type DutySwapOverview } from "@/lib/duty-swap-api";

/**
 * 「今日輪值」卡（M8 輪播排班＋sql/0206 換班）——掛在 /ess 首頁。
 *
 * 顯示：今天的值日／總機、我下一次輪值、換班待處理筆數（等我回覆／
 * 開放認領／我提出的），整卡可點進 /ess/duty 換班頁。
 * 今天沒排、近期也沒我的班、又沒有待處理換班就整張不顯示（首頁不放噪音）；
 * 載入中與失敗都不顯示骨架，避免首頁版面跳動。
 */
export function DutyTodayCard() {
  const [today, setToday] = useState<DutyToday | null>(null);
  const [overview, setOverview] = useState<DutySwapOverview | null>(null);

  useEffect(() => {
    let active = true;
    getDutyToday()
      .then((res) => {
        if (active) setToday(res);
      })
      .catch(() => null); // 值日排班不是關鍵路徑，失敗就當作沒排
    getDutySwapOverview()
      .then((res) => {
        if (active) setOverview(res);
      })
      .catch(() => null);
    return () => {
      active = false;
    };
  }, []);

  const counts = overview?.counts;
  const pendingTotal = counts ? counts.awaitingMe + counts.openClaims + counts.myPending : 0;
  const myNext = overview?.mine[0] ?? null;
  const hasToday = !!(today?.duty || today?.reception);
  if (!hasToday && !myNext && pendingTotal === 0) return null;

  return (
    <Card
      title="今日輪值"
      action={
        <Link href="/ess/duty" className="font-medium text-[var(--brand)]">
          值日換班
          {pendingTotal > 0 && (
            <Pill tone="amber" className="ml-1.5">
              待處理 {pendingTotal}
            </Pill>
          )}
        </Link>
      }
    >
      <Link href="/ess/duty" className="block">
        <dl className="flex flex-wrap gap-x-8 gap-y-2 text-sm">
          {today?.duty && (
            <div className="flex items-baseline gap-2">
              <dt className="text-gray-500">值日</dt>
              <dd className="font-medium text-gray-900">{today.duty.name ?? "—"}</dd>
            </div>
          )}
          {today?.reception && (
            <div className="flex items-baseline gap-2">
              <dt className="text-gray-500">總機</dt>
              <dd className="font-medium text-gray-900">{today.reception.name ?? "—"}</dd>
            </div>
          )}
          {myNext && (
            <div className="flex items-baseline gap-2">
              <dt className="text-gray-500">我下一次</dt>
              <dd className="font-medium text-gray-900">
                {myNext.work_date.slice(5).replace("-", "/")} {DUTY_LABEL[myNext.duty_type]}
              </dd>
            </div>
          )}
        </dl>
        {counts && pendingTotal > 0 && (
          <p className="mt-2 text-xs text-gray-500">
            {[
              counts.awaitingMe > 0 ? `等你回覆 ${counts.awaitingMe} 筆` : null,
              counts.openClaims > 0 ? `開放認領 ${counts.openClaims} 筆` : null,
              counts.myPending > 0 ? `你提出的待回覆 ${counts.myPending} 筆` : null,
            ]
              .filter(Boolean)
              .join("・")}
          </p>
        )}
      </Link>
    </Card>
  );
}

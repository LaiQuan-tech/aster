"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { Icon } from "@/components/ess-ui";
import { getMyWorklogStatus } from "@/lib/ess-api";
import { worklogCardLines, type WorklogStatus } from "@/lib/worklog";

/**
 * ESS 首頁「工作日誌」提醒卡（2026-12-07，照 OvertimeCapCard 的寫法）。
 *
 * 讀 `GET /my/worklog/status`：有缺寫日顯示「N 天工作日誌未寫」、本週計畫該交沒交顯示「本週工作計畫未交」，
 * 點整張卡進 /ess/worklog。enabled=false（模組關閉／資料表不存在）、沒有缺漏、載入失敗或後端還沒有
 * 這支端點（404）→ 整張卡不顯示（回 null），不干擾打卡動線。顯示條件見 lib/worklog.ts 的 worklogCardLines。
 */
export function WorklogStatusCard({ refreshKey = 0 }: { refreshKey?: number }) {
  const [status, setStatus] = useState<WorklogStatus | null>(null);

  useEffect(() => {
    let active = true;
    void getMyWorklogStatus()
      .then((data) => {
        if (active) setStatus(data);
      })
      .catch(() => {
        if (active) setStatus(null);
      });
    return () => {
      active = false;
    };
  }, [refreshKey]);

  const lines = worklogCardLines(status);
  if (lines.length === 0) return null;

  return (
    <Link
      href="/ess/worklog"
      className="ios-card flex items-center gap-3 rounded-2xl border border-red-100 bg-red-50/60 p-4 shadow-sm active:bg-red-50 sm:p-5"
    >
      <div className="min-w-0 flex-1">
        <p className="text-[17px] font-semibold tracking-tight text-gray-900">工作日誌</p>
        <ul className="mt-1 space-y-0.5">
          {lines.map((line) => (
            <li key={line} className="text-sm font-medium text-red-700">
              {line}
            </li>
          ))}
        </ul>
      </div>
      <Icon name="chevron" className="h-4 w-4 shrink-0 text-[#c4c4c7]" />
    </Link>
  );
}

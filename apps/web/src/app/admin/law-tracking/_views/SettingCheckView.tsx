"use client";

import Link from "next/link";
import { useMemo } from "react";
import { Card } from "@/components/admin-ui";
import { todayTaipei } from "@/lib/employee-status";
import { buildRuleOverview, type RuleOverview } from "@/lib/rule-overview";
import { useLawTrackingData } from "./useLawTrackingData";

/** 一行摘要（純顯示）。讀取失敗只說無法判斷，不顯示任何「符合」的結論。 */
export function SettingCheckSummary({ overview, error }: { overview: RuleOverview | null; error: string | null }) {
  const text = error ? `讀取失敗，無法判斷有沒有要確認的（${error}）` : !overview ? "正在讀取公司設定…" : overview.headline;
  const tone = error ? "text-red-700" : overview && overview.fix.length > 0 ? "text-amber-900" : "text-gray-900";
  return (
    <Card>
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 text-sm">
        <p role={error ? "alert" : "status"}>
          <span className="text-gray-500">公司設定檢查：</span>
          <span className={`font-semibold ${tone}`}>{text}</span>
        </p>
        <Link href="/admin/module-settings" className="shrink-0 font-medium text-blue-700 underline">
          到規則參數看對照表
        </Link>
      </div>
      {!error && overview?.notices.map((notice) => <p key={notice} className="mt-2 text-sm text-amber-900">{notice}</p>)}
    </Card>
  );
}

/** 法規追蹤 → 法規更新紀錄最上方：公司設定和法規差多少的一行摘要；完整對照表只放在「設定 → 規則參數」。 */
export function SettingCheckView() {
  const { data, error } = useLawTrackingData(true);
  const overview = useMemo(
    () => (data ? buildRuleOverview({ rules: data.rules, leaveTypes: data.leaveTypes, today: todayTaipei(), version: data.version }) : null),
    [data],
  );
  return <SettingCheckSummary overview={overview} error={error} />;
}

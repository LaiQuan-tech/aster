"use client";

import { useMemo } from "react";
import { Card, Empty, ErrorText } from "@/components/admin-ui";
import { todayTaipei } from "@/lib/employee-status";
import { buildLeaveStandards, periodText } from "@/lib/law-tracking";
import { LeaveStandardList } from "../_components";
import { useLawTrackingData } from "./useLawTrackingData";

/** 記假標準：法定假別（@hr/rules STATUTORY_LEAVES）對照公司假別主檔與現行規則的特休設定。 */
export function LeaveStandardsView() {
  const { data, error } = useLawTrackingData(true);
  const today = todayTaipei();
  const standards = useMemo(() => (data ? buildLeaveStandards({ leaveTypes: data.leaveTypes, rules: data.rules, today }) : null), [data, today]);

  if (error) return <ErrorText>{error}</ErrorText>;
  if (!standards) {
    return (
      <Card>
        <Empty>載入中…</Empty>
      </Card>
    );
  }
  return (
    <>
      <Card title="怎麼看這一頁">
        <div className="space-y-2 text-sm leading-6 text-gray-700">
          <p className="font-medium text-gray-900">以下是 {periodText(today.slice(0, 7))}適用的標準（以今天 {today} 為準）。請假是依「請假那一天」的法規與設定計算，所以其他日期的假可能適用不同的版本。</p>
          <p>這裡列出系統目前支援的每一種假：可以請多少、怎麼扣薪、要不要證明。內容直接讀系統計算時用的同一份資料，法規或公司設定一改，這裡會跟著變。</p>
          <p>
            <span className="font-medium text-gray-900">公司設定和法定不一樣時</span>
            ：扣薪比例取對員工有利的那一個；公司設定扣得比法律多，系統會自動改照法律。可請的日數依請假當天的法規計算。
          </p>
        </div>
      </Card>
      <LeaveStandardList title="法定假別" intro={`以今天（${today}，台灣時間）適用的法規為準；之後會生效的變更以黃色標示。`} items={standards.statutory} />
      {standards.custom.length > 0 && <LeaveStandardList title="公司自訂假別" intro="法規沒有規定的假別，照公司自己的設定。" items={standards.custom} />}
    </>
  );
}

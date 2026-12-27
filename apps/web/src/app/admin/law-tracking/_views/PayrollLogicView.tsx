"use client";

import { useMemo } from "react";
import { Card, Empty, ErrorText } from "@/components/admin-ui";
import { todayTaipei } from "@/lib/employee-status";
import { EXAMPLE_BASE_SALARY, buildPayrollLogic, periodText, ruleVersionText } from "@/lib/law-tracking";
import { StatutoryInsuranceCard } from "../../module-settings/StatutoryInsuranceCard";
import { StandardSectionCard } from "../_components";
import { useLawTrackingData } from "./useLawTrackingData";

/** 算薪邏輯：現行規則（GET /rule-config）＋法定數值（@hr/rules）。級距表重用「規則參數」頁的 StatutoryInsuranceCard。 */
export function PayrollLogicView() {
  const { data, error } = useLawTrackingData(false);
  const period = todayTaipei().slice(0, 7);
  const sections = useMemo(() => (data ? buildPayrollLogic({ rules: data.rules, period }) : null), [data, period]);

  if (error) return <ErrorText>{error}</ErrorText>;
  if (!data || !sections) {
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
          <p className="font-medium text-gray-900">以下是 {periodText(period)}適用的規則。計算其他月份的薪資時，用的是該月份當時生效的規則與法定數值，可能和這裡不同。</p>
          <p>數字直接讀自目前生效的公司規則與系統內建的法定數值，不是另外寫的說明文字。</p>
          <p>
            <span className="font-medium text-gray-900">目前生效：</span>
            {ruleVersionText(data.version)}
          </p>
          <p>
            <span className="font-medium text-gray-900">公司設定和法定不一樣時</span>
            ：兩個都列出來，並標明系統實際用哪一個。勞健保費率與級距一律照政府公告；加班、工時等公司可以自己訂的項目照公司設定，要確認的地方會用黃色提醒，明細會寫明法定標準。
          </p>
          <p>舉例一律用月薪 {EXAMPLE_BASE_SALARY.toLocaleString("zh-TW")} 元示範，不是任何人的實際薪資。</p>
        </div>
      </Card>
      {sections.map((section) => (
        <StandardSectionCard key={section.key} section={section} />
      ))}
      <StatutoryInsuranceCard />
    </>
  );
}

"use client";

/**
 * 規則參數（/admin/module-settings）。2026-12-27 業主：「這邊重新設計，要一目瞭然，系統目前的設定，跟法規建議的參數」。
 * 一進來是「總覽」對照表，要改哪一項就在那一列改。存檔邏輯在 _components/useRuleSettings，比對在 lib/rule-overview。
 * 分頁記在網址 ?tab=；頁面標題與說明由 AdminShell 依路由表渲染。
 */
import { Suspense } from "react";
import { useSearchParams } from "next/navigation";
import { Card, Segmented, Skeleton } from "@/components/admin-ui";
import { RULES_TABS, parseRulesTab, type RulesTab } from "@/lib/rule-overview";
import { FormParametersCard } from "./_components/FormParametersCard";
import { PunchReminderSettings } from "./_components/PunchReminderSettings";
import { RuleFeedback } from "./_components/RuleFeedback";
import { RuleOverviewPanel } from "./_components/RuleOverviewPanel";
import { RawJsonCard, RuleVersionsCard } from "./_components/RuleVersions";
import { useRuleSettings } from "./_components/useRuleSettings";
import { StatutoryInsuranceCard } from "./StatutoryInsuranceCard";

export default function ModuleSettingsPage() {
  // useSearchParams 需要 Suspense 邊界（next build 的 CSR bailout 規則）。
  return (
    <Suspense fallback={<Skeleton lines={6} />}>
      <ModuleSettings />
    </Suspense>
  );
}

function ModuleSettings() {
  const tab = parseRulesTab(useSearchParams()?.get("tab"));
  const s = useRuleSettings();
  const setTab = (next: RulesTab) => {
    const url = new URL(window.location.href);
    if (next === "overview") url.searchParams.delete("tab");
    else url.searchParams.set("tab", next);
    s.clearFeedback();
    window.history.replaceState(null, "", url);
  };
  return (
    <>
      <Segmented<RulesTab> aria-label="規則參數分頁" compact options={RULES_TABS} value={tab} onChange={setTab} className="w-full md:max-w-lg" />

      {tab === "overview" && <RuleOverviewPanel s={s} />}

      {tab === "insurance" && (
        <>
          <Card>
            <p className="text-sm leading-6 text-gray-700">
              這一頁的費率與級距由系統依法規自動套用，不用設定。公司可以改的勞退提撥率、員工自提基數、伙食費免稅額，請到
              <button type="button" className="mx-1 font-medium text-blue-700 underline" onClick={() => setTab("overview")}>總覽</button>
              那一列按「修改」。
            </p>
          </Card>
          <StatutoryInsuranceCard />
        </>
      )}

      {tab === "reminder" && <PunchReminderSettings />}

      {/* 一直掛著、只切換顯示：填到一半切去別的分頁不會不見。 */}
      <div hidden={tab !== "other"} className="space-y-4 md:space-y-6">
        {tab === "other" && <RuleFeedback s={s} />}
        <FormParametersCard />
        <RuleVersionsCard s={s} />
        <RawJsonCard s={s} />
      </div>
    </>
  );
}

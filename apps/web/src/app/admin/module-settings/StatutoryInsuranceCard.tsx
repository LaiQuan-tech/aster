"use client";

import { Card } from "@/components/admin-ui";
import { todayDateKey } from "@/lib/salary-history";
// web 沒有相依 @hr/rules 套件：直接 import 零相依的原始檔（同 lib/ess-notifications.ts 的 notification-link）。
import { nextStatutoryTw, statutoryTwFor, statutoryTwWarnings, type StatutoryTwVersion } from "../../../../../../packages/rules/src/statutory-tw";
import { DEFAULT_PENSION_WAGE_BRACKETS } from "../../../../../../packages/rules/src/pension-wage-levels";

const money = (n: number) => n.toLocaleString("zh-TW");
const pct = (n: number) => `${Math.round(n * 10000) / 100}%`;

function Levels({ title, levels }: { title: string; levels: readonly number[] }) {
  return (
    <details className="rounded-md bg-gray-50 px-3 py-2">
      <summary className="cursor-pointer text-sm text-gray-700">
        {title}（{levels.length} 級，{money(levels[0]!)}～{money(levels[levels.length - 1]!)}）
      </summary>
      <p className="mt-2 text-xs leading-6 text-gray-600">{levels.map(money).join("、")}</p>
    </details>
  );
}

function Version({ version, heading }: { version: StatutoryTwVersion; heading: string }) {
  const { labor, health, minimumWage } = version;
  const pension = DEFAULT_PENSION_WAGE_BRACKETS.find((b) => b.effectiveFrom === version.effectiveFrom);
  const rows: Array<[string, string]> = [
    ["勞保普通事故", `${pct(labor.ordinaryRate)}，員工自付 ${pct(labor.employeeShare)}`],
    ["就業保險", `${pct(labor.employmentRate)}，員工自付 ${pct(labor.employeeShare)}`],
    ["健保", `${pct(health.rate)}，員工自付 ${pct(health.employeeShare)}，眷屬最多計 3 口`],
    ["最低工資", `每月 ${money(minimumWage.monthly)} 元、每小時 ${money(minimumWage.hourly)} 元`],
  ];
  return (
    <section className="space-y-3 rounded-md border border-gray-200 p-3" data-testid={`statutory-${version.effectiveFrom}`}>
      <p className="text-sm font-medium text-gray-900">
        {heading}（{version.effectiveFrom} 起）
      </p>
      {version.pending.length > 0 && (
        <p className="rounded-md bg-amber-50 px-3 py-2 text-xs text-amber-800">尚待政府正式公告：{version.pending.join("、")}。</p>
      )}
      <dl className="space-y-1 text-sm">
        {rows.map(([k, v]) => (
          <div key={k} className="flex flex-wrap gap-x-3">
            <dt className="w-24 shrink-0 text-gray-500">{k}</dt>
            <dd className="text-gray-900">{v}</dd>
          </div>
        ))}
      </dl>
      <div className="space-y-2">
        <Levels title="勞保投保薪資分級表" levels={labor.levels} />
        <Levels title="勞保部分工時級距" levels={labor.partTimeLevels} />
        <Levels title="就保投保薪資分級表" levels={labor.employmentLevels} />
        <Levels title="健保投保金額分級表" levels={health.levels} />
        {pension && <Levels title="勞退月提繳分級表" levels={pension.levels} />}
      </div>
      <ul className="space-y-1 text-xs text-gray-500">
        {version.sources.map((s) => (
          <li key={s.url}>
            來源：
            <a href={s.url} target="_blank" rel="noreferrer" className="break-all text-blue-600 hover:underline">
              {s.label}
            </a>
          </li>
        ))}
      </ul>
    </section>
  );
}

/** 勞健保費率與級距（唯讀，2026-12-24）：數值內建在 packages/rules/src/statutory-tw.ts，依薪資月份自動套用。 */
export function StatutoryInsuranceCard() {
  const period = todayDateKey().slice(0, 7);
  const current = statutoryTwFor(period);
  const next = nextStatutoryTw(period);
  // 目前適用版本的待公告項目已列在該版本區塊裡，這裡只提醒「該年度尚未內建」。
  const outdated = current && current.effectiveFrom.slice(0, 4) < period.slice(0, 4) ? statutoryTwWarnings(period)[0] : null;
  return (
    <Card>
      <div className="mb-4">
        <h2 className="text-base font-semibold text-gray-900">勞健保費率與級距（依法規自動套用）</h2>
        <p className="mt-1 text-sm text-gray-500">
          系統依薪資月份自動使用當時的法定數值，不需要也不能在這裡修改。員工的投保薪資留空時，依本薪＋計入投保的固定津貼自動對級距。
        </p>
      </div>
      {outdated && <p className="mb-3 rounded-md bg-rose-50 px-3 py-2 text-sm text-rose-800">{outdated}</p>}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        {current && <Version version={current} heading="目前適用" />}
        {next && <Version version={next} heading="下一期" />}
      </div>
    </Card>
  );
}

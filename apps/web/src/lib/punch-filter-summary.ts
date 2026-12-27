/**
 * 打卡紀錄頁（admin/punch-records 的「打卡紀錄」分頁）折疊列上要顯示的條件文字。純函式，方便測試。
 *
 * 日期一進頁就預設「近 7 天」：那不是使用者自己加的條件，所以不算進條件數、也不讓「清除條件」出現
 * （按了不會有變化）；改用中性的 `scope`（「近 7 天」）告訴使用者目前看的是哪一段，不是全部歷史。
 * 使用者改過日期才算一個條件。類型快選鈕（上班／下班）雖然在折疊區外面，選了也算一個條件，
 * 折疊列才不會在有條件時顯示成中性的「篩選」。
 */
import { appliedFilters } from "@/lib/filter-panel";

export const PUNCH_DEFAULT_SCOPE = "近 7 天";

export function punchFilterSummary(input: {
  deptName: string;
  employeeName: string;
  typeLabel: string;
  sourceLabel: string;
  locationOnly: boolean;
  from: string;
  to: string;
  defaultFrom: string;
  defaultTo: string;
}): { applied: string[]; scope: string | null } {
  const isDefaultRange = input.from === input.defaultFrom && input.to === input.defaultTo;
  const hasRange = input.from !== "" || input.to !== "";
  return {
    applied: appliedFilters([
      ["類型", input.typeLabel],
      ["單位", input.deptName],
      ["員工", input.employeeName],
      ["日期", !isDefaultRange && hasRange ? `${input.from || "最早"}～${input.to || "最新"}` : ""],
      ["打卡方式", input.sourceLabel],
      ["有地點", input.locationOnly],
    ]),
    scope: isDefaultRange ? PUNCH_DEFAULT_SCOPE : null,
  };
}

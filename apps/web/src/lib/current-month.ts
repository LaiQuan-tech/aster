import { TAIPEI_TZ, todayKey } from "./ess-format";

/**
 * 「本月」（台北時區）的 `YYYY-MM`；`now` 可注入以利測試。
 *
 * 不要用 `new Date().toISOString().slice(0, 7)`：那是 UTC，每月 1 日台北 00:00–07:59 會被算成上個月
 * （同 lib/attendance-sheets-api.ts currentSheetPeriod 的說明；這支只依賴 ess-format，給不想載入整份
 * attendance-sheets-api 的頁面用）。
 */
export function currentMonthTaipei(now: Date | number | string = new Date()): string {
  return todayKey(TAIPEI_TZ, now).slice(0, 7);
}

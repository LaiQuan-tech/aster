/** 選一個月份（YYYY-MM）帶出起迄日：當月迄日＝今天，其他月份＝月底。`today` 是 YYYY-MM-DD。 */
export function monthRange(month: string, today: string): { from: string; to: string } | null {
  const m = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(month);
  if (!m) return null;
  const lastDay = new Date(Date.UTC(Number(m[1]), Number(m[2]), 0)).getUTCDate();
  return { from: `${month}-01`, to: month === today.slice(0, 7) ? today : `${month}-${String(lastDay).padStart(2, "0")}` };
}

/** 目前三格剛好是某個整月 → 回那個月份（給「月份」格顯示）；自己調過區間就回空字串。 */
export function monthOfRange(from: string, to: string, period: string, today: string): string {
  const range = monthRange(period, today);
  return range && range.from === from && range.to === to ? period : "";
}

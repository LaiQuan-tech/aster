/**
 * 民國年誤填防呆（2026-12-27）：日期欄把民國 115 年填成 0115，年資會多算一千多年。
 * 畫面離開欄位時自動換成西元（ROC_AUTO_MIN 以上），API 收到年份早於 1900 的日期一律擋下。
 */
export const MIN_DATE_YEAR = 1900;
/** 民國 30（1941）～199 年才自動換算；更小的多半是年份還沒打完。 */
const ROC_AUTO_MIN = 30;
const ROC_MAX = 199;

const DATE_RE = /^(\d{4})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])(?=$|T)/;

/** '0115-11-02' → '2026-11-02'；不是民國年 → null。 */
export function rocDateToAd(value: string): string | null {
  const m = DATE_RE.exec(value);
  if (!m) return null;
  const year = Number(m[1]);
  if (year < ROC_AUTO_MIN || year > ROC_MAX) return null;
  return `${year + 1911}${value.slice(4)}`;
}

/** 日期年份不合理時的說明；沒問題（或不是日期）→ null。 */
export function implausibleDateMessage(value: string): string | null {
  const m = DATE_RE.exec(value);
  if (!m || Number(m[1]) >= MIN_DATE_YEAR) return null;
  const day = value.slice(0, 10);
  const ad = rocDateToAd(day);
  return ad ? `日期 ${day} 看起來填成民國年了，請改成西元 ${ad}` : `日期 ${day} 的年份不正確，請填西元年（例如 2026）`;
}

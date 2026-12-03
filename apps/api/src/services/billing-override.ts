/**
 * 人工指定金額的理由（2026-12-03 業主回饋）。
 *
 * 原規則：overrideAmount 有值就必須有 overrideReason（DB CHECK 同樣要求），因為「偏離期程的金額是談出來的，
 * 要留得下痕跡」。但整份期程本來就用金額排（該期沒填 %）時，沒有「偏離比例」這回事，要使用者再填理由只是多一道手續。
 *
 * 所以：該期 % 沒填、只填金額、沒寫理由 → 自動記成 AMOUNT_ONLY_REASON。
 * 有填 %、又另外指定一個金額時，仍然要使用者自己填理由。
 */
export const AMOUNT_ONLY_REASON = "依金額直接指定（未填 %）"

type Overridable = {
  percentage?: number | null
  overrideAmount?: number | null
  overrideReason?: string | null
}

export function withAmountOnlyReason<T extends Overridable>(item: T): T {
  const hasAmount = item.overrideAmount !== null && item.overrideAmount !== undefined
  const noPct = item.percentage === null || item.percentage === undefined
  const noReason = !item.overrideReason || item.overrideReason.trim() === ""
  return hasAmount && noPct && noReason ? { ...item, overrideReason: AMOUNT_ONLY_REASON } : item
}

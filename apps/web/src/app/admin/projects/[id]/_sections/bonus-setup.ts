/** 專案頁的獎金設定提示與「去處理」連結的捲動（純函式＋一個 DOM 小工具）。 */

/**
 * 有合約、但沒設獎金比例或沒有成員 → 一句小字；不需要提示回 null。
 * 看不到獎金比例的人不判斷比例；已用每期款發獎金的案不需要比例與成員，不提示。
 */
export function bonusSetupHint(p: {
  shareMode: string;
  contractAmount: number | null;
  bonusRatePct: number | null;
  legacyBonusPool: number | null;
  profitHidden: boolean;
  memberCount: number;
  usesBillingBonus: boolean;
  /** 上方已經有「尚未設定獎金比例」的黃色提示。 */
  rateAlreadyWarned: boolean;
}): string | null {
  if (!(p.contractAmount !== null && p.contractAmount > 0) || p.usesBillingBonus) return null;
  const missing: string[] = [];
  if (p.shareMode === "pool_pct" && !p.profitHidden && !p.rateAlreadyWarned && p.bonusRatePct === null && !(p.legacyBonusPool !== null && p.legacyBonusPool > 0)) missing.push("獎金比例");
  if (p.memberCount === 0) missing.push("成員");
  return missing.length > 0 ? `還沒設${missing.join("和")}，設好才會自動結算獎金。` : null;
}

/** 專案頁是非同步載入，瀏覽器自己的錨點捲動會落空：內容出來後再捲一次。只認本頁的 project-* 錨點。 */
export function scrollToProjectHash(hash: string, doc: Pick<Document, "getElementById"> = document): boolean {
  const id = hash.replace(/^#/, "");
  if (!/^project-[a-z]+$/.test(id)) return false;
  // 付款階段的獎金欄看不到（沒權限）時退到請款期程。
  const el = doc.getElementById(id) ?? (id === "project-stages" ? doc.getElementById("project-billings") : null);
  el?.scrollIntoView({ block: "start" });
  return !!el;
}

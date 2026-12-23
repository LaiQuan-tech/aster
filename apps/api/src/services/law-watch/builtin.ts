import type { LawItem, LawSnapshot } from "./parse.js"

/**
 * 「系統內建的法定數值版本」介面。
 *
 * 法規監測只**讀**這份資訊來顯示與提醒，絕不改任何費率或計薪。實際數值表在 @hr/rules（勞健保／假別），
 * 由 builtin-provider.ts 依那些匯出產生；啟動時呼叫 setStatutoryVersionProvider(...) 接上（見 app.ts）。
 * 沒接上時 connected=false：畫面顯示「尚未接上」並提示無法判斷年度數值，但不發年度提醒通知。
 */
export interface BuiltinSourceVersion {
  /** 給人看的版本說明，例：「2027-01-01 起適用」。 */
  label: string
  /** 內建法規版本的日期（YYYY-MM-DD）；官網修正日比它晚＝官方較新。 */
  amendedOn?: string | null
  /** 內建數值的生效日；官網清單出現更晚的適用日＝官方較新（分級表、最低工資）。 */
  effectiveFrom?: string | null
  /** 內建仍用暫定值、等正式公告的項目：出現符合標題的非草案公告＝官方較新。寫明適用日的看 effectiveFrom，其餘看公告日 since（都含當日）。 */
  awaiting?: { since: string; effectiveFrom: string; titles: RegExp[] } | null
}

export interface BuiltinStatutoryInfo {
  connected: boolean
  /** 來源 key（sources.ts）→ 內建版本。 */
  bySource: Record<string, BuiltinSourceVersion>
  /** 已內建法定數值的西元年度。 */
  coveredYears: number[]
  /** 仍待政府正式公告、目前用暫定值的項目；confirm＝要人工確認什麼、到哪裡看（含官方網址）。 */
  pending: Array<{ year: number; label: string; confirm?: string }>
}

export type StatutoryVersionProvider = () => BuiltinStatutoryInfo

const notConnected: StatutoryVersionProvider = () => ({ connected: false, bySource: {}, coveredYears: [], pending: [] })

let provider: StatutoryVersionProvider = notConnected

/** 傳 null 還原成「尚未接上」。 */
export function setStatutoryVersionProvider(next: StatutoryVersionProvider | null): void {
  provider = next ?? notConnected
}

export function getBuiltinStatutoryInfo(): BuiltinStatutoryInfo {
  return provider()
}

/** 官方內容比系統內建版本新 → 回說明；沒有對應版本或沒有比較新 → null。 */
export function officialAhead(
  snapshot: LawSnapshot,
  version: BuiltinSourceVersion | undefined,
): { amendedOn: string | null; summary: string; items: LawItem[] } | null {
  if (!version) return null
  if (snapshot.mode === "law") {
    if (!version.amendedOn || snapshot.amendedOn <= version.amendedOn) return null
    return { amendedOn: snapshot.amendedOn, summary: `官方${snapshot.dateLabel} ${snapshot.amendedOn}，比系統內建版本（${version.label}）新`, items: [] }
  }
  const { effectiveFrom, awaiting } = version
  const items = snapshot.items.filter(
    (i) =>
      (effectiveFrom && i.effectiveFrom && i.effectiveFrom > effectiveFrom) ||
      (awaiting &&
        !i.draft &&
        (i.effectiveFrom ? i.effectiveFrom >= awaiting.effectiveFrom : !!i.date && i.date >= awaiting.since) &&
        awaiting.titles.some((re) => re.test(i.title))),
  )
  if (items.length === 0) return null
  const titles = [...new Set(items.map((i) => i.title))]
  return {
    amendedOn: items.reduce<string | null>((max, i) => (i.date && (!max || i.date > max) ? i.date : max), null),
    summary: `官方已有比系統內建版本（${version.label}）新的公告：${titles.slice(0, 3).join("；")}${titles.length > 3 ? ` 等 ${titles.length} 項` : ""}`,
    items: items.slice(0, 20),
  }
}

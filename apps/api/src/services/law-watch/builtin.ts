/**
 * 「系統內建的法定數值版本」介面。
 *
 * 法規監測只**讀**這份資訊來顯示與提醒，絕不改任何費率或計薪。實際數值表在 @hr/rules（勞健保／假別），
 * 由那邊提供 provider；啟動時呼叫 setStatutoryVersionProvider(...) 接上即可（見 app.ts）。
 * 沒接上時 connected=false：畫面顯示「尚未接上」，年度提醒視為「尚未內建」（寧可多提醒，不可默認已更新）。
 */
export interface BuiltinSourceVersion {
  /** 給人看的版本說明，例：「2027-01-01 起適用」。 */
  label: string
  /** 內建內容核對過的法規修正日（YYYY-MM-DD）；有填才會跟官網修正日比新舊。 */
  amendedOn?: string | null
}

export interface BuiltinStatutoryInfo {
  connected: boolean
  /** 來源 key（sources.ts）→ 內建版本。 */
  bySource: Record<string, BuiltinSourceVersion>
  /** 已內建法定數值的西元年度。 */
  coveredYears: number[]
  /** 仍待政府正式公告、目前用暫定值的項目。 */
  pending: Array<{ year: number; label: string }>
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

/**
 * 新增頁（ProjectApplicationForm）與編輯頁（ApplicationSheet）共用的文字（2026-12-10 兩頁統一）。
 * 純常數、不依賴 `@/` 別名：新增頁的純函式（project-application-form.ts）以相對路徑載入，vitest 也能直接跑。
 */

/** 工程名稱空白。 */
export const PROJECT_NAME_REQUIRED_MESSAGE = "工程名稱不可空白。";

/** 合約編號輸入框 placeholder。 */
export const PROJECT_NO_PLACEHOLDER = "選填（業主／客戶或內部編號）";

/** 設計面積單位文字。 */
export const SITE_AREA_UNIT = "m²（以實際設計結果為準）";

/** 結帳日／付款日 placeholder（客戶名冊有值時改顯示客戶的值）。 */
export const CLOSING_DAY_PLACEHOLDER = "例：每月 5 日";
export const PAYMENT_DAY_PLACEHOLDER = "例：次月 10 日";

/** 歸屬年度提示（API 會把 1～999 視為民國年 +1911）。 */
export const FISCAL_YEAR_HINT = "可填西元年或民國年（例：2026 或 115）；留空＝開案年度";

/** 審迄還款（技師公會代墊）placeholder。 */
export const GUILD_REPAYMENT_NOTE_PLACEHOLDER = "例：115.9.30 還款";

/** 填了銷售金額、但還沒選訂單類型（合約書／報價單）。 */
export const ORDER_DOC_REQUIRED_MESSAGE =
  "本案還沒有訂單文件，銷售金額無處可存：請先在「訂單」格勾選「報價單」（還沒簽約）或「合約書」（已簽約；付款階段才會依 % 算出各期金額），再按儲存。";

/** 勾了合約書、但沒填銷售金額。 */
export const CONTRACT_AMOUNT_REQUIRED_MESSAGE = "勾選「合約書」要一併填銷售金額（未稅）。";

/** 只有報價單時，付款階段不依 % 試算。 */
export const QUOTATION_NO_ESTIMATE_NOTICE =
  "只有報價單時付款階段不會依 % 試算（沒有合約總額）；人工指定的金額照存。之後得標簽約，在專案明細的申請單「訂單」格勾「合約書」，各期就會依 % 算出金額。";

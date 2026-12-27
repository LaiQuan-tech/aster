/**
 * 員工薪資頁下半部（固定津貼／歷程紀錄／健保眷屬／扶養親屬）精簡版 UI 的顯示字（2026-11-17 業主：「UI 改簡單一點」）。
 * 純函式，不 import React／DOM（單元測試 __tests__/payroll-panel-text.test.ts）。不碰任何資料邏輯。
 */

const fmt = (n: number) => n.toLocaleString("zh-TW");

/** 固定津貼精簡列摘要：沒有＝「無」；有＝「2 項・本月合計 3,000 元」。 */
export function fixedAllowanceSummaryText(count: number, activeTotal: number | null | undefined): string {
  if (count === 0) return "無";
  return activeTotal && activeTotal > 0 ? `${count} 項・本月合計 ${fmt(activeTotal)} 元` : `${count} 項`;
}

/** 歷程紀錄收合標題：「歷程紀錄（調薪 2・投保 1）」；都沒有＝「歷程紀錄（無紀錄）」。 */
export function historyTitle(salaryCount: number, insuredCount: number): string {
  if (salaryCount === 0 && insuredCount === 0) return "歷程紀錄（無紀錄）";
  return `歷程紀錄（調薪 ${salaryCount}・投保 ${insuredCount}）`;
}

/** 單段空白時的字：「無紀錄」；有＝「N 筆」。 */
export function countText(n: number, empty = "無紀錄"): string {
  return n === 0 ? empty : `${n} 筆`;
}

/** 扶養親屬一行：扣繳不看這份名單（扣繳人數另外設定），標明只是存查。 */
export function taxDependentsHeadline(count: number): string {
  return `扶養親屬：${count} 人（僅存查，不影響扣繳）`;
}

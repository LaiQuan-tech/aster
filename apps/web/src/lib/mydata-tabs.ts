/**
 * 員工端「我的資料」分頁（2026-12-27 I-16）：
 *   • 年資、職務經歷、工作經歷併成「年資與經歷」一頁，內部分三段。
 *   • 健保眷屬自成一頁（含備註），不再出現在每一頁下方。
 *   • 修改密碼固定在「聯絡與帳號」最下面。
 * 別頁可以用 `/ess/mydata?tab=<key>` 直接連到某一頁。
 */
export const MYDATA_TABS = [
  { key: "basic", label: "基本資料" },
  { key: "account", label: "聯絡與帳號" },
  { key: "dependents", label: "健保眷屬" },
  { key: "education", label: "學歷證照" },
  { key: "experience", label: "年資與經歷" },
] as const;

export type MydataTab = (typeof MYDATA_TABS)[number]["key"];

export function mydataTabFromSearch(search: string): MydataTab {
  const key = new URLSearchParams(search).get("tab");
  return MYDATA_TABS.find((t) => t.key === key)?.key ?? "basic";
}

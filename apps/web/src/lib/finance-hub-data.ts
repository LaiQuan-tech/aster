/**
 * 「費用與給付」合併頁與下方報銷／預支區塊會同時要同一批資料（進頁帶 ?section=、任何動作後一起重抓）：
 * 同一時間只打一次（lib/inflight-share.ts：只共用在途請求、不快取；之後才展開區塊或按重新整理一律重打）。
 */
import {
  getAdvances,
  getExpenseCategories,
  getExpenseClaims,
  getExpenseReview,
  getExpenseSettlements,
  getOutstandingAdvances,
} from "./admin-api";
import { shareInflight } from "./inflight-share";

export const hubExpenseClaims = (period: string) =>
  shareInflight(`expense-claims:${period}`, () => getExpenseClaims({ period }));
export const hubExpenseReview = (period: string) =>
  shareInflight(`expense-review:${period}`, () => getExpenseReview(period));
export const hubExpenseSettlements = (period: string) =>
  shareInflight(`expense-settlements:${period}`, () => getExpenseSettlements(period));
export const hubExpenseCategories = () => shareInflight("expense-categories", () => getExpenseCategories());
export const hubRequestedAdvances = () => shareInflight("advances:requested", () => getAdvances({ status: "requested" }));
export const hubOutstandingAdvances = () => shareInflight("advances:outstanding", () => getOutstandingAdvances());

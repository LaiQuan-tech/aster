/**
 * 後台首頁（app/admin/page.tsx）的讀取：GET /dashboard/boss-summary 一次拿齊「待處理事項＋公司總覽」要的數字
 * （平台管理員的專案、出缺勤、發薪另由 GET /dashboard/group-status 提供，見 lib/group-status.ts）；boss-summary 404（API 還是舊版）時退回 getPendingRequestsCount 只算假單。
 */
import { apiFetch } from "./api-client";

/**
 * 「待簽核假單」卡只要筆數：GET /requests?status=pending&countOnly=1 與
 * GET /requests?status=pending 權限、篩選條件完全相同，只回 `{ count }`，不撈整批列、
 * 不跑逐列補齊（原本這張卡拿整批 requests 只為了 .length，約 24KB）。
 * 部署先後相容：舊 API 不認得 countOnly 會忽略、照樣回 `{ requests: [...] }`，這裡退回
 * requests.length，卡片數字不受部署順序影響。
 */
export async function getPendingRequestsCount(): Promise<number> {
  const r = await apiFetch<{ count?: number; requests?: unknown[] }>("/requests?status=pending&countOnly=1");
  return r.count ?? r.requests?.length ?? 0;
}

/* ---------------------------------------------- GET /dashboard/boss-summary --- */

/** 這個角色看得到哪些區塊（後端 services/boss-summary.ts bossSummaryScope）；false＝沒權限，true 但值 null＝查詢失敗。 */
export interface BossScope {
  leaveApprovals: boolean;
  disbursementApprovals: boolean;
  attendance: boolean;
  overtime: boolean;
  people: boolean;
  /** 以下兩欄 2026-10-25 簡化版首頁才有；舊 API 沒回（undefined）→ 前端當「有權限、值讀不到」顯示「—」。 */
  receivables?: boolean;
  monthDisbursements?: boolean;
  /**
   * 2026-10-26 依身分分版才有：可看集團總覽（本年收入／毛利率、集團總覽；2026-10-27 起只有在職 platform_admin，
   * 欄位名沿用）；false → 首頁不打 /dashboard/group-status、第 1 格改 HR 日常數字。舊 API 沒回（undefined）→ 前端退回「角色是 platform_admin」。
   */
  groupFinancials?: boolean;
  /** 呼叫者是老闆（features.approval.fallbackApproverEmpId）或 platform_admin（2026-10-27 起視同老闆）→ 有 bossTodo。舊 API 沒回＝不是。 */
  isBoss?: boolean;
}

export interface BossSummary {
  /** 租戶當地本月 YYYY-MM。 */
  period: string;
  today: string;
  scope: BossScope;
  approvals: {
    leave: number | null;
    disbursements: number | null;
    disbursementAmount: number | null;
    total: number | null;
  };
  attendance: {
    sheetCount: number;
    /** error／warn、不含合規碼。 */
    anomalies: number;
    anomalySheets: number;
    compliance: { total: number; sevenDayRule: number; regularLeaveWork: number; dailyOver12h: number; monthlyOtOver46h: number };
  } | null;
  overtime: {
    overCapPeople: number | null;
    draftCount: number | null;
    draftAmount: number | null;
    draftMissingAmount: number | null;
    latestDraftPeriod: string | null;
  } | null;
  people: { active: number; hires: number; exits: number } | null;
  /** 未收款總額＋逾期筆數（＝應收頁 summary）。舊 API 沒有此欄。 */
  receivables?: { unreceivedTotal: number; overdueCount: number } | null;
  /** 本月已匯款放款（會計首頁那格；HR 為 null）。舊 API 沒有此欄。 */
  monthDisbursements?: { count: number; amount: number } | null;
  /** 老闆專屬待辦（scope.isBoss＝老闆或 platform_admin 才有）；數字 null＝該子查詢失敗。舊 API 沒有此欄。 */
  bossTodo?: { bonusRunsPendingApproval: number | null; lateReportsPending: number | null } | null;
  /** 特休已到期未處理、30 天內到期的筆數（只給 HR／平台管理員）；null＝沒權限或讀不到。舊 API 沒有此欄。 */
  leaveExpiry?: { expired: number; upcoming: number } | null;
  /** 法規自動檢查停擺或逾期的一句提示（只給 HR／平台管理員）；正常＝null。舊 API 沒有此欄。 */
  lawWatchNotice?: string | null;
}

/** 首頁要的數字一次回傳（finance 層可打，依角色裁切）。`companyId`＝只看那家公司，省略＝全集團。 */
export function getBossSummary(companyId?: string | null): Promise<BossSummary> {
  return apiFetch<BossSummary>(`/dashboard/boss-summary${companyId ? `?companyId=${companyId}` : ""}`);
}

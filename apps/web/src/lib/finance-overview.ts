/**
 * 財務總覽（原「老闆總覽」，2026-12-28 改名；/admin/finance，2026-12-27 業主：「讓老闆一進來就可以知道，哪個專案的
 * 進度，以及有哪些錢要去請款，哪些錢要付給廠商，跟公司團隊人員」＋「會計在專案
 * 明細表更新收款/付款、申請放款；這邊是老闆真的確認放款」）的純彙總函式。
 *
 * 資料全部來自既有端點，不新增後端：
 *   應收   ← GET /projects/receivables?status=all（每期一列，含已收）
 *   應付   ← GET /disbursements/payables（未付廠商期款）
 *   待審核 ← GET /disbursements/pending-approvals?scope=all（申請人/事由/備註都在列上）
 *   可放款 ← GET /disbursements（status=approved）
 *   團隊   ← GET /bonus-runs（送審中/已核准未發的獎金批次；會計打不到＝整塊隱藏）
 *   專案   ← GET /projects（狀態/起訖）
 */
import type { BonusRun } from "./bonus-api";
import { runGrandAmount } from "./bonus-api";
import type { Disbursement, Payable, PendingDisbursementApproval } from "./disbursements-api";
import type { ReceivableRow } from "./projects-ext-api";
import type { Project } from "./projects-api";

const round2 = (n: number) => Math.round(n * 100) / 100;

export interface FinanceTotals {
  /** 還沒向客戶請款（unbilled）的金額/期數。 */
  unbilledAmount: number;
  unbilledCount: number;
  /** 已請款/已開票但還沒收到錢。 */
  unreceivedAmount: number;
  unreceivedCount: number;
  overdueAmount: number;
  overdueCount: number;
  /** 待審核放款（會計已申請、等簽核）。 */
  pendingApprovalAmount: number;
  pendingApprovalCount: number;
  /** 其中輪到「我」簽的。 */
  pendingMineCount: number;
  /** 已核准、可以放款出去的。 */
  readyToPayAmount: number;
  readyToPayCount: number;
  /** 還沒付給廠商的期款（淨額）。 */
  payableAmount: number;
  payableCount: number;
  /** 其中還沒驗收的（不能放款）。 */
  payableUnacceptedCount: number;
  /** 待付團隊獎金（送審中＋已核准未發）；null＝看不到（會計）。 */
  teamPendingAmount: number | null;
  teamPendingCount: number;
}

export interface ProjectFinanceCard {
  projectId: string;
  code: string | null;
  name: string;
  clientName: string | null;
  status: string;
  archived: boolean;
  /** 應收總額（所有期別）/ 已收 / 未收；收款進度%＝已收÷應收。 */
  receivableTotal: number;
  receivedTotal: number;
  unreceivedTotal: number;
  receiptPct: number | null;
  unbilledCount: number;
  overdueCount: number;
  /** 最近一期未收的預計收款日（沒有就 null）。 */
  nextDueOn: string | null;
  /** 待付廠商淨額/筆數。 */
  payableAmount: number;
  payableCount: number;
}

export interface FinanceOverview {
  totals: FinanceTotals;
  projects: ProjectFinanceCard[];
  /** 待請款清單（還沒請款的期別，預計日近的先）。 */
  toBill: ReceivableRow[];
  /** 已請款未收（含逾期，逾期久的先）。 */
  toCollect: ReceivableRow[];
}

export function buildFinanceOverview(input: {
  receivables: ReceivableRow[];
  payables: Payable[];
  pendingApprovals: PendingDisbursementApproval[];
  approvedDisbursements: Disbursement[];
  bonusRuns: BonusRun[] | null;
  projects: Project[];
  acceptanceTracked: boolean;
}): FinanceOverview {
  const { receivables, payables, pendingApprovals, approvedDisbursements, bonusRuns, projects } = input;
  const open = receivables.filter((r) => r.state !== "received" && (r.unreceived ?? 0) > 0);
  const unbilled = open.filter((r) => r.state === "unbilled");
  const billedUnreceived = open.filter((r) => r.state !== "unbilled");
  const overdue = open.filter((r) => r.state === "overdue" || (r.overdueDays ?? 0) > 0);
  const teamRuns = bonusRuns?.filter((r) => r.status === "pending_approval" || r.status === "approved") ?? null;

  const totals: FinanceTotals = {
    unbilledAmount: round2(unbilled.reduce((s, r) => s + (r.unreceived ?? r.amount ?? 0), 0)),
    unbilledCount: unbilled.length,
    unreceivedAmount: round2(billedUnreceived.reduce((s, r) => s + (r.unreceived ?? 0), 0)),
    unreceivedCount: billedUnreceived.length,
    overdueAmount: round2(overdue.reduce((s, r) => s + (r.unreceived ?? 0), 0)),
    overdueCount: overdue.length,
    pendingApprovalAmount: round2(pendingApprovals.reduce((s, d) => s + d.amount, 0)),
    pendingApprovalCount: pendingApprovals.length,
    pendingMineCount: pendingApprovals.filter((d) => d.mine).length,
    readyToPayAmount: round2(approvedDisbursements.reduce((s, d) => s + d.amount, 0)),
    readyToPayCount: approvedDisbursements.length,
    payableAmount: round2(payables.reduce((s, p) => s + p.netAmount, 0)),
    payableCount: payables.length,
    payableUnacceptedCount: input.acceptanceTracked ? payables.filter((p) => !p.acceptedOn).length : 0,
    teamPendingAmount: teamRuns ? round2(teamRuns.reduce((s, r) => s + runGrandAmount(r.totals), 0)) : null,
    teamPendingCount: teamRuns?.length ?? 0,
  };

  const byId = new Map<string, ProjectFinanceCard>();
  const ensure = (projectId: string, name: string, code: string | null, clientName: string | null, status: string, archived: boolean) => {
    let c = byId.get(projectId);
    if (!c) {
      c = {
        projectId, code, name, clientName, status, archived,
        receivableTotal: 0, receivedTotal: 0, unreceivedTotal: 0, receiptPct: null,
        unbilledCount: 0, overdueCount: 0, nextDueOn: null, payableAmount: 0, payableCount: 0,
      };
      byId.set(projectId, c);
    }
    return c;
  };
  for (const p of projects) {
    if (p.archivedAt) continue;
    ensure(p.id, p.name, p.code, null, p.status, false);
  }
  for (const r of receivables) {
    const c = ensure(r.projectId, r.projectName, r.code, r.clientName, "active", !!r.archived);
    if (!c.clientName && r.clientName) c.clientName = r.clientName;
    c.receivableTotal = round2(c.receivableTotal + (r.amount ?? 0));
    c.receivedTotal = round2(c.receivedTotal + (r.receivedAmount ?? 0));
    if (r.state !== "received") {
      c.unreceivedTotal = round2(c.unreceivedTotal + (r.unreceived ?? 0));
      if (r.state === "unbilled") c.unbilledCount += 1;
      if (r.state === "overdue" || (r.overdueDays ?? 0) > 0) c.overdueCount += 1;
      if (r.plannedOn && (!c.nextDueOn || r.plannedOn < c.nextDueOn)) c.nextDueOn = r.plannedOn;
    }
  }
  for (const p of payables) {
    const c = ensure(p.projectId, p.projectName, p.projectCode, null, "active", !!p.archived);
    c.payableAmount = round2(c.payableAmount + p.netAmount);
    c.payableCount += 1;
  }
  const cards = [...byId.values()]
    .filter((c) => !c.archived || c.unreceivedTotal > 0 || c.payableCount > 0)
    .map((c) => ({ ...c, receiptPct: c.receivableTotal > 0 ? Math.round((c.receivedTotal / c.receivableTotal) * 100) : null }))
    // 有逾期的先、再未收多的、再待付多的；都沒有的照名稱。
    .sort((a, b) =>
      b.overdueCount - a.overdueCount ||
      b.unreceivedTotal - a.unreceivedTotal ||
      b.payableAmount - a.payableAmount ||
      a.name.localeCompare(b.name, "zh-Hant"),
    );

  const toBill = [...unbilled].sort((a, b) => (a.plannedOn ?? "9999").localeCompare(b.plannedOn ?? "9999"));
  const toCollect = [...billedUnreceived].sort((a, b) => (b.overdueDays ?? 0) - (a.overdueDays ?? 0));

  return { totals, projects: cards, toBill, toCollect };
}

import { describe, expect, it } from "vitest";
import { buildFinanceOverview } from "./finance-overview";
import type { ReceivableRow } from "./projects-ext-api";
import type { Payable, PendingDisbursementApproval } from "./disbursements-api";

const recv = (over: Partial<ReceivableRow>): ReceivableRow => ({
  projectId: "p1", code: "AT-1", projectName: "甲案", clientName: "客戶A", billingId: "b1",
  installmentNo: 1, kind: "installment", milestone: null, plannedOn: "2027-01-10",
  percentage: null, amount: 1000, billedOn: null, invoiceNo: null, invoicedOn: null,
  receivedOn: null, receivedAmount: null, unreceived: 1000, overdueDays: null,
  state: "unbilled", projectUnreceivedPct: null, projectCode: "AT-1", ...over,
});
const payable = (over: Partial<Payable>): Payable => ({
  subcontractPaymentId: "s1", subcontractId: "sc1", projectId: "p1", projectCode: "AT-1",
  projectName: "甲案", vendorId: "v1", vendorName: "廠商X", installmentNo: 1, dueWhen: null,
  grossAmount: 500, withheldAmount: 50, netAmount: 450, projectReceiptProgressPct: null,
  acceptedOn: "2026-12-20", ...over,
});

describe("buildFinanceOverview", () => {
  it("totals split unbilled / unreceived / overdue / pending / payable / team", () => {
    const ov = buildFinanceOverview({
      receivables: [
        recv({}),
        recv({ billingId: "b2", installmentNo: 2, state: "overdue", overdueDays: 9, amount: 2000, unreceived: 2000 }),
        recv({ billingId: "b3", installmentNo: 3, state: "received", amount: 3000, unreceived: 0, receivedAmount: 3000 }),
      ],
      payables: [payable({}), payable({ subcontractPaymentId: "s2", acceptedOn: null, netAmount: 100 })],
      pendingApprovals: [{ amount: 700, mine: true } as PendingDisbursementApproval, { amount: 300, mine: false } as PendingDisbursementApproval],
      approvedDisbursements: [{ amount: 900 } as never],
      bonusRuns: [
        { status: "pending_approval", totals: { amount: 400, billingAmount: 100 } } as never,
        { status: "paid", totals: { amount: 999 } } as never,
      ],
      projects: [{ id: "p1", name: "甲案", code: "AT-1", status: "active", archivedAt: null } as never],
      acceptanceTracked: true,
    });
    expect(ov.totals.unbilledAmount).toBe(1000);
    expect(ov.totals.unreceivedAmount).toBe(2000);
    expect(ov.totals.overdueCount).toBe(1);
    expect(ov.totals.pendingApprovalAmount).toBe(1000);
    expect(ov.totals.pendingMineCount).toBe(1);
    expect(ov.totals.readyToPayAmount).toBe(900);
    expect(ov.totals.payableAmount).toBe(550);
    expect(ov.totals.payableUnacceptedCount).toBe(1);
    expect(ov.totals.teamPendingAmount).toBe(500);
    const card = ov.projects[0];
    expect(card.receivableTotal).toBe(6000);
    expect(card.receivedTotal).toBe(3000);
    expect(card.receiptPct).toBe(50);
    expect(card.payableCount).toBe(2);
    expect(ov.toBill).toHaveLength(1);
    expect(ov.toCollect).toHaveLength(1);
  });

  it("bonusRuns null（會計）→ teamPendingAmount null", () => {
    const ov = buildFinanceOverview({
      receivables: [], payables: [], pendingApprovals: [], approvedDisbursements: [],
      bonusRuns: null, projects: [], acceptanceTracked: false,
    });
    expect(ov.totals.teamPendingAmount).toBeNull();
    expect(ov.projects).toHaveLength(0);
  });
});

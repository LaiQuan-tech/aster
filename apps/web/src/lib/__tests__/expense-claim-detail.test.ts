import { describe, expect, it } from "vitest";
import { claimDetailRows } from "../expense-claim-detail";

const claim = { note: null, status: "submitted", status_reason: null };
const trip = { kind: "business_trip", start_at: "2026-10-12T12:00:00+08:00", end_at: "2026-10-12T17:00:00+08:00", location: "台中", reason: null, trip_type: "business_trip", trip_scope: "domestic_intercity" };

describe("後台報銷單明細", () => {
  it("什麼都沒有 → 不列", () => {
    expect(claimDetailRows(claim)).toEqual([]);
  });
  it.each([
    ["cancelled", "撤回理由"],
    ["rejected", "退件理由"],
    ["settled", "處理說明"],
  ])("%s 的理由標成「%s」，備註一起列", (status, label) => {
    expect(claimDetailRows({ ...claim, status, status_reason: "重複", note: "計程車" })).toEqual([
      { label, value: "重複" },
      { label: "備註", value: "計程車" },
    ]);
  });
  it("綁定的出差單與預支寫得出是哪一張；沒帶摘要只寫已綁定", () => {
    const rows = claimDetailRows({
      ...claim, trip_request_id: "t1", advance_id: "a1", trip,
      advance: { id: "a1", kind: "trip", amount: "3000", status: "paid", request: trip },
    });
    expect(rows.map((r) => r.label)).toEqual(["綁定出差單", "綁定預支"]);
    expect(rows[0]!.value).toMatch(/^10\/12 出差（跨縣市）・台中$/);
    expect(rows[1]!.value).toMatch(/出差・台中，預支 .*3,000（已撥款，待核銷）$/);
    expect(claimDetailRows({ ...claim, trip_request_id: "t1", advance_id: "a1", trip: null }).map((r) => r.value)).toEqual(["已綁定", "已綁定"]);
  });
});

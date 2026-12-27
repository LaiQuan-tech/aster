import { describe, expect, it } from "vitest";
import { matchSalaryPaste, parseSalaryPaste } from "../month-close-flow";

describe("薪資設定貼上匯入", () => {
  it("Tab／逗號／千分位都吃，看不懂的行不猜", () => {
    const { rows, bad } = parseSalaryPaste("A001\t30,000\n王小明, 32000\n只有名字\nB002 $28,500元\nC003 -100");
    expect(rows).toEqual([
      { key: "A001", amount: 30000 },
      { key: "王小明", amount: 32000 },
      { key: "B002", amount: 28500 },
    ]);
    expect(bad).toEqual(["只有名字", "C003 -100"]);
  });
  it("工號優先、姓名次之，同名不猜", () => {
    const people = [
      { employeeId: "1", employeeName: "王小明", empNo: "A001" },
      { employeeId: "2", employeeName: "王小明", empNo: "A002" },
      { employeeId: "3", employeeName: "李小華", empNo: null },
    ];
    const { matched, unmatched } = matchSalaryPaste(people, [
      { key: "a002", amount: 31000 },
      { key: "王小明", amount: 30000 },
      { key: "李小華", amount: 29000 },
    ]);
    expect([...matched.entries()]).toEqual([["2", 31000], ["3", 29000]]);
    expect(unmatched).toEqual(["王小明"]);
  });
});

import { ANOMALY_CODE_LABEL, DEFAULT_BATCH_ACK, DEFAULT_CHECKED_CODES, FALLBACK_BATCH_ACK } from "../month-close-flow";

describe("待確認批次預填說明", () => {
  it("每個已知類別都有預填理由，勾選後按鈕可用", () => {
    for (const code of Object.keys(ANOMALY_CODE_LABEL)) {
      expect(DEFAULT_BATCH_ACK[code]?.trim().length, code).toBeGreaterThan(0);
    }
    expect(FALLBACK_BATCH_ACK.trim().length).toBeGreaterThan(0);
  });
  it("只有加班類預設全勾，其餘預設不勾", () => {
    expect([...DEFAULT_CHECKED_CODES].sort()).toEqual([
      "monthly_ot_threshold",
      "overtime_beyond_cap_unapproved",
      "overtime_unapproved",
    ]);
  });
});

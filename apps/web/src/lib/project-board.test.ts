import { describe, expect, it } from "vitest";
import {
  UNCATEGORIZED_KEY,
  boardYears,
  formatBoardMoney,
  groupBoardCards,
  moveNeedsReason,
  sortBoardCards,
  type BoardCard,
  type BoardColumn,
} from "./project-board";

const columns: BoardColumn[] = [
  { id: "a", name: "進行中", sortOrder: 0, color: null, systemKey: "active" },
  { id: "b", name: "送審中", sortOrder: 10, color: null, systemKey: null },
  { id: "c", name: "結案", sortOrder: 20, color: null, systemKey: "closed" },
];

function card(id: string, columnId: string | null, status = "active"): BoardCard {
  return {
    id,
    code: null,
    projectNo: null,
    name: id,
    clientName: null,
    leadName: null,
    status,
    columnId,
    startsOn: null,
    endsOn: null,
    overdue: false,
    archived: false,
    canMove: true,
    moneyVisible: true,
    receiptProgressPct: null,
    receivedTotal: null,
    unreceived: null,
    payableAmount: null,
    payableCount: null,
    receivableOverdueCount: null,
    nextDueOn: null,
  };
}

describe("groupBoardCards", () => {
  it("依欄位順序分組、筆數正確，未分類有卡才出現且在最後", () => {
    const groups = groupBoardCards(columns, [
      card("1", "a"),
      card("2", "b"),
      card("3", "a"),
      card("4", null),
      card("5", "gone"),
    ]);
    expect(groups.map((g) => [g.key, g.cards.length])).toEqual([
      ["a", 2],
      ["b", 1],
      ["c", 0],
      [UNCATEGORIZED_KEY, 2],
    ]);
  });

  it("沒有未分類卡片就不出現未分類欄", () => {
    const groups = groupBoardCards(columns, [card("1", "a")]);
    expect(groups.map((g) => g.key)).toEqual(["a", "b", "c"]);
  });
});

describe("看板排序與年度（I-6）", () => {
  const cards: BoardCard[] = [
    { ...card("1", "a"), name: "丙案 10", createdAt: "2026-03-01T00:00:00Z", openedOn: "2026-01-05", endsOn: null, fiscalYear: 2026 },
    { ...card("2", "a"), name: "丙案 2", createdAt: "2026-05-01T00:00:00Z", openedOn: null, endsOn: "2026-12-31", fiscalYear: 2025 },
    { ...card("3", "a"), name: "丙案 1", createdAt: "2026-04-01T00:00:00Z", openedOn: "2025-07-01", endsOn: "2026-06-30", fiscalYear: null },
  ];
  const ids = (list: BoardCard[]) => list.map((c) => c.id);

  it("建立時間、開案日期、名稱、結束日都能升降冪；沒有值的一律排最後", () => {
    expect(ids(sortBoardCards(cards, "created", "desc"))).toEqual(["2", "3", "1"]);
    expect(ids(sortBoardCards(cards, "created", "asc"))).toEqual(["1", "3", "2"]);
    expect(ids(sortBoardCards(cards, "opened", "desc"))).toEqual(["1", "3", "2"]);
    expect(ids(sortBoardCards(cards, "opened", "asc"))).toEqual(["3", "1", "2"]);
    expect(ids(sortBoardCards(cards, "name", "asc"))).toEqual(["3", "2", "1"]);
    expect(ids(sortBoardCards(cards, "due", "asc"))).toEqual(["3", "2", "1"]);
    expect(ids(cards)).toEqual(["1", "2", "3"]);
  });

  it("年度選項新到舊、不重複；舊版 API 沒回年度就沒有選項", () => {
    expect(boardYears([...cards, { ...cards[0]!, id: "4" }])).toEqual([2026, 2025]);
    expect(boardYears([card("1", "a")])).toEqual([]);
  });
});

describe("moveNeedsReason", () => {
  it("拖到有對應且案情會變的欄才要理由", () => {
    expect(moveNeedsReason(card("1", "a", "active"), columns[2])).toBe(true);
    expect(moveNeedsReason(card("1", "a", "active"), columns[0])).toBe(false);
    expect(moveNeedsReason(card("1", "a", "active"), columns[1])).toBe(false);
    expect(moveNeedsReason(card("1", "a", "active"), null)).toBe(false);
  });
});

describe("formatBoardMoney", () => {
  it("遮罩顯示 —，萬以上精簡", () => {
    expect(formatBoardMoney(null)).toBe("—");
    expect(formatBoardMoney(0)).toBe("0");
    expect(formatBoardMoney(8500)).toBe("8,500");
    expect(formatBoardMoney(1230000)).toBe("123萬");
    expect(formatBoardMoney(125000)).toBe("12.5萬");
  });
});

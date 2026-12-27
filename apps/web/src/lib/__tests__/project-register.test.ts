import { describe, expect, it } from "vitest";
import {
  MASKED,
  REGISTER_FIXED_HEADERS,
  REGISTER_FROZEN_COLUMNS,
  excelWidthToPx,
  formatRegisterMoney,
  frozenRegisterColumnCount,
  registerColumnWidthsPx,
  registerColumns,
  registerFrozenLeftPx,
  registerRowCells,
  visibleRegisterColumns,
  type ProjectRegisterCells,
} from "../project-register";

const cells: ProjectRegisterCells = {
  projectId: "p1",
  dateRoc: "100.2.3",
  contractStatus: "已簽約",
  engineerSignature: "空調：甲技師",
  leadName: "假業務",
  moneyVisible: true,
  amountUntaxed: 1_234_567,
  taxAmount: 61_728,
  amountTotal: 1_296_295,
  receivedTotal: 0,
  unreceived: 1_234_567,
  invoicedTotal: null,
  subcontractTotal: 30_000,
  subcontractByDiscipline: { 空調: 30_000 },
  note: "累計請款 50%",
};

describe("專案列表＝專案申請單總表欄位", () => {
  it("欄頭＝原 Excel 第 4 列＋「專案單號」後的「合約編號」（2026-11-18），科別接在備註後", () => {
    expect([...REGISTER_FIXED_HEADERS]).toEqual([
      "項次", "專案單號", "合約編號", "日期", "客戶", "工程名稱", "金額", "稅金", "含稅",
      "已收帳款", "應收帳款", "已開發票", "合約", "簽證", "發包", "業務", "備註",
    ]);
    expect(registerColumns(["空調", "消防", "汙水"]).map((c) => c.header).slice(17)).toEqual(["空調", "消防", "汙水"]);
    // 凍結窗格：項次…工程名稱（含專案單號、合約編號）。
    expect(registerColumns([]).slice(0, REGISTER_FROZEN_COLUMNS).map((c) => c.header)).toEqual([
      "項次", "專案單號", "合約編號", "日期", "客戶", "工程名稱",
    ]);
  });

  it("I:N（已收帳款…發包）比照原檔預設隱藏，打開後全部顯示；畫面不畫項次與科別欄；index 仍對得到儲存格", () => {
    const disc = ["電機", "空調", "消防", "汙水", "未分類"];
    const hidden = visibleRegisterColumns(disc, false);
    expect(hidden.map((c) => c.header)).toEqual([
      "專案單號", "合約編號", "日期", "客戶", "工程名稱", "金額", "稅金", "含稅", "業務", "備註",
    ]);
    expect(hidden.map((c) => c.index)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 15, 16]);
    expect(visibleRegisterColumns(disc, true).map((c) => c.header)).toEqual([...REGISTER_FIXED_HEADERS.slice(1)]);
    // 沒有原檔以外的系統欄（狀態等）；項次、科別只在畫面移除（registerColumns 仍完整）。
    expect(visibleRegisterColumns(disc, true)).toHaveLength(16);
    expect(registerColumns(disc)).toHaveLength(22);
  });

  it("項次移除後凍結欄＝專案單號…工程名稱（顯示／隱藏 I:N 都一樣）", () => {
    for (const showHidden of [false, true]) {
      const cols = visibleRegisterColumns(["空調"], showHidden);
      expect(cols.slice(0, frozenRegisterColumnCount(cols)).map((c) => c.header)).toEqual([
        "專案單號", "合約編號", "日期", "客戶", "工程名稱",
      ]);
    }
  });

  it("容器比欄寬加總寬：多餘寬度分給各欄填滿容器（隱藏／顯示 I:N 都一樣），文字欄分最多", () => {
    for (const showHidden of [false, true]) {
      const cols = visibleRegisterColumns([], showHidden);
      const base = cols.map((c) => excelWidthToPx(c.width));
      const baseTotal = base.reduce((s, w) => s + w, 0);
      const widths = registerColumnWidthsPx(cols, baseTotal + 600);
      // 加總剛好等於容器寬：表格填滿、右側無空白，瀏覽器也沒有多餘寬度可攤（凍結不錯位）。
      expect(widths.reduce((s, w) => s + w, 0)).toBe(baseTotal + 600);
      // 每欄至少原寬；工程名稱拿最多，其次備註、客戶，都比金額欄多。
      const gain = (header: string) => widths[cols.findIndex((c) => c.header === header)] - base[cols.findIndex((c) => c.header === header)];
      widths.forEach((w, i) => expect(w).toBeGreaterThanOrEqual(base[i]));
      expect(gain("工程名稱")).toBeGreaterThan(gain("備註"));
      expect(gain("備註")).toBeGreaterThan(gain("客戶"));
      expect(gain("客戶")).toBeGreaterThan(gain("金額"));
      expect(gain("金額")).toBeGreaterThan(0);
    }
    // 容器寬帶小數：向下取整，不讓表格比容器寬而冒出橫向捲軸。
    const cols = visibleRegisterColumns([], false);
    expect(registerColumnWidthsPx(cols, 1600.9).reduce((s, w) => s + w, 0)).toBe(1600);
  });

  it("容器較窄或還沒量到：維持原欄寬加總（橫向捲動），不縮欄", () => {
    for (const showHidden of [false, true]) {
      const cols = visibleRegisterColumns([], showHidden);
      const base = cols.map((c) => excelWidthToPx(c.width));
      expect(registerColumnWidthsPx(cols, 390)).toEqual(base);
      expect(registerColumnWidthsPx(cols, 0)).toEqual(base);
    }
  });

  it("凍結欄 left 位移＝前面各欄實際寬累加（撐開後用撐開的寬算，不錯位）", () => {
    const cols = visibleRegisterColumns([], false);
    const widths = registerColumnWidthsPx(cols, 1600);
    const left = registerFrozenLeftPx(widths, frozenRegisterColumnCount(cols));
    expect(left).toEqual([0, widths[0], widths[0] + widths[1], widths[0] + widths[1] + widths[2], widths[0] + widths[1] + widths[2] + widths[3]]);
    // 最後一欄凍結欄的右緣＝五欄凍結寬加總，捲動時與後面欄位無縫接上。
    expect(left[4] + widths[4]).toBe(widths.slice(0, 5).reduce((s, w) => s + w, 0));
  });

  it("金額格式同原檔會計格式：千分位、0 顯示「-」、空值空白", () => {
    expect(formatRegisterMoney(1_234_567)).toBe("1,234,567");
    expect(formatRegisterMoney(0)).toBe("-");
    expect(formatRegisterMoney(null)).toBe("");
    expect(formatRegisterMoney(-5_000)).toBe("-5,000");
    expect(formatRegisterMoney(42_857.4)).toBe("42,857");
  });

  it("看得到金額：一列依欄位順序帶出", () => {
    const row = registerRowCells({ seq: 3, code: "XX-100-001", projectNo: "客-甲-7", clientName: "假客戶", name: "假工程", register: cells }, ["空調", "消防"]);
    expect(row).toEqual([
      "3", "XX-100-001", "客-甲-7", "100.2.3", "假客戶", "假工程",
      "1,234,567", "61,728", "1,296,295", "-", "1,234,567", "",
      "已簽約", "空調：甲技師", "30,000", "假業務", "累計請款 50%",
      "30,000", "",
    ]);
  });

  it("無權限：金額與科別顯示「—」、備註空白，基本欄位照常", () => {
    const masked: ProjectRegisterCells = {
      ...cells,
      moneyVisible: false,
      amountUntaxed: null, taxAmount: null, amountTotal: null, receivedTotal: null,
      unreceived: null, invoicedTotal: null, subcontractTotal: null, subcontractByDiscipline: {}, note: "",
    };
    const row = registerRowCells({ seq: 1, code: "XX-100-002", clientName: "假客戶", name: "假工程", register: masked }, ["空調"]);
    expect(row[2]).toBe("");
    expect(row.slice(6, 12)).toEqual(Array(6).fill(MASKED));
    expect(row[14]).toBe(MASKED);
    expect(row[16]).toBe("");
    expect(row[17]).toBe(MASKED);
    expect(row.slice(12, 14)).toEqual(["已簽約", "空調：甲技師"]);
    expect(row[15]).toBe("假業務");
  });
});

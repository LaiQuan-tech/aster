/**
 * 共用可搜尋下拉的純邏輯（篩選、快速新增列、鍵盤移動）＋實體選項組裝。假資料。
 */
import { describe, expect, it } from "vitest";
import {
  filterSearchableOptions,
  hasExactMatch,
  initialActiveIndex,
  nextActiveIndex,
  shouldOfferQuickCreate,
  type SearchableOption,
} from "../searchable-select";
import { clientOptionsOf, projectOptionsOf, vendorOptionsOf } from "../entity-options";
import type { Vendor } from "../company-api";
import type { Client } from "../projects-ext-api";

const options: SearchableOption[] = [
  { id: "", label: "全部廠商" },
  { id: "v1", label: "廣修（廣修工程有限公司）", searchText: "廣修 廣修工程有限公司 V001 12345675 空調" },
  { id: "v2", label: "Test Co.", searchText: "TC Test Co. V002" },
  { id: "v3", label: "停用廠商", disabled: true },
];

describe("filterSearchableOptions", () => {
  it("打簡稱、全名、編號、統編都找得到", () => {
    expect(filterSearchableOptions(options, "廣修").map((o) => o.id)).toEqual(["v1"]);
    expect(filterSearchableOptions(options, "廣修工程").map((o) => o.id)).toEqual(["v1"]);
    expect(filterSearchableOptions(options, "v001").map((o) => o.id)).toEqual(["v1"]);
    expect(filterSearchableOptions(options, "12345675").map((o) => o.id)).toEqual(["v1"]);
  });

  it("全形半形／大小寫不分；多字都要命中", () => {
    expect(filterSearchableOptions(options, "ｔｃ").map((o) => o.id)).toEqual(["v2"]);
    expect(filterSearchableOptions(options, "廣修 空調").map((o) => o.id)).toEqual(["v1"]);
    expect(filterSearchableOptions(options, "廣修 消防")).toEqual([]);
  });

  it("沒打字保留空選項；打字時空選項不出現", () => {
    expect(filterSearchableOptions(options, "").map((o) => o.id)).toEqual(["", "v1", "v2", "v3"]);
    expect(filterSearchableOptions(options, "全部")).toEqual([]);
  });
});

describe("hasExactMatch／shouldOfferQuickCreate", () => {
  it("完全同名（全名或簡稱）不給新增列，避免重複建檔", () => {
    expect(hasExactMatch(options, "廣修工程有限公司")).toBe(true);
    expect(hasExactMatch(options, "廣修")).toBe(true);
    expect(shouldOfferQuickCreate(options, "廣修")).toBe(false);
  });

  it("打了名單沒有的名字才給新增列；沒打字不給", () => {
    expect(shouldOfferQuickCreate(options, "新廠商甲")).toBe(true);
    expect(shouldOfferQuickCreate(options, "  ")).toBe(false);
    // 部分命中（篩得到既有）但不是完全同名，仍可新增不同的一家。
    expect(shouldOfferQuickCreate(options, "廣修工程行")).toBe(true);
  });
});

describe("nextActiveIndex／initialActiveIndex", () => {
  const list = options.slice(1); // v1, v2, v3(disabled)
  it("上下移動跳過 disabled 並循環", () => {
    expect(nextActiveIndex(list, -1, 1, false)).toBe(0);
    expect(nextActiveIndex(list, 1, 1, false)).toBe(0); // 跳過 disabled 的 v3 繞回 v1
    expect(nextActiveIndex(list, 0, -1, false)).toBe(1);
  });

  it("有底部動作列時，動作列是最後一列（索引＝list.length）", () => {
    expect(nextActiveIndex(list, 1, 1, true)).toBe(3);
    expect(nextActiveIndex(list, 3, 1, true)).toBe(0);
    expect(nextActiveIndex(list, -1, -1, true)).toBe(3);
    expect(nextActiveIndex([], -1, 1, true)).toBe(0);
    expect(nextActiveIndex([], -1, 1, false)).toBe(-1);
  });

  it("開啟時反白目前選到的；沒選就第一個可選的", () => {
    expect(initialActiveIndex(list, "v2")).toBe(1);
    expect(initialActiveIndex(list, "")).toBe(0);
    expect(initialActiveIndex(list, "不存在")).toBe(0);
  });
});

describe("entity-options 組裝", () => {
  it("廠商顯示簡稱（全名），簡稱／全名／編號／統編都可搜尋", () => {
    const vendor = {
      id: "v1", name: "廣修工程有限公司", shortName: "廣修", code: "V001", taxId: "12345675", category: "空調",
    } as Vendor;
    const [opt] = vendorOptionsOf([vendor]);
    expect(opt!.label).toBe("廣修（廣修工程有限公司）");
    expect(filterSearchableOptions([opt!], "V001")).toHaveLength(1);
    expect(filterSearchableOptions([opt!], "12345675")).toHaveLength(1);
  });

  it("客戶同規則；專案顯示編號＋名稱", () => {
    const client = { id: "c1", name: "測試建設股份有限公司", shortName: "測試建設", code: "C001", taxId: "12345675" } as Client;
    expect(clientOptionsOf([client])[0]!.label).toBe("測試建設（測試建設股份有限公司）");
    expect(projectOptionsOf([{ id: "p1", code: "P001", name: "測試案" }])[0]).toMatchObject({
      label: "P001 測試案",
    });
    expect(projectOptionsOf([{ id: "p2", code: null, name: "無編號案" }])[0]!.label).toBe("無編號案");
  });
});

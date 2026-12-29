/**
 * 可折疊篩選區（業主 2026-12：搜尋條件收起來，有需要才點開）。
 * 收合、已套用條件數量、清除、鍵盤／aria、開合狀態記憶。全部假資料。
 *
 * 本專案的元件測試不經 react-dom（沒有 DOM 環境）：純顯示的 View 直接展開元素樹檢查；
 * 有 hook 的外層把 react 的 useId／useSyncExternalStore／useCallback 換成最單純的版本後當函式呼叫。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isValidElement, type ReactElement, type ReactNode } from "react";

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return {
    ...actual,
    useId: () => "filters-panel",
    useCallback: <T,>(fn: T) => fn,
    useSyncExternalStore: <T,>(_subscribe: unknown, getSnapshot: () => T) => getSnapshot(),
  };
});

import { CollapsibleFilters, CollapsibleFiltersView, type CollapsibleFiltersProps } from "../CollapsibleFilters";
import { StickyTableScrollView, isScrollable } from "../StickyTableScroll";
import { punchFilterSummary } from "@/lib/punch-filter-summary";
import {
  appliedFilters,
  filterAppliedNotice,
  filterPanelStorageKey,
  filterToggleAriaLabel,
  filterToggleLabel,
  readFilterPanelOpen,
  resetFilterPanelMemory,
  subscribeFilterPanel,
  writeFilterPanelOpen,
} from "@/lib/filter-panel";

type Props = Record<string, unknown> & { children?: ReactNode };
type El = ReactElement<Props>;

/** 把函式元件展開到只剩原生標籤，回傳所有元素（深度優先）。 */
function flatten(node: ReactNode, out: El[] = []): El[] {
  if (Array.isArray(node)) {
    for (const child of node) flatten(child, out);
    return out;
  }
  if (!isValidElement(node)) return out;
  const el = node as El;
  if (typeof el.type === "function") return flatten((el.type as (p: Props) => ReactNode)(el.props), out);
  out.push(el);
  return flatten(el.props.children, out);
}

function text(node: ReactNode): string {
  if (node == null || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(text).join("");
  if (isValidElement(node)) {
    const el = node as El;
    if (typeof el.type === "function") return text((el.type as (p: Props) => ReactNode)(el.props));
    return text(el.props.children);
  }
  return "";
}

const noop = () => {};

function view(props: Partial<Parameters<typeof CollapsibleFiltersView>[0]> = {}) {
  const els = flatten(
    <CollapsibleFiltersView applied={[]} open={false} onToggle={noop} panelId="p1" {...props}>
      <input aria-label="關鍵字" />
    </CollapsibleFiltersView>,
  );
  const toggle = els.find((el) => el.type === "button" && "aria-expanded" in el.props)!;
  const panel = els.find((el) => el.props.id === (props.panelId ?? "p1"))!;
  const clear = els.find((el) => el.type === "button" && text(el) === "清除條件");
  const status = els.find((el) => el.props.role === "status")!;
  const chips = els.filter((el) => el.type === "li" && !el.props["data-scope"]).map(text);
  const scopeChip = els.find((el) => el.type === "li" && el.props["data-scope"]);
  return { els, toggle, panel, clear, status, chips, scopeChip };
}

describe("lib/filter-panel：條件文字與標籤", () => {
  it("appliedFilters：空值不算、開關型只列名稱、文字去頭尾空白", () => {
    expect(
      appliedFilters([
        ["表單類型", "請假"],
        ["單位", ""],
        ["人員", undefined],
        ["起日", null],
        ["關鍵字", "  測試  "],
        ["空白關鍵字", "   "],
        ["有地點", true],
        ["未勾選", false],
      ]),
    ).toEqual(["表單類型：請假", "關鍵字：測試", "有地點"]);
  });

  it("折疊鈕：沒條件「篩選」、有條件帶數量", () => {
    expect(filterToggleLabel(0)).toBe("篩選");
    expect(filterToggleLabel(2)).toBe("篩選 · 2");
    expect(filterToggleAriaLabel(0)).toBe("篩選條件，未套用");
    expect(filterToggleAriaLabel(3)).toBe("篩選條件，已套用 3 個");
  });

  it("有條件才提醒「不是全部資料」", () => {
    expect(filterAppliedNotice(0)).toBeNull();
    expect(filterAppliedNotice(2)).toBe("已套用 2 個條件，下方不是全部資料");
  });

  it("只有預設範圍（沒有使用者條件）：中性說明目前範圍；有條件時以條件為主", () => {
    expect(filterAppliedNotice(0, "近 7 天")).toBe("目前顯示近 7 天的資料，不是全部歷史");
    expect(filterAppliedNotice(0, null)).toBeNull();
    expect(filterAppliedNotice(1, "近 7 天")).toBe("已套用 1 個條件，下方不是全部資料");
  });
});

describe("CollapsibleFiltersView：收合與 aria", () => {
  it("收起：面板 hidden（不卸載，欄位還在樹裡），折疊鈕 aria-expanded=false", () => {
    const { toggle, panel, els } = view({ open: false });
    expect(toggle.props["aria-expanded"]).toBe(false);
    expect(panel.props.hidden).toBe(true);
    expect(els.some((el) => el.type === "input" && el.props["aria-label"] === "關鍵字")).toBe(true);
  });

  it("展開：面板不 hidden，aria-expanded=true", () => {
    const { toggle, panel } = view({ open: true });
    expect(toggle.props["aria-expanded"]).toBe(true);
    expect(panel.props.hidden).toBe(false);
  });

  it("折疊鈕是原生 button（Tab／Enter／Space 可操作），aria-controls 指到面板", () => {
    const { toggle, panel } = view({ panelId: "panel-x" });
    expect(toggle.type).toBe("button");
    expect(toggle.props.type).toBe("button");
    expect(toggle.props["aria-controls"]).toBe("panel-x");
    expect(panel.props.id).toBe("panel-x");
    expect(toggle.props.tabIndex).toBeUndefined(); // 沒被移出 Tab 順序
    expect(toggle.props.disabled).toBeUndefined();
  });

  it("點折疊鈕會呼叫 onToggle", () => {
    const onToggle = vi.fn();
    const { toggle } = view({ onToggle });
    (toggle.props.onClick as () => void)();
    expect(onToggle).toHaveBeenCalledTimes(1);
  });
});

describe("CollapsibleFiltersView：已套用條件", () => {
  it("沒條件：只顯示「篩選」，沒有提醒、沒有清除鈕", () => {
    const { toggle, status, clear, chips } = view({ applied: [], onClear: noop });
    expect(text(toggle)).toBe("篩選");
    expect(toggle.props["aria-label"]).toBe("篩選條件，未套用");
    expect(clear).toBeUndefined();
    expect(chips).toEqual([]);
  });

  it("提醒的 role=status 容器常駐：沒提醒時留空且不佔版面，有提醒時只換內容", () => {
    const empty = view({ applied: [] }).status;
    expect(empty).toBeDefined();
    expect(empty.type).toBe("p");
    expect(text(empty)).toBe("");
    expect(empty.props.className).toBe("sr-only");
    const filled = view({ applied: ["單位：測試部"] }).status;
    expect(filled.type).toBe("p");
    expect(text(filled)).toBe("已套用 1 個條件，下方不是全部資料");
    expect(String(filled.props.className)).not.toContain("sr-only");
  });

  it("只有預設範圍（scope）：按鈕維持中性「篩選」、沒有清除鈕，但說明目前範圍不是全部歷史", () => {
    const { toggle, clear, chips, scopeChip, status } = view({ applied: [], scope: "近 7 天", onClear: noop });
    expect(text(toggle)).toBe("篩選");
    expect(toggle.props["aria-label"]).toBe("篩選條件，未套用");
    expect(clear).toBeUndefined();
    expect(chips).toEqual([]);
    expect(text(scopeChip)).toBe("近 7 天");
    expect(text(status)).toBe("目前顯示近 7 天的資料，不是全部歷史");
  });

  it("預設範圍＋使用者條件：數量只算使用者條件，清除鈕出現", () => {
    const { toggle, clear, chips, scopeChip, status } = view({ applied: ["類型：上班"], scope: "近 7 天", onClear: noop });
    expect(text(toggle)).toBe("篩選 · 1");
    expect(clear).toBeDefined();
    expect(chips).toEqual(["類型：上班"]);
    expect(text(scopeChip)).toBe("近 7 天");
    expect(text(status)).toBe("已套用 1 個條件，下方不是全部資料");
  });

  it("有條件且收起：折疊鈕帶數量、逐一列出條件、提醒不是全部資料", () => {
    const { toggle, status, chips, panel } = view({ open: false, applied: ["表單類型：請假", "關鍵字：測試"] });
    expect(panel.props.hidden).toBe(true);
    expect(text(toggle)).toBe("篩選 · 2");
    expect(toggle.props["aria-label"]).toBe("篩選條件，已套用 2 個");
    expect(chips).toEqual(["表單類型：請假", "關鍵字：測試"]);
    expect(text(status)).toBe("已套用 2 個條件，下方不是全部資料");
  });

  it("有條件且展開：提醒與數量照樣在", () => {
    const { toggle, status } = view({ open: true, applied: ["單位：測試部"] });
    expect(text(toggle)).toBe("篩選 · 1");
    expect(text(status)).toBe("已套用 1 個條件，下方不是全部資料");
  });

  it("清除條件：有條件＋有 onClear 才出現，點了呼叫 onClear（收起時也按得到）", () => {
    const onClear = vi.fn();
    const { clear } = view({ open: false, applied: ["單位：測試部"], onClear });
    expect(clear).toBeDefined();
    expect(clear!.props.type).toBe("button");
    (clear!.props.onClick as () => void)();
    expect(onClear).toHaveBeenCalledTimes(1);
    expect(view({ applied: ["單位：測試部"] }).clear).toBeUndefined(); // 頁面沒給 onClear
  });

  it("動作鈕（匯出）放在折疊列上：收起時在面板外面，仍然按得到", () => {
    const onExport = vi.fn();
    const { els, panel } = view({
      open: false,
      actions: (
        <button type="button" onClick={onExport}>
          匯出 CSV
        </button>
      ),
    });
    const exportButton = els.find((el) => el.type === "button" && text(el) === "匯出 CSV")!;
    expect(exportButton).toBeDefined();
    expect(flatten(panel.props.children).includes(exportButton)).toBe(false);
    expect(flatten(panel).some((el) => el.type === "button" && text(el) === "匯出 CSV")).toBe(false);
    (exportButton.props.onClick as () => void)();
    expect(onExport).toHaveBeenCalledTimes(1);
  });
});

describe("開合狀態記憶（sessionStorage，按頁分開）", () => {
  let store: Map<string, string>;

  beforeEach(() => {
    store = new Map();
    resetFilterPanelMemory();
    vi.stubGlobal("window", {
      sessionStorage: {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => void store.set(key, value),
      },
    });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    resetFilterPanelMemory();
  });

  function mount(props: Partial<CollapsibleFiltersProps> = {}) {
    const els = flatten(
      CollapsibleFilters({ pageKey: "page-a", applied: [], children: <input aria-label="關鍵字" />, ...props }),
    );
    const toggle = els.find((el) => el.type === "button" && "aria-expanded" in el.props)!;
    const panel = els.find((el) => el.props.id === "filters-panel")!;
    return { toggle, panel };
  }

  it("沒記過：預設收起", () => {
    expect(readFilterPanelOpen("page-a")).toBe(false);
    const { toggle, panel } = mount();
    expect(toggle.props["aria-expanded"]).toBe(false);
    expect(panel.props.hidden).toBe(true);
    expect(toggle.props["aria-controls"]).toBe("filters-panel");
  });

  it("點開 → 重畫（例如重抓資料）仍是展開；再點一次收起", () => {
    (mount().toggle.props.onClick as () => void)();
    expect(mount().toggle.props["aria-expanded"]).toBe(true);
    expect(mount({ applied: ["關鍵字：測試"] }).panel.props.hidden).toBe(false); // 換了 props 重畫也不跳掉
    (mount().toggle.props.onClick as () => void)();
    expect(mount().toggle.props["aria-expanded"]).toBe(false);
  });

  it("寫進 sessionStorage，重新整理（記憶體清空）後還原", () => {
    writeFilterPanelOpen("page-a", true);
    expect(store.get(filterPanelStorageKey("page-a"))).toBe("1");
    resetFilterPanelMemory(); // 模擬整頁重新載入
    expect(readFilterPanelOpen("page-a")).toBe(true);
    expect(mount().toggle.props["aria-expanded"]).toBe(true);
    writeFilterPanelOpen("page-a", false);
    expect(store.get(filterPanelStorageKey("page-a"))).toBe("0");
  });

  it("按頁分開記：A 頁展開不影響 B 頁", () => {
    writeFilterPanelOpen("page-a", true);
    expect(readFilterPanelOpen("page-a")).toBe(true);
    expect(readFilterPanelOpen("page-b")).toBe(false);
    expect(mount({ pageKey: "page-b" }).toggle.props["aria-expanded"]).toBe(false);
    expect(filterPanelStorageKey("page-a")).not.toBe(filterPanelStorageKey("page-b"));
  });

  it("狀態改變會通知訂閱者（useSyncExternalStore 靠它重畫），取消訂閱後不再通知", () => {
    const listener = vi.fn();
    const unsubscribe = subscribeFilterPanel(listener);
    writeFilterPanelOpen("page-a", true);
    expect(listener).toHaveBeenCalledTimes(1);
    unsubscribe();
    writeFilterPanelOpen("page-a", false);
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("儲存空間不能用（無痕／被停用）：不丟錯，同一頁內仍記得", () => {
    vi.stubGlobal("window", {
      get sessionStorage(): Storage {
        throw new Error("denied");
      },
    });
    expect(readFilterPanelOpen("page-a")).toBe(false);
    expect(() => writeFilterPanelOpen("page-a", true)).not.toThrow();
    expect(readFilterPanelOpen("page-a")).toBe(true);
  });

  it("儲存空間裡是看不懂的值：當作沒記過", () => {
    store.set(filterPanelStorageKey("page-a"), "maybe");
    expect(readFilterPanelOpen("page-a")).toBe(false);
    expect(readFilterPanelOpen("page-a", true)).toBe(true);
  });

  it("沒有 window（伺服器端算 HTML）：用預設值，不丟錯", () => {
    vi.unstubAllGlobals();
    expect(readFilterPanelOpen("page-a")).toBe(false);
    expect(() => writeFilterPanelOpen("page-a", true)).not.toThrow();
  });
});

describe("打卡紀錄頁的條件文字（lib/punch-filter-summary）", () => {
  const base = {
    deptName: "",
    employeeName: "",
    typeLabel: "",
    sourceLabel: "",
    locationOnly: false,
    from: "2026-12-21",
    to: "2026-12-27",
    defaultFrom: "2026-12-21",
    defaultTo: "2026-12-27",
  };

  it("剛進頁（預設近 7 天）：沒有條件、範圍＝近 7 天 → 不會出現清除鈕", () => {
    expect(punchFilterSummary(base)).toEqual({ applied: [], scope: "近 7 天" });
  });

  it("改過日期才算一個條件，範圍說明拿掉", () => {
    expect(punchFilterSummary({ ...base, from: "2026-12-01" })).toEqual({ applied: ["日期：2026-12-01～2026-12-27"], scope: null });
    expect(punchFilterSummary({ ...base, from: "", to: "2026-12-27" }).applied).toEqual(["日期：最早～2026-12-27"]);
  });

  it("日期清空（全部歷史）又選了類型：仍算 1 個條件，不會顯示成中性的「篩選」", () => {
    const summary = punchFilterSummary({ ...base, from: "", to: "", typeLabel: "上班" });
    expect(summary).toEqual({ applied: ["類型：上班"], scope: null });
    expect(filterToggleLabel(summary.applied.length)).toBe("篩選 · 1");
  });

  it("日期清空且沒其他條件：真的在看全部，沒有條件也沒有範圍說明", () => {
    expect(punchFilterSummary({ ...base, from: "", to: "" })).toEqual({ applied: [], scope: null });
  });

  it("預設日期＋其他條件：只算其他條件，範圍說明保留", () => {
    expect(
      punchFilterSummary({ ...base, typeLabel: "下班", deptName: "測試部", employeeName: "測試員工", sourceLabel: "補登", locationOnly: true }),
    ).toEqual({ applied: ["類型：下班", "單位：測試部", "員工：測試員工", "打卡方式：補登", "有地點"], scope: "近 7 天" });
  });
});

describe("StickyTableScroll：表頭釘選外框", () => {
  it("isScrollable：任一方向內容比框大才算（1px 以內當誤差）", () => {
    expect(isScrollable({ scrollHeight: 300, clientHeight: 300, scrollWidth: 500, clientWidth: 500 })).toBe(false);
    expect(isScrollable({ scrollHeight: 301, clientHeight: 300, scrollWidth: 500, clientWidth: 500 })).toBe(false);
    expect(isScrollable({ scrollHeight: 900, clientHeight: 300, scrollWidth: 500, clientWidth: 500 })).toBe(true);
    expect(isScrollable({ scrollHeight: 300, clientHeight: 300, scrollWidth: 944, clientWidth: 309 })).toBe(true);
  });

  it("沒名稱：只有 class，不是區域、不進 Tab 順序", () => {
    const [plain] = flatten(
      <StickyTableScrollView scrollable>
        <table />
      </StickyTableScrollView>,
    );
    expect(plain.type).toBe("div");
    expect(plain.props.className).toBe("table-sticky-scroll");
    expect(plain.props.role).toBeUndefined();
    expect(plain.props.tabIndex).toBeUndefined();
  });

  it("有名稱且內容可捲：具名區域、可用鍵盤聚焦", () => {
    const [named] = flatten(
      <StickyTableScrollView label="測試清單" className="mt-2" scrollable>
        <table />
      </StickyTableScrollView>,
    );
    expect(named.props.className).toBe("table-sticky-scroll mt-2");
    expect(named.props.role).toBe("region");
    expect(named.props["aria-label"]).toBe("測試清單（可捲動）");
    expect(named.props.tabIndex).toBe(0);
  });

  it("有名稱但資料少、不用捲：不多一個 Tab 停駐點", () => {
    const [named] = flatten(
      <StickyTableScrollView label="測試清單" scrollable={false}>
        <table />
      </StickyTableScrollView>,
    );
    expect(named.props.role).toBe("region");
    expect(named.props["aria-label"]).toBe("測試清單");
    expect(named.props.tabIndex).toBeUndefined();
  });
});

describe("globals.css：長表格外框", () => {
  it("資料全部攤開、不在框內上下捲，只保留寬表左右捲（2026-12-28 業主）", async () => {
    const { readFileSync } = await import("node:fs");
    const css = readFileSync(new URL("../../app/globals.css", import.meta.url), "utf8");
    const rule = css.match(/\n\.table-sticky-scroll \{([^}]*)\}/)?.[1] ?? "";
    expect(rule).toContain("overflow-x: auto;");
    expect(rule).not.toMatch(/max-height|overflow:|overflow-y/);
  });
});

describe("稽核紀錄頁：篩選選項載入失敗的訊息", () => {
  it("放在折疊區外面（收起時也看得到），折疊區裡不再有", async () => {
    const { readFileSync } = await import("node:fs");
    const src = readFileSync(new URL("../../app/admin/audit-logs/page.tsx", import.meta.url), "utf8");
    const open = src.indexOf("<CollapsibleFilters");
    const close = src.indexOf("</CollapsibleFilters>");
    const errorAt = src.indexOf("<ErrorText>{metaError}</ErrorText>");
    expect(open).toBeGreaterThan(-1);
    expect(errorAt).toBeGreaterThan(-1);
    expect(errorAt).toBeLessThan(open);
    expect(src.slice(open, close)).not.toContain("metaError");
  });
});

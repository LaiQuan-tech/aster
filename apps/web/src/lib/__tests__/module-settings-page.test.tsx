import { act, useSyncExternalStore, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mount, propsOf, type Mounted } from "@/test-utils/mini-dom";
import { clearDirectoryCache } from "@/lib/directory-cache";

// 規則參數頁：實際畫出整頁、按「儲存」，看送出去的內容。全部假資料。
const h = vi.hoisted(() => ({ fetch: vi.fn() }));
vi.mock("@/lib/api-client", async (orig) => ({ ...(await orig<object>()), apiFetch: h.fetch }));
vi.mock("@/app/admin/module-settings/_components/PunchReminderSettings", () => ({ PunchReminderSettings: () => null }));
vi.mock("@/app/admin/module-settings/StatutoryInsuranceCard", () => ({ StatutoryInsuranceCard: () => null }));
// 分頁記在網址：測試用一個小 store 代替 Next 的網址同步。
const nav = vi.hoisted(() => ({ query: "", listeners: new Set<() => void>() }));
vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(useSyncExternalStore((f) => { nav.listeners.add(f); return () => nav.listeners.delete(f); }, () => nav.query)),
}));
vi.mock("next/link", () => ({ default: ({ href, children }: { href: string; children: ReactNode }) => <a href={href}>{children}</a> }));
// 視窗外框要用到 portal 與瀏覽器事件，這裡只畫內容；關閉鈕照接。
vi.mock("@/components/ess-ui", async (orig) => ({
  ...(await orig<object>()),
  BottomSheet: ({ open, title, footer, children, onClose }: { open: boolean; title?: string; footer?: ReactNode; children: ReactNode; onClose: () => void }) =>
    open ? <section data-testid="sheet"><h2>{title}</h2><button type="button" aria-label="關閉" onClick={onClose} />{children}{footer}</section> : null,
}));
const { default: Page } = await import("@/app/admin/module-settings/page");

const config = (over: object) => ({
  attendance_bonus: { base: 0, tiers: [{ lateMinutesUpTo: null, deduct: 0 }] },
  overtime: {
    holidayPricing: "rule",
    rules: [
      { when: "weekday_ot", multiplier: 1.334, tiers: [{ uptoHours: 2, multiplier: 1.334 }, { multiplier: 1.666667 }] },
      { when: "rest_day", multiplier: 1.67, minChargeHours: 4 },
    ],
  },
  night: { window: { from: "22:00", to: "06:00" }, multiplier: 1.34 },
  payroll: { method: "monthly", dailyRegularHours: 8 },
  ...over,
});
const NOW = config({});
const LATER = config({ allowance: { mealTaxFreeMonthly: 2000 } });
let puts: { path: string; body: Record<string, unknown> }[] = [];
let features: Record<string, unknown> = {};
type Row = { version: number; effectiveFrom: string; config: unknown };
/** 假後端：與正式一樣以整個月選版、檢查底稿版號。 */
let rows: Row[] = [];
let configFails = false;
let confirms: string[] = [];
let answer = true;
let versionsFail = false;
const month = (n = 0) => {
  const d = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Taipei", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
  const total = Number(d.slice(0, 4)) * 12 + Number(d.slice(5, 7)) - 1 + n;
  return `${Math.floor(total / 12)}-${String((total % 12) + 1).padStart(2, "0")}`;
};
const inForce = () => [...rows].filter((r) => r.effectiveFrom.slice(0, 7) <= month()).sort((a, b) => b.effectiveFrom.localeCompare(a.effectiveFrom) || b.version - a.version)[0]!;
const maxVersion = () => Math.max(...rows.map((r) => r.version));

beforeEach(() => {
  clearDirectoryCache();
  puts = [];
  features = {};
  rows = [{ version: 1, effectiveFrom: "2020-01-01", config: NOW }, { version: 2, effectiveFrom: "2098-05-01", config: LATER }];
  nav.query = "";
  configFails = false;
  versionsFail = false;
  confirms = [];
  answer = true;
  h.fetch.mockReset().mockImplementation(async (path: string, init?: { method?: string; body?: string }) => {
    if (init?.method === "PUT") {
      const body = JSON.parse(init.body!);
      puts.push({ path, body });
      if (path === "/rule-config") {
        const { effectiveFrom, baseVersion, ...saved } = body;
        if (baseVersion !== maxVersion()) throw Object.assign(new Error("[409] rule_config_changed"), { status: 409, code: "rule_config_changed" });
        const row = { version: maxVersion() + 1, effectiveFrom, config: saved };
        rows.push(row);
        return { id: "r", version: row.version, effectiveFrom: row.effectiveFrom };
      }
      return { branding: null, features: { ...features, ...body.features } };
    }
    if (path === "/rule-config") {
      if (configFails) throw new Error("斷線");
      return { ...inForce(), isDefault: false };
    }
    if (path.startsWith("/rule-config/versions")) {
      if (versionsFail) throw new Error("斷線");
      return rows.map((r) => ({ createdAt: null, active: false, configValid: true, isDefault: false, ...r }));
    }
    if (path.startsWith("/leave-types")) return { leaveTypes: [{ id: "t", code: "annual", name: "特休", paid: true, payRate: 1, disabledAt: null }] };
    if (path === "/api/tenant/branding") return { branding: null, features };
    throw new Error(`沒有準備 ${path}`);
  });
});

const type = (n: ReturnType<typeof field>, value: string) => act(async () => { propsOf(n).onChange!({ target: { value } }); });
const pick = (m: Mounted, group: string, text: string) => {
  const radio = m.all((n) => n.nodeName === "INPUT" && (propsOf(n).name as unknown) === group && !!n.parentNode?.textContent.includes(text))[0]!;
  return act(async () => { propsOf(radio).onChange!({ target: { checked: true, value: "on" } }); });
};
const TIER2 = "平日加班 第 2 段倍率";
const show = async () => {
  const m = await mount(<Page />);
  (window as unknown as { history: unknown }).history = { state: null, pushState() {}, replaceState: (_s: unknown, _t: string, url: URL) => { nav.query = url.search; nav.listeners.forEach((f) => f()); } };
  (window as { confirm: unknown }).confirm = (text: string) => { confirms.push(text); return answer; };
  return m;
};
const pickMonth = async (m: Mounted, value: string) => {
  await pick(m, "ot-effective-mode", "指定月份");
  await act(async () => { propsOf(m.all((n) => n.nodeName === "SELECT" && n.getAttribute("aria-label") === "採用月份")[0]!).onChange!({ target: { value } }); });
};
const checked = (m: Mounted, group: string) => m.all((n) => n.nodeName === "INPUT" && (propsOf(n).name as unknown) === group && !!propsOf(n).checked)[0]!.parentNode!.textContent;
/** 標題是這段文字的輸入框。 */
const under = (m: Mounted, label: string) => m.all((n) => n.nodeName === "LABEL" && n.childNodes[0]?.textContent === label)[0]!.childNodes.find((n) => n.nodeName === "INPUT" || n.nodeName === "SELECT")!;
const other = (over: object, effectiveFrom: string) => rows.push({ version: maxVersion() + 1, effectiveFrom, config: config(over) });
const withRounding = (unitMinutes: number) => ({ overtime: { ...NOW.overtime, rounding: { unitMinutes, mode: "floor", minimumMinutes: 30 } } });
const roundingOf = (body: Record<string, unknown>) => (body as unknown as { overtime: { rounding: unknown } }).overtime.rounding;
const inLocked = (n: ReturnType<typeof field>) => {
  let p = n.parentNode;
  while (p && p.nodeName !== "FIELDSET") p = p.parentNode;
  return p ? !!propsOf(p).disabled : null;
};
afterEach(() => vi.useRealTimers());
const SAVE = "儲存";
const RELOAD = "重新載入（保留還沒儲存的修改）";
const tier2Of = (body: Record<string, unknown>) => (body as unknown as typeof NOW).overtime.rules[0]!.tiers![1]!.multiplier;
const button = (m: Mounted, text: string) => m.all((n) => n.nodeName === "BUTTON" && n.textContent === text)[0]!;
const click = (m: Mounted, text: string) => act(async () => { await propsOf(button(m, text)).onClick!({}); });
const field = (m: Mounted, label: string) => m.all((n) => n.nodeName === "INPUT" && n.getAttribute("aria-label") === label)[0]!;

const labeled = (m: Mounted, label: string) => m.all((n) => n.nodeName === "BUTTON" && n.getAttribute("aria-label") === label)[0]!;
const press = (n: ReturnType<typeof labeled>) => act(async () => { await propsOf(n).onClick!({}); });
/** 按對照表那一列的「修改」。 */
const edit = (m: Mounted, item: string) => press(labeled(m, `修改${item}`));
const sheet = (m: Mounted) => m.all((n) => n.getAttribute("data-testid") === "sheet")[0];
const rowText = (m: Mounted, key: string) => m.all((n) => n.getAttribute("id") === `rule-${key}`)[0]!.textContent;
const area = (m: Mounted) => m.all((n) => n.nodeName === "TEXTAREA")[0]!;

describe("規則參數頁：總覽", () => {
  it("一進來就是對照表：總結、目前版本、已排定的下一版、每列的目前設定與法規建議", async () => {
    const m = await show();
    expect(m.text()).toMatch(/\d+ 項要確認，\d+ 項要人工確認；其餘 \d+ 項沒有問題/);
    expect(m.text()).toContain("目前採用：第 1 版，2020-01 起");
    expect(m.text()).toContain("已排定：第 2 版 2098-05 起採用");
    expect(rowText(m, "ot-weekday_ot")).toContain("第 1～2 小時 ×1.334\n第 3 小時起 ×1.667");
    expect(rowText(m, "ot-weekday_ot")).toContain("第 1～2 小時 ×1⅓\n第 3 小時起 ×1⅔");
    expect(sheet(m)).toBeUndefined();
  });

  it("長說明點開列才出現", async () => {
    const m = await show();
    expect(m.text()).not.toContain("依據：勞基法第 32 條第 2 項");
    await click(m, "每月加班上限›");
    expect(m.text()).toContain("依據：勞基法第 32 條第 2 項");
  });

  it("全部項目管理員可直接改（2026-12-28）：都有「修改」按鈕", async () => {
    const m = await show();
    for (const [key, item] of [["night", "夜間加給"], ["daily-regular-hours", "每日正常工時"], ["ot-fixed_holiday", "國定假日出勤"], ["ot-regular_leave", "例假日出勤"], ["attendance-bonus", "全勤獎金"], ["flex", "彈性上班"], ["default-lunch", "沒排班時的午休"]]) {
      expect(rowText(m, key!)).not.toContain("請工程人員改");
      expect(labeled(m, `修改${item}`)).toBeDefined();
    }
  });

  it("假別清單讀不到：不亂說缺假別，並講明哪些沒比對", async () => {
    const orig = h.fetch.getMockImplementation()!;
    h.fetch.mockImplementation(async (p: string, i?: object) => { if (p.startsWith("/leave-types")) throw new Error("斷線"); return orig(p, i); });
    const m = await show();
    expect(m.text()).toContain("假別清單讀取失敗");
    expect(m.text()).not.toContain("找不到法定假別");
  });

  it("四個分頁；舊分頁名稱的網址也到對的地方", async () => {
    nav.query = "?tab=attendance";
    const m = await show();
    const tabs = m.all((n) => n.getAttribute("role") === "radio");
    expect(tabs.map((n) => n.textContent)).toEqual(["總覽", "勞健保", "打卡提醒", "其他"]);
    expect(tabs.every((n) => String(propsOf(n).className).includes("whitespace-nowrap"))).toBe(true);
    expect(tabs.find((n) => n.getAttribute("aria-checked") === "true")!.textContent).toBe("總覽");
    await m.unmount();
    nav.query = "?tab=versions";
    const other = await show();
    expect(other.all((n) => n.getAttribute("aria-checked") === "true")[0]!.textContent).toBe("其他");
    // 規則版本、原始 JSON 預設收合。
    expect(other.all((n) => n.getAttribute("aria-expanded") === "false").map((n) => n.textContent)).toEqual([expect.stringContaining("規則版本"), expect.stringContaining("原始 JSON")]);
  });
});

describe("規則參數頁：第一次載入失敗", () => {
  it("錯誤切分頁也不會消失；按「重新載入」就恢復", async () => {
    configFails = true;
    const m = await show();
    expect(m.text()).toContain("規則參數載入失敗：斷線");
    await click(m, "其他");
    expect(m.text()).toContain("規則參數載入失敗：斷線");
    await click(m, "總覽");
    expect(m.text()).toContain("規則參數載入失敗：斷線");
    expect(m.text()).not.toContain("正在讀取公司設定");
    configFails = false;
    await click(m, "重新載入");
    expect(m.text()).not.toContain("載入失敗");
    expect(m.text()).toContain("目前採用：第 1 版");
  });
});

describe("規則參數頁：修改一項", () => {
  it("視窗只有那一項的欄位；沒改就按儲存不會存新版", async () => {
    const m = await show();
    await edit(m, "每月加班上限");
    expect(sheet(m)!.textContent).toContain("修改：每月加班上限");
    const inputs = m.all((n) => n.nodeName === "INPUT" && (propsOf(n).type as unknown) !== "radio" && sheet(m)!.contains(n));
    expect(inputs).toHaveLength(1);
    await click(m, SAVE);
    expect(sheet(m)!.textContent).toContain("沒有要儲存的修改");
    expect(puts).toEqual([]);
  });

  it("改平日第二段倍率：只差那一個數字；提醒已排定的下一版不含這次修改", async () => {
    const m = await show();
    await edit(m, "平日加班");
    expect(sheet(m)!.textContent).toContain("第 2 版已排定 2098-05 起採用。這次的修改不會自動帶進去");
    await type(field(m, TIER2), "1.7");
    await click(m, SAVE);
    const expected = structuredClone(NOW);
    expected.overtime.rules[0]!.tiers![1]!.multiplier = 1.7;
    expect(puts).toEqual([{ path: "/rule-config", body: { ...expected, effectiveFrom: `${month(1)}-01`, baseVersion: 2 } }]);
    expect(m.text()).toContain("第 2 版已排定 2098-05 起採用");
  });

  it("下個月才生效的修改：存完畫面回到目前生效的值，下一次存「立即」不會把它一起帶上", async () => {
    const m = await show();
    await edit(m, "平日加班");
    await type(field(m, TIER2), "1.7");
    await click(m, SAVE);
    expect(m.text()).toContain("畫面顯示的也是目前生效的內容");
    expect(m.text()).toContain(`第 3 版 ${month(1)} 起採用`);
    expect(rowText(m, "ot-weekday_ot")).toContain("×1.667");
    // 結果顯示在剛改的那一列下面，視窗已關。
    expect(sheet(m)).toBeUndefined();
    expect(m.all((n) => n.getAttribute("id") === "rule-ot-weekday_ot-detail")[0]!.textContent).toContain("已儲存第 3 版");
    await edit(m, "休息日出勤");
    await type(field(m, "休息日出勤 第 1 段倍率"), "1.8");
    await pick(m, "ot-effective-mode", "本月");
    await click(m, SAVE);
    expect(puts[1]!.body.effectiveFrom).toBe(`${month()}-01`);
    expect(tier2Of(puts[1]!.body)).toBe(1.666667);
    expect((puts[1]!.body as unknown as typeof NOW).overtime.rules[1]!.multiplier).toBe(1.8);
  });

  it("存檔成功但重新載入失敗：全部鎖住不能再改；重新載入後恢復，另一處沒存的內容還在", async () => {
    rows = [rows[0]!];
    const m = await show();
    await type(area(m), "{改到一半");
    await edit(m, "平日加班");
    await type(field(m, TIER2), "1.7");
    configFails = true;
    await click(m, SAVE);
    expect(m.text()).toContain("已經儲存成功，但重新載入失敗");
    expect(sheet(m)).toBeUndefined();
    expect(propsOf(labeled(m, "修改平日加班")).disabled).toBe(true);
    expect(inLocked(area(m))).toBe(true);
    configFails = false;
    await click(m, RELOAD);
    expect(propsOf(labeled(m, "修改平日加班")).disabled).toBeFalsy();
    expect(propsOf(area(m)).value).toBe("{改到一半");
    expect(m.text()).not.toContain("別人也改過");
    await edit(m, "假別年度");
    await type(under(m, "制度"), "calendar");
    await click(m, SAVE);
    expect(puts[1]!.body.leave).toEqual({ annualLeaveBasis: "calendar" });
    expect(tier2Of(puts[1]!.body)).toBe(1.7); // 已排定下個月的修改沒有被蓋掉
  });

  it.each([["本月", 0], ["下個月", 1]])("兩人改同一欄（對方存 %s）：列出欄名與對方的值；改回最早的原值也照我的存", async (choice, n) => {
    rows = [rows[0]!];
    const m = await show();
    await edit(m, "加班取整");
    await type(under(m, "取整單位（分）"), "45");
    await pick(m, "ot-effective-mode", choice);
    other(withRounding(60), `${month(n)}-01`);
    await click(m, SAVE);
    await click(m, RELOAD);
    expect(m.text()).toContain(`「取整單位（分）」你填 45，對方改成 60（${month(n)} 起）`);
    await type(under(m, "取整單位（分）"), "30");
    await type(under(m, "最低計入（分）"), "15");
    await click(m, SAVE);
    expect(roundingOf(puts.at(-1)!.body)).toEqual({ unitMinutes: 30, mode: "floor", minimumMinutes: 15 });
    expect(m.text()).not.toContain("別人也改過");
  });

  it("勾選欄位也一樣：對方改成開啟，我改回關閉就存關閉", async () => {
    rows = [rows[0]!];
    const m = await show();
    await edit(m, "遲到早退扣款");
    const box = () => m.all((n) => n.nodeName === "LABEL" && n.textContent === "遲到早退扣款")[0]!.childNodes[0]!;
    const set = (checkedNow: boolean) => act(async () => { propsOf(box()).onChange!({ target: { checked: checkedNow } }); });
    await set(true);
    await pick(m, "ot-effective-mode", "本月");
    other({ leave_deduction: { lateEarly: { enabled: true } } }, `${month()}-01`);
    await click(m, SAVE);
    await click(m, RELOAD);
    await set(false);
    await click(m, SAVE);
    expect(puts.at(-1)!.body.leave_deduction).toEqual({ lateEarly: { enabled: false } });
  });

  it("放著跨月：先擋下並更新月份，再按一次才存", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-31T15:50:00Z") });
    rows = [rows[0]!];
    const m = await show();
    await edit(m, "平日加班");
    await type(field(m, TIER2), "1.7");
    expect(checked(m, "ot-effective-mode")).toContain("2027-01");
    vi.setSystemTime(new Date("2026-12-31T16:01:00Z"));
    await click(m, SAVE);
    expect(puts).toEqual([]);
    expect(m.text()).toContain("現在已經是 2027-01");
    expect(checked(m, "ot-effective-mode")).toContain("2027-02");
    await click(m, SAVE);
    expect(puts[0]!.body.effectiveFrom).toBe("2027-02-01");
  });

  it("時薪除數大幅改動：取消就不存，確定才存", async () => {
    const m = await show();
    await edit(m, "時薪除數");
    await type(under(m, "時薪除數"), "24");
    answer = false;
    await click(m, SAVE);
    expect(confirms).toEqual([expect.stringContaining("從 240 改成 24")]);
    expect(puts).toEqual([]);
    answer = true;
    await click(m, SAVE);
    expect((puts[0]!.body.payroll as { hourlyWageDivisor: number }).hourlyWageDivisor).toBe(24);
  });

  it("兩個以上未來版本：存完全部列出", async () => {
    other({}, "2099-01-01");
    const m = await show();
    await edit(m, "平日加班");
    await type(field(m, TIER2), "1.7");
    await click(m, SAVE);
    expect(m.text()).toContain("第 2 版已排定 2098-05 起採用、第 3 版已排定 2099-01 起採用");
  });

  it("警示門檻全部留空有說明；存的倍率表最後一段有上限會警告，改好就消失", async () => {
    const capped = structuredClone(NOW);
    (capped.overtime.rules[0]!.tiers as object[])[1] = { uptoHours: 8, multiplier: 1.666667 };
    rows = [{ version: 1, effectiveFrom: "2020-01-01", config: { ...capped, overtime: { ...capped.overtime, monthlyAlertHours: [] } } }];
    const m = await show();
    await edit(m, "每月加班提醒門檻");
    expect(m.text()).toContain("全部留空＝不提醒");
    expect(m.text()).toContain("目前全部留空");
    await press(labeled(m, "關閉"));
    await edit(m, "平日加班");
    expect(m.text()).toContain("目前存的倍率表有問題：「平日加班倍率」超過 8 小時");
    await type(field(m, "平日加班 第 2 段上限"), "");
    expect(m.text()).not.toContain("目前存的倍率表有問題");
  });

  it("未來版的倍率表不同：擋下不存；載入那一版後可以改，生效日自動帶好", async () => {
    const changed = structuredClone(LATER);
    changed.overtime.rules[0]!.tiers![1]!.multiplier = 2;
    rows[1]!.config = changed;
    const m = await show();
    await edit(m, "平日加班");
    await type(field(m, TIER2), "1.7");
    await press(labeled(m, "關閉"));
    expect(confirms.at(-1)).toContain("還沒儲存");
    await click(m, "載入第 2 版的內容來改");
    expect(m.text()).toContain("下表是第 2 版的內容，還沒生效");
    await edit(m, "平日加班");
    expect(propsOf(field(m, TIER2)).value).toBe("2");
    await type(field(m, TIER2), "2.1");
    await click(m, SAVE);
    expect(puts).toHaveLength(1);
    expect(puts[0]!.body.effectiveFrom).toBe("2098-05-01");
    expect(tier2Of(puts[0]!.body)).toBe(2.1);
    expect(puts[0]!.body.allowance).toEqual({ mealTaxFreeMonthly: 2000 });
  });

  it("原始 JSON：存完編輯框與標示同步成剛存的那一版，並提醒已排定的下一版", async () => {
    const m = await show();
    await click(m, "其他");
    const edited = structuredClone(NOW);
    edited.overtime.rules[0]!.tiers![1]!.multiplier = 1.9;
    await type(area(m), JSON.stringify(edited));
    await click(m, "儲存規則");
    expect(tier2Of(puts[0]!.body)).toBe(1.9);
    expect(propsOf(area(m)).value).toBe(JSON.stringify(edited, null, 2));
    expect(m.text()).toContain("編輯框裡是第 3 版");
    expect(m.text()).toContain("第 2 版已排定 2098-05 起採用");
  });

  it("表單存檔後，原始 JSON 也跟著更新", async () => {
    const m = await show();
    await edit(m, "平日加班");
    await type(field(m, TIER2), "1.7");
    await click(m, SAVE);
    expect(tier2Of(JSON.parse(propsOf(area(m)).value as unknown as string))).toBe(1.7);
  });

  it("指定月份：送該月 1 日；本月：說明整個月都會採用；存完月份回到預設", async () => {
    const m = await show();
    await edit(m, "平日加班");
    await type(field(m, TIER2), "1.7");
    await pickMonth(m, month(3));
    await click(m, SAVE);
    expect(puts[0]!.body.effectiveFrom).toBe(`${month(3)}-01`);
    expect(m.text()).toContain(`已儲存第 3 版，${month(3)} 起採用`);
    await edit(m, "平日加班");
    expect(checked(m, "ot-effective-mode")).toContain("下個月");
    await type(field(m, TIER2), "1.8");
    await pick(m, "ot-effective-mode", "本月");
    await click(m, SAVE);
    expect(m.text()).toContain(`已儲存第 4 版，本月（${month()}）整個月都會採用`);
    expect(rowText(m, "ot-weekday_ot")).toContain("×1.8");
  });

  it("早於本月、沒選月份：儲存函式就擋下，不送出", async () => {
    const m = await show();
    await edit(m, "平日加班");
    await type(field(m, TIER2), "1.7");
    await pickMonth(m, month(-1));
    await click(m, SAVE);
    expect(m.text()).toContain(`沒有儲存：${month(-1)} 已經過了`);
    await pickMonth(m, "");
    await click(m, SAVE);
    expect(m.text()).toContain("請選擇從哪個月開始採用");
    expect(puts).toEqual([]);
  });

  it("同月已有較晚生效日的版本：取消就不存；確定就存成同一天，而且真的被採用", async () => {
    rows[1]!.effectiveFrom = `${month()}-28`;
    const m = await show();
    await edit(m, "平日加班");
    await type(field(m, TIER2), "1.7");
    await pick(m, "ot-effective-mode", "本月");
    answer = false;
    await click(m, SAVE);
    expect(confirms[0]).toContain("已有第 2 版");
    expect(puts).toEqual([]);
    expect(m.text()).toContain("沒有儲存");
    answer = true;
    await click(m, SAVE);
    expect(puts[0]!.body.effectiveFrom).toBe(`${month()}-28`);
    expect(m.text()).toContain(`已儲存第 3 版，本月（${month()}）整個月都會採用`);
  });

  it("成功訊息看實際採用的版本，不看送出的日期", async () => {
    const m = await show();
    const orig = h.fetch.getMockImplementation()!;
    h.fetch.mockImplementation(async (p: string, i?: { method?: string; body?: string }) => {
      const res = await orig(p, i);
      if (i?.method === "PUT") rows.push({ version: 9, effectiveFrom: `${month()}-28`, config: NOW }); // 剛存完別人又存了
      return res;
    });
    await edit(m, "平日加班");
    await type(field(m, TIER2), "1.7");
    await pick(m, "ot-effective-mode", "本月");
    await click(m, SAVE);
    expect(m.text()).toContain(`${month()} 實際採用的是第 9 版`);
    expect(m.text()).not.toContain("整個月都會採用。");
  });

  it("儲存中：視窗關不掉、所有規則儲存都停用，連點與點別的儲存都只送一次", async () => {
    const m = await show();
    const orig = h.fetch.getMockImplementation()!;
    let open = () => {};
    const gate = new Promise<void>((r) => { open = r; });
    h.fetch.mockImplementation(async (p: string, i?: { method?: string; body?: string }) => { if (i?.method === "PUT") await gate; return orig(p, i); });
    await edit(m, "平日加班");
    await type(field(m, TIER2), "1.7");
    const a = propsOf(button(m, SAVE)).onClick!;
    const b = propsOf(button(m, "儲存規則")).onClick!;
    let done: unknown[] = [];
    await act(async () => { done = [a({}), a({}), b({})]; });
    // 儲存中所有輸入與採用月份都停用。
    expect(inLocked(field(m, TIER2))).toBe(true);
    expect(inLocked(area(m))).toBe(true);
    const radios = m.all((n) => n.nodeName === "INPUT" && (propsOf(n).type as unknown) === "radio");
    expect(radios.length).toBeGreaterThan(0);
    expect(radios.every((n) => inLocked(n))).toBe(true);
    for (const text of [SAVE, "儲存規則"]) expect(propsOf(button(m, text)).disabled).toBe(true);
    await press(labeled(m, "關閉"));
    expect(sheet(m)).toBeDefined();
    expect(confirms).toEqual([]);
    await act(async () => { open(); await Promise.all(done); });
    expect(puts).toHaveLength(1);
    await edit(m, "假別年度");
    await type(under(m, "制度"), "calendar");
    await click(m, SAVE);
    expect(puts).toHaveLength(2);
    expect(tier2Of(puts[1]!.body)).toBe(1.7);
    expect(puts[1]!.body.leave).toEqual({ annualLeaveBasis: "calendar" });
  });

  it("兩人同時改：後存的被擋、輸入保留；重新載入後存檔，兩人的修改都在", async () => {
    const m = await show();
    await edit(m, "平日加班");
    await type(field(m, TIER2), "1.7");
    rows.push({ version: 3, effectiveFrom: `${month()}-01`, config: { ...NOW, allowance: { mealTaxFreeMonthly: 1234 } } });
    await click(m, SAVE);
    expect(rows).toHaveLength(3);
    expect(m.text()).toContain("剛才有人改過，請重新載入");
    expect(propsOf(field(m, TIER2)).value).toBe("1.7");
    await click(m, RELOAD);
    expect(propsOf(field(m, TIER2)).value).toBe("1.7");
    await click(m, SAVE);
    expect(rows).toHaveLength(4);
    expect(tier2Of(puts.at(-1)!.body)).toBe(1.7);
    expect(puts.at(-1)!.body.allowance).toEqual({ mealTaxFreeMonthly: 1234 });
  });

  it("原始 JSON 被別人搶先：文字保留；重新載入後要先確認才會整份取代", async () => {
    const m = await show();
    await click(m, "其他");
    const text = JSON.stringify({ ...NOW, allowance: { mealTaxFreeMonthly: 1 } });
    await type(area(m), text);
    rows.push({ version: 3, effectiveFrom: `${month()}-01`, config: NOW });
    await click(m, "儲存規則");
    await click(m, RELOAD);
    expect(propsOf(area(m)).value).toBe(text);
    answer = false;
    await click(m, "儲存規則");
    expect(confirms.at(-1)).toContain("整份取代");
    expect(rows).toHaveLength(3);
  });

  it("版本清單讀不到：不存；重新載入成功後可以存", async () => {
    versionsFail = true;
    const m = await show();
    await edit(m, "平日加班");
    await type(field(m, TIER2), "1.7");
    await click(m, SAVE);
    expect(puts).toEqual([]);
    versionsFail = false;
    await click(m, RELOAD);
    await click(m, SAVE);
    expect(tier2Of(puts[0]!.body)).toBe(1.7);
  });

  it("載入未來版再回到目前生效的內容：採用月份回到預設", async () => {
    const m = await show();
    await click(m, "載入第 2 版的內容來改");
    await edit(m, "平日加班");
    expect(checked(m, "ot-effective-mode")).toContain("指定月份");
    await press(labeled(m, "關閉"));
    expect(confirms).toEqual([]); // 沒改過就不用問
    await click(m, "回到目前生效的內容");
    await edit(m, "平日加班");
    expect(checked(m, "ot-effective-mode")).toContain("下個月");
  });

  it("數字框打了不是數字的內容：不當留空，擋下不存", async () => {
    const m = await show();
    await edit(m, "每日加班上限");
    const cap = under(m, "單日加班上限（分）");
    await act(async () => { propsOf(cap).onInput!({ target: { value: "", validity: { badInput: true } } }); });
    await click(m, SAVE);
    expect(m.text()).toContain("「單日加班上限（分）」要填");
    expect(puts).toEqual([]);
  });

  it("公司提撥率填低於 6%：當場說明原因", async () => {
    const m = await show();
    await edit(m, "公司提撥率");
    await type(m.all((n) => n.getAttribute("data-testid") === "employer-pension-rate")[0]!, "3");
    expect(sheet(m)!.textContent).toContain("雇主提撥率不得低於 6%（勞工退休金條例 §14）");
  });

  it("低於法定的項目有「填入法規建議值」：只填表單、不送出；按儲存後只有那一段改變", async () => {
    const m = await show();
    // 休息日第 3～8 小時法定 1⅔、超過 8 小時 2⅔；測試資料存的偏低。
    expect(rowText(m, "ot-rest_day")).toContain("要確認");
    await edit(m, "休息日出勤");
    await click(m, "填入法規建議值");
    expect(puts).toEqual([]);
    expect(sheet(m)).toBeDefined();
    await click(m, SAVE);
    expect(puts).toHaveLength(1);
    const { effectiveFrom: _e, baseVersion: _b, ...saved } = puts[0]!.body as unknown as typeof NOW & { effectiveFrom: string; baseVersion: number };
    const expected = structuredClone(NOW);
    Object.assign(expected.overtime.rules[1]!, { tiers: saved.overtime.rules[1]!.tiers });
    expect(saved).toEqual(expected);
    expect(saved.overtime.rules[1]).not.toEqual(NOW.overtime.rules[1]);
  });

  it("符合法定的項目不顯示「填入法規建議值」", async () => {
    const m = await show();
    await edit(m, "平日加班");
    expect(sheet(m)!.textContent).not.toContain("填入法規建議值");
  });

  it("已排定版本的提醒只列比所選月份更晚採用的", async () => {
    other({}, "2099-01-01");
    const m = await show();
    await edit(m, "平日加班");
    expect(sheet(m)!.textContent).toContain("第 2 版已排定 2098-05 起採用、第 3 版已排定 2099-01 起採用");
    await pickMonth(m, "2098-05"); // 同一個月：會以第 2 版當底，不用提醒
    expect(sheet(m)!.textContent).not.toContain("第 2 版已排定");
    expect(sheet(m)!.textContent).toContain("第 3 版已排定 2099-01 起採用");
    await pickMonth(m, "2099-01");
    expect(sheet(m)!.textContent).not.toContain("已排定");
  });

  it("關閉時有沒存的修改要先問：取消就留著，確定才丟掉", async () => {
    const m = await show();
    await edit(m, "平日加班");
    await type(field(m, TIER2), "1.7");
    answer = false;
    await click(m, "取消");
    expect(confirms).toHaveLength(1);
    expect(propsOf(field(m, TIER2)).value).toBe("1.7");
    answer = true;
    await click(m, "取消");
    expect(sheet(m)).toBeUndefined();
    await edit(m, "平日加班");
    expect(propsOf(field(m, TIER2)).value).toBe("1.666667");
    expect(puts).toEqual([]);
  });

  it("表單參數：沒設定過＝不送審、匯款帳號不亮；只送改過的鍵，讀最新的值合併", async () => {
    const m = await show();
    await click(m, "其他");
    const pressed = () => m.all((n) => n.getAttribute("aria-pressed") === "true").map((n) => n.textContent);
    expect(pressed()).not.toContain("匯款帳號");
    expect(pressed()).toContain("通訊資料");
    features = { formParameters: { attachmentLimitKb: 500 }, approval: { fallbackApproverEmpId: "x" } };
    const box = m.all((n) => n.nodeName === "INPUT" && (propsOf(n).type as unknown) === "checkbox" && !!n.parentNode?.textContent.includes("需送審"))[0]!;
    await act(async () => { propsOf(box).onChange!({ target: { checked: true } }); });
    expect(pressed()).toContain("匯款帳號");
    await click(m, "儲存表單參數");
    expect(puts).toEqual([{ path: "/api/tenant/settings", body: { features: { formParameters: { attachmentLimitKb: 500, myDataRequiresApproval: true } } } }]);
  });
});

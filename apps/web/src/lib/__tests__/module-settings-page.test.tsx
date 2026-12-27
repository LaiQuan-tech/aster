import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mount, propsOf, type Mounted } from "@/test-utils/mini-dom";

// 規則參數頁：實際畫出整頁、按「儲存」，看送出去的內容。全部假資料。
const h = vi.hoisted(() => ({ fetch: vi.fn() }));
vi.mock("@/lib/api-client", async (orig) => ({ ...(await orig<object>()), apiFetch: h.fetch }));
vi.mock("@/app/admin/module-settings/_components/PunchReminderSettings", () => ({ PunchReminderSettings: () => null }));
vi.mock("@/app/admin/module-settings/StatutoryInsuranceCard", () => ({ StatutoryInsuranceCard: () => null }));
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
  puts = [];
  features = {};
  rows = [{ version: 1, effectiveFrom: "2020-01-01", config: NOW }, { version: 2, effectiveFrom: "2098-05-01", config: LATER }];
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
    if (path.startsWith("/leave-types")) return { leaveTypes: [{ id: "t", code: "annual", name: "特休", paid: true, deduct_rate: null }] };
    if (path === "/api/tenant/branding") return { branding: null, features };
    throw new Error(`沒有準備 ${path}`);
  });
});

const type = (n: ReturnType<typeof field>, value: string) => act(async () => { propsOf(n).onChange!({ target: { value } }); });
const pick = (m: Mounted, group: string, text: string) => {
  const radio = m.all((n) => n.nodeName === "INPUT" && (propsOf(n).name as unknown) === group && !!n.parentNode?.textContent.includes(text))[0]!;
  return act(async () => { propsOf(radio).onChange!({ target: { checked: true, value: "on" } }); });
};
const TIER2 = "加班分段倍率 · 平日延長工時 第 2 段倍率";
const show = async () => {
  const m = await mount(<Page />);
  (window as { confirm: unknown }).confirm = (text: string) => { confirms.push(text); return answer; };
  return m;
};
const pickMonth = async (m: Mounted, value: string) => {
  await pick(m, "ot-effective-mode", "指定月份");
  await act(async () => { propsOf(m.all((n) => n.nodeName === "SELECT" && n.getAttribute("aria-label") === "採用月份")[0]!).onChange!({ target: { value } }); });
};
const checked = (m: Mounted, group: string) => m.all((n) => n.nodeName === "INPUT" && (propsOf(n).name as unknown) === group && !!propsOf(n).checked)[0]!.parentNode!.textContent;
/** 標題是這段文字的輸入框。 */
const under = (m: Mounted, label: string) => m.all((n) => n.nodeName === "LABEL" && n.textContent === label)[0]!.parentNode!.childNodes.find((n) => n.nodeName === "INPUT" || n.nodeName === "SELECT")!;
const other = (over: object, effectiveFrom: string) => rows.push({ version: maxVersion() + 1, effectiveFrom, config: config(over) });
const withRounding = (unitMinutes: number) => ({ overtime: { ...NOW.overtime, rounding: { unitMinutes, mode: "floor", minimumMinutes: 30 } } });
const roundingOf = (body: Record<string, unknown>) => (body as unknown as { overtime: { rounding: unknown } }).overtime.rounding;
const inLocked = (n: ReturnType<typeof field>) => {
  let p = n.parentNode;
  while (p && p.nodeName !== "FIELDSET") p = p.parentNode;
  return p ? !!propsOf(p).disabled : null;
};
afterEach(() => vi.useRealTimers());
const SAVE_OT = "儲存加班與計薪參數";
const RELOAD = "重新載入（保留還沒儲存的修改）";
const tier2Of = (body: Record<string, unknown>) => (body as unknown as typeof NOW).overtime.rules[0]!.tiers![1]!.multiplier;
const button = (m: Mounted, text: string) => m.all((n) => n.nodeName === "BUTTON" && n.textContent === text)[0]!;
const click = (m: Mounted, text: string) => act(async () => { await propsOf(button(m, text)).onClick!({}); });
const field = (m: Mounted, label: string) => m.all((n) => n.nodeName === "INPUT" && n.getAttribute("aria-label") === label)[0]!;

describe("規則參數頁", () => {
  it("年度狀態卡已拿掉；沒改就按儲存不會存新版", async () => {
    const m = await show();
    expect(m.text()).not.toContain("年度狀態與差勤參數");
    await click(m, "儲存加班與計薪參數");
    await click(m, "儲存特休設定");
    expect(m.text()).toContain("沒有要儲存的修改");
    expect(puts).toEqual([]);
  });

  it("改平日第二段倍率：只差那一個數字；提醒已排定的下一版不含這次修改", async () => {
    const m = await show();
    await act(async () => { propsOf(field(m, "加班分段倍率 · 平日延長工時 第 2 段倍率")).onChange!({ target: { value: "1.7" } }); });
    await click(m, "儲存加班與計薪參數");
    const expected = structuredClone(NOW);
    expected.overtime.rules[0]!.tiers![1]!.multiplier = 1.7;
    expect(puts).toEqual([{ path: "/rule-config", body: { ...expected, effectiveFrom: `${month(1)}-01`, baseVersion: 2 } }]);
    expect(m.text()).toContain("第 2 版已排定 2098-05 起採用");
  });

  it("下個月才生效的修改：存完畫面回到目前生效的值，下一次存「立即」不會把它一起帶上", async () => {
    const m = await show();
    await type(field(m, TIER2), "1.7");
    await click(m, "儲存加班與計薪參數");
    expect(m.text()).toContain("畫面顯示的也是目前生效的內容");
    expect(propsOf(field(m, TIER2)).value).toBe("1.666667");
    expect(m.text()).toContain(`第 3 版 ${month(1)} 起採用`);
    await type(field(m, "加班分段倍率 · 休息日出勤 第 1 段倍率"), "1.8");
    await pick(m, "ot-effective-mode", "本月");
    await click(m, "儲存加班與計薪參數");
    expect(puts[1]!.body.effectiveFrom).toBe(`${month()}-01`);
    expect(tier2Of(puts[1]!.body)).toBe(1.666667);
    expect((puts[1]!.body as unknown as typeof NOW).overtime.rules[1]!.multiplier).toBe(1.8);
  });

  it("存檔成功但重新載入失敗：畫面鎖住；重新載入後別張卡未存的修改還在，已存的不再算改過", async () => {
    rows = [rows[0]!];
    const m = await show();
    await act(async () => { propsOf(under(m, "制度")).onChange!({ target: { value: "calendar" } }); });
    await type(field(m, TIER2), "1.7");
    configFails = true;
    await click(m, SAVE_OT);
    expect(m.text()).toContain("已經儲存成功，但重新載入失敗");
    expect(inLocked(field(m, TIER2))).toBe(true);
    expect(propsOf(button(m, "儲存特休設定")).disabled).toBe(true);
    configFails = false;
    await click(m, RELOAD);
    expect(inLocked(field(m, TIER2))).toBe(false);
    expect(propsOf(under(m, "制度")).value).toBe("calendar");
    expect(propsOf(field(m, TIER2)).value).toBe("1.666667");
    expect(m.text()).not.toContain("別人也改過");
    await click(m, "儲存特休設定");
    expect(puts[1]!.body.leave).toEqual({ annualLeaveBasis: "calendar" });
    expect(tier2Of(puts[1]!.body)).toBe(1.7); // 已排定下個月的修改沒有被蓋掉
  });

  it.each([["本月", 0], ["下個月", 1]])("兩人改同一欄（對方存 %s）：列出欄名與對方的值；改回最早的原值也照我的存", async (choice, n) => {
    rows = [rows[0]!];
    const m = await show();
    await type(under(m, "取整單位（分）"), "45");
    await pick(m, "ot-effective-mode", choice);
    other(withRounding(60), `${month(n)}-01`);
    await click(m, SAVE_OT);
    await click(m, RELOAD);
    expect(m.text()).toContain(`「取整單位（分）」你填 45，對方改成 60（${month(n)} 起）`);
    await type(under(m, "取整單位（分）"), "30");
    await type(under(m, "最低計入（分）"), "15");
    await click(m, SAVE_OT);
    expect(roundingOf(puts.at(-1)!.body)).toEqual({ unitMinutes: 30, mode: "floor", minimumMinutes: 15 });
    expect(m.text()).not.toContain("別人也改過");
  });

  it("勾選欄位也一樣：對方改成開啟，我改回關閉就存關閉", async () => {
    rows = [rows[0]!];
    const m = await show();
    const box = () => m.all((n) => n.nodeName === "LABEL" && n.textContent === "遲到早退扣款")[0]!.childNodes[0]!;
    const set = (checkedNow: boolean) => act(async () => { propsOf(box()).onChange!({ target: { checked: checkedNow } }); });
    await set(true);
    await pick(m, "ot-effective-mode", "本月");
    other({ leave_deduction: { lateEarly: { enabled: true } } }, `${month()}-01`);
    await click(m, SAVE_OT);
    await click(m, RELOAD);
    await set(false);
    await click(m, SAVE_OT);
    expect(puts.at(-1)!.body.leave_deduction).toEqual({ lateEarly: { enabled: false } });
  });

  it("放著跨月：先擋下並更新月份，再按一次才存", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-31T15:50:00Z") });
    rows = [rows[0]!];
    const m = await show();
    await type(field(m, TIER2), "1.7");
    expect(checked(m, "ot-effective-mode")).toContain("2027-01");
    vi.setSystemTime(new Date("2026-12-31T16:01:00Z"));
    await click(m, SAVE_OT);
    expect(puts).toEqual([]);
    expect(m.text()).toContain("現在已經是 2027-01");
    expect(checked(m, "ot-effective-mode")).toContain("2027-02");
    await click(m, SAVE_OT);
    expect(puts[0]!.body.effectiveFrom).toBe("2027-02-01");
  });

  it("時薪除數大幅改動：取消就不存，確定才存", async () => {
    const m = await show();
    await type(under(m, "時薪除數"), "24");
    answer = false;
    await click(m, SAVE_OT);
    expect(confirms).toEqual([expect.stringContaining("從 240 改成 24")]);
    expect(puts).toEqual([]);
    answer = true;
    await click(m, SAVE_OT);
    expect((puts[0]!.body.payroll as { hourlyWageDivisor: number }).hourlyWageDivisor).toBe(24);
  });

  it("兩個以上未來版本：存完全部列出", async () => {
    other({}, "2099-01-01");
    const m = await show();
    await type(field(m, TIER2), "1.7");
    await click(m, SAVE_OT);
    expect(m.text()).toContain("第 2 版已排定 2098-05 起採用、第 3 版已排定 2099-01 起採用");
  });

  it("警示門檻全部留空有說明；存的倍率表最後一段有上限會警告，改好就消失", async () => {
    const capped = structuredClone(NOW);
    (capped.overtime.rules[0]!.tiers as object[])[1] = { uptoHours: 8, multiplier: 1.666667 };
    rows = [{ version: 1, effectiveFrom: "2020-01-01", config: { ...capped, overtime: { ...capped.overtime, monthlyAlertHours: [] } } }];
    const m = await show();
    expect(m.text()).toContain("全部留空＝不提醒");
    expect(m.text()).toContain("目前全部留空");
    expect(m.text()).toContain("目前存的倍率表有問題：「平日加班倍率」超過 8 小時");
    await type(field(m, "加班分段倍率 · 平日延長工時 第 2 段上限"), "");
    expect(m.text()).not.toContain("目前存的倍率表有問題");
  });

  it("未來版的倍率表不同：擋下不存；載入那一版後可以改，生效日自動帶好", async () => {
    const changed = structuredClone(LATER);
    changed.overtime.rules[0]!.tiers![1]!.multiplier = 2;
    rows[1]!.config = changed;
    const m = await show();
    await type(field(m, TIER2), "1.7");
    await click(m, "載入第 2 版的內容來改");
    expect(propsOf(field(m, TIER2)).value).toBe("2");
    await type(field(m, TIER2), "2.1");
    await click(m, "儲存加班與計薪參數");
    expect(puts).toHaveLength(1);
    expect(puts[0]!.body.effectiveFrom).toBe("2098-05-01");
    expect(tier2Of(puts[0]!.body)).toBe(2.1);
    expect(puts[0]!.body.allowance).toEqual({ mealTaxFreeMonthly: 2000 });
  });

  it("原始 JSON：存完編輯框與標示同步成剛存的那一版，並提醒已排定的下一版", async () => {
    const m = await show();
    await click(m, "進階");
    const area = () => m.all((n) => n.nodeName === "TEXTAREA")[0]!;
    const edited = structuredClone(NOW);
    edited.overtime.rules[0]!.tiers![1]!.multiplier = 1.9;
    await type(area(), JSON.stringify(edited));
    await click(m, "儲存規則");
    expect(tier2Of(puts[0]!.body)).toBe(1.9);
    expect(propsOf(area()).value).toBe(JSON.stringify(edited, null, 2));
    expect(m.text()).toContain("編輯框裡是第 3 版");
    expect(m.text()).toContain("第 2 版已排定 2098-05 起採用");
  });

  it("表單存檔後，原始 JSON 也跟著更新", async () => {
    const m = await show();
    await type(field(m, TIER2), "1.7");
    await click(m, "儲存加班與計薪參數");
    await click(m, "進階");
    const area = m.all((n) => n.nodeName === "TEXTAREA")[0]!;
    expect(tier2Of(JSON.parse(propsOf(area).value as unknown as string))).toBe(1.7);
  });

  it("指定月份：送該月 1 日；本月：說明整個月都會採用；存完月份回到預設", async () => {
    const m = await show();
    await type(field(m, TIER2), "1.7");
    await pickMonth(m, month(3));
    await click(m, SAVE_OT);
    expect(puts[0]!.body.effectiveFrom).toBe(`${month(3)}-01`);
    expect(m.text()).toContain(`已儲存第 3 版，${month(3)} 起採用`);
    expect(checked(m, "ot-effective-mode")).toContain("下個月");
    await type(field(m, TIER2), "1.8");
    await pick(m, "ot-effective-mode", "本月");
    await click(m, SAVE_OT);
    expect(m.text()).toContain(`已儲存第 4 版，本月（${month()}）整個月都會採用`);
    expect(propsOf(field(m, TIER2)).value).toBe("1.8");
  });

  it("早於本月、沒選月份：儲存函式就擋下，不送出", async () => {
    const m = await show();
    await type(field(m, TIER2), "1.7");
    await pickMonth(m, month(-1));
    await click(m, SAVE_OT);
    expect(m.text()).toContain(`沒有儲存：${month(-1)} 已經過了`);
    await pickMonth(m, "");
    await click(m, SAVE_OT);
    expect(m.text()).toContain("請選擇從哪個月開始採用");
    expect(puts).toEqual([]);
  });

  it("同月已有較晚生效日的版本：取消就不存；確定就存成同一天，而且真的被採用", async () => {
    rows[1]!.effectiveFrom = `${month()}-28`;
    const m = await show();
    await type(field(m, TIER2), "1.7");
    await pick(m, "ot-effective-mode", "本月");
    answer = false;
    await click(m, SAVE_OT);
    expect(confirms[0]).toContain("已有第 2 版");
    expect(puts).toEqual([]);
    expect(m.text()).toContain("沒有儲存");
    answer = true;
    await click(m, SAVE_OT);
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
    await type(field(m, TIER2), "1.7");
    await pick(m, "ot-effective-mode", "本月");
    await click(m, SAVE_OT);
    expect(m.text()).toContain(`${month()} 實際採用的是第 9 版`);
    expect(m.text()).not.toContain("整個月都會採用。");
  });

  it("儲存中：全頁的規則儲存鈕都停用，同一輪連點、點別張卡都只送一次；存完可以再存", async () => {
    const m = await show();
    const orig = h.fetch.getMockImplementation()!;
    let open = () => {};
    const gate = new Promise<void>((r) => { open = r; });
    h.fetch.mockImplementation(async (p: string, i?: { method?: string; body?: string }) => { if (i?.method === "PUT") await gate; return orig(p, i); });
    await type(field(m, TIER2), "1.7");
    const basis = m.all((n) => n.nodeName === "SELECT" && (propsOf(n).value as unknown) === "anniversary")[0]!;
    await act(async () => { propsOf(basis).onChange!({ target: { value: "calendar" } }); });
    const a = propsOf(button(m, SAVE_OT)).onClick!;
    const b = propsOf(button(m, "儲存特休設定")).onClick!;
    let done: unknown[] = [];
    await act(async () => { done = [a({}), a({}), b({})]; });
    // 儲存中所有輸入與採用月份都停用。
    expect(inLocked(field(m, TIER2))).toBe(true);
    expect(inLocked(basis)).toBe(true);
    const radios = m.all((n) => n.nodeName === "INPUT" && (propsOf(n).type as unknown) === "radio");
    expect(radios.length).toBeGreaterThan(0);
    expect(radios.every((n) => inLocked(n))).toBe(true);
    for (const text of [SAVE_OT, "儲存特休設定"]) expect(propsOf(button(m, text)).disabled).toBe(true);
    await click(m, "勞健保");
    expect(propsOf(button(m, "儲存勞退與伙食費參數")).disabled).toBe(true);
    await click(m, "進階");
    expect(propsOf(button(m, "儲存規則")).disabled).toBe(true);
    await act(async () => { open(); await Promise.all(done); });
    expect(puts).toHaveLength(1);
    await click(m, "差勤參數");
    await click(m, "儲存特休設定");
    expect(puts).toHaveLength(2);
    // 兩張卡的修改都在最後一版裡。
    expect(tier2Of(puts[1]!.body)).toBe(1.7);
    expect(puts[1]!.body.leave).toEqual({ annualLeaveBasis: "calendar" });
  });

  it("兩人同時改：後存的被擋、輸入保留；重新載入後存檔，兩人的修改都在", async () => {
    const m = await show();
    await type(field(m, TIER2), "1.7");
    rows.push({ version: 3, effectiveFrom: `${month()}-01`, config: { ...NOW, allowance: { mealTaxFreeMonthly: 1234 } } });
    await click(m, SAVE_OT);
    expect(rows).toHaveLength(3);
    expect(m.text()).toContain("剛才有人改過，請重新載入");
    expect(propsOf(field(m, TIER2)).value).toBe("1.7");
    await click(m, RELOAD);
    expect(propsOf(field(m, TIER2)).value).toBe("1.7");
    await click(m, SAVE_OT);
    expect(rows).toHaveLength(4);
    expect(tier2Of(puts.at(-1)!.body)).toBe(1.7);
    expect(puts.at(-1)!.body.allowance).toEqual({ mealTaxFreeMonthly: 1234 });
  });

  it("原始 JSON 被別人搶先：文字保留；重新載入後要先確認才會整份取代", async () => {
    const m = await show();
    await click(m, "進階");
    const area = () => m.all((n) => n.nodeName === "TEXTAREA")[0]!;
    const text = JSON.stringify({ ...NOW, allowance: { mealTaxFreeMonthly: 1 } });
    await type(area(), text);
    rows.push({ version: 3, effectiveFrom: `${month()}-01`, config: NOW });
    await click(m, "儲存規則");
    await click(m, RELOAD);
    expect(propsOf(area()).value).toBe(text);
    answer = false;
    await click(m, "儲存規則");
    expect(confirms.at(-1)).toContain("整份取代");
    expect(rows).toHaveLength(3);
  });

  it("版本清單讀不到：不存；重新載入成功後可以存", async () => {
    versionsFail = true;
    const m = await show();
    await type(field(m, TIER2), "1.7");
    await click(m, SAVE_OT);
    expect(puts).toEqual([]);
    versionsFail = false;
    await click(m, RELOAD);
    await click(m, SAVE_OT);
    expect(tier2Of(puts[0]!.body)).toBe(1.7);
  });

  it("載入未來版再回到目前生效的內容：採用月份回到預設", async () => {
    const m = await show();
    await click(m, "載入第 2 版的內容來改");
    expect(checked(m, "ot-effective-mode")).toContain("指定月份");
    await click(m, "回到目前生效的內容");
    expect(checked(m, "ot-effective-mode")).toContain("下個月");
  });

  it("數字框打了不是數字的內容：不當留空，擋下不存", async () => {
    const m = await show();
    const cap = m.all((n) => n.nodeName === "INPUT" && (propsOf(n).value as unknown) === "240")[0]!;
    await act(async () => { propsOf(cap).onInput!({ target: { value: "", validity: { badInput: true } } }); });
    await click(m, SAVE_OT);
    expect(m.text()).toContain("「單日加班上限（分）」要填");
    expect(puts).toEqual([]);
  });

  it("進階收著時，裡面填錯的原因看得到", async () => {
    const m = await show();
    await click(m, "勞健保");
    const rate = m.all((n) => n.getAttribute("data-testid") === "employer-pension-rate")[0]!;
    await act(async () => { propsOf(rate).onChange!({ target: { value: "3" } }); });
    let p = rate.parentNode;
    while (p && !p.hasAttribute("hidden")) p = p.parentNode;
    expect(p).not.toBeNull(); // 欄位在收合的區塊裡
    const shown = m.all((n) => n.textContent === "雇主提撥率不得低於 6%（勞工退休金條例 §14）" && !p!.contains(n));
    expect(shown.length).toBeGreaterThan(0);
  });

  it("表單參數：沒設定過＝不送審、匯款帳號不亮；只送改過的鍵，讀最新的值合併", async () => {
    const m = await show();
    await click(m, "表單參數");
    const pressed = () => m.all((n) => n.getAttribute("aria-pressed") === "true").map((n) => n.textContent);
    expect(pressed()).not.toContain("匯款帳號");
    expect(pressed()).toContain("通訊資料");
    features = { formParameters: { attachmentLimitKb: 500 }, approval: { fallbackApproverEmpId: "x" } };
    const box = m.all((n) => n.nodeName === "INPUT" && (propsOf(n).type as unknown) === "checkbox")[0]!;
    await act(async () => { propsOf(box).onChange!({ target: { checked: true } }); });
    expect(pressed()).toContain("匯款帳號");
    await click(m, "儲存表單參數");
    expect(puts).toEqual([{ path: "/api/tenant/settings", body: { features: { formParameters: { attachmentLimitKb: 500, myDataRequiresApproval: true } } } }]);
  });
});

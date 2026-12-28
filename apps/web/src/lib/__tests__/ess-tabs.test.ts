import { describe, it, expect } from "vitest";
import {
  ALWAYS_VISIBLE_TAB_KEYS,
  BOTTOM_TAB_KEYS,
  EMPLOYMENT_TYPES,
  EMPLOYMENT_TYPE_LABELS,
  ESS_ROUTES,
  ESS_TABS,
  INTERN_DEFAULT_ESS_TABS,
  MORE_GROUPS,
  MODULE_GATED_TABS,
  DEFAULT_ON_MODULES,
  bottomTabs,
  isBottomRootPath,
  isEssTabModuleEnabled,
  moreGroups,
  parentPathFor,
  routeForPath,
  tabsWithModules,
  visibleTabs,
} from "../ess-tabs";

describe("EMPLOYMENT_TYPES／EMPLOYMENT_TYPE_LABELS（身分類別）", () => {
  it("四種身分不變；parttime 標籤寫明「工讀／兼職（時薪）」（M12 工讀生不另開值域）", () => {
    expect(EMPLOYMENT_TYPES).toEqual(["regular", "parttime", "contract", "intern"]);
    expect(EMPLOYMENT_TYPE_LABELS.parttime).toBe("工讀／兼職（時薪）");
    for (const type of EMPLOYMENT_TYPES) expect(EMPLOYMENT_TYPE_LABELS[type].length).toBeGreaterThan(0);
  });
});

const TABS = [
  { key: "home", label: "今日打卡" },
  { key: "punches", label: "打卡紀錄" },
  { key: "requests", label: "我的申請" },
  { key: "approvals", label: "待我簽核" },
  { key: "payslips", label: "我的薪資單" },
  { key: "mydata", label: "我的資料" },
] as const;

describe("visibleTabs（ESS 分頁限縮純函式）", () => {
  it("allowedKeys 為 null／undefined → 全部可見，順序不變", () => {
    expect(visibleTabs(TABS, null).map((t) => t.key)).toEqual(TABS.map((t) => t.key));
    expect(visibleTabs(TABS, undefined).map((t) => t.key)).toEqual(TABS.map((t) => t.key));
  });

  it("有清單 → 只留清單內的分頁，順序照原本分頁順序而非清單順序", () => {
    expect(visibleTabs(TABS, ["mydata", "requests", "punches"]).map((t) => t.key)).toEqual([
      "home",
      "punches",
      "requests",
      "mydata",
    ]);
  });

  it("home 永遠保留（即使清單沒列），空清單只剩 home", () => {
    expect(visibleTabs(TABS, ["payslips"]).map((t) => t.key)).toEqual(["home", "payslips"]);
    expect(visibleTabs(TABS, []).map((t) => t.key)).toEqual(["home"]);
  });

  it("清單裡不認得的 key 忽略，不炸", () => {
    expect(visibleTabs(TABS, ["nope", "approvals"]).map((t) => t.key)).toEqual(["home", "approvals"]);
  });

  it("租戶設定還存著已移除的「個人班表」（schedule，2026-10-11 隨班表功能拿掉）→ 忽略，不炸也不多出分頁", () => {
    expect(ESS_TABS.some((t) => t.key === ("schedule" as string))).toBe(false);
    expect(visibleTabs(ESS_TABS, ["schedule", "punches"]).map((t) => t.key)).toEqual(["home", "punches", "announcements", "duty"]);
    const groups = moreGroups(["schedule", "punches", "sheet"]);
    expect(groups.find((g) => g.title === "差勤")?.items.map((i) => i.key)).toEqual(["punches", "sheet", "duty"]);
    expect(bottomTabs({ essTabs: ["schedule"], isManager: false, pendingApprovals: 0 }).map((t) => t.key)).toEqual(["home", "more"]);
    // /ess/schedule 不再是分頁路由：key null（layout 不 gate；頁面已刪，Next 回 404）
    expect(routeForPath("/ess/schedule")).toMatchObject({ key: null });
  });

  it("回傳新陣列，不動原本的 tabs", () => {
    const out = visibleTabs(TABS, null);
    expect(out).not.toBe(TABS);
    expect(TABS).toHaveLength(6);
  });

  it("announcements 永遠可見：空清單過 ESS_TABS 只剩 home＋announcements", () => {
    expect(ALWAYS_VISIBLE_TAB_KEYS.has("home")).toBe(true);
    expect(ALWAYS_VISIBLE_TAB_KEYS.has("announcements")).toBe(true);
    expect(visibleTabs(ESS_TABS, []).map((t) => t.key)).toEqual(["home", "announcements", "duty"]);
    // intern 預設清單沒列 announcements，一樣看得到
    expect(visibleTabs(ESS_TABS, INTERN_DEFAULT_ESS_TABS).map((t) => t.key)).toContain("announcements");
  });
});

describe("ESS_TABS（key 順序與新分頁）", () => {
  it("舊 key 順序不變、announcements 之後追加 vehicles（2026-11-05）、worklog（2026-12-07）、請假／打卡短標", () => {
    const keys = ESS_TABS.map((t) => t.key);
    expect(keys.slice(0, 15)).toEqual([
      "home",
      "punches",
      "sheet",
      "balances",
      "requests",
      "approvals",
      "projects",
      "bonus",
      "payslips",
      "expenses",
      "kpi",
      "jobs",
      "company",
      "notifications",
      "mydata",
    ]);
    expect(keys.slice(15)).toEqual(["announcements", "vehicles", "worklog", "duty"]);
    expect(ESS_TABS.find((t) => t.key === "announcements")?.href).toBe("/ess/announcements");
    expect(ESS_TABS.find((t) => t.key === "requests")).toMatchObject({ label: "請假申請", short: "請假" });
    expect(ESS_TABS.find((t) => t.key === "home")?.short).toBe("打卡");
    expect(new Set(keys).size).toBe(keys.length);
  });
});

describe("bottomTabs（底部分頁列）", () => {
  it("一般員工（非主管、無待簽）：打卡・請假・通知・更多", () => {
    expect(bottomTabs({ essTabs: null, isManager: false, pendingApprovals: 0 })).toEqual([
      { key: "home", label: "打卡", href: "/ess" },
      { key: "requests", label: "請假", href: "/ess/requests" },
      { key: "notifications", label: "通知", href: "/ess/notifications" },
      { key: "more", label: "更多", href: "/ess/more" },
    ]);
  });

  it("主管：多「簽核」，位置在請假與通知之間", () => {
    expect(bottomTabs({ essTabs: null, isManager: true, pendingApprovals: 0 }).map((t) => t.key)).toEqual([
      "home",
      "requests",
      "approvals",
      "notifications",
      "more",
    ]);
  });

  it("非主管但有待簽單（被指定的簽核者）：也顯示「簽核」", () => {
    expect(bottomTabs({ essTabs: null, isManager: false, pendingApprovals: 2 }).map((t) => t.key)).toEqual([
      "home",
      "requests",
      "approvals",
      "notifications",
      "more",
    ]);
  });

  it("老闆（isBoss）：不是任何部門主管、當下也沒有待簽單，「簽核」分頁仍然顯示（遲到說明要老闆決定）", () => {
    expect(bottomTabs({ essTabs: null, isManager: false, pendingApprovals: 0, isBoss: true }).map((t) => t.key)).toEqual([
      "home",
      "requests",
      "approvals",
      "notifications",
      "more",
    ]);
    // 老闆同時是主管、有待簽單：一樣只出現一次
    expect(bottomTabs({ essTabs: null, isManager: true, pendingApprovals: 4, isBoss: true }).filter((t) => t.key === "approvals")).toHaveLength(1);
  });

  it("isBoss 省略或 false（拿不到老闆資料）＝照舊：非主管、無待簽單不顯示簽核", () => {
    for (const isBoss of [undefined, false]) {
      expect(bottomTabs({ essTabs: null, isManager: false, pendingApprovals: 0, isBoss }).map((t) => t.key)).toEqual([
        "home",
        "requests",
        "notifications",
        "more",
      ]);
    }
  });

  it("老闆仍受 essTabs 限縮：租戶明確沒開「簽核」就不顯示；開了才顯示", () => {
    expect(bottomTabs({ essTabs: ["requests", "notifications"], isManager: false, pendingApprovals: 0, isBoss: true }).map((t) => t.key)).toEqual([
      "home",
      "requests",
      "notifications",
      "more",
    ]);
    expect(bottomTabs({ essTabs: ["approvals"], isManager: false, pendingApprovals: 0, isBoss: true }).map((t) => t.key)).toEqual([
      "home",
      "approvals",
      "more",
    ]);
  });

  it("essTabs 限縮：後台取消 requests → 底列沒有請假；主管被限縮 approvals 也不顯示；home／更多永遠在", () => {
    expect(bottomTabs({ essTabs: ["notifications"], isManager: true, pendingApprovals: 3 }).map((t) => t.key)).toEqual([
      "home",
      "notifications",
      "more",
    ]);
    expect(bottomTabs({ essTabs: [], isManager: false, pendingApprovals: 0 }).map((t) => t.key)).toEqual([
      "home",
      "more",
    ]);
  });

  it("BOTTOM_TAB_KEYS 固定四個 ESS key，順序即顯示順序", () => {
    expect(BOTTOM_TAB_KEYS).toEqual(["home", "requests", "approvals", "notifications"]);
  });
});

describe("moreGroups（更多頁分組）", () => {
  it("不限縮：四組齊全，且不含任何底列 key", () => {
    const groups = moreGroups(null);
    expect(groups.map((g) => g.title)).toEqual(["常用", "差勤", "公司", "個人"]);
    const keys = groups.flatMap((g) => g.items.map((i) => i.key));
    for (const bottom of BOTTOM_TAB_KEYS) expect(keys).not.toContain(bottom);
    expect(keys).toContain("announcements");
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("分組內順序照 MORE_GROUPS 定義，項目是完整的 EssTab（含 href／label）", () => {
    const groups = moreGroups(null);
    expect(groups[0]?.items.map((i) => i.key)).toEqual(["balances", "payslips", "expenses", "announcements"]);
    expect(groups[1]?.items[0]).toMatchObject({ key: "punches", label: "打卡紀錄", href: "/ess/punches" });
    expect(MORE_GROUPS.flatMap((g) => g.keys)).not.toContain("home");
  });

  it("essTabs 限縮：空組整組消失、公告永遠在常用組", () => {
    // intern 預設：punches／worklog（2026-12-07）／mydata 可見；常用只剩永遠可見的公告
    const groups = moreGroups(INTERN_DEFAULT_ESS_TABS);
    expect(groups.map((g) => g.title)).toEqual(["常用", "差勤", "個人"]);
    expect(groups.find((g) => g.title === "常用")?.items.map((i) => i.key)).toEqual(["announcements"]);
    expect(groups.find((g) => g.title === "差勤")?.items.map((i) => i.key)).toEqual(["punches", "duty", "worklog"]);
    expect(groups.find((g) => g.title === "個人")?.items.map((i) => i.key)).toEqual(["mydata"]);
    // 什麼都不開：只剩公告（在常用組）
    expect(moreGroups([])).toEqual([
      { title: "常用", items: [{ key: "announcements", label: "公告", short: "公告", href: "/ess/announcements" }] },
      { title: "差勤", items: [{ key: "duty", label: "值日換班", short: "值日", href: "/ess/duty" }] },
    ]);
  });
});

describe("routeForPath（pathname → 路由）", () => {
  it("首頁只在精準 /ess 相符；動態子路徑走最長前綴", () => {
    expect(routeForPath("/ess")).toMatchObject({ key: "home", prefix: "/ess", title: "" });
    expect(routeForPath("/ess/")).toMatchObject({ key: "home" });
    expect(routeForPath("/ess/projects/abc-123")).toMatchObject({ key: "projects", prefix: "/ess/projects" });
    expect(routeForPath("/ess/attendance-sheet/9f")).toMatchObject({ key: "sheet", prefix: "/ess/attendance-sheet" });
    expect(routeForPath("/ess/requests?kind=leave")).toMatchObject({ key: "requests", title: "請假申請" });
  });

  it("wide 只有月表（班表已移除）；其餘沒有 wide", () => {
    expect(routeForPath("/ess/attendance-sheet").wide).toBe(true);
    expect(routeForPath("/ess/attendance-sheet/9f").wide).toBe(true);
    expect(routeForPath("/ess/requests").wide).toBeUndefined();
    expect(routeForPath("/ess").wide).toBeUndefined();
    expect(ESS_ROUTES.filter((r) => r.wide).map((r) => r.key)).toEqual(["sheet"]);
  });

  it("更多與公告有路由：更多 key 為 null（不 gate）、公告 key 為 announcements", () => {
    expect(routeForPath("/ess/more")).toEqual({ prefix: "/ess/more", key: null, title: "更多" });
    expect(routeForPath("/ess/announcements")).toMatchObject({ key: "announcements", title: "公告" });
  });

  it("未知路徑 → { prefix: '/ess', key: null, title: '' }", () => {
    expect(routeForPath("/ess/whatever")).toEqual({ prefix: "/ess", key: null, title: "" });
    expect(routeForPath("/login")).toEqual({ prefix: "/ess", key: null, title: "" });
  });
});

describe("parentPathFor（返回鍵目標）與 isBottomRootPath", () => {
  it("動態子頁回自己的列表", () => {
    expect(parentPathFor("/ess/projects/abc")).toBe("/ess/projects");
    expect(parentPathFor("/ess/attendance-sheet/9f")).toBe("/ess/attendance-sheet");
  });

  it("其他頁一律回更多（含列表根頁與未知路徑）", () => {
    expect(parentPathFor("/ess/projects")).toBe("/ess/more");
    expect(parentPathFor("/ess/punches")).toBe("/ess/more");
    expect(parentPathFor("/ess/whatever")).toBe("/ess/more");
    expect(parentPathFor("/ess")).toBe("/ess/more");
  });

  it("底列根路徑不顯示返回鍵", () => {
    for (const p of ["/ess", "/ess/requests", "/ess/approvals", "/ess/notifications", "/ess/more"]) {
      expect(isBottomRootPath(p)).toBe(true);
    }
    expect(isBottomRootPath("/ess/requests/")).toBe(true);
    expect(isBottomRootPath("/ess/punches")).toBe(false);
    expect(isBottomRootPath("/ess/projects/abc")).toBe(false);
  });
});

describe("公務車分頁與模組開關（2026-11-05）", () => {
  const ON = { adminModules: { vehicles: true } };
  it("isEssTabModuleEnabled：vehicles 要 adminModules.vehicles === true；其他分頁永遠 true", () => {
    expect(isEssTabModuleEnabled("vehicles", ON)).toBe(true);
    expect(isEssTabModuleEnabled("vehicles", { adminModules: { vehicles: false } })).toBe(false);
    expect(isEssTabModuleEnabled("vehicles", { adminModules: { vehicles: "true" } })).toBe(false);
    expect(isEssTabModuleEnabled("vehicles", {})).toBe(false);
    expect(isEssTabModuleEnabled("vehicles", null)).toBe(false);
    expect(isEssTabModuleEnabled("expenses", null)).toBe(true);
    expect(isEssTabModuleEnabled("home", {})).toBe(true);
  });

  it("tabsWithModules：模組未開時剔除 vehicles，順序不變", () => {
    expect(tabsWithModules(ESS_TABS, {}).map((t) => t.key)).not.toContain("vehicles");
    expect(tabsWithModules(ESS_TABS, ON).map((t) => t.key)).toEqual(ESS_TABS.map((t) => t.key));
  });

  it("moreGroups：帶 features 時模組未開「公司」組不列公務車；開了才列；不帶 features 維持舊行為", () => {
    const company = (groups: ReturnType<typeof moreGroups>) => groups.find((g) => g.title === "公司")?.items.map((i) => i.key);
    expect(company(moreGroups(null, {}))).not.toContain("vehicles");
    expect(company(moreGroups(null, null))).not.toContain("vehicles");
    expect(company(moreGroups(null, ON))).toEqual(["company", "jobs", "projects", "vehicles"]);
    expect(company(moreGroups(null))).toContain("vehicles");
  });

  it("essTabs 限縮仍生效：模組開了但身分類別沒勾 vehicles → 不列", () => {
    const company = moreGroups(["home", "company"], ON).find((g) => g.title === "公司")?.items.map((i) => i.key);
    expect(company).toEqual(["company"]);
    expect(moreGroups(INTERN_DEFAULT_ESS_TABS, ON).flatMap((g) => g.items.map((i) => i.key))).not.toContain("vehicles");
  });

  it("路由：/ess/vehicles 與 /ess/vehicles/trips/x 都是 vehicles 分頁；子頁返回 /ess/vehicles", () => {
    expect(routeForPath("/ess/vehicles")).toMatchObject({ key: "vehicles", title: "公務車" });
    expect(routeForPath("/ess/vehicles/trips/abc").key).toBe("vehicles");
    expect(parentPathFor("/ess/vehicles/trips/abc")).toBe("/ess/vehicles");
    expect(bottomTabs({ essTabs: null, isManager: false, pendingApprovals: 0 }).map((t) => t.key)).not.toContain("vehicles");
  });
});

describe("工作日誌分頁與模組開關（2026-12-07）", () => {
  const OFF = { adminModules: { worklog: false } };
  it("ESS_TABS 有 worklog（/ess/worklog，標籤「工作日誌」）；模組預設開，明確 false 才關（與 API 一致）", () => {
    expect(ESS_TABS.find((t) => t.key === "worklog")).toMatchObject({ label: "工作日誌", href: "/ess/worklog" });
    expect(MODULE_GATED_TABS.worklog).toBe("worklog");
    expect(DEFAULT_ON_MODULES.has("worklog")).toBe(true);
    expect(isEssTabModuleEnabled("worklog", { adminModules: { worklog: true } })).toBe(true);
    expect(isEssTabModuleEnabled("worklog", {})).toBe(true);
    expect(isEssTabModuleEnabled("worklog", { adminModules: { vehicles: true } })).toBe(true);
    expect(isEssTabModuleEnabled("worklog", OFF)).toBe(false);
    // features 尚未載入 → 一律視為關閉（不閃現）
    expect(isEssTabModuleEnabled("worklog", null)).toBe(false);
    // 公務車維持「必須明確 true」
    expect(isEssTabModuleEnabled("vehicles", {})).toBe(false);
  });

  it("放在「差勤」群組；模組明確關閉才不列", () => {
    const attendance = (groups: ReturnType<typeof moreGroups>) => groups.find((g) => g.title === "差勤")?.items.map((i) => i.key);
    expect(attendance(moreGroups(null, {}))).toEqual(["punches", "sheet", "duty", "worklog"]);
    expect(attendance(moreGroups(null, OFF))).not.toContain("worklog");
  });

  it("實習生預設也開（同步 apps/api/src/routes/me.ts）；路由 /ess/worklog → worklog", () => {
    expect(INTERN_DEFAULT_ESS_TABS).toContain("worklog");
    expect(routeForPath("/ess/worklog")).toMatchObject({ key: "worklog", title: "工作日誌" });
    expect(bottomTabs({ essTabs: null, isManager: false, pendingApprovals: 0 }).map((t) => t.key)).not.toContain("worklog");
  });
});

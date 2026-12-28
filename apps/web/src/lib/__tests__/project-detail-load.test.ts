import { describe, expect, it, vi } from "vitest";
import { deferred } from "@/test-utils/mini-dom";
import { loadProjectDetailData, type ProjectDetailApi } from "../project-detail-load";

const INDEPENDENT = [
  "getProjectMembers", "getProjectAdjustments", "getProjectDocuments", "getBillingSchedule", "getProjectSubcontracts",
  "getDepartments", "getEmployees", "listVendors", "listCompanies", "getP3SettingsLite", "getMe",
];
const GATED = ["getContracts", "listClients", "listApplicationVersions", "getBillingShares", "listProjectsExt"];
const REUSED = ["listCompanies", "getP3SettingsLite", "getMe"];

function setup(access: object = { finance: true, billingShares: true }, kind = "change") {
  const calls: string[] = [];
  const detail = deferred<unknown>();
  const fails = new Set<string>();
  const api = Object.fromEntries(
    [...INDEPENDENT, ...GATED].map((name) => [
      name,
      async () => {
        calls.push(name);
        if (fails.has(name)) throw new Error(`${name} 失敗`);
        return name === "getContracts" ? { contracts: ["c"] } : { from: name };
      },
    ]),
  ) as unknown as ProjectDetailApi;
  (api as unknown as Record<string, unknown>).getProjectDetail = () => (calls.push("getProjectDetail"), detail.promise);
  const run = (reuse?: never, keep?: never) =>
    loadProjectDetailData("p1", { api, reuse, keep, emptySchedule: () => "空期程" as never, emptySubcontracts: () => "空副委託" as never });
  const arrive = () => detail.resolve({ project: { id: "p1", kind }, access });
  return { api, calls, detail, fails, run, arrive };
}

describe("loadProjectDetailData", () => {
  it("不需權限資訊的請求跟 detail 同時發；需要的等 detail 回來才發", async () => {
    const t = setup();
    const p = t.run();
    await Promise.resolve();
    expect([...t.calls].sort()).toEqual(["getProjectDetail", ...INDEPENDENT].sort());
    t.arrive();
    const res = await p;
    expect(t.calls.slice(-GATED.length).sort()).toEqual([...GATED].sort());
    expect(res.contracts).toEqual(["c"]);
  });

  it("沒有權限 → 合約／客戶／版本／分潤完全不打；主案不抓母案清單", async () => {
    const t = setup({ finance: false, billingShares: false }, "main");
    t.arrive();
    const res = await t.run();
    expect(t.calls.filter((c) => GATED.includes(c))).toEqual([]);
    expect(res).toMatchObject({ contracts: [], clients: { clients: [] }, versions: null, shares: null, mains: { projects: [] } });
  });

  it("detail 失敗：以它的錯誤為準（其他請求先失敗也一樣），且不留 unhandled rejection", async () => {
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    const t = setup();
    t.fails.add("getProjectMembers");
    const p = t.run();
    await new Promise((r) => setTimeout(r, 5));
    t.detail.reject(new Error("[404] not_found"));
    await expect(p).rejects.toThrow("[404] not_found");
    await new Promise((r) => setTimeout(r, 5));
    process.off("unhandledRejection", unhandled);
    expect(unhandled).not.toHaveBeenCalled();
    expect(t.calls.filter((c) => GATED.includes(c))).toEqual([]);
  });

  it("可容許的失敗照舊退化；成員等必要資料失敗 → 整個失敗", async () => {
    const t = setup();
    ["getBillingSchedule", "getProjectSubcontracts", "getDepartments", "getP3SettingsLite", "getMe", "listClients", "getBillingShares"].forEach((n) => t.fails.add(n));
    t.arrive();
    expect(await t.run()).toMatchObject({
      schedule: "空期程", subcontracts: "空副委託", departments: { departments: [] }, settings: null, me: null, clients: { clients: [] }, shares: null,
    });
    t.fails.add("getProjectMembers");
    await expect(t.run()).rejects.toThrow("getProjectMembers 失敗");
  });

  it("存檔後重抓：只省公司／設定／me，金額相關與廠商全部重打；上次沒抓到的設定會再試", async () => {
    const t = setup();
    t.arrive();
    const first = await t.run();
    t.calls.length = 0;
    const second = await t.run(first.reuse as never);
    expect([...t.calls].sort()).toEqual(["getProjectDetail", ...INDEPENDENT, ...GATED].filter((n) => !REUSED.includes(n)).sort());
    expect(second.companies).toBe(first.companies);
    t.calls.length = 0;
    await t.run({ ...first.reuse, settings: null, me: null } as never);
    expect(t.calls).toEqual(expect.arrayContaining(["getP3SettingsLite", "getMe"]));
  });

  it("只改專案欄位（keep）：專案、成員與金額相關的重抓，名冊／廠商／客戶／文件等沿用", async () => {
    const t = setup();
    t.arrive();
    const first = await t.run();
    t.calls.length = 0;
    const second = await t.run(first.reuse as never, first as never);
    expect([...t.calls].sort()).toEqual(
      ["getProjectDetail", "getProjectMembers", "getBillingSchedule", "getProjectSubcontracts", "getContracts", "getBillingShares"].sort(),
    );
    expect(second.documents).toBe(first.documents);
    expect(second.employees).toBe(first.employees);
  });

  it("keep 但重抓回來的權限變了 → 整份重抓，不沿用舊權限看到的東西", async () => {
    const t = setup();
    t.arrive();
    const first = await t.run();
    t.calls.length = 0;
    const before = { ...first, detail: { ...first.detail, access: { finance: false } } };
    await t.run(first.reuse as never, before as never);
    expect(t.calls).toEqual(expect.arrayContaining(["getProjectDocuments", "getEmployees", "listVendors", "listClients", "listApplicationVersions"]));
  });
});

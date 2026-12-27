/** 車輛表單：載入 → 不改 → 存檔不變；新車給保養間隔起始值。假資料。 */
import { expect, it } from "vitest";
import type { Vehicle } from "@/lib/vehicles-api";
import { draftOf, toInput } from "./_components";

it("既有車原樣存回，不補間隔也不補下次保養", () => {
  const stored = {
    plateNo: "ZZZ-0001", model: "測試車", seats: 5, status: "available", currentOdometer: 1000, maintenanceIntervalKm: null, maintenanceIntervalMonths: null,
    lastMaintenanceOn: "2026-08-31", lastMaintenanceOdometer: 900, nextMaintenanceOn: null, nextMaintenanceOdometer: null, insuranceExpiresOn: null, licenseTaxDueOn: null, note: null,
  };
  expect(toInput(draftOf(stored as unknown as Vehicle))).toEqual({ ok: true, body: stored });
});

it("新車預設 5000 公里／6 個月，可清空", () => {
  const draft = { ...draftOf(null), plateNo: "zzz-0002", model: "測試車" };
  expect(toInput(draft)).toMatchObject({ ok: true, body: { maintenanceIntervalKm: 5000, maintenanceIntervalMonths: 6, nextMaintenanceOn: null, nextMaintenanceOdometer: null } });
  expect(toInput({ ...draft, maintenanceIntervalKm: "", maintenanceIntervalMonths: "" })).toMatchObject({ body: { maintenanceIntervalKm: null, maintenanceIntervalMonths: null } });
});

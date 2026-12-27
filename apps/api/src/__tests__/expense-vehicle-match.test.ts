import { describe, expect, it } from "vitest"
import { isVehicleExpense, matchVehicleExpense, type VehicleBookingLite } from "../services/expense-vehicle-match.js"

const booking: VehicleBookingLite = {
  id: "b1",
  employeeId: "e1",
  startDate: "2026-11-12",
  endDate: "2026-11-12",
  purpose: "三重社宅會勘",
  destination: "三重",
  status: "approved",
  tripKm: 18,
}

describe("油資/停車費 × 公務車申請比對", () => {
  it("李筱雯紙本案例：11/12 油資+停車費 70、三重社宅 → 對到該日公務車申請", () => {
    const m = matchVehicleExpense(
      { employeeId: "e1", incurredOn: "2026-11-12", amount: 70, note: "油資+停車費", projectName: "三重社宅" },
      [booking],
    )
    expect(m.status).toBe("matched")
    expect(m.booking?.tripKm).toBe(18)
  })
  it("無該日公務車申請 → 待確認（不擋送出）", () => {
    const m = matchVehicleExpense({ employeeId: "e1", incurredOn: "2026-11-20", amount: 50, note: "油資" }, [booking])
    expect(m.status).toBe("no_booking")
  })
  it("純油資超過 50 基準 → 金額待確認；油資+停車 70 正常", () => {
    expect(matchVehicleExpense({ employeeId: "e1", incurredOn: "2026-11-12", amount: 150, note: "油資" }, [booking]).status).toBe("amount_unusual")
    expect(matchVehicleExpense({ employeeId: "e1", incurredOn: "2026-11-12", amount: 70, note: "油資+停車費" }, [booking]).status).toBe("matched")
  })
  it("專案未出現在申請目的 → 專案待確認；非車輛支出不比對", () => {
    expect(
      matchVehicleExpense({ employeeId: "e1", incurredOn: "2026-11-12", amount: 50, note: "油資", projectName: "土城頂福" }, [booking]).status,
    ).toBe("project_unconfirmed")
    expect(isVehicleExpense("餐費", "午餐")).toBe(false)
    expect(matchVehicleExpense({ employeeId: "e1", incurredOn: "2026-11-12", amount: 100, note: "午餐" }, []).status).toBe("not_vehicle")
  })
})

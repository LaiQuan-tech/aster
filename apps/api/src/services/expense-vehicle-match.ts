/**
 * expense-vehicle-match — 油資／停車費支出與公務車申請的比對（2026-12-27 業主）。
 *
 * 紙本支出明細常見「油資 50」「油資+停車費 70」＋專案名稱；員工先填公務車申請，
 * 報銷時應能對回該日用車紀錄 double check。純函式、無 IO：
 *   - isVehicleExpense：類別名或備註含油資／停車／加油／過路費 → 需要比對。
 *   - matchVehicleExpense：同員工、同日（發生日落在預約起訖日內）的公務車申請；
 *     有綁 vehicleBookingId 以綁定為準。無對應 → 待確認（不擋送出，審核清單標示）。
 *   - 金額合理性：公司油資補貼 50 元/次（紙本備註）；純油資 >50、油資+停車 >200 標待確認。
 *   - 專案一致：支出有專案、預約目的/目的地文字未提及專案名 → 提示（文字比對僅供參考）。
 */

export interface VehicleBookingLite {
  id: string
  employeeId: string
  /** 預約起訖（ISO）；日期比對用起日～訖日的日期字串（呼叫端已轉租戶當地日期）。 */
  startDate: string
  endDate: string
  purpose: string | null
  destination: string | null
  status: string
  /** 行程里程（vehicle_trips 結算公里數）；沒有＝null。 */
  tripKm?: number | null
}

export interface VehicleExpenseClaim {
  employeeId: string
  incurredOn: string
  amount: number
  categoryName?: string | null
  note?: string | null
  projectName?: string | null
  vehicleBookingId?: string | null
}

export type VehicleMatchStatus = "matched" | "no_booking" | "amount_unusual" | "project_unconfirmed" | "not_vehicle"

export interface VehicleMatch {
  status: VehicleMatchStatus
  booking: VehicleBookingLite | null
  hints: string[]
}

/** 公司油資補貼基準（元/次，紙本備註「單次出勤補貼油資50」）。 */
export const FUEL_SUBSIDY_PER_TRIP = 50
/** 油資+停車費單次合理上限（超過標待確認，不擋送出）。 */
export const FUEL_PARKING_REASONABLE_MAX = 200

const VEHICLE_KEYWORDS = ["油資", "停車", "加油", "過路費", "etc", "e-tag", "etag"]

export function isVehicleExpense(categoryName?: string | null, note?: string | null): boolean {
  const text = `${categoryName ?? ""} ${note ?? ""}`.toLowerCase()
  return VEHICLE_KEYWORDS.some((k) => text.includes(k))
}

export function matchVehicleExpense(claim: VehicleExpenseClaim, bookings: VehicleBookingLite[]): VehicleMatch {
  if (!isVehicleExpense(claim.categoryName, claim.note)) return { status: "not_vehicle", booking: null, hints: [] }
  const hints: string[] = []
  const own = bookings.filter((b) => b.employeeId === claim.employeeId && b.status !== "cancelled" && b.status !== "rejected")
  const bound = claim.vehicleBookingId ? (own.find((b) => b.id === claim.vehicleBookingId) ?? null) : null
  const sameDay = own.filter((b) => claim.incurredOn >= b.startDate && claim.incurredOn <= b.endDate)
  const booking = bound ?? sameDay[0] ?? null
  if (!booking) {
    hints.push("該日無公務車申請紀錄，請確認是否為自用車或漏填公務車申請")
    return { status: "no_booking", booking: null, hints }
  }
  if (bound && !(claim.incurredOn >= bound.startDate && claim.incurredOn <= bound.endDate))
    hints.push("綁定的公務車申請日期與支出發生日不同")
  const text = `${claim.categoryName ?? ""} ${claim.note ?? ""}`
  const hasParking = text.includes("停車")
  if (!hasParking && claim.amount > FUEL_SUBSIDY_PER_TRIP)
    hints.push(`純油資 ${claim.amount} 元超過單次補貼基準 ${FUEL_SUBSIDY_PER_TRIP} 元`)
  if (hasParking && claim.amount > FUEL_PARKING_REASONABLE_MAX)
    hints.push(`油資+停車費 ${claim.amount} 元超過合理上限 ${FUEL_PARKING_REASONABLE_MAX} 元`)
  if (hints.length > 0) return { status: "amount_unusual", booking, hints }
  if (claim.projectName) {
    const hay = `${booking.purpose ?? ""} ${booking.destination ?? ""}`
    if (hay && !hay.includes(claim.projectName)) {
      hints.push(`支出專案「${claim.projectName}」未出現在公務車申請目的/目的地，請確認專案歸屬`)
      return { status: "project_unconfirmed", booking, hints }
    }
  }
  return { status: "matched", booking, hints }
}

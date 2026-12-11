import { describe, expect, it } from "vitest"
import { BILLING_ERRORS, humanizeBillingError, lookupErrorCode } from "../projects-ext-api"

/** apiFetch 丟出的錯誤形狀：message `[status] code`、code／body.error。 */
function apiErr(status: number, code: string): Error {
  return Object.assign(new Error(`[${status}] ${code}`), { status, code, body: { error: code } })
}

describe("錯誤碼完全比對（2026-12-10）", () => {
  it("撤銷還沒入帳的期別（not_received）不再顯示「已入帳已凍結」", () => {
    expect(humanizeBillingError(apiErr(409, "not_received"), "x")).toBe(BILLING_ERRORS.not_received)
    expect(humanizeBillingError(apiErr(409, "received"), "x")).toBe(BILLING_ERRORS.received)
    expect(humanizeBillingError(apiErr(409, "already_received"), "x")).toBe(BILLING_ERRORS.already_received)
  })

  it("*_reason_required 不會被 reason_required 吃掉", () => {
    expect(humanizeBillingError(apiErr(400, "invoiced_change_reason_required"), "x")).toBe(BILLING_ERRORS.invoiced_change_reason_required)
    expect(humanizeBillingError(apiErr(400, "override_reason_required"), "x")).toBe(BILLING_ERRORS.override_reason_required)
    expect(humanizeBillingError(apiErr(400, "reason_required"), "x")).toBe(BILLING_ERRORS.reason_required)
  })

  it("只有 message 的錯誤：以整個詞比對；查不到回 null", () => {
    expect(lookupErrorCode(new Error("[409] not_received"), BILLING_ERRORS)).toBe(BILLING_ERRORS.not_received)
    expect(lookupErrorCode(new Error("received"), BILLING_ERRORS)).toBe(BILLING_ERRORS.received)
    expect(lookupErrorCode(new Error("[500] something_received_else"), BILLING_ERRORS)).toBeNull()
  })
})

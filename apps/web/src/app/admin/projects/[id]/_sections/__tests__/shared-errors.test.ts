import { describe, expect, it } from "vitest"
import { STATUS_ERRORS, humanError } from "../shared"

function apiErr(status: number, code: string): Error {
  return Object.assign(new Error(`[${status}] ${code}`), { status, code, body: { error: code } })
}

describe("專案頁錯誤碼完全比對（2026-12-10）", () => {
  it("not_received／received／already_received 各自對到自己的訊息", () => {
    expect(humanError(apiErr(409, "not_received"), "x")).toBe(STATUS_ERRORS.not_received)
    expect(humanError(apiErr(409, "received"), "x")).toBe(STATUS_ERRORS.received)
    expect(humanError(apiErr(409, "already_received"), "x")).toBe(STATUS_ERRORS.already_received)
  })
  it("status_reason_required／override_reason_required 不會變成通用的「請填理由」", () => {
    expect(humanError(apiErr(400, "status_reason_required"), "x")).toBe(STATUS_ERRORS.status_reason_required)
    expect(humanError(apiErr(400, "override_reason_required"), "x")).toBe(STATUS_ERRORS.override_reason_required)
    expect(humanError(apiErr(400, "reason_required"), "x")).toBe(STATUS_ERRORS.reason_required)
    expect(humanError(apiErr(400, "invoiced_change_reason_required"), "x")).toBe(STATUS_ERRORS.invoiced_change_reason_required)
    expect(STATUS_ERRORS.invoiced_change_reason_required).toContain("理由")
  })
  it("查不到的碼原樣回傳", () => {
    expect(humanError(apiErr(400, "something_else"), "x")).toBe("[400] something_else")
  })
})

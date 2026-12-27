import { describe, expect, it } from "vitest";
import { describeEmployeeError, describeInviteRowError } from "../employee-errors";

describe("員工錯誤訊息", () => {
  it("改工號撞號 → 中文", () => {
    expect(describeEmployeeError(new Error("[409] emp_no_taken"), "更新失敗")).toBe("這個工號已經有人使用，請換一個");
  });
  it("單筆邀請被略過 → 只留中文說明，不露代碼", () => {
    expect(describeInviteRowError("emp_no_taken: 工號 E100 已經有人使用，請換一個", "邀請失敗")).toBe("工號 E100 已經有人使用，請換一個");
    expect(describeInviteRowError("ambiguous_name: 有 2 位同名且未綁帳號的員工，請補工號", "邀請失敗")).toBe("有 2 位同名且未綁帳號的員工，請補工號");
    expect(describeInviteRowError("email_in_other_tenant: x", "邀請失敗")).toBe("此 Email 已屬於其他公司的帳號");
  });
});

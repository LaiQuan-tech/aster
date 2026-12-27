import { describe, expect, it } from "vitest";
import { loadErrorText } from "../load-error";

describe("loadErrorText：不露出錯誤代碼", () => {
  const err = (status?: number, serverMessage?: string) => Object.assign(new Error(`[${status}] group_overview_forbidden`), { status, serverMessage });
  it("依狀態碼給中文；伺服器有中文說明就用它", () => {
    expect(loadErrorText(err(401))).toContain("重新登入");
    expect(loadErrorText(err(403, "group_overview_forbidden"))).toBe("這個帳號沒有權限看這份資料");
    expect(loadErrorText(err(500, "資料庫維護中"))).toBe("資料庫維護中");
    expect(loadErrorText(new TypeError("Failed to fetch"))).toContain("連不上伺服器");
    for (const e of [err(400), err(403), err(500), new Error("x"), null, "boom"]) expect(loadErrorText(e)).not.toMatch(/[a-z[\]]/i);
  });
});

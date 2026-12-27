import { describe, expect, it } from "vitest";
import { implausibleDateMessage, rocDateToAd } from "./roc-date.js";

describe("民國年誤填", () => {
  it("0030–0199 換成西元；西元與還沒打完的年份不動", () => {
    expect(rocDateToAd("0115-11-02")).toBe("2026-11-02");
    expect(rocDateToAd("0086-01-31")).toBe("1997-01-31");
    for (const v of ["2026-11-02", "0002-11-02", "0020-11-02", "0200-01-01", "", "115-11-02"]) expect(rocDateToAd(v)).toBeNull();
  });
  it("年份早於 1900 的日期（含時間）給說明；其他字串不管", () => {
    expect(implausibleDateMessage("0115-11-02")).toBe("日期 0115-11-02 看起來填成民國年了，請改成西元 2026-11-02");
    expect(implausibleDateMessage("0115-11-02T09:00:00+08:00")).toContain("2026-11-02");
    expect(implausibleDateMessage("0002-01-01")).toContain("年份不正確");
    for (const v of ["1900-01-01", "2026-11-02", "0115-11-02 的備註", "0912-345-678"]) expect(implausibleDateMessage(v)).toBeNull();
  });
});

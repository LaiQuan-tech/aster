import { describe, expect, it } from "vitest";
import { guideLinkFor } from "../AdminShell";

describe("guideLinkFor 後台每頁回說明書（對應角色區）", () => {
  it("固定角色看自己那區，不受目前分區影響", () => {
    expect(guideLinkFor("accountant", "hr").href).toBe("https://aster-guide-sigma.vercel.app/#accounting");
    expect(guideLinkFor("general_affairs", "finance").href).toBe("https://aster-guide-sigma.vercel.app/#general");
    expect(guideLinkFor("manager", "projects").href).toBe("https://aster-guide-sigma.vercel.app/#manager");
    expect(guideLinkFor("platform_admin", "finance").href).toBe("https://aster-guide-sigma.vercel.app/#boss");
  });

  it("HR／管理員依目前分區對應，其餘回 HR 區", () => {
    expect(guideLinkFor("hr_admin", "finance").label).toBe("使用說明書（會計區）");
    expect(guideLinkFor("hr_admin", "generalAffairs").label).toBe("使用說明書（總務區）");
    expect(guideLinkFor("hr_admin", "admin").label).toBe("使用說明書（老闆區）");
    expect(guideLinkFor("hr_admin", "hr").href).toBe("https://aster-guide-sigma.vercel.app/#hr");
    expect(guideLinkFor("hr_admin", "home").href).toBe("https://aster-guide-sigma.vercel.app/#hr");
    expect(guideLinkFor("hr_admin", "review").href).toBe("https://aster-guide-sigma.vercel.app/#hr");
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { appendNotificationPage, nextOffsetOf } from "../notification-paging";
import { getNotifications as getEssNotifications } from "../ess-api";
import { getNotifications as getAdminNotifications } from "../admin-api";

/**
 * GET /notifications 分頁（2026-12-17）：後端一頁最多 1000 則並回 nextOffset；前端要讀它並能接著讀下一頁，
 * 超過 1000 則也看得到。假資料。
 */

type Item = { id: string; title: string };
const mk = (n: number, start = 0): Item[] => Array.from({ length: n }, (_, i) => ({ id: `n${start + i}`, title: `t${start + i}` }));

let urls: string[];
let total: Item[];
beforeEach(() => {
  urls = [];
  total = mk(1500);
  // 仿後端：一頁 1000 則、newest first（這裡就是陣列順序），回 nextOffset
  vi.stubGlobal("fetch", async (url: string) => {
    urls.push(url);
    const u = new URL(url, "http://x");
    const offset = Number(u.searchParams.get("offset") ?? 0);
    const page = total.slice(offset, offset + 1000);
    const nextOffset = offset + 1000 < total.length ? offset + 1000 : null;
    return new Response(JSON.stringify({ notifications: page, nextOffset }), { status: 200 });
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
});

/** 頁面「載入更多」的流程：第一頁 → 依 nextOffset 接著讀到 null。 */
async function readAll(fetchPage: (offset?: number) => Promise<{ notifications: Item[]; nextOffset?: number | null }>) {
  const first = await fetchPage();
  let rows = first.notifications;
  let next = nextOffsetOf(first);
  let pages = 1;
  while (next !== null) {
    const res = await fetchPage(next);
    rows = appendNotificationPage(rows, res.notifications);
    next = nextOffsetOf(res);
    pages++;
  }
  return { rows, pages };
}

describe("notification-paging", () => {
  it("nextOffsetOf：數字照用；null／缺欄位（舊後端）→ null", () => {
    expect(nextOffsetOf({ nextOffset: 1000 })).toBe(1000);
    expect(nextOffsetOf({ nextOffset: null })).toBeNull();
    expect(nextOffsetOf({})).toBeNull();
  });

  it("appendNotificationPage：接在後面、依 id 去重（新通知讓 offset 往後推一格時下一頁開頭會重複）", () => {
    const a = mk(3);
    expect(appendNotificationPage(a, mk(3, 2)).map((r) => r.id)).toEqual(["n0", "n1", "n2", "n3", "n4"]);
    expect(appendNotificationPage(a, [])).toBe(a);
    expect(appendNotificationPage(a, mk(2, 1))).toBe(a);
  });
});

describe("getNotifications 讀 nextOffset、帶 offset 讀下一頁（超過 1000 則看得到）", () => {
  it("ESS：scope=mine＋offset；1500 則讀兩頁全部拿到", async () => {
    const { rows, pages } = await readAll((offset) => getEssNotifications({ scope: "mine", offset }));
    expect(pages).toBe(2);
    expect(rows).toHaveLength(1500);
    expect(rows.at(-1)!.id).toBe("n1499");
    expect(urls[0]).toMatch(/\/notifications\?scope=mine$/);
    expect(urls[1]).toMatch(/\/notifications\?scope=mine&offset=1000$/);
  });

  it("後台：status＋offset；1500 則讀兩頁全部拿到", async () => {
    const { rows, pages } = await readAll((offset) => getAdminNotifications("sent", offset));
    expect(pages).toBe(2);
    expect(rows).toHaveLength(1500);
    expect(urls[0]).toMatch(/\/notifications\?status=sent$/);
    expect(urls[1]).toMatch(/\/notifications\?status=sent&offset=1000$/);
  });

  it("後台：不帶參數時網址與以前相同", async () => {
    total = mk(5);
    const res = await getAdminNotifications();
    expect(urls[0]).toMatch(/\/notifications$/);
    expect(nextOffsetOf(res)).toBeNull();
  });
});

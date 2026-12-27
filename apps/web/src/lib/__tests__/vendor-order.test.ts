import { describe, expect, it } from "vitest";
import { mergeShownOrder, moveShown } from "../vendor-order";

const rows = (...ids: string[]) => ids.map((id) => ({ id }));
const ids = (r: Array<{ id: string }>) => r.map((v) => v.id);

describe("廠商拖曳排序合併", () => {
  it("全部顯示：拖到目標前／後", () => {
    expect(ids(moveShown(rows("a", "b", "c"), "c", "a", true))).toEqual(["c", "a", "b"]);
    expect(ids(moveShown(rows("a", "b", "c"), "a", "c", false))).toEqual(["b", "c", "a"]);
    expect(ids(moveShown(rows("a", "b"), "a", "a", true))).toEqual(["a", "b"]);
  });

  it("類別篩選：未顯示者位置不變，顯示列在原位置內重排", () => {
    const all = rows("s1", "e1", "s2", "e2", "s3");
    const shownNew = moveShown(rows("s1", "s2", "s3"), "s3", "s1", true);
    expect(ids(mergeShownOrder(all, shownNew))).toEqual(["s3", "e1", "s1", "e2", "s2"]);
  });
});

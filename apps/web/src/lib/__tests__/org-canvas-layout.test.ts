import { describe, expect, it } from "vitest";
import { layoutOrgCanvas, orgNodeHeight, type OrgLayoutNode } from "../org-canvas-layout";

const n = (id: string, children: OrgLayoutNode[] = [], height = 100): OrgLayoutNode => ({ id, height, children });

describe("組織圖畫布佈局", () => {
  it("父節點置中於子樹、子節點不重疊、層距依該層最高卡", () => {
    const tree = [n("root", [n("a", [], 160), n("b", [n("b1"), n("b2")])])];
    const { positions, width, height } = layoutOrgCanvas(tree, { nodeW: 200, gapX: 20, gapY: 50 });
    const root = positions.get("root")!;
    const a = positions.get("a")!;
    const b = positions.get("b")!;
    const b1 = positions.get("b1")!;
    const b2 = positions.get("b2")!;
    // b 子樹寬 420，a 寬 200，總寬 640；root 置中
    expect(width).toBe(640);
    expect(root.x).toBe(220);
    expect(a.x).toBe(0);
    expect(b.x).toBe(220 + (420 - 200) / 2);
    expect(b1.x).toBeLessThan(b2.x);
    expect(b1.x + 200).toBeLessThanOrEqual(b2.x);
    // 第二層 y = 第一層高 100 + 50；第三層 y 再加第二層最高 160 + 50
    expect(a.y).toBe(150);
    expect(b1.y).toBe(150 + 160 + 50);
    expect(height).toBe(b1.y + 100);
  });

  it("多個根節點並排；空樹寬高為節點寬/0", () => {
    const { positions, width } = layoutOrgCanvas([n("x"), n("y")], { nodeW: 200, gapX: 20 });
    expect(width).toBe(420);
    expect(positions.get("y")!.x).toBe(220);
    expect(layoutOrgCanvas([]).height).toBe(0);
  });

  it("orgNodeHeight 依人數長高、沒人留一列", () => {
    expect(orgNodeHeight(0)).toBe(orgNodeHeight(1));
    expect(orgNodeHeight(3)).toBeGreaterThan(orgNodeHeight(1));
  });
});

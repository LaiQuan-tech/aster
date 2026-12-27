/**
 * 圖像化組織圖畫布佈局（部門與組織圖頁）：部門卡節點樹狀排版。
 * 每個節點寬固定、高依人數；子樹寬＝子節點總寬與自身寬取大，父節點置中於子樹。
 * 純函式，測試 __tests__/org-canvas-layout.test.ts。
 */
export interface OrgLayoutNode {
  id: string;
  /** 卡片高度（px），由人數決定。 */
  height: number;
  children: OrgLayoutNode[];
}

export interface OrgLayoutPos {
  x: number;
  y: number;
  width: number;
  height: number;
  depth: number;
}

export const ORG_NODE_W = 288;
export const ORG_GAP_X = 36;
export const ORG_GAP_Y = 76;

export function layoutOrgCanvas(
  roots: readonly OrgLayoutNode[],
  opts: { nodeW?: number; gapX?: number; gapY?: number } = {},
): { positions: Map<string, OrgLayoutPos>; width: number; height: number } {
  const nodeW = opts.nodeW ?? ORG_NODE_W;
  const gapX = opts.gapX ?? ORG_GAP_X;
  const gapY = opts.gapY ?? ORG_GAP_Y;

  const subtreeW = new Map<string, number>();
  const depthMaxH = new Map<number, number>();
  const measure = (n: OrgLayoutNode, depth: number): number => {
    depthMaxH.set(depth, Math.max(depthMaxH.get(depth) ?? 0, n.height));
    const kidsW = n.children.reduce((sum, c) => sum + measure(c, depth + 1), 0) + Math.max(0, n.children.length - 1) * gapX;
    const w = Math.max(nodeW, kidsW);
    subtreeW.set(n.id, w);
    return w;
  };
  const totalW = roots.reduce((sum, r) => sum + measure(r, 0), 0) + Math.max(0, roots.length - 1) * gapX;

  const depthY = new Map<number, number>();
  let y = 0;
  for (const depth of [...depthMaxH.keys()].sort((a, b) => a - b)) {
    depthY.set(depth, y);
    y += (depthMaxH.get(depth) ?? 0) + gapY;
  }
  const totalH = roots.length === 0 ? 0 : y - gapY;

  const positions = new Map<string, OrgLayoutPos>();
  const place = (n: OrgLayoutNode, left: number, depth: number) => {
    const w = subtreeW.get(n.id) ?? nodeW;
    positions.set(n.id, { x: left + (w - nodeW) / 2, y: depthY.get(depth) ?? 0, width: nodeW, height: n.height, depth });
    const kidsW = n.children.reduce((sum, c) => sum + (subtreeW.get(c.id) ?? nodeW), 0) + Math.max(0, n.children.length - 1) * gapX;
    let cx = left + (w - kidsW) / 2;
    for (const c of n.children) {
      place(c, cx, depth + 1);
      cx += (subtreeW.get(c.id) ?? nodeW) + gapX;
    }
  };
  let left = 0;
  for (const r of roots) {
    place(r, left, 0);
    left += (subtreeW.get(r.id) ?? nodeW) + gapX;
  }
  return { positions, width: Math.max(totalW, nodeW), height: totalH };
}

/** 部門卡高度：標題列＋人員列（每人一列）＋底部留白；沒人也留一列「尚無人員」。 */
export function orgNodeHeight(peopleCount: number): number {
  return 84 + Math.max(1, peopleCount) * 54 + 10;
}

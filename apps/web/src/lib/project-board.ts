/**
 * 專案看板（Trello 式）＋自訂狀態欄位的前端 API 與純函式（2026-12-27）。
 * 後端見 apps/api/src/routes/project-board.ts（sql/0202）。
 *
 * 自訂的是看板欄位；欄位可對應系統案情（systemKey），拖進有對應的欄會同步
 * 案情（必填理由），純自訂欄只換位置、不動案情與財務判斷。
 */
import { apiFetch } from "./api-client";
import { PROJECT_STATUS_LABELS, type ProjectStatus } from "./projects-api";

export interface BoardColumn {
  id: string;
  name: string;
  sortOrder: number;
  color: string | null;
  systemKey: ProjectStatus | null;
}

export interface BoardCard {
  id: string;
  code: string | null;
  projectNo: string | null;
  name: string;
  clientName: string | null;
  leadName: string | null;
  status: string;
  columnId: string | null;
  /** I-6：排序與年度篩選用；舊版 API 沒回＝缺席。 */
  createdAt?: string | null;
  openedOn?: string | null;
  fiscalYear?: number | null;
  startsOn: string | null;
  endsOn: string | null;
  overdue: boolean;
  archived: boolean;
  canMove: boolean;
  moneyVisible: boolean;
  receiptProgressPct: number | null;
  receivedTotal: number | null;
  unreceived: number | null;
  payableAmount: number | null;
  payableCount: number | null;
  receivableOverdueCount: number | null;
  nextDueOn: string | null;
}

export interface ProjectBoard {
  today: string;
  columns: BoardColumn[];
  cards: BoardCard[];
  canManageColumns: boolean;
  migrationApplied: boolean;
}

export function getProjectBoard(includeArchived = false): Promise<ProjectBoard> {
  return apiFetch<ProjectBoard>(`/projects/board${includeArchived ? "?includeArchived=1" : ""}`);
}

export function createBoardColumn(body: {
  name: string;
  color?: string | null;
  systemKey?: ProjectStatus | null;
}): Promise<{ column: BoardColumn }> {
  return apiFetch("/projects/statuses", { method: "POST", body: JSON.stringify(body) });
}

export function updateBoardColumn(
  id: string,
  body: { name?: string; color?: string | null; systemKey?: ProjectStatus | null },
): Promise<{ column: BoardColumn }> {
  return apiFetch(`/projects/statuses/${id}`, { method: "PATCH", body: JSON.stringify(body) });
}

export function reorderBoardColumns(orderedIds: string[]): Promise<{ columns: BoardColumn[] }> {
  return apiFetch("/projects/statuses/reorder", {
    method: "POST",
    body: JSON.stringify({ orderedIds }),
  });
}

/** moveTo 省略＝卡片進未分類。 */
export function deleteBoardColumn(
  id: string,
  moveTo?: string | null,
): Promise<{ deleted: string; movedCards: number }> {
  const qs = moveTo ? `?moveTo=${encodeURIComponent(moveTo)}` : "";
  return apiFetch(`/projects/statuses/${id}${qs}`, { method: "DELETE" });
}

export function moveBoardCard(
  projectId: string,
  body: { columnId: string | null; statusReason?: string },
): Promise<{ id: string; columnId: string | null; status: string; statusChanged: boolean }> {
  return apiFetch(`/projects/${projectId}/board-move`, {
    method: "POST",
    body: JSON.stringify(body),
  });
}

/** 未分類欄的固定 key（不是真欄位，拖到這裡＝columnId null）。 */
export const UNCATEGORIZED_KEY = "__uncategorized__";

export interface BoardGroup {
  /** 欄位 id，或 UNCATEGORIZED_KEY。 */
  key: string;
  column: BoardColumn | null;
  cards: BoardCard[];
}

/** 欄內排序（I-6）。due＝後端預設（預定結束日近的先）。 */
export type BoardSort = "due" | "created" | "opened" | "name";
export const BOARD_SORT_LABELS: Record<BoardSort, string> = {
  due: "預定結束日",
  created: "建立時間",
  opened: "開案日期",
  name: "專案名稱",
};
export const BOARD_SORT_DEFAULT_DIR: Record<BoardSort, "asc" | "desc"> = { due: "asc", created: "desc", opened: "desc", name: "asc" };

/** 排序卡片（回新陣列）；沒有值的不管升降冪都排最後，同值維持後端順序。 */
export function sortBoardCards(cards: BoardCard[], sort: BoardSort, dir: "asc" | "desc"): BoardCard[] {
  const sign = dir === "asc" ? 1 : -1;
  const valueOf = (c: BoardCard) =>
    (sort === "due" ? c.endsOn : sort === "created" ? c.createdAt : sort === "opened" ? c.openedOn : c.name) || null;
  return [...cards].sort((a, b) => {
    const x = valueOf(a);
    const y = valueOf(b);
    if (x === y) return 0;
    if (x === null) return 1;
    if (y === null) return -1;
    return (sort === "name" ? x.localeCompare(y, "zh-Hant", { numeric: true }) : x < y ? -1 : 1) * sign;
  });
}

/** 看板上有哪些歸屬年度（新到舊）。 */
export function boardYears(cards: BoardCard[]): number[] {
  return [...new Set(cards.map((c) => c.fiscalYear).filter((y): y is number => typeof y === "number"))].sort((a, b) => b - a);
}

/**
 * 依欄位順序分組；未分類永遠在最後、且有卡片才出現（沒卡不佔版面）。
 * 卡片順序沿用傳入的順序（預設是後端排的到期日近的先；要改先過 sortBoardCards）。
 */
export function groupBoardCards(columns: BoardColumn[], cards: BoardCard[]): BoardGroup[] {
  const groups: BoardGroup[] = columns.map((column) => ({
    key: column.id,
    column,
    cards: cards.filter((c) => c.columnId === column.id),
  }));
  const uncategorized = cards.filter(
    (c) => c.columnId === null || !columns.some((col) => col.id === c.columnId),
  );
  if (uncategorized.length > 0) {
    groups.push({ key: UNCATEGORIZED_KEY, column: null, cards: uncategorized });
  }
  return groups;
}

/**
 * 這次拖曳會不會改案情（會的話要先問理由）：目標欄有 systemKey
 * 且與卡片現況案情不同。與後端 resolveBoardMove 同一條規則。
 */
export function moveNeedsReason(card: BoardCard, target: BoardColumn | null): boolean {
  return !!target?.systemKey && target.systemKey !== card.status;
}

export function systemKeyLabel(key: ProjectStatus | null): string {
  return key ? `對應案情：${PROJECT_STATUS_LABELS[key]}` : "自訂欄（不動案情）";
}

/** 金額精簡顯示：NT$1,234,567 → 123萬；小額照原數。null＝遮罩，顯示 —。 */
export function formatBoardMoney(n: number | null): string {
  if (n === null) return "—";
  const abs = Math.abs(n);
  if (abs >= 10000) {
    const wan = n / 10000;
    return `${Number.isInteger(wan) ? wan : wan.toFixed(1)}萬`;
  }
  return `${Math.round(n).toLocaleString("zh-TW")}`;
}

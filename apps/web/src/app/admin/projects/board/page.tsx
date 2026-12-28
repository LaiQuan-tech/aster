"use client";

/**
 * 專案看板（Trello 式，2026-12-27）：欄位＝自訂狀態（老闆／HR 可新增、改名、
 * 排序、刪除），卡片拖曳換欄。欄位可對應系統案情（進行中／暫停／結案／已解約），
 * 拖進有對應的欄會同步案情並要求填理由；純自訂欄只換位置、不動案情與財務。
 * 點卡片進專案明細（含分潤）。資料與權限全由後端決定（routes/project-board.ts），
 * 前端只照 canManageColumns／card.canMove 顯示操作。
 */
import { useLoadSeq } from "@/lib/use-load-seq";
import { SearchableSelect } from "@/components/SearchableSelect";
import { useCallback, useEffect, useState, type DragEvent } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Button, ErrorText, inputCls, useToast } from "@/components/admin-ui";
import { apiErrorMessage } from "@/lib/api-client";
import {
  PROJECT_STATUS_LABELS,
  PROJECT_STATUS_ORDER,
  statusLabel,
  type ProjectStatus,
} from "@/lib/projects-api";
import {
  BOARD_SORT_DEFAULT_DIR,
  BOARD_SORT_LABELS,
  UNCATEGORIZED_KEY,
  boardYears,
  createBoardColumn,
  deleteBoardColumn,
  formatBoardMoney,
  getProjectBoard,
  groupBoardCards,
  moveBoardCard,
  moveNeedsReason,
  reorderBoardColumns,
  sortBoardCards,
  systemKeyLabel,
  updateBoardColumn,
  type BoardCard,
  type BoardColumn,
  type BoardSort,
  type ProjectBoard,
} from "@/lib/project-board";

type ColumnDraft = {
  /** null＝新增；有值＝編輯該欄。 */
  id: string | null;
  name: string;
  color: string;
  useColor: boolean;
  systemKey: ProjectStatus | "";
};

const selectCls = "rounded-lg border border-gray-200 px-2 py-1 text-sm";

export default function AdminProjectBoardPage() {
  const toast = useToast();
  const router = useRouter();
  const [board, setBoard] = useState<ProjectBoard | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [includeArchived, setIncludeArchived] = useState(false);
  const [sort, setSort] = useState<BoardSort>("due");
  const [dir, setDir] = useState<"asc" | "desc">("asc");
  const [year, setYear] = useState<number | null>(null);
  const [dragCardId, setDragCardId] = useState<string | null>(null);
  const [dropKey, setDropKey] = useState<string | null>(null);
  const [movingId, setMovingId] = useState<string | null>(null);
  const [draft, setDraft] = useState<ColumnDraft | null>(null);
  const [deleting, setDeleting] = useState<{ column: BoardColumn; moveTo: string } | null>(null);
  const [busy, setBusy] = useState(false);

  const [loadFailed, setLoadFailed] = useState(false);
  const beginLoad = useLoadSeq(includeArchived);
  const load = useCallback(async () => {
    const isLatest = beginLoad();
    if (!isLatest()) return;
    setLoading(true);
    try {
      const res = await getProjectBoard(includeArchived);
      if (!isLatest()) return;
      setLoadFailed(false);
      setBoard(res);
      setError(null);
    } catch (err) {
      if (!isLatest()) return;
      setLoadFailed(true);
      setBoard(null);
      setError(apiErrorMessage(err, "看板載入失敗"));
    } finally {
      if (isLatest()) setLoading(false);
    }
  }, [includeArchived, beginLoad]);

  useEffect(() => {
    void load();
  }, [load]);

  const canManage = !!board?.canManageColumns && !!board?.migrationApplied;
  const years = board ? boardYears(board.cards) : [];
  const shownCards = board ? sortBoardCards(year === null ? board.cards : board.cards.filter((c) => c.fiscalYear === year), sort, dir) : [];
  const groups = board ? groupBoardCards(board.columns, shownCards) : [];

  async function onDrop(target: BoardColumn | null) {
    const card = board?.cards.find((c) => c.id === dragCardId);
    setDropKey(null);
    setDragCardId(null);
    if (!card || !board) return;
    if ((target?.id ?? null) === card.columnId) return;
    let statusReason: string | undefined;
    if (moveNeedsReason(card, target)) {
      const reason = window.prompt(
        `拖到「${target?.name}」會把案情從「${statusLabel(card.status)}」改成「${PROJECT_STATUS_LABELS[target!.systemKey!]}」，請填變更理由：`,
      );
      if (!reason?.trim()) return;
      statusReason = reason.trim();
    }
    // 樂觀更新：先把卡片放過去，失敗再整板重載還原。
    setBoard({
      ...board,
      cards: board.cards.map((c) =>
        c.id === card.id
          ? { ...c, columnId: target?.id ?? null, status: target?.systemKey ?? c.status }
          : c,
      ),
    });
    setMovingId(card.id);
    try {
      await moveBoardCard(card.id, { columnId: target?.id ?? null, statusReason });
      toast.show(`「${card.name}」已移到${target ? `「${target.name}」` : "未分類"}`, "success");
      await load();
    } catch (err) {
      toast.show(apiErrorMessage(err, "移動失敗"), "error");
      await load();
    } finally {
      setMovingId(null);
    }
  }

  function dropProps(key: string, target: BoardColumn | null) {
    return {
      onDragOver: (e: DragEvent) => {
        if (!dragCardId) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = "move";
        setDropKey(key);
      },
      onDragLeave: () => setDropKey((k) => (k === key ? null : k)),
      onDrop: (e: DragEvent) => {
        e.preventDefault();
        void onDrop(target);
      },
    };
  }

  async function saveDraft() {
    if (!draft) return;
    setBusy(true);
    try {
      const body = {
        name: draft.name.trim(),
        color: draft.useColor ? draft.color : null,
        systemKey: draft.systemKey === "" ? null : draft.systemKey,
      };
      if (draft.id) await updateBoardColumn(draft.id, body);
      else await createBoardColumn(body);
      setDraft(null);
      toast.show(draft.id ? "欄位已更新" : "欄位已新增", "success");
      await load();
    } catch (err) {
      toast.show(apiErrorMessage(err, "欄位儲存失敗"), "error");
    } finally {
      setBusy(false);
    }
  }

  async function moveColumn(column: BoardColumn, dir: -1 | 1) {
    if (!board) return;
    const ids = board.columns.map((c) => c.id);
    const i = ids.indexOf(column.id);
    const j = i + dir;
    if (j < 0 || j >= ids.length) return;
    [ids[i], ids[j]] = [ids[j], ids[i]];
    setBusy(true);
    try {
      const { columns } = await reorderBoardColumns(ids);
      setBoard({ ...board, columns });
    } catch (err) {
      toast.show(apiErrorMessage(err, "排序失敗"), "error");
      await load();
    } finally {
      setBusy(false);
    }
  }

  async function confirmDelete() {
    if (!deleting) return;
    setBusy(true);
    try {
      const { movedCards } = await deleteBoardColumn(
        deleting.column.id,
        deleting.moveTo === UNCATEGORIZED_KEY ? null : deleting.moveTo,
      );
      setDeleting(null);
      toast.show(
        movedCards > 0 ? `欄位已刪除，${movedCards} 張卡片已移走` : "欄位已刪除",
        "success",
      );
      await load();
    } catch (err) {
      toast.show(apiErrorMessage(err, "刪除欄位失敗"), "error");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-3">
        <h1 className="text-lg font-semibold text-gray-800">專案看板</h1>
        <nav className="flex overflow-hidden rounded-lg border border-gray-200 text-sm">
          <Link href="/admin/projects" className="px-3 py-1.5 text-gray-600 hover:bg-gray-50">
            列表
          </Link>
          <span className="bg-gray-100 px-3 py-1.5 font-medium text-gray-800">看板</span>
        </nav>
        <label className="flex items-center gap-1.5 text-sm text-gray-600">
          <input
            type="checkbox"
            checked={includeArchived}
            onChange={(e) => setIncludeArchived(e.target.checked)}
          />
          含封存
        </label>
        <label className="flex items-center gap-1.5 text-sm text-gray-600">
          年度
          <select className={selectCls} value={year ?? ""} onChange={(e) => setYear(e.target.value ? Number(e.target.value) : null)}>
            <option value="">全部</option>
            {[...new Set([...years, ...(year ? [year] : [])])].sort((a, b) => b - a).map((y) => <option key={y} value={y}>{y - 1911} 年（{y}）</option>)}
          </select>
        </label>
        <label className="flex items-center gap-1.5 text-sm text-gray-600">
          排序
          <select
            className={selectCls}
            value={sort}
            onChange={(e) => {
              const next = e.target.value as BoardSort;
              setSort(next);
              setDir(BOARD_SORT_DEFAULT_DIR[next]);
            }}
          >
            {(Object.keys(BOARD_SORT_LABELS) as BoardSort[]).map((k) => <option key={k} value={k}>{BOARD_SORT_LABELS[k]}</option>)}
          </select>
          <select className={selectCls} aria-label="排序方向" value={dir} onChange={(e) => setDir(e.target.value as "asc" | "desc")}>
            <option value="asc">遞增</option>
            <option value="desc">遞減</option>
          </select>
        </label>
        {board && (
          <span className="text-sm text-gray-500">
            共 {shownCards.length} 案・{board.columns.length} 欄
          </span>
        )}
        <div className="ml-auto flex gap-2">
          {canManage && (
            <Button
              size="sm"
              onClick={() =>
                setDraft({ id: null, name: "", color: "#64748b", useColor: false, systemKey: "" })
              }
            >
              ＋ 新增欄位
            </Button>
          )}
          <Button size="sm" variant="secondary" onClick={() => void load()} loading={loading}>
            重新整理
          </Button>
        </div>
      </div>

      {board && !board.migrationApplied && (
        <p className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">
          看板欄位自訂尚未啟用（資料庫遷移 0202 未套用）：目前依案情分欄顯示，套用後即可自訂欄位與拖曳。
        </p>
      )}
      {error && <ErrorText>{error}</ErrorText>}
      {loading && !board && <p className="text-sm text-gray-500">載入中…</p>}

      {draft && (
        <div className="flex flex-wrap items-end gap-3 rounded-xl border border-gray-200 bg-white p-3">
          <label className="text-sm text-gray-600">
            欄位名稱
            <input
              className={`${inputCls} mt-1 block w-44`}
              value={draft.name}
              maxLength={40}
              placeholder="例如：送審中"
              onChange={(e) => setDraft({ ...draft, name: e.target.value })}
            />
          </label>
          <label className="text-sm text-gray-600">
            對應案情
            <select
              className="mt-1 block rounded-lg border border-gray-200 px-2 py-2 text-sm"
              value={draft.systemKey}
              onChange={(e) => setDraft({ ...draft, systemKey: e.target.value as ProjectStatus | "" })}
            >
              <option value="">不對應（純自訂，拖曳不動案情）</option>
              {PROJECT_STATUS_ORDER.map((v) => (
                <option key={v} value={v}>
                  {PROJECT_STATUS_LABELS[v]}（拖進來同步案情）
                </option>
              ))}
            </select>
          </label>
          <label className="flex items-center gap-2 text-sm text-gray-600">
            <input
              type="checkbox"
              checked={draft.useColor}
              onChange={(e) => setDraft({ ...draft, useColor: e.target.checked })}
            />
            顏色
            <input
              type="color"
              className="h-8 w-10"
              value={draft.color}
              disabled={!draft.useColor}
              onChange={(e) => setDraft({ ...draft, color: e.target.value })}
            />
          </label>
          <Button size="sm" onClick={() => void saveDraft()} loading={busy} disabled={!draft.name.trim()}>
            {draft.id ? "儲存" : "新增"}
          </Button>
          <Button size="sm" variant="ghost" onClick={() => setDraft(null)}>
            取消
          </Button>
          {draft.id && (
            <span className="w-full text-xs text-gray-400">
              改對應案情只影響之後拖進來的卡片，不會回頭改欄內既有專案的案情。
            </span>
          )}
        </div>
      )}

      {deleting && board && (
        <div className="flex flex-wrap items-end gap-3 rounded-xl border border-red-200 bg-red-50 p-3">
          <p className="text-sm text-red-800">
            刪除欄位「{deleting.column.name}」？欄內卡片先移到：
          </p>
          <div className="min-w-56">
            <SearchableSelect
              options={[
                { id: UNCATEGORIZED_KEY, label: "未分類（依案情退回對應欄）" },
                ...board.columns.filter((c) => c.id !== deleting.column.id).map((c) => ({ id: c.id, label: c.name, searchText: c.name })),
              ]}
              value={deleting.moveTo}
              onChange={(id) => setDeleting({ ...deleting, moveTo: id })}
              placeholder="輸入欄位名稱搜尋"
              ariaLabel="卡片移到"
              clearable={false}
              inputClassName="rounded-lg border border-gray-200 px-2 py-2 text-sm"
            />
          </div>
          <Button size="sm" variant="danger" onClick={() => void confirmDelete()} loading={busy}>
            確認刪除
          </Button>
          <Button size="sm" variant="ghost" onClick={() => setDeleting(null)}>
            取消
          </Button>
        </div>
      )}

      <div className="flex items-start gap-3 overflow-x-auto pb-4">
        {groups.map((group) => (
          <section
            key={group.key}
            {...dropProps(group.key, group.column)}
            className={`w-72 shrink-0 rounded-xl border p-2 transition-colors ${
              dropKey === group.key
                ? "border-blue-400 bg-blue-50"
                : "border-gray-200 bg-gray-50"
            }`}
          >
            <header className="mb-2 px-1">
              <div className="flex items-center gap-2">
                <span
                  className="h-2.5 w-2.5 shrink-0 rounded-full"
                  style={{ backgroundColor: group.column?.color ?? "#9ca3af" }}
                />
                <h2 className="min-w-0 flex-1 truncate text-sm font-semibold text-gray-800">
                  {group.column?.name ?? "未分類"}
                </h2>
                <span className="rounded-full bg-white px-2 py-0.5 text-xs text-gray-500">
                  {group.cards.length}
                </span>
              </div>
              <div className="mt-0.5 flex items-center gap-1 text-xs text-gray-400">
                <span className="flex-1">
                  {group.column ? systemKeyLabel(group.column.systemKey) : "沒有對應欄位"}
                </span>
                {canManage && group.column && (
                  <>
                    <button
                      type="button"
                      className="rounded px-1 hover:bg-white disabled:opacity-30"
                      title="欄位左移"
                      disabled={busy || board!.columns[0]?.id === group.column.id}
                      onClick={() => void moveColumn(group.column!, -1)}
                    >
                      ←
                    </button>
                    <button
                      type="button"
                      className="rounded px-1 hover:bg-white disabled:opacity-30"
                      title="欄位右移"
                      disabled={busy || board!.columns[board!.columns.length - 1]?.id === group.column.id}
                      onClick={() => void moveColumn(group.column!, 1)}
                    >
                      →
                    </button>
                    <button
                      type="button"
                      className="rounded px-1 hover:bg-white"
                      title="改名／顏色／對應案情"
                      onClick={() =>
                        setDraft({
                          id: group.column!.id,
                          name: group.column!.name,
                          color: group.column!.color ?? "#64748b",
                          useColor: !!group.column!.color,
                          systemKey: group.column!.systemKey ?? "",
                        })
                      }
                    >
                      編輯
                    </button>
                    <button
                      type="button"
                      className="rounded px-1 text-red-500 hover:bg-white"
                      title="刪除欄位"
                      onClick={() => setDeleting({ column: group.column!, moveTo: UNCATEGORIZED_KEY })}
                    >
                      刪除
                    </button>
                  </>
                )}
              </div>
            </header>
            <div className="space-y-2">
              {group.cards.map((card) => (
                <BoardCardView
                  key={card.id}
                  card={card}
                  draggable={card.canMove && !!board?.migrationApplied && movingId !== card.id}
                  dragging={dragCardId === card.id}
                  onDragStart={(e) => {
                    setDragCardId(card.id);
                    e.dataTransfer.effectAllowed = "move";
                    e.dataTransfer.setData("text/plain", card.id);
                  }}
                  onDragEnd={() => {
                    setDragCardId(null);
                    setDropKey(null);
                  }}
                  onOpen={() => router.push(`/admin/projects/${card.id}`)}
                />
              ))}
              {group.cards.length === 0 && (
                <p className="px-1 py-3 text-center text-xs text-gray-400">拖卡片到這裡</p>
              )}
            </div>
          </section>
        ))}
      </div>
    </div>
  );
}

function BoardCardView({
  card,
  draggable,
  dragging,
  onDragStart,
  onDragEnd,
  onOpen,
}: {
  card: BoardCard;
  draggable: boolean;
  dragging: boolean;
  onDragStart: (e: DragEvent) => void;
  onDragEnd: () => void;
  onOpen: () => void;
}) {
  const pct =
    card.receiptProgressPct === null ? null : Math.max(0, Math.min(100, card.receiptProgressPct));
  return (
    <article
      draggable={draggable}
      onDragStart={onDragStart}
      onDragEnd={onDragEnd}
      onClick={onOpen}
      onKeyDown={(e) => {
        if (e.key === "Enter") onOpen();
      }}
      tabIndex={0}
      title="點開專案明細（含分潤）"
      className={`cursor-pointer rounded-lg border border-gray-200 bg-white p-2.5 shadow-sm hover:border-blue-300 ${
        dragging ? "opacity-40" : ""
      } ${card.archived ? "opacity-60" : ""}`}
    >
      <div className="flex items-baseline gap-1.5">
        <span className="text-xs text-gray-400">{card.code ?? card.projectNo ?? ""}</span>
        <h3 className="min-w-0 flex-1 truncate text-sm font-medium text-gray-800">{card.name}</h3>
        {card.overdue && (
          <span className="shrink-0 rounded bg-red-100 px-1.5 py-0.5 text-xs font-medium text-red-700">
            逾期
          </span>
        )}
        {(card.receivableOverdueCount ?? 0) > 0 && (
          <span className="shrink-0 rounded bg-red-100 px-1.5 py-0.5 text-xs font-medium text-red-700">
            應收逾期 {card.receivableOverdueCount}
          </span>
        )}
      </div>
      <p className="mt-0.5 truncate text-xs text-gray-500">
        {[card.clientName, card.leadName ? `負責 ${card.leadName}` : null, statusLabel(card.status)]
          .filter(Boolean)
          .join("・")}
        {card.archived ? "・已封存" : ""}
      </p>
      {card.moneyVisible ? (
        <>
          <div className="mt-2 flex items-center gap-2 text-xs text-gray-600">
            <span className="shrink-0">收款 {pct === null ? "—" : `${Math.round(pct)}%`}</span>
            <span className="h-1.5 flex-1 overflow-hidden rounded-full bg-gray-100">
              <span
                className="block h-full rounded-full bg-green-500"
                style={{ width: `${pct ?? 0}%` }}
              />
            </span>
            <span className="shrink-0">未收 {formatBoardMoney(card.unreceived)}</span>
          </div>
          <p className="mt-1 text-xs text-gray-600">
            待付 {formatBoardMoney(card.payableAmount)}
            {(card.payableCount ?? 0) > 0 ? `（${card.payableCount} 筆）` : ""}
          </p>
        </>
      ) : (
        <p className="mt-2 text-xs text-gray-400">金額 —（無財務權限）</p>
      )}
      <p className={`mt-1 text-xs ${card.overdue ? "font-medium text-red-600" : "text-gray-500"}`}>
        {card.endsOn ? `到期 ${card.endsOn}` : "未填到期日"}
        {card.nextDueOn ? `・下期收款 ${card.nextDueOn}` : ""}
      </p>
    </article>
  );
}

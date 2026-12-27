import { describe, it, expect } from "vitest"
import {
  DEFAULT_BOARD_COLUMNS,
  checkColumnInput,
  columnIdForProject,
  isCardOverdue,
  planColumnReorder,
  planDeleteColumn,
  resolveBoardMove,
  virtualBoardColumns,
  type BoardColumn,
} from "../services/project-board"

/**
 * 專案看板自訂欄位（sql/0202）的純規則。
 * 核心不變量：自訂欄不動案情；有 systemKey 的欄拖曳同步案情且必填理由，
 * 財務依賴的終止判斷（projects.status）不被看板繞過。
 */

const COLUMNS: BoardColumn[] = [
  { id: "c-active", name: "進行中", sortOrder: 0, color: "#2563eb", systemKey: "active" },
  { id: "c-design", name: "設計中", sortOrder: 5, color: null, systemKey: "active" },
  { id: "c-review", name: "送審中", sortOrder: 8, color: null, systemKey: null },
  { id: "c-closed", name: "結案", sortOrder: 20, color: "#16a34a", systemKey: "closed" },
]

const MOVE_BASE = {
  currentStatus: "active",
  currentArchivedAt: null as string | null,
  currentBoardStatusId: "c-active" as string | null,
  today: "2026-12-27",
  nowIso: "2026-12-27T05:00:00.000Z",
  actorEmpId: "emp-1",
}

describe("預設欄位與虛擬欄位（0202 未套降級）", () => {
  it("四欄一一對應四個案情", () => {
    expect(DEFAULT_BOARD_COLUMNS.map((c) => c.systemKey)).toEqual([
      "active",
      "suspended",
      "closed",
      "terminated",
    ])
    expect(virtualBoardColumns().map((c) => c.id)).toEqual([
      "default:active",
      "default:suspended",
      "default:closed",
      "default:terminated",
    ])
  })
})

describe("columnIdForProject", () => {
  it("有指派欄位就用指派的", () => {
    expect(columnIdForProject(COLUMNS, { boardStatusId: "c-review", status: "active" })).toBe("c-review")
  })

  it("未指派（新建專案）退回 systemKey＝案情的排序最前欄", () => {
    expect(columnIdForProject(COLUMNS, { boardStatusId: null, status: "active" })).toBe("c-active")
    expect(columnIdForProject(COLUMNS, { boardStatusId: null, status: "closed" })).toBe("c-closed")
  })

  it("指到不存在的欄（已刪／別租戶）不信任，照樣退回", () => {
    expect(columnIdForProject(COLUMNS, { boardStatusId: "gone", status: "active" })).toBe("c-active")
  })

  it("沒有對應欄 → 未分類 null", () => {
    expect(columnIdForProject(COLUMNS, { boardStatusId: null, status: "terminated" })).toBeNull()
  })
})

describe("resolveBoardMove", () => {
  it("拖到純自訂欄（systemKey=null）只換欄，案情不動、不用理由", () => {
    const r = resolveBoardMove({ ...MOVE_BASE, target: COLUMNS[2] })
    expect(r).toEqual({
      ok: true,
      patch: { board_status_id: "c-review" },
      statusChanged: false,
      archiveChanged: false,
    })
  })

  it("拖到同案情的另一欄（設計中＝active）只換欄", () => {
    const r = resolveBoardMove({ ...MOVE_BASE, target: COLUMNS[1] })
    expect(r.ok && r.patch).toEqual({ board_status_id: "c-design" })
    expect(r.ok && r.statusChanged).toBe(false)
  })

  it("拖到結案欄會改案情：沒填理由擋下（同 PATCH 規則）", () => {
    const r = resolveBoardMove({ ...MOVE_BASE, target: COLUMNS[3] })
    expect(r).toEqual({ ok: false, error: "status_reason_required" })
  })

  it("填了理由：同步 status＋理由＋生效日＋輸入時點", () => {
    const r = resolveBoardMove({ ...MOVE_BASE, target: COLUMNS[3], statusReason: "驗收完成" })
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.statusChanged).toBe(true)
    expect(r.patch.board_status_id).toBe("c-closed")
    expect(r.patch.status).toBe("closed")
    expect(r.patch.status_reason).toBe("驗收完成")
    expect(r.patch.status_effective_on).toBe("2026-12-27")
    expect(r.patch.status_changed_at).toBe(MOVE_BASE.nowIso)
    expect(r.patch.status_changed_by_emp_id).toBe("emp-1")
  })

  it("拖回進行中自動解除封存（resolveStatusPatch 規則）", () => {
    const r = resolveBoardMove({
      ...MOVE_BASE,
      currentStatus: "closed",
      currentArchivedAt: "2026-01-01T00:00:00.000Z",
      currentBoardStatusId: "c-closed",
      target: COLUMNS[0],
      statusReason: "驗收不過，返工",
    })
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.patch.status).toBe("active")
    expect(r.patch.archived_at).toBeNull()
    expect(r.archiveChanged).toBe(true)
  })

  it("拖到未分類只清欄位，案情不動", () => {
    const r = resolveBoardMove({ ...MOVE_BASE, target: null })
    expect(r.ok && r.patch).toEqual({ board_status_id: null })
  })

  it("拖到原欄且案情相同＝無變更", () => {
    const r = resolveBoardMove({ ...MOVE_BASE, target: COLUMNS[0] })
    expect(r.ok && r.patch).toEqual({})
  })
})

describe("checkColumnInput", () => {
  it("名稱去空白、顏色正規化小寫、systemKey 可空", () => {
    expect(checkColumnInput({ name: " 施工中 ", color: "#AABBCC", systemKey: null }, COLUMNS)).toEqual({
      ok: true,
      name: "施工中",
      color: "#aabbcc",
      systemKey: null,
    })
  })

  it("空名／超長／壞顏色／壞 systemKey 都擋", () => {
    expect(checkColumnInput({ name: "  " }, COLUMNS)).toEqual({ ok: false, error: "invalid_name" })
    expect(checkColumnInput({ name: "x".repeat(41) }, COLUMNS)).toEqual({ ok: false, error: "invalid_name" })
    expect(checkColumnInput({ name: "新欄", color: "red" }, COLUMNS)).toEqual({ ok: false, error: "invalid_color" })
    expect(checkColumnInput({ name: "新欄", systemKey: "done" }, COLUMNS)).toEqual({
      ok: false,
      error: "invalid_system_key",
    })
  })

  it("同租戶重名擋（大小寫不敏感）；改名排除自己", () => {
    expect(checkColumnInput({ name: "設計中" }, COLUMNS)).toEqual({ ok: false, error: "duplicate_name" })
    expect(checkColumnInput({ name: "設計中" }, COLUMNS, "c-design").ok).toBe(true)
  })

  it("同一 systemKey 可多欄（設計中／進行中都 active）", () => {
    expect(checkColumnInput({ name: "施工中", systemKey: "active" }, COLUMNS).ok).toBe(true)
  })
})

describe("planDeleteColumn", () => {
  it("沒指定移往＝未分類", () => {
    expect(planDeleteColumn(COLUMNS, "c-review", null)).toEqual({ ok: true, moveToColumnId: null })
  })

  it("指定移往現存欄", () => {
    expect(planDeleteColumn(COLUMNS, "c-review", "c-active")).toEqual({
      ok: true,
      moveToColumnId: "c-active",
    })
  })

  it("移往自己／不存在的欄擋下", () => {
    expect(planDeleteColumn(COLUMNS, "c-review", "c-review")).toEqual({
      ok: false,
      error: "invalid_move_target",
    })
    expect(planDeleteColumn(COLUMNS, "c-review", "nope")).toEqual({
      ok: false,
      error: "invalid_move_target",
    })
  })

  it("最後一欄不可刪", () => {
    expect(planDeleteColumn([COLUMNS[0]], "c-active", null)).toEqual({ ok: false, error: "last_column" })
  })
})

describe("planColumnReorder", () => {
  it("完整順序寫位置×10", () => {
    const r = planColumnReorder(COLUMNS, ["c-closed", "c-active", "c-design", "c-review"])
    expect(r).toEqual({
      ok: true,
      updates: [
        { id: "c-closed", sortOrder: 0 },
        { id: "c-active", sortOrder: 10 },
        { id: "c-design", sortOrder: 20 },
        { id: "c-review", sortOrder: 30 },
      ],
    })
  })

  it("漏欄／重複／未知 id 都擋", () => {
    expect(planColumnReorder(COLUMNS, ["c-active"]).ok).toBe(false)
    expect(planColumnReorder(COLUMNS, ["c-active", "c-active", "c-design", "c-review"]).ok).toBe(false)
    expect(planColumnReorder(COLUMNS, ["c-active", "c-design", "c-review", "nope"]).ok).toBe(false)
    expect(planColumnReorder(COLUMNS, "c-active").ok).toBe(false)
  })
})

describe("isCardOverdue", () => {
  it("結束日已過且未終止才算逾期", () => {
    expect(isCardOverdue({ endsOn: "2026-12-01", status: "active" }, "2026-12-27")).toBe(true)
    expect(isCardOverdue({ endsOn: "2026-12-01", status: "suspended" }, "2026-12-27")).toBe(true)
    expect(isCardOverdue({ endsOn: "2026-12-01", status: "closed" }, "2026-12-27")).toBe(false)
    expect(isCardOverdue({ endsOn: "2026-12-01", status: "terminated" }, "2026-12-27")).toBe(false)
    expect(isCardOverdue({ endsOn: null, status: "active" }, "2026-12-27")).toBe(false)
    expect(isCardOverdue({ endsOn: "2026-12-27", status: "active" }, "2026-12-27")).toBe(false)
  })
})

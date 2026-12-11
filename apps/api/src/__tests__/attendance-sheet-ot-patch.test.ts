import { beforeEach, describe, expect, it, vi } from "vitest"

// 純測試：supabase 換成記憶體版（helpers/fake-supabase.ts），不連任何 DB。
vi.mock("../lib/supabase.js", async () => (await import("./helpers/fake-supabase.js")).fakeSupabaseModule())

import { patchedDayOvertime, type SheetDayRow, type SheetRow } from "../services/attendance-sheets.js"
import { fake, TENANT_ID } from "./helpers/fake-supabase.js"

/**
 * PATCH day 回應的分欄（2026-12-11）：舊草稿月表（本次修正前存的 ot_tier* 是例假 8h/0/0），
 * 員工只改備註時，回應要用即時算法（2h／3.5h＋「依休息日分段計價」），不能把畫面蓋回舊值。
 * 假資料（rule_configs 為空 → 預設規則：例假 max_rest_day）。
 */

const EMP = "bbbbbbbb-0000-4000-8000-00000000ee01"
const SHEET_ID = "a0000000-0000-4000-8000-00000000ee01"
const DATE = "2026-11-08" // 週日（例假）

function sheet(over: Partial<SheetRow> = {}): SheetRow {
  return {
    id: SHEET_ID,
    tenant_id: TENANT_ID,
    employee_id: EMP,
    period: "2026-11",
    status: "draft",
    manager_emp_id: null,
    submitted_at: null,
    submitted_by: null,
    manager_reviewed_at: null,
    manager_reviewed_by: null,
    approved_at: null,
    approved_by: null,
    locked_at: null,
    returned_at: null,
    returned_by: null,
    return_reason: null,
    reopen_reason: null,
    rule_config_version: null,
    computed_at: null,
    month_anomalies: [],
    snapshot: null,
    version: 1,
    ...over,
  }
}

/** 舊草稿存的那一列：例假 480 分全在第一欄，只改了備註。 */
const oldDraftRow: SheetDayRow = {
  sheet_id: SHEET_ID,
  work_date: DATE,
  weekday: 0,
  day_type: "regular_leave",
  first_in: null,
  last_out: null,
  worked_minutes: 330,
  late_minutes: 0,
  early_leave_minutes: 0,
  overtime_minutes_computed: 480,
  ot_tier1_minutes: 480,
  ot_tier2_minutes: 0,
  ot_tier3_minutes: 0,
  outing_minutes: 0,
  leave_minutes_computed: 0,
  leave_summary: null,
  wfh: false,
  anomalies: [],
  overtime_minutes_override: null,
  override_reason: null,
  content: "只改備註",
  outing_note: null,
  project_id: null,
  note: null,
  anomaly_ack: null,
}

beforeEach(() => {
  fake.reset()
  fake.db.attendance_days = [
    {
      tenant_id: TENANT_ID,
      employee_id: EMP,
      work_date: DATE,
      worked_minutes: 330,
      late_minutes: 0,
      overtime_minutes: 480,
      night_minutes: 0,
      day_type: "regular_leave",
      anomaly: null,
    },
  ]
})

describe("patchedDayOvertime — PATCH day 回應的分欄", () => {
  it("舊草稿、例假 5.5h、只改備註 → 回即時分欄 2h／3.5h 與「依休息日分段計價」，不是存檔的 8h/0/0", async () => {
    const out = await patchedDayOvertime(TENANT_ID, sheet(), oldDraftRow)
    expect(out).toEqual({
      tier1: 120,
      tier2: 210,
      tier3: 0,
      pricing: { basis: "alternative", label: "依休息日分段計價" },
    })
  })

  it("已核准月表 → 用快照裡那天的分欄（數字凍結，不即時重算）", async () => {
    const snapDay = { date: DATE, overtime: { tier1: 480, tier2: 0, tier3: 0, pricing: { basis: "statutory", label: "例假：給一日工資" } } }
    const frozen = sheet({ status: "approved", snapshot: { days: [snapDay] } as unknown as SheetRow["snapshot"] })
    expect(await patchedDayOvertime(TENANT_ID, frozen, oldDraftRow)).toEqual({
      tier1: 480,
      tier2: 0,
      tier3: 0,
      pricing: { basis: "statutory", label: "例假：給一日工資" },
    })
  })

  it("讀出勤列失敗 → 退回存檔欄位（PATCH 不因顯示查詢失敗）", async () => {
    fake.injectError({ table: "attendance_days", action: "select", error: { message: "boom", code: "XX000" } })
    expect(await patchedDayOvertime(TENANT_ID, sheet(), oldDraftRow)).toEqual({ tier1: 480, tier2: 0, tier3: 0, fromStored: true })
  })
})

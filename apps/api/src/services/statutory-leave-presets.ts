/**
 * 法定假別內建（2026-12-24 業主：假別與計薪跟台灣最新法規連動，不要再讓管理員設定）。
 *
 * 資料來源是 @hr/rules statutory-leave-tw.ts（依生效日分版），這裡把它轉成 leave_types 的列、判斷哪些已存在。
 * 實際寫入在 services/statutory-leave-sync.ts：讀假別、跑薪資時自動補缺的，不需要管理員按按鈕。
 *
 * ── 冪等 ────────────────────────────────────────────────────────────
 *   • 租戶已有同 code、同名（去空白）、或 HR 已指定／明確對應到同一種法定假別的（@hr/rules statutoryLeaveKindOf）→ 視為已存在，
 *     不覆寫、不新增；停用的也算已存在，不會再建回來。名稱只是相近的公司自訂假不算，另列給 HR 指定（possibleStatutoryMatches）。
 *   • 泛用「喪假」→ 視為 8／6／3 日三項都已存在。
 *   • 寫入用 upsert(onConflict tenant_id,code, ignoreDuplicates)：同時觸發也不會重複。
 *   • 還沒生效的假別（育兒假 2027-01-01）到日期才建立。
 *
 * ── 扣薪比例 ─────────────────────────────────────────────────────────
 * 主檔存的是建立當下的法定比例；薪資一律依請假日取「公司設定與法定對員工有利者」（@hr/rules leavePortions），
 * 後台不能存得比法定差（worseThanStatutory）。
 */
import {
  STATUTORY_LEAVES,
  bereavementDaysOfName,
  isBereavementName,
  statutoryDeductRate,
  statutoryLeaveAvailable,
  statutoryLeaveDef,
  statutoryLeaveKindOf,
  statutoryLeaveVersion,
  suggestStatutoryKind,
  type StatutoryLeaveKind,
} from "@hr/rules"

export interface StatutoryLeavePreset {
  code: string
  name: string
  paid: boolean
  /** ESS「特殊假別」分類。 */
  special: boolean
  deductRate: number
  requiresAttachment: boolean
  /** 自動建立時只標 sick／menstrual；其他種類的 code 就是法定種類，不用另外標。 */
  statutoryKind: "sick" | "menstrual" | null
  rule: string
  law: string
  kind: StatutoryLeaveKind
}

/** asOf（YYYY-MM-DD）當天適用的法定假別；還沒生效的不列。 */
export function statutoryPresetsAt(asOf: string): StatutoryLeavePreset[] {
  return STATUTORY_LEAVES.filter((d) => statutoryLeaveAvailable(d.kind, asOf)).map((d) => {
    const v = statutoryLeaveVersion(d.kind, asOf)
    return {
      code: d.code,
      name: d.name,
      paid: v.deductRate < 1,
      special: d.special,
      deductRate: v.deductRate,
      requiresAttachment: d.requiresAttachment,
      statutoryKind: d.kind === "sick" || d.kind === "menstrual" ? d.kind : null,
      rule: v.rule,
      law: d.law,
      kind: d.kind,
    }
  })
}

export interface ExistingLeaveTypeLike {
  id: string
  code: string
  name: string
  paid?: boolean | null
  deduct_rate?: string | number | null
  statutory_kind?: string | null
  disabled_at?: string | null
}

export interface PresetPlanItem {
  code: string
  name: string
  deductRate: number
  paid: boolean
  special: boolean
  requiresAttachment: boolean
  rule: string
  law: string
  /** 已存在 → 既有假別的 id／名稱（不新增、不覆寫）。 */
  existing: { id: string; code: string; name: string; disabled: boolean } | null
  /** 既有假別是用「名稱／代碼相近」比對到的（不是同 code、同名）→ 預覽列為「疑似重複」，請業主確認。 */
  suspectedDuplicate?: boolean
  /** 附註（例如既有泛用「喪假」保留、不再拆 8/6/3 日）。 */
  note?: string
}

/** 既有假別的扣薪比例與法定給薪不符（只回報，不改；交給業主在 UI 改）。 */
export interface DeductRateIssue {
  id: string
  code: string
  name: string
  current: number
  expected: number
  law: string
}

const norm = (s: string | null | undefined) => (s ?? "").replace(/\s+/g, "")

/** 有效扣薪比例：deduct_rate 有值用它，否則 paid→0、unpaid→1（與 settlement.leaveDeductRate 同規則）。 */
export function effectiveRate(t: Pick<ExistingLeaveTypeLike, "paid" | "deduct_rate">): number {
  if (t.deduct_rate !== null && t.deduct_rate !== undefined && t.deduct_rate !== "") {
    const n = Number(t.deduct_rate)
    if (Number.isFinite(n)) return n
  }
  return t.paid === false ? 1 : 0
}

const isBereavementPreset = (code: string) => /^bereavement_[863]$/.test(code)

/** 看不出是哪一種親屬關係（8/6/3 日）的既有假別，例如公司自建的「喪假」。 */
function genericBereavement(existing: readonly ExistingLeaveTypeLike[]): ExistingLeaveTypeLike | null {
  return (
    existing.find((t) => {
      const n = norm(t.name)
      return !t.statutory_kind && isBereavementName(n) && !/^bereavement_[863]$/i.test(t.code.trim()) && bereavementDaysOfName(n) === null
    }) ?? null
  )
}

interface ExistingHit {
  type: ExistingLeaveTypeLike
  /** 用名稱／代碼相近比對到（不是同 code、同名）。 */
  fuzzy: boolean
  note?: string
}

function findExistingHit(preset: StatutoryLeavePreset, existing: readonly ExistingLeaveTypeLike[]): ExistingHit | null {
  const byCode = existing.find((t) => t.code.trim().toLowerCase() === preset.code)
  if (byCode) return { type: byCode, fuzzy: false }
  const byName = existing.find((t) => norm(t.name) === norm(preset.name))
  if (byName) return { type: byName, fuzzy: false }
  const similar = existing.find((t) => statutoryLeaveKindOf(t) === preset.kind)
  const generic = isBereavementPreset(preset.code) ? genericBereavement(existing) : null
  if (similar && similar !== generic) return { type: similar, fuzzy: true }
  // 泛用「喪假」：視為三項喪假都已存在（保留既有、不再新增 8/6/3 日三項）。
  if (generic) {
    return {
      type: generic,
      fuzzy: true,
      note: `既有「${generic.name}」將保留，如需分 8/6/3 日請自行改名或停用`,
    }
  }
  return null
}

/** 每個法定假別是否已存在；existing＝null 的會自動新增。 */
export function planStatutoryPresets(existing: readonly ExistingLeaveTypeLike[], asOf: string): PresetPlanItem[] {
  return statutoryPresetsAt(asOf).map((p) => {
    const hit = findExistingHit(p, existing)
    return {
      code: p.code,
      name: p.name,
      deductRate: p.deductRate,
      paid: p.paid,
      special: p.special,
      requiresAttachment: p.requiresAttachment,
      rule: p.rule,
      law: p.law,
      existing: hit ? { id: hit.type.id, code: hit.type.code, name: hit.type.name, disabled: !!hit.type.disabled_at } : null,
      ...(hit?.fuzzy ? { suspectedDuplicate: true } : {}),
      ...(hit?.note ? { note: hit.note } : {}),
    }
  })
}

/**
 * 既有假別的扣薪比例檢查：設定得比法定扣更多的 → 列出（薪資已自動改用法定，這裡只告知管理員）。
 */
export function auditDeductRates(existing: readonly ExistingLeaveTypeLike[], asOf: string): DeductRateIssue[] {
  const issues: DeductRateIssue[] = []
  for (const t of existing) {
    const worse = worseThanStatutory(t, asOf)
    if (worse) issues.push({ id: t.id, code: t.code, name: t.name, current: effectiveRate(t), expected: worse.expected, law: worse.law })
  }
  return issues
}

/** 這個假別的扣薪比例是否比 asOf 當天的法定（額度內、滿 6 個月）更不利；不是法定假別或沒有更差 → null。 */
export function worseThanStatutory(
  t: { code?: string | null; name?: string | null; statutory_kind?: string | null; paid?: boolean | null; deduct_rate?: string | number | null },
  asOf: string,
): { kind: StatutoryLeaveKind; expected: number; law: string } | null {
  const kind = statutoryLeaveKindOf(t)
  if (!kind) return null
  const expected = statutoryDeductRate(kind, asOf)
  return effectiveRate(t) > expected + 0.001 ? { kind, expected, law: statutoryLeaveDef(kind).law } : null
}

/** 公司自訂假別裡名稱可能相關、但系統不敢自動套用的 → 列給 HR 指定。停用的不列。 */
export function possibleStatutoryMatches(existing: readonly ExistingLeaveTypeLike[]): Array<{ id: string; code: string; name: string; suggested: StatutoryLeaveKind }> {
  return existing.flatMap((t) => {
    const suggested = t.disabled_at ? null : suggestStatutoryKind(t)
    return suggested ? [{ id: t.id, code: t.code, name: t.name, suggested }] : []
  })
}

/** 要寫的列（只含目前不存在的）。 */
export function presetRowsToInsert(
  tenantId: string,
  existing: readonly ExistingLeaveTypeLike[],
  asOf: string,
  withStatutoryKind: boolean,
): Record<string, unknown>[] {
  const presets = new Map(statutoryPresetsAt(asOf).map((p) => [p.code, p]))
  return planStatutoryPresets(existing, asOf)
    .filter((item) => item.existing == null)
    .map((item) => {
      const p = presets.get(item.code)!
      const row: Record<string, unknown> = {
        tenant_id: tenantId,
        code: p.code,
        name: p.name,
        paid: p.paid,
        special: p.special,
        deduct_rate: p.deductRate,
        requires_attachment: p.requiresAttachment,
      }
      if (withStatutoryKind) row.statutory_kind = p.statutoryKind
      return row
    })
}

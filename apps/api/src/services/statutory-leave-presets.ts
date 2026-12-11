/**
 * 法定假別一鍵補齊（2026-12-11 業主：「增加假別讓大家可以請喪假、家庭照顧假、公假、婚假；並查台灣勞基法有規定的假別補上系統；
 * 並根據勞基法把給薪規則也補上去」）。
 *
 * 後台「假別設定」頁的「一鍵補齊法定假別」按鈕：先 GET 預覽（列出將新增哪些、既有哪些已存在），業主確認後 POST 才寫入。
 * AI 不直接寫正式資料，資料列一律由業主自己按按鈕產生。
 *
 * ── 冪等 ────────────────────────────────────────────────────────────
 *   • 以 code 判斷：租戶已有同 code 的假別 → 不覆寫、不新增。
 *   • 名稱相同（去空白）也視為已存在（HR 手動建過、code 不同的情形，避免重複兩筆「婚假」）。
 *   • 語意相同也視為已存在：例如既有「家庭照顧假」code 是 option_xxx、名稱也不同 → 用 matches 規則比對。
 *   • 寫入用 upsert(onConflict tenant_id,code, ignoreDuplicates)：同時按兩次也不會重複或覆寫。
 *
 * ── 給薪（deductRate：0＝全薪、0.5＝半薪、1＝不給薪；薪資引擎 請假時數 × 時薪 × deductRate 扣款）──
 * 依據：勞動基準法 §38、§43、§50、§59；勞工請假規則 §2–§10（2026-01-01、2026-10-01 修正施行）；
 * 性別平等工作法 §14–§16、§20（2023-08-16 版；2026-12-02 修正公布、施行日未定的新制尚未生效）。
 *   • 婚假、喪假、公假、公傷病假、產檢假、陪產檢及陪產假、特休：工資照給 → 0。
 *   • 普通傷病假、生理假、安胎休養（併入住院傷病假）：一年 30 日內工資折半 → 0.5。
 *   • 事假、家庭照顧假（併入事假）、育嬰留職停薪：不給薪 → 1。
 *   • 產假、流產假（妊娠 3 個月以上 4 週，miscarriage_4w）：受僱滿 6 個月工資照給、未滿減半（勞基法 §50）。
 *     假別主檔設 0，年資未滿 6 個月的員工由 payroll-inputs 逐人改成 0.5（以產假起日判斷年資）。
 *   • 流產假（妊娠未滿 3 個月：1 週／5 日，miscarriage_short）：性平法只給假、法無給薪義務 → 預設 1（不給薪），公司可自訂。
 *   • 公傷病假：勞基法 §59 雇主按原領工資補償 → 0（不扣薪）。
 */

import { bereavementDaysOfName } from "./statutory-leave-cap.js"

export interface StatutoryLeavePreset {
  code: string
  name: string
  paid: boolean
  /** ESS「特殊假別」分類。 */
  special: boolean
  deductRate: number
  requiresAttachment: boolean
  /** 只有 DB CHECK 允許的值（sick／menstrual）；其他法定語意靠 code／名稱推斷（statutory-leave-cap）。 */
  statutoryKind: "sick" | "menstrual" | null
  /** 法定天數與條件（預覽與說明書用）。 */
  rule: string
  /** 法源。 */
  law: string
  /** 既有假別若符合這個規則，也視為已存在（名稱去空白後比對）。 */
  matches: (name: string, code: string) => boolean
}

const has = (re: RegExp) => (name: string) => re.test(name)

export const STATUTORY_LEAVE_PRESETS: readonly StatutoryLeavePreset[] = [
  {
    code: "annual",
    name: "特休",
    paid: true,
    special: false,
    deductRate: 0,
    requiresAttachment: false,
    statutoryKind: null,
    rule: "依年資 3～30 日，工資照給；年度終結未休發給工資",
    law: "勞基法 §38",
    matches: (n, c) => /^特休|特別休假|年假/.test(n) || /^(annual(_leave)?|pto)$/i.test(c),
  },
  {
    code: "sick",
    name: "病假",
    paid: true,
    special: false,
    deductRate: 0.5,
    requiresAttachment: true,
    statutoryKind: "sick",
    rule: "未住院一年 30 日；住院二年內合計 1 年；一年內 30 日內工資折半",
    law: "勞工請假規則 §4",
    matches: (n, c) => /^(普通)?(傷)?病假/.test(n) || /^sick$/i.test(c),
  },
  {
    code: "menstrual",
    name: "生理假",
    paid: true,
    special: true,
    deductRate: 0.5,
    requiresAttachment: false,
    statutoryKind: "menstrual",
    rule: "每月 1 日；全年 3 日內不併入病假，超過併入病假；均減半發給",
    law: "性別平等工作法 §14",
    matches: (n, c) => /生理假/.test(n) || /^menstrual/i.test(c),
  },
  {
    code: "personal",
    name: "事假",
    paid: false,
    special: false,
    deductRate: 1,
    requiresAttachment: false,
    statutoryKind: null,
    rule: "一年 14 日（含家庭照顧假），不給薪",
    law: "勞工請假規則 §7",
    matches: (n, c) => /^事假/.test(n) || /^personal(_leave)?$/i.test(c),
  },
  {
    code: "family_care",
    name: "家庭照顧假",
    paid: false,
    special: true,
    deductRate: 1,
    requiresAttachment: false,
    statutoryKind: null,
    rule: "一年 7 日，併入事假 14 日計算；可按小時請；不給薪、不得影響全勤與考績",
    law: "性別平等工作法 §20、勞工請假規則 §7",
    matches: (n, c) => /家庭照顧/.test(n) || /^family_care$/i.test(c),
  },
  {
    code: "marriage",
    name: "婚假",
    paid: true,
    special: true,
    deductRate: 0,
    requiresAttachment: true,
    statutoryKind: null,
    rule: "14 日（2026-10-01 起；之前 8 日），工資照給；結婚登記前 10 日起 3 個月內請畢",
    law: "勞工請假規則 §2",
    matches: (n, c) => /婚假/.test(n) || /^marriage(_leave)?$/i.test(c),
  },
  {
    code: "bereavement_8",
    name: "喪假（父母、養父母、繼父母、配偶）",
    paid: true,
    special: true,
    deductRate: 0,
    requiresAttachment: true,
    statutoryKind: null,
    rule: "8 日，工資照給",
    law: "勞工請假規則 §3 第 1 款",
    matches: (n, c) => /^bereavement_8$/i.test(c) || bereavementDaysOfName(n) === 8,
  },
  {
    code: "bereavement_6",
    name: "喪假（祖父母、子女、配偶之父母／養父母／繼父母）",
    paid: true,
    special: true,
    deductRate: 0,
    requiresAttachment: true,
    statutoryKind: null,
    rule: "6 日，工資照給",
    law: "勞工請假規則 §3 第 2 款",
    matches: (n, c) => /^bereavement_6$/i.test(c) || bereavementDaysOfName(n) === 6,
  },
  {
    code: "bereavement_3",
    name: "喪假（曾祖父母、兄弟姊妹、配偶之祖父母）",
    paid: true,
    special: true,
    deductRate: 0,
    requiresAttachment: true,
    statutoryKind: null,
    rule: "3 日，工資照給",
    law: "勞工請假規則 §3 第 3 款",
    matches: (n, c) => /^bereavement_3$/i.test(c) || bereavementDaysOfName(n) === 3,
  },
  {
    code: "official",
    name: "公假",
    paid: true,
    special: true,
    deductRate: 0,
    requiresAttachment: true,
    statutoryKind: null,
    rule: "依實際需要（兵役召集、依法令應出席之公務等），工資照給",
    law: "勞工請假規則 §8、§9",
    matches: (n, c) => /^公假/.test(n) || /^official(_leave)?$/i.test(c),
  },
  {
    code: "occupational_injury",
    name: "公傷病假",
    paid: true,
    special: true,
    deductRate: 0,
    requiresAttachment: true,
    statutoryKind: null,
    rule: "職業災害醫療期間依實際需要；雇主按原領工資補償",
    law: "勞工請假規則 §6、勞基法 §59",
    matches: (n, c) => /公傷/.test(n) || /^occupational_injury$/i.test(c),
  },
  {
    code: "maternity",
    name: "產假",
    paid: true,
    special: true,
    deductRate: 0,
    requiresAttachment: true,
    statutoryKind: null,
    rule: "分娩前後 8 週（依曆連續計算）；受僱滿 6 個月工資照給，未滿 6 個月減半",
    law: "勞基法 §50、性別平等工作法 §15",
    matches: (n, c) => /^產假|分娩/.test(n) || /^maternity(_leave)?$/i.test(c),
  },
  {
    code: "miscarriage_4w",
    name: "流產假（妊娠 3 個月以上）",
    paid: true,
    special: true,
    deductRate: 0,
    requiresAttachment: true,
    statutoryKind: null,
    rule: "妊娠 3 個月以上流產 4 週；工資比照產假（受僱滿 6 個月照給，未滿減半）",
    law: "勞基法 §50、性別平等工作法 §15",
    matches: (n, c) => /^miscarriage(_4w)?$/i.test(c) || (/流產/.test(n) && /3個月以上|三個月以上|4週|四週/.test(n)),
  },
  {
    code: "miscarriage_short",
    name: "流產假（妊娠未滿 3 個月）",
    paid: false,
    special: true,
    deductRate: 1,
    requiresAttachment: true,
    statutoryKind: null,
    rule: "妊娠 2～3 個月 1 週、未滿 2 個月 5 日；法無給薪義務，公司可自訂（預設不給薪，可改扣薪比例）",
    law: "性別平等工作法 §15",
    matches: (n, c) => /^miscarriage_short$/i.test(c) || (/流產/.test(n) && /未滿|1週|一週|5日|五日/.test(n)),
  },
  {
    code: "pregnancy_rest",
    name: "安胎休養",
    paid: true,
    special: true,
    deductRate: 0.5,
    requiresAttachment: true,
    statutoryKind: null,
    rule: "依醫囑，併入住院傷病假計算；一年 30 日內工資折半",
    law: "性別平等工作法 §15、勞工請假規則 §4",
    matches: (n, c) => /安胎/.test(n) || /^pregnancy_rest$/i.test(c),
  },
  {
    code: "prenatal",
    name: "產檢假",
    paid: true,
    special: true,
    deductRate: 0,
    requiresAttachment: true,
    statutoryKind: null,
    rule: "妊娠期間 7 日，可按半日或小時；工資照給",
    law: "性別平等工作法 §15",
    matches: (n, c) => /^產檢/.test(n) || /^prenatal(_leave)?$/i.test(c),
  },
  {
    code: "paternity",
    name: "陪產檢及陪產假",
    paid: true,
    special: true,
    deductRate: 0,
    requiresAttachment: true,
    statutoryKind: null,
    rule: "合計 7 日（陪產假須於分娩前後合計 15 日內請）；工資照給",
    law: "性別平等工作法 §15、施行細則 §7",
    matches: (n, c) => /陪產/.test(n) || /^paternity(_leave)?$/i.test(c),
  },
  {
    code: "parental",
    name: "育嬰假",
    paid: false,
    special: true,
    deductRate: 1,
    requiresAttachment: false,
    statutoryKind: null,
    rule: "育嬰留職停薪：子女滿 3 歲前最長 2 年，可以日申請（上限 30 日）；不給薪（另領就保育嬰留停津貼）",
    law: "性別平等工作法 §16",
    matches: (n, c) => /育嬰|育兒/.test(n) || /^(parental|childcare)(_leave)?$/i.test(c),
  },
]

export interface ExistingLeaveTypeLike {
  id: string
  code: string
  name: string
  paid?: boolean | null
  deduct_rate?: string | number | null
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
  existing: { id: string; code: string; name: string } | null
  /** 既有假別是用「名稱／代碼相近」比對到的（不是同 code、同名）→ 預覽列為「疑似重複」，請業主確認。 */
  suspectedDuplicate?: boolean
  /** 預覽附註（例如既有泛用「喪假」保留、不再拆 8/6/3 日）。 */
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
export function effectiveRate(t: ExistingLeaveTypeLike): number {
  if (t.deduct_rate !== null && t.deduct_rate !== undefined && t.deduct_rate !== "") {
    const n = Number(t.deduct_rate)
    if (Number.isFinite(n)) return n
  }
  return t.paid === false ? 1 : 0
}

const isBereavementPreset = (code: string) => /^bereavement_[863]$/.test(code)

/** 名稱含「喪假」、但看不出是哪一種親屬關係（8/6/3 日）的既有假別，例如公司自建的「喪假」。 */
function genericBereavement(existing: readonly ExistingLeaveTypeLike[]): ExistingLeaveTypeLike | null {
  return (
    existing.find((t) => {
      const n = norm(t.name)
      return /喪假/.test(n) && !/^bereavement_[863]$/i.test(t.code.trim()) && bereavementDaysOfName(n) === null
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
  const similar = existing.find((t) => preset.matches(norm(t.name), t.code.trim()))
  if (similar) return { type: similar, fuzzy: true }
  // 泛用「喪假」：視為三項喪假都已存在（保留既有、不再新增 8/6/3 日三項）。
  if (isBereavementPreset(preset.code)) {
    const generic = genericBereavement(existing)
    if (generic) {
      return {
        type: generic,
        fuzzy: true,
        note: `既有「${generic.name}」將保留，如需分 8/6/3 日請自行改名或停用`,
      }
    }
  }
  return null
}

function findExisting(preset: StatutoryLeavePreset, existing: readonly ExistingLeaveTypeLike[]): ExistingLeaveTypeLike | null {
  return findExistingHit(preset, existing)?.type ?? null
}

/** 預覽：每個法定假別是否已存在；existing＝null 的就是按下確認後會新增的。 */
export function planStatutoryPresets(existing: readonly ExistingLeaveTypeLike[]): PresetPlanItem[] {
  return STATUTORY_LEAVE_PRESETS.map((p) => {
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
      existing: hit ? { id: hit.type.id, code: hit.type.code, name: hit.type.name } : null,
      ...(hit?.fuzzy ? { suspectedDuplicate: true } : {}),
      ...(hit?.note ? { note: hit.note } : {}),
    }
  })
}

/**
 * 既有假別的扣薪比例檢查：對到法定假別（同 findExisting 規則）且有效比例 ≠ 法定比例 → 列出。
 * 例外：產假／流產假設 0.5 也算合法下限以外的錯（主檔應設 0，年資未滿 6 個月由薪資逐人減半）。
 * 比法定更優（扣得比法定少，例如事假設 0）屬勞資約定較優，不列。
 */
export function auditDeductRates(existing: readonly ExistingLeaveTypeLike[]): DeductRateIssue[] {
  const issues: DeductRateIssue[] = []
  for (const t of existing) {
    const preset = STATUTORY_LEAVE_PRESETS.find((p) => findExisting(p, [t]) != null)
    if (!preset) continue
    const current = effectiveRate(t)
    if (current > preset.deductRate + 0.001) {
      issues.push({ id: t.id, code: t.code, name: t.name, current, expected: preset.deductRate, law: preset.law })
    }
  }
  return issues
}

/** POST 要寫的列（只含 codes 裡、且目前仍不存在的）。 */
export function presetRowsToInsert(
  tenantId: string,
  existing: readonly ExistingLeaveTypeLike[],
  codes: readonly string[] | undefined,
  withStatutoryKind: boolean,
): Record<string, unknown>[] {
  const wanted = codes ? new Set(codes) : null
  return planStatutoryPresets(existing)
    .filter((item) => item.existing == null && (!wanted || wanted.has(item.code)))
    .map((item) => {
      const p = STATUTORY_LEAVE_PRESETS.find((x) => x.code === item.code)!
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

/* ─────────────── 產假／流產假：年資未滿 6 個月減半（勞基法 §50）─────────────── */

/** 產假／流產假（勞基法 §50 的停止工作期間）。名稱「陪產」「產檢」不算；未滿 3 個月的流產假（miscarriage_short）不算。 */
export function isMaternityLeaveType(t: { code?: string | null; name?: string | null }): boolean {
  const name = norm(t.name)
  const code = (t.code ?? "").trim()
  if (/陪產|產檢/.test(name)) return false
  if (/^miscarriage_short$/i.test(code)) return false
  return /^產假|分娩|流產/.test(name) || /^(maternity(_leave)?|miscarriage(_4w)?)$/i.test(code)
}

/**
 * 年資是否未滿 6 個月（勞基法 §50「受僱工作在六個月以上者，停止工作期間工資照給；未滿六個月者減半發給」）。
 * asOf＝產假起日（YYYY-MM-DD）；呼叫端讀不到請假起日時退回傳該期最後一天（只可能多給、不會少給）。
 * hireDate 缺 → false（不減半）。
 */
export function underSixMonths(hireDate: string | null | undefined, asOf: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(hireDate ?? "")
  if (!m) return false
  let y = Number(m[1])
  let mo = Number(m[2]) + 6
  if (mo > 12) {
    mo -= 12
    y += 1
  }
  const d = Math.min(Number(m[3]), new Date(Date.UTC(y, mo, 0)).getUTCDate())
  const sixMonths = `${y}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}`
  return asOf < sixMonths
}

/**
 * 某員工本期的假別扣薪比例：未滿 6 個月年資 → 產假／流產假的 code 改成 max(原比例, 0.5)；否則原表。
 * 回傳新 Map（不改原表）；不需要改時回傳原表本身。
 */
export function deductRatesForEmployee(
  base: Map<string, number>,
  maternityCodes: ReadonlySet<string>,
  hireDate: string | null | undefined,
  asOf: string,
): Map<string, number> {
  if (maternityCodes.size === 0 || !underSixMonths(hireDate, asOf)) return base
  const out = new Map(base)
  for (const code of maternityCodes) out.set(code, Math.max(out.get(code) ?? 0, 0.5))
  return out
}

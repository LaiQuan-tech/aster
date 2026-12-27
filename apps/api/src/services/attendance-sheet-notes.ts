import {
  resolveDefaultLunch,
  resolveFixedHolidayPay,
  resolveFlexWindow,
  resolveExcelCalcAppliesTo,
  resolveHourlyDailyRounding,
  resolveHourlyIgnoreFlexStartCutoff,
  resolveHourlyLunchDeductMode,
  resolveHourlyWageDivisor,
  resolveOvertimeBasis,
  resolveOvertimeBeyondCap,
  resolveOvertimeDailyCapMinutes,
  resolveOvertimeIncludeAttendanceBonus,
  resolveOvertimeMealBreak,
  resolveOvertimeMonthlyAlertHours,
  resolveOvertimeMonthlyCapHours,
  resolveOvertimeRounding,
  resolveOvertimeRule,
  resolvePayrollGates,
  resolveRegularLeavePay,
  type OvertimeWhen,
  type RuleConfig,
} from "@hr/rules"

/**
 * 月表欄名與表頭說明（2026-12-11 業主：欄名統一「前2小時／超過2小時／超過8小時」；後台表頭 ⓘ 說明）。
 *
 * 純函式、只讀規則參數產生文字，不參與任何計算。每段文字對應的計算位置：
 *   • 起／迄：attendance-sheets derivePunchFacts（跨午夜的一對卡歸上班那天）
 *   • 時數／遲到／早退：@hr/rules worktime-engine computeAttendanceDay（午休、彈性上班）
 *   • 加班分鐘：worktime-engine applyOvertimePipeline（晚餐扣除 → 取整 → 最低分鐘 → 保底）
 *   • 三欄分段：attendance-sheets sheetOvertimeTiers（＝payroll-engine 選中的計價段）
 *   • 超額：attendance-sheets allocateBeyondCap ＋ capCountableMinutes
 *   • 月累計警示：attendance-sheets overtimeMonthlyAlert（規則 monthlyAlertHours，與月級提醒異常同一組門檻）
 *   • 加班費三格：attendance-sheets otPayByTierFromDays；時薪：payroll-engine resolveHourlyWage／resolveOvertimeHourlyBase
 */

/** 小時數字的顯示（整數不帶小數，其餘最多兩位）。 */
function h(n: number): string {
  return String(Math.round(n * 100) / 100)
}

/**
 * 倍率照規則存的值完整顯示（＝引擎計算用的數字，業主可照著驗算）；接近「整數又 1/3、2/3」時
 * 附上分數（舊規則存的六位數才會），例 1.666667 → 「×1.666667（1又2/3）」、2.666667 → 「×2.666667（2又2/3）」。
 */
export function x(m: number): string {
  const whole = Math.floor(m)
  const frac = m - whole
  for (const k of [1, 2]) {
    if (Math.abs(frac - k / 3) < 1e-5) return `×${String(m)}（${whole > 0 ? `${whole}又` : ""}${k}/3）`
  }
  return `×${String(m)}`
}

function hm(minutes: number): string {
  const hh = Math.floor(minutes / 60)
  const mm = minutes % 60
  return `${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}`
}

function addHm(start: string, minutes: number): string {
  const [hh, mm] = start.split(":").map(Number)
  return hm(hh * 60 + mm + minutes)
}

/**
 * 三個加班欄的欄名，依平日加班規則的 tiers 段位產生：第 1 段上限 N、第 2 段上限 M →
 * 「前N小時／超過N小時／超過M小時」（預設規則 2／8 → 前2小時／超過2小時／超過8小時）。
 * 規則沒有 tiers（單一倍率）→ 「加班」，後兩欄「—」；平日只有兩段時，第三欄界線取休息日第二段上限，
 * 休息日也沒有 → 「—」。
 */
export function otTierLabelsFor(rules: RuleConfig): [string, string, string] {
  const tiers: ReadonlyArray<{ uptoHours?: number; multiplier: number }> =
    rules.overtime.rules.find((r) => r.when === "weekday_ot")?.tiers ?? []
  const first = tiers[0]?.uptoHours
  if (first == null) return ["加班", "—", "—"]
  // 平日規則只有兩段（新租戶法定整套：前 2h ×1.334、之後 ×1.667）時，第三欄的界線取休息日規則
  // 第二段的上限（休息日第 9 小時起 ×2.67 落在第三欄）——前提是兩條規則第一段的界線相同。
  const restTiers = rules.overtime.rules.find((r) => r.when === "rest_day")?.tiers ?? []
  const second = tiers[1]?.uptoHours ?? (restTiers[0]?.uptoHours === first ? restTiers[1]?.uptoHours : undefined)
  return [
    `前${h(first)}小時`,
    tiers.length >= 2 ? `超過${h(first)}小時` : "—",
    second != null ? `超過${h(second)}小時` : "—",
  ]
}

/**
 * 三個加班欄各自的倍率（與 otTierLabelsFor 同一套對應）：平日規則各段倍率；平日只有兩段時第三欄取休息日第三段
 *（前提同欄名：兩條規則第一段界線相同）。規則沒有 tiers → [單一倍率, null, null]。出勤表表尾「加班時薪 ×倍率」用。
 */
export function otTierMultipliersFor(rules: RuleConfig): [number | null, number | null, number | null] {
  const weekday = rules.overtime.rules.find((r) => r.when === "weekday_ot")
  const tiers: ReadonlyArray<{ uptoHours?: number; multiplier: number }> = weekday?.tiers ?? []
  if (tiers.length === 0) return [weekday?.multiplier ?? null, null, null]
  const restTiers = rules.overtime.rules.find((r) => r.when === "rest_day")?.tiers ?? []
  const third = tiers[2]?.multiplier ?? (restTiers[0]?.uptoHours === tiers[0]?.uptoHours ? restTiers[2]?.multiplier : undefined)
  return [tiers[0].multiplier, tiers[1]?.multiplier ?? null, third ?? null]
}

/** 出勤表表尾費率列：「時段標題｜時薪×倍率」。 */
export interface StatementRateRow {
  label: string
  multiplier: number
}

/** 月薪制出勤表表尾「加班時薪」三列：前2小時／超過2小時／超過8小時 × 規則倍率（欄名「—」或沒有倍率的段略過）。 */
export function monthlyStatementRateRows(rules: RuleConfig): StatementRateRow[] {
  const labels = otTierLabelsFor(rules)
  const mults = otTierMultipliersFor(rules)
  const out: StatementRateRow[] = []
  labels.forEach((label, i) => {
    const m = mults[i]
    if (label !== "—" && m != null) out.push({ label, multiplier: m })
  })
  return out
}

/** 勞基法第 32 條：正常工時連同延長工時一日不得超過 12 小時（時薪制出勤統計表欄名的上限）。 */
const DAILY_MAX_HOURS = 12

/**
 * 時薪制出勤統計表（業主時薪 Excel 版型）的三個時數欄：「1-8」（正常工時）、「9-10」（平日加班第 1 段）、
 * 「11-12」（第 2 段），欄名由每日正常工時與平日加班段位換算（8h、段位 2／8 → 1-8／9-10／11-12，一日上限 12 小時）；
 * 費率＝時薪 × [1, 第 1 段倍率, 第 2 段倍率]。規則沒有 tiers → 第 1 段＝單一倍率、第 2 段 null。
 */
export function hourlyStatementColumnsFor(rules: RuleConfig): { labels: [string, string, string]; multipliers: [number, number | null, number | null] } {
  const reg = rules.payroll.dailyRegularHours
  const weekday = rules.overtime.rules.find((r) => r.when === "weekday_ot")
  const tiers: ReadonlyArray<{ uptoHours?: number; multiplier: number }> = weekday?.tiers ?? []
  const first = tiers[0]?.uptoHours
  const span = (a: number, b: number) => (b > a ? `${h(a)}-${h(b)}` : h(a))
  if (first == null) {
    return { labels: [`1-${h(reg)}`, span(reg + 1, DAILY_MAX_HOURS), "—"], multipliers: [1, weekday?.multiplier ?? null, null] }
  }
  const firstEnd = Math.min(reg + first, DAILY_MAX_HOURS)
  const secondUpto = tiers[1]?.uptoHours
  const secondEnd = Math.min(secondUpto != null ? reg + secondUpto : DAILY_MAX_HOURS, DAILY_MAX_HOURS)
  return {
    labels: [`1-${h(reg)}`, span(reg + 1, firstEnd), tiers.length >= 2 && firstEnd < DAILY_MAX_HOURS ? span(firstEnd + 1, secondEnd) : "—"],
    multipliers: [1, tiers[0].multiplier, tiers[1]?.multiplier ?? null],
  }
}

/**
 * 舊版欄名（快照裡的「≤2h／3-8h／9-12h」）換成新的欄名格式；看不懂的原樣回傳。第一欄若轉換後仍不是
 * 「前…」或「加班…」（表頭已拿掉「加班」前綴），補回「加班」前綴，避免表頭只剩「≤1.5h」這類看不出是加班的字。
 * 前端 lib/attendance-sheets-api.ts 有同一份實作（核准快照歷史直接讀快照 JSON）。
 */
export function modernizeOtTierLabels(labels: readonly string[] | undefined): string[] | undefined {
  if (!labels) return labels
  const out = labels.map((label) => label)
  const firstMatch = /^≤(\d+(?:\.\d+)?)h$/.exec(labels[0] ?? "")
  if (firstMatch) out[0] = `前${firstMatch[1]}小時`
  for (let i = 1; i < labels.length; i += 1) {
    const m = /^(\d+(?:\.\d+)?)-(\d+(?:\.\d+)?)h$/.exec(labels[i] ?? "")
    if (m) {
      // 「3-8h」的前一段上限＝3−1＝2（舊欄名的起點是前一段上限＋1）。
      const prevUpto = Number(m[1]) - 1
      out[i] = `超過${h(prevUpto)}小時`
    }
  }
  if (out[0] && !out[0].startsWith("前") && !out[0].startsWith("加班") && out[0] !== "—") out[0] = `加班${out[0]}`
  return out
}

/** 一條加班規則在「第 slot 欄」的時數範圍與倍率文字（slot 2 含第三段以後）。null＝這條規則沒有落在該欄的時數。 */
function ruleSlotText(
  rule: NonNullable<ReturnType<typeof resolveOvertimeRule>>,
  slot: 0 | 1 | 2,
  flatHourly: number | undefined,
): string | null {
  // 每段後面接的計價文字：一般＝倍率；固定時薪制＝「× 固定時薪 N 元」（引擎不套倍率，照同一套段位切欄）；
  // 整條轉補休＝只切欄、不發現金（引擎 compTime：時數全數轉補休）。
  const priceText = (multiplier: number) =>
    rule.compTime ? "轉補休、不發現金" : flatHourly !== undefined ? `× 固定時薪 ${h(flatHourly)} 元（不套倍率）` : x(multiplier)
  const tiers = rule.tiers ?? []
  if (tiers.length === 0) return slot === 0 ? `全部 ${priceText(rule.multiplier)}` : null
  const parts: string[] = []
  let prev = 0
  tiers.forEach((tier, idx) => {
    const target = Math.min(idx, 2)
    const upto = tier.uptoHours
    if (target === slot) {
      const range =
        idx === 0
          ? upto != null
            ? `前${h(upto)}小時`
            : "全部"
          : upto != null
            ? // 整數界線寫成「第 3–8 小時」（第 2 小時之後到第 8 小時）；非整數寫成「超過 a 至 b 小時」。
              Number.isInteger(prev)
              ? `第${h(prev + 1)}–${h(upto)}小時`
              : `超過${h(prev)}至${h(upto)}小時`
            : `超過${h(prev)}小時`
      parts.push(`${range} ${priceText(tier.multiplier)}`)
    }
    if (upto != null) prev = upto
  })
  return parts.length > 0 ? parts.join("、") : null
}

const DAY_RULES: Array<{ when: OvertimeWhen; name: string }> = [
  { when: "weekday_ot", name: "平日" },
  { when: "rest_day", name: "休息日" },
  { when: "fixed_holiday", name: "國定假日／特休出勤" },
  { when: "regular_leave", name: "例假" },
]

/** 欄位說明的鍵（前端依鍵掛在對應表頭／卡片）。 */
export type SheetColumnNoteKey =
  | "firstIn"
  | "lastOut"
  | "workedHours"
  | "late"
  | "leave"
  | "otTier1"
  | "otTier2"
  | "otTier3"
  | "beyondCap"
  | "dinner"
  | "anomalies"
  | "attendanceDays"
  | "workedTotal"
  | "outingTotal"
  | "lateTotal"
  | "leaveTotal"
  | "otTotal"
  | "beyondCapTotal"
  | "monthlyAlert"
  | "otPayTier1"
  | "otPayTier2"
  | "otPayTier3"
  | "hourlyWage"
  | "overtimeHourlyBase"

export type SheetColumnNotes = Record<SheetColumnNoteKey, string>

/** 月表各欄的「計算備註＋計算邏輯」，依該租戶（該月份生效）的規則參數產生。 */
export function sheetColumnNotes(rules: RuleConfig): SheetColumnNotes {
  const labels = otTierLabelsFor(rules)
  const regularH = rules.payroll.dailyRegularHours
  const basis = resolveOvertimeBasis(rules)
  const regularText = basis === "shift" ? "當天班表的淨工時（沒排班照每日正常工時 " + h(regularH) + " 小時）" : `每日正常工時 ${h(regularH)} 小時`
  const lunch = resolveDefaultLunch(rules)
  const lunchText = `${lunch.start}–${addHm(lunch.start, lunch.minutes)}`
  const flex = resolveFlexWindow(rules)
  const flexText = flex
    ? `彈性上班 ${flex.startFrom}–${flex.startUntil}${flex.effectiveFrom ? `（${flex.effectiveFrom} 起）` : ""}：${flex.startFrom} 前的打卡不計工時、${flex.startUntil} 後到算遲到、應做滿 ${h(flex.workMinutes / 60)} 小時`
    : "未啟用彈性上班"
  const rounding = resolveOvertimeRounding(rules)
  const modeText = rounding.mode === "floor" ? "無條件捨去" : rounding.mode === "ceil" ? "無條件進位" : "四捨五入"
  const roundingText =
    rounding.unitMinutes <= 1
      ? `照分鐘計${rounding.minimumMinutes > 0 ? `，未滿 ${rounding.minimumMinutes} 分不計` : ""}`
      : `以 ${rounding.unitMinutes} 分為單位${modeText}${rounding.minimumMinutes > 0 ? `，未滿 ${rounding.minimumMinutes} 分不計` : ""}`
  const meal = resolveOvertimeMealBreak(rules)
  const mealText = !meal
    ? "不扣晚餐"
    : meal.mode === "opt_in"
      ? meal.afterMinutes > 0
        ? `有勾選晚餐、且延長工時超過 ${meal.afterMinutes} 分時扣 ${meal.deductMinutes} 分`
        : `有勾選晚餐才扣 ${meal.deductMinutes} 分`
      : `延長工時超過 ${meal.afterMinutes} 分自動扣晚餐 ${meal.deductMinutes} 分`
  const flatHourly = rules.payroll.overtimeFlatHourly
  const regularLeavePay = resolveRegularLeavePay(rules)
  const fixedHolidayPay = resolveFixedHolidayPay(rules)
  const capHours = resolveOvertimeMonthlyCapHours(rules)
  const beyondMode = resolveOvertimeBeyondCap(rules)
  const dailyCapH = resolveOvertimeDailyCapMinutes(rules) / 60
  const alertHours = resolveOvertimeMonthlyAlertHours(rules)
  const divisor = resolveHourlyWageDivisor(rules)
  const gates = resolvePayrollGates(rules)

  // 保底只列有設定（>0）的日別；沒設規則或沒有保底的日別不出現「保底 0 小時」。
  const minCharges = (
    [
      { when: "fixed_holiday", name: "國定假日／特休出勤" },
      { when: "regular_leave", name: "例假" },
    ] as const
  )
    .map(({ when, name }) => ({ name, hours: resolveOvertimeRule(rules, when)?.minChargeHours ?? 0 }))
    .filter((m) => m.hours > 0)
  const pipelineText =
    `加班分鐘：平日＝當天工時超過${regularText}的部分；休息日／例假／國定假日／特休出勤＝當天全部工時。` +
    `再依序：晚餐（${mealText}）→ 取整（${roundingText}）` +
    (minCharges.length > 0
      ? `→ 保底（${minCharges.map((m) => `${m.name}做不滿 ${h(m.hours)} 小時以 ${h(m.hours)} 小時計`).join("、")}）。`
      : "。")

  const choiceTexts: string[] = []
  if (regularLeavePay === "max_rest_day")
    choiceTexts.push("例假出勤取「法定加發一日」與「休息日分段（照實際時數）」金額較高者，選中休息日分段時三欄照休息日分段切、標「依休息日分段計價」")
  if (fixedHolidayPay === "max_weekday")
    choiceTexts.push("國定假日出勤取「法定做 1 給 8」與「平日加班分段（照實際時數）」金額較高者，選中平日分段時三欄照平日分段切、標「依平日加班分段計價」")

  const tierNote = (slot: 0 | 1 | 2): string => {
    const head =
      slot === 0
        ? `${labels[0]}：當天加班的第一段（每日各自計算，不跨日累計）。`
        : slot === 1
          ? `${labels[1]}：當天加班超過第一段的部分（每日各自計算，不跨日累計）。`
          : `${labels[2]}：當天加班超過第二段的部分（每日各自計算，不跨日累計）。`
    const perDay = DAY_RULES.map(({ when, name }) => {
      const rule = resolveOvertimeRule(rules, when)
      if (!rule) return slot === 0 ? `${name}未設定加班規則（不計加班費）` : null
      const text = ruleSlotText(rule, slot, flatHourly)
      return text ? `${name} ${text}` : null
    }).filter((t): t is string => !!t)
    const alt: string[] = []
    if (regularLeavePay === "max_rest_day") {
      const rest = resolveOvertimeRule(rules, "rest_day")
      const t = rest && !rest.compTime ? ruleSlotText(rest, slot, flatHourly) : null
      if (t) alt.push(`例假若依休息日分段計價：${t}`)
    }
    if (fixedHolidayPay === "max_weekday") {
      const wk = resolveOvertimeRule(rules, "weekday_ot")
      const t = wk && !wk.compTime ? ruleSlotText(wk, slot, flatHourly) : null
      if (t) alt.push(`國定假日若依平日加班分段計價：${t}`)
    }
    return `${head}${perDay.length > 0 ? perDay.join("；") + "。" : "沒有任何日別落在這一欄。"}${alt.length > 0 ? alt.join("；") + "，也歸此欄。" : ""}`
  }

  const capText =
    capHours > 0
      ? `月加班上限 ${h(capHours)} 小時（平日、休息日全計；國定假日、特休出勤只計 ${h(regularH)} 小時以外；例假不計）。依日期順序累計，超過上限的分鐘歸到最後那幾天。` +
        (beyondMode === "settle_separately" ? "這些時數不計入薪資單加班費，改列「加班超額另計」另行給付。" : "僅提示，照常計入薪資單加班費。")
      : "未設定月加班上限。"

  // 時薪制出勤口徑／本俸取整（2026-12-11；只對時薪制員工生效）。
  const hourlyRounding = resolveHourlyDailyRounding(rules)
  const hourlyWorkedParts: string[] = []
  if (resolveHourlyLunchDeductMode(rules) === "full_span_only")
    hourlyWorkedParts.push(`午休只在整段跨過 ${lunchText} 時扣 ${h(lunch.minutes)} 分，沒跨過整段（例中午 12:07 下班）不扣`)
  if (flex && resolveHourlyIgnoreFlexStartCutoff(rules)) hourlyWorkedParts.push(`${flex.startFrom} 前的打卡照實計入工時（午休照扣）`)
  const scopeText = resolveExcelCalcAppliesTo(rules) === "all" ? "全部員工" : "時薪制員工"
  const hourlyWorkedText = hourlyWorkedParts.length > 0 ? `${scopeText}：${hourlyWorkedParts.join("；")}。` : ""
  const roundingModeText = (m: "floor" | "ceil" | "round") => (m === "floor" ? "無條件捨去" : m === "ceil" ? "無條件進位" : "四捨五入")
  const hourlyBaseText = hourlyRounding
    ? `時薪制本俸＝逐日正常工時（當天工時扣掉加班分鐘後，以 ${hourlyRounding.unitMinutes} 分為單位${roundingModeText(hourlyRounding.mode)}，每天最多 ${h(regularH)} 小時）合計 × 時薪；加班另依加班規則計。`
    : "時薪制本俸＝逐日正常工時（當天工時扣掉加班分鐘，照分鐘計）合計 × 時薪；加班另依加班規則計。"
  const hourlyText = `基準時薪：員工有設定時薪就用設定值；月薪制＝本薪 ÷ ${h(divisor)}。請假扣款、遲到早退扣款用這個時薪。${hourlyBaseText}`
  const extras = `計入加班基數的固定津貼${resolveOvertimeIncludeAttendanceBonus(rules) ? "＋當月全勤獎金淨額" : ""}`
  const otBaseText =
    `加班時薪基數：月薪制且有${extras}時，沒設定時薪＝(本薪＋${extras}) ÷ ${h(divisor)}；` +
    `有設定時薪＝時薪＋(${extras}) ÷ ${h(divisor)}；沒有這些津貼＝基準時薪。時薪制／日薪制同基準時薪。` +
    "加班費與夜間加給用這個基數（四捨五入到小數 4 位）。"
  const compTimeDays = DAY_RULES.filter(({ when }) => resolveOvertimeRule(rules, when)?.compTime).map(({ name }) => name)
  const payTierNote = (slot: 0 | 1 | 2) =>
    `加班費 ${labels[slot]}：逐日把落在「${labels[slot]}」欄的時數` +
    (flatHourly !== undefined
      ? ` × 固定時薪 ${h(flatHourly)} 元（不套倍率）加總`
      : ` × 加班時薪基數 × 該段倍率加總`) +
    `${choiceTexts.length > 0 ? "（例假／國定假日取高者時照選中的分段歸格）" : ""}；個別申請轉補休的時數從最低倍率段先扣、不計錢。` +
    (compTimeDays.length > 0 ? `${compTimeDays.join("、")}整天轉補休，不計入這一格。` : "") +
    (slot === 2 ? "三格各自四捨五入到元以下兩位，與薪資單加班費的尾差放在這一格，三格合計＝薪資單加班費。" : "")

  return {
    firstIn: "起：當天第一張上班卡的時間。跨午夜的一對卡歸在上班那天；只有一張卡時照樣顯示（待確認欄會標缺卡）。",
    lastOut: "迄：當天最後一張下班卡的時間（跨午夜時是隔天的時間）。",
    workedHours: `時數：上班卡到下班卡的在班時間，扣午休（未排班工作日預設 ${lunchText} 的重疊部分；有排班依班表午休；休息日／例假／國定假日未排班不扣午休）與打卡的休息段。${flexText}。${hourlyWorkedText}`,
    late: `遲到：應上班時間（班表上班時間；彈性上班為 ${flex ? flex.startUntil : "—"}）到第一張上班卡（秒數捨去）之間的分鐘，已核准請假與午休時段不算。`,
    leave: "請假：當天已核准假單覆蓋的時數，後面列出假別。",
    otTier1: `${tierNote(0)}${pipelineText}${choiceTexts.length > 0 ? choiceTexts.join("；") + "。" : ""}`,
    otTier2: tierNote(1),
    otTier3: tierNote(2),
    beyondCap: `超額（另計）：${capText}`,
    dinner: `晚餐：${mealText}（從加班分鐘扣）。`,
    anomalies:
      `待確認：系統自動檢查缺卡、遲到、早退、單日加班超過 ${h(dailyCapH)} 小時、單日總工時超過 12 小時、` +
      `月加班達 ${alertHours.map(h).join("／")} 小時提醒、超過月上限、例假出勤、特休出勤、七休一等。` +
      (gates.requireAnomalyAck ? "待確認項目要填說明才能跑薪資。" : "待確認項目建議填寫說明。"),
    attendanceDays: "出勤天數：當月有工時或有在家工作的天數。",
    workedTotal: "出勤工時：逐日「時數」加總。",
    outingTotal: "外出時數：逐日外出時數加總。",
    lateTotal: "遲到：逐日遲到分鐘加總。全勤獎金依遲到累計扣款（老闆決定「不影響全勤」的遲到不累計）。",
    leaveTotal: "請假合計：逐日請假時數加總，依假別分列。",
    otTotal: `加班合計：三欄（${labels.join("／")}）各自加總；總計＝逐日有效加班分鐘（人工覆寫後的值）加總。例假／國定假日選中分段計價時，三欄合計可能小於總計（保底時數不分欄）。`,
    beyondCapTotal: `超額（另行給付）：${capText}`,
    monthlyAlert: `月累計加班提醒：當月延長工時（例假、國定假日、特休出勤只計 ${h(regularH)} 小時以外；未核准的加班也照實際工時計）累計達 ${alertHours.map(h).join("／")} 小時時顯示對應等級（與待確認欄的月加班提醒同一組門檻${alertHours.some((t) => t >= 46) ? "；46 小時＝勞基法單月上限" : ""}）。`,
    otPayTier1: payTierNote(0),
    otPayTier2: payTierNote(1),
    otPayTier3: payTierNote(2),
    hourlyWage: hourlyText,
    overtimeHourlyBase: otBaseText,
  }
}

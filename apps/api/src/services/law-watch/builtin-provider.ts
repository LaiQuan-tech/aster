import type { BuiltinSourceVersion, BuiltinStatutoryInfo, StatutoryVersionProvider } from "./builtin.js"

/**
 * 依 @hr/rules 的內建法定數值產生「系統內建版本」資訊（純函式，資料由 app.ts 傳入；接法見 app.ts）。
 * 這裡只列需要的欄位，直接傳 STATUTORY_TW、DEFAULT_PENSION_WAGE_BRACKETS、STATUTORY_LEAVES 即可。
 */
export interface BuiltinRulesData {
  /** 勞健保各版（statutory-tw STATUTORY_TW）。 */
  insurance: readonly { effectiveFrom: string; pending: readonly string[] }[]
  /** 勞退月提繳分級表各版（pension-wage-levels DEFAULT_PENSION_WAGE_BRACKETS）。 */
  pension: readonly { effectiveFrom: string }[]
  /** 法定假別（statutory-leave-tw STATUTORY_LEAVES）。 */
  leaves: readonly { kind: string; law: string; versions: readonly { from: string }[] }[]
}

const INSURANCE_LAWS = ["moj_N0050001", "moj_N0050021", "moj_L0060001"]
/** 會出現「待正式公告」項目的來源。 */
const AWAITING_KEYS = ["nhi_bracket_table", "nhi_premium_table", "bli_labor_brackets", "bli_news", "mol_news"]
/** 假別的 law 文字 → 來源。 */
const LEAVE_LAWS: Array<[RegExp, string]> = [
  [/勞工請假規則/, "moj_N0030006"],
  [/性別平等工作法/, "moj_N0030014"],
  [/性別平等工作法.*施行細則/, "moj_N0030015"],
  [/勞動基準法/, "moj_N0030001"],
]
const NHI_CONFIRM = "健保署網站 https://www.nhi.gov.tw/ 拒絕自動存取，系統改看健保署開放資料，上架可能比公告晚"
/** 待公告項目的說明文字 → 官方標題、人工確認的說明。 */
const PENDING_TITLES: Array<[RegExp, RegExp, string?]> = [
  [/健保費率/, /健保費負擔金額表/, `健保費率與平均眷口數：${NHI_CONFIRM}`],
  [/健保投保金額分級表/, /全民健康保險投保金額分級表/, `健保投保金額分級表：${NHI_CONFIRM}`],
  [
    /就業保險投保薪資分級表/,
    /就業保險投保薪資分級表/,
    "就業保險投保薪資分級表：116 年首次訂定，沒有固定的公告頁面，系統只能從勞保局最新消息與勞動部新聞稿的標題偵測，請到 https://www.bli.gov.tw/0000009.html 查看",
  ],
  [/(?:勞保|勞工保險)投保薪資分級表/, /勞工保險投保薪資分級表/],
  [/最低工資/, /「最低工資」/],
]
const ALWAYS = "1900-01-01"

const newest = (dates: string[]) => dates.reduce((max, d) => (d > max ? d : max), "")
const literal = (text: string) => new RegExp(text.replace(/[（(].*$/, "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))

export function builtinStatutoryInfo({ insurance, pension, leaves }: BuiltinRulesData): BuiltinStatutoryInfo {
  const bySource: Record<string, BuiltinSourceVersion> = {}
  const version = (from: string): BuiltinSourceVersion => ({ label: `${from} 起適用` })

  const insuranceFrom = newest(insurance.map((v) => v.effectiveFrom))
  if (insuranceFrom) {
    for (const key of INSURANCE_LAWS) bySource[key] = { ...version(insuranceFrom), amendedOn: insuranceFrom }
    for (const key of ["bli_labor_brackets", "bli_labor_premiums", "mol_minimum_wage", "nhi_bracket_table", "nhi_premium_table"]) bySource[key] = { ...version(insuranceFrom), effectiveFrom: insuranceFrom }
  }
  const pensionFrom = newest(pension.map((v) => v.effectiveFrom))
  if (pensionFrom) bySource.bli_pension_brackets = { ...version(pensionFrom), effectiveFrom: pensionFrom }

  const leaveFrom = new Map<string, string>()
  for (const leave of leaves) {
    const from = newest(leave.versions.map((v) => v.from))
    const keys = LEAVE_LAWS.filter(([re]) => re.test(leave.law)).map(([, key]) => key)
    if (leave.kind === "parental") keys.push("moj_N0030018")
    for (const key of keys) leaveFrom.set(key, newest([leaveFrom.get(key) ?? "", from]))
  }
  // 只有「一直都有」的版本＝沒有可比的日期，只顯示、不判斷新舊。
  for (const [key, from] of leaveFrom) bySource[key] = from > ALWAYS ? { ...version(from), amendedOn: from } : { label: "現行規定（未標示版本日期）" }

  const pending = insurance.flatMap((v) =>
    v.pending.map((label) => {
      const confirm = PENDING_TITLES.find(([re]) => re.test(label))?.[2]
      return { year: Number(v.effectiveFrom.slice(0, 4)), label, ...(confirm ? { confirm } : {}) }
    }),
  )
  if (insuranceFrom) {
    // 次年數值最早在前一年 10 月公告：從那時起的正式公告才可能是在等的那一份。
    const year = Math.min(...pending.map((p) => p.year))
    const titles = pending.map((p) => PENDING_TITLES.find(([re]) => re.test(p.label))?.[1] ?? literal(p.label))
    for (const key of AWAITING_KEYS) {
      bySource[key] ??= version(insuranceFrom)
      if (pending.length > 0) bySource[key].awaiting = { since: `${year - 1}-10-01`, effectiveFrom: `${year}-01-01`, titles }
    }
  }

  // 勞健保與勞退分級表都有該年度的版本，才算該年度已內建。
  const pensionYears = new Set(pension.map((v) => v.effectiveFrom.slice(0, 4)))
  const coveredYears = [...new Set(insurance.map((v) => v.effectiveFrom.slice(0, 4)))].filter((y) => pensionYears.has(y)).map(Number)
  return { connected: true, bySource, coveredYears, pending }
}

export function createBuiltinProvider(data: BuiltinRulesData): StatutoryVersionProvider {
  const info = builtinStatutoryInfo(data)
  return () => info
}

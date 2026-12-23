import { z } from "zod";

/**
 * RuleConfig — the tenant-configurable 差勤/薪資規則 DSL.
 *
 * Deliberately a *closed* declarative config (not a Turing-complete script):
 * every knob is a value the worktime / payroll engines read, so a tenant can
 * express the three special schemes the product must support out of the box
 * without ever running arbitrary code.
 *
 *   - attendance_bonus 全勤獎金: base 金額 + 遲到階梯扣款 (tiers)
 *   - overtime 加班: 多條條件式倍率規則 (可選補休 compTime)
 *                    + 加班分鐘取整 / 用餐扣除 / 日上限 / 月警示 (亞斯特出勤表)
 *   - night 夜間: 時段視窗 + 倍率
 *   - payroll 薪資: 計薪方式 (月薪 / 按出勤天數) + 加班參數 + 時薪除數
 *   - leave_deduction 請假/遲到早退扣款開關
 *   - attendance 出勤: 未排班日的預設午休、彈性上班時窗 (2026-10-11)
 *
 * 新增的 knob 一律「型別上 optional、引擎端補預設」(見檔尾 resolve* helpers),
 * 而不是用 zod `.default()` 讓 parse 後變成必填:apps/api 的 DEFAULT_RULE_CONFIG
 * 是一個**沒經過 parseRuleConfig** 就直接餵給引擎的 RuleConfig 字面值,新欄位若在
 * 型別上必填會同時弄壞它的 typecheck 與執行期。舊 config 不帶新欄位照樣 parse 成功。
 */

// 'HH:MM' 24-hour clock literal, e.g. "00:00", "08:30", "23:59".
const HHMM = z
  .string()
  .regex(/^([01]\d|2[0-3]):[0-5]\d$/, "expected 'HH:MM' 24-hour time");

// 全勤獎金階梯：lateMinutesUpTo 為「累計遲到分鐘數上限」(含)，null 代表
// 「以上不封頂」(最後一階)。deduct 為落在該階時的扣款金額。
const AttendanceTierSchema = z.object({
  lateMinutesUpTo: z.number().nullable(),
  deduct: z.number(),
});

const AttendanceBonusSchema = z.object({
  base: z.number(),
  tiers: z.array(AttendanceTierSchema),
});

// 加班觸發情境的閉集合，對應 DayContext.dayType：
//   weekday_ot    ← workday        平日延長工時
//   rest_day      ← rest_day       休息日出勤 (一例一休的「休」;舊註解寫「例假日」是誤稱)
//   fixed_holiday ← fixed_holiday  國定/固定假日出勤 (特休日被叫回 ptoWork 也走這條)
//   regular_leave ← regular_leave  例假出勤 (一例一休的「例」;2026-10-17 新增)。設定裡沒有
//                   這條規則時引擎採法定預設 (DEFAULT_REGULAR_LEAVE_RULE),**不會**退回休息日。
export const OvertimeWhenSchema = z.enum([
  "weekday_ot",
  "rest_day",
  "fixed_holiday",
  "regular_leave",
]);
export type OvertimeWhen = z.infer<typeof OvertimeWhenSchema>;

// 加班規則：when 觸發情境、multiplier 倍率、compTime 是否改以補休
// (true = 不發現金，轉補休時數;預設 false 發現金)。
// 分段倍率：勞基法的加班費是「累進」的（平日前 2 小時 1⅓、第 3 小時起 1⅔），
// 故同一個 when 可帶一組 tiers，依當日加班時數由前往後逐段套率。
// uptoHours = 這一段的累計上限（含）；最後一段省略 uptoHours 代表無上限。
// 有 tiers 時忽略 multiplier；沒有 tiers 則沿用單一 multiplier（相容舊設定）。
// minChargeHours：「做 1 給 8」— 該情境當天有加班分鐘 (>0) 時，當日加班分鐘
// 至少以 minChargeHours × 60 計 (國定假日出勤常見)。省略 = 不保底。
const OvertimeTierSchema = z.object({
  uptoHours: z.number().positive().optional(),
  multiplier: z.number(),
});

const OvertimeRuleSchema = z.object({
  when: OvertimeWhenSchema,
  multiplier: z.number(),
  tiers: z.array(OvertimeTierSchema).nonempty().optional(),
  compTime: z.boolean().optional(),
  minChargeHours: z.number().nonnegative().optional(),
});

// 加班分鐘取整 (亞斯特出勤表：以 30 分鐘為單位無條件捨去、未滿 30 分不計)：
//   unitMinutes    取整單位 (分)
//   mode           floor 無條件捨去 / nearest 四捨五入 (半數進位) / ceil 無條件進位
//   minimumMinutes 取整後低於此分鐘數 → 該日加班分鐘歸 0
export const OvertimeRoundingModeSchema = z.enum(["floor", "nearest", "ceil"]);
export type OvertimeRoundingMode = z.infer<typeof OvertimeRoundingModeSchema>;

const OvertimeRoundingSchema = z.object({
  unitMinutes: z.number().int().positive().default(30),
  mode: OvertimeRoundingModeSchema.default("floor"),
  minimumMinutes: z.number().int().nonnegative().default(30),
});
export type OvertimeRounding = z.infer<typeof OvertimeRoundingSchema>;

// 加班用餐扣除：當日「延長工時」> afterMinutes 時扣 deductMinutes (不低於 0)。
//   mode  auto   只看時數 (舊行為:延長工時 > afterMinutes 就扣)。**物件沒帶 mode = auto**,
//                舊 config 行為不變。
//         opt_in 只有當天 DayContext.dinnerTaken === true (員工勾了「有用公司晚餐」)
//                才扣;沒勾一律不扣 (2026-10-17)。
//   afterMinutes / deductMinutes 省略時依 mode 補 (resolveOvertimeMealBreak):
//         auto → 180 / 30 (舊預設);opt_in → 0 / 60。
// 整個物件給 null = 不扣;整個省略 = 用舊預設 {auto, 180, 30} (舊 config 照舊)。
// 新租戶建議值見 NEW_TENANT_OVERTIME_MEAL_BREAK ({opt_in, 0, 60})。
export const OvertimeMealBreakModeSchema = z.enum(["auto", "opt_in"]);
export type OvertimeMealBreakMode = z.infer<typeof OvertimeMealBreakModeSchema>;

const OvertimeMealBreakSchema = z.object({
  mode: OvertimeMealBreakModeSchema.optional(),
  afterMinutes: z.number().int().nonnegative().optional(),
  deductMinutes: z.number().int().nonnegative().optional(),
});
export type OvertimeMealBreak = z.infer<typeof OvertimeMealBreakSchema>;

/** resolveOvertimeMealBreak 的輸出:三個欄位都補齊。 */
export interface ResolvedOvertimeMealBreak {
  mode: OvertimeMealBreakMode;
  afterMinutes: number;
  deductMinutes: number;
}

// 加班起算基準 (W9,2026-09-23):
//   regularHours  超過 payroll.dailyRegularHours (法定 8 小時) 才算加班 (舊行為,預設)
//   shift         超過**當日班表淨工時** (班別時段 − 休息) 即算加班 (亞斯特 Excel 語意:
//                 14:00–22:00 班淨 7 小時,打到 23:00 算 1 小時加班);無排班退回 regularHours
export const OvertimeBasisSchema = z.enum(["regularHours", "shift"]);
export type OvertimeBasis = z.infer<typeof OvertimeBasisSchema>;

// 月加班超過上限後的處理 (M1,2026-09-22 業主決策 1):
//   settle_separately  超額分鐘不進薪資單加班費,月表核准時歸入 overtime_settlements
//                      另行給付 (現金/補休;只有老闆與 HR 看得到)。預設。
//   warn               只在月表標異常,薪資照算 (法定 46 小時內合規的租戶用)
// pay_in_month (2026-12-11 業主「其他照建議」):超額照付進當月薪資,月上限只用來警示、不擋月表核准／結算
//   (與 warn 同樣計入加班費;差別是不要求超額日補加班單,不發 overtime_beyond_cap_unapproved error)。
export const OvertimeBeyondCapSchema = z.enum(["settle_separately", "warn", "pay_in_month"]);
export type OvertimeBeyondCap = z.infer<typeof OvertimeBeyondCapSchema>;

// 例假出勤加發的計法 (2026-10-17 驗收修正:不讓員工因改制悄悄少領):
//   max_rest_day  max(法定「加發一日」(例假規則:8h ×1,超過 8h 依例假 tiers),
//                     該租戶休息日規則對「同樣分鐘」的加發)。預設——舊規則租戶
//                     (以前週日當休息日算) 改制後週日出勤金額只會 ≥ 舊算法。
//   statutory     只算法定 (例假規則)。
// 兩者 compDayOwed (需補假一日) 都照給。
export const RegularLeavePaySchema = z.enum(["statutory", "max_rest_day"]);
export type RegularLeavePay = z.infer<typeof RegularLeavePaySchema>;

// 國定假日 (含特休出勤) 加發的計法:
//   statutory    法定「做 1 給 8」(國定假日規則)。預設。
//   max_weekday  max(做 1 給 8, 以平日加班倍率對整段工時計算)。業主尚未決定,先做成可設定。
export const FixedHolidayPaySchema = z.enum(["statutory", "max_weekday"]);
export type FixedHolidayPay = z.infer<typeof FixedHolidayPaySchema>;

// 國定假日出勤的計價來源 (2026-12-11 業主拍板「假日照法定」):
//   legal (省略) 法定:8 小時內加發一日 (月薪 = 做 1 給 8 ×1;時薪 = 實際時數 ×2),超過 8 小時依平日加班兩級倍率。
//                設定裡的 fixed_holiday 規則**沒有 tiers** 時,以法定分段補上 (倍率取 max(設定, 1)、保底取 max(設定, 8));
//                有 tiers = 租戶自訂分段,照設定;compTime 照設定。
//   rule         完全照設定裡的 fixed_holiday 規則 (改版前行為)。
export const HolidayPricingSchema = z.enum(["legal", "rule"]);
export type HolidayPricing = z.infer<typeof HolidayPricingSchema>;

// 加班設定：
//   rules             逐情境倍率規則 (見上)
//   rounding          加班分鐘取整 (省略 = DEFAULT_OVERTIME_ROUNDING)
//   mealBreak         用餐扣除 (省略 = DEFAULT_OVERTIME_MEAL_BREAK;null = 不扣)
//   dailyCapMinutes   單日加班上限 (分)。引擎**只回傳、不裁切**,由 API 拿來判異常。
//   monthlyAlertHours 月累計加班警示門檻 (小時),由小到大;同樣只供 API 判異常。
//   basis             加班起算基準 (省略 = regularHours)
//   monthlyCapHours   月加班上限 (小時;省略 = 40。法定 46)。送加班單時超過即標 beyond_cap;
//                     月表核准時超額依 beyondCap 處理。
//   beyondCap         超過上限的處理 (省略 = settle_separately)
//   regularLeavePay   例假出勤加發計法 (省略 = max_rest_day)
//   fixedHolidayPay   國定假日出勤加發計法 (省略 = statutory)
//   requirePreApproval 加班事前核准制 (2026-11-01;省略 = false)。true 時 API 才判月表 overtime_unapproved、
//                     打卡提醒/主管通知、加班單核准上限 (月 monthlyCapHours、日 12h)。只看該月選到的規則版本,
//                     所以由版本生效日控制從哪個月開始,歷史月份不受影響。引擎本身不讀。
//   excludeUnapproved 未核准的加班不計入薪資 (2026-12-10 會議;省略 = false = 現行:照打卡計入)。true 時 API 把「沒有已核准加班單」
//                     的日子的加班分鐘從月表有效加班與計薪拿掉 (出勤紀錄不刪、月表標示「未核准 X 分鐘,未計入」)。
//                     **有勞動法風險** (勞動事件法 §38:出勤紀錄推定為經雇主同意執行職務),預設關。引擎本身不讀。
//   includeAttendanceBonus 全勤獎金計入加班費基數 (2026-11-11 業主決定;省略 = false,不計入;需明確設 true 才開啟,避免重算舊月份改變金額)。月薪制加班時薪
//                     = (本薪 + 計入的固定津貼 + 當月實發全勤獎金淨額) ÷ hourlyWageDivisor。依版本生效日選月份。
const OvertimeSchema = z.object({
  rules: z.array(OvertimeRuleSchema),
  rounding: OvertimeRoundingSchema.optional(),
  mealBreak: OvertimeMealBreakSchema.nullable().optional(),
  dailyCapMinutes: z.number().int().positive().optional(),
  monthlyAlertHours: z.array(z.number().nonnegative()).optional(),
  basis: OvertimeBasisSchema.optional(),
  monthlyCapHours: z.number().positive().optional(),
  beyondCap: OvertimeBeyondCapSchema.optional(),
  regularLeavePay: RegularLeavePaySchema.optional(),
  fixedHolidayPay: FixedHolidayPaySchema.optional(),
  holidayPricing: HolidayPricingSchema.optional(),
  requirePreApproval: z.boolean().optional(),
  excludeUnapproved: z.boolean().optional(),
  includeAttendanceBonus: z.boolean().optional(),
});

// 夜間加給：window 時段視窗 ("HH:MM"，允許跨午夜如 00:00–08:30)，multiplier 倍率。
const NightSchema = z.object({
  window: z.object({
    from: HHMM,
    to: HHMM,
  }),
  multiplier: z.number(),
});

// 計薪設定：
//   method              'monthly' 月薪 / 'by_attendance_days' 按出勤天數 /
//                       'hourly' 時薪 (工讀生/Part-time,C5;本俸=Σ工作分鐘÷60×時薪)
//   overtimeFlatHourly  若設定，加班一律以此固定時薪計 (覆蓋倍率制)
//   dailyRegularHours   每日正常工時 (超過即算加班;折算時薪用)。預設 8。
//   hourlyWageDivisor   時薪除數:員工未明示 hourlyWage 時,時薪 = 本薪 ÷ divisor
//                       (亞斯特：37000 ÷ 240 = 154.1667)。省略 = 240。
//                       ('hourly' 制不適用此推算,見 payroll-engine 的丟錯規則。)
//   requireApprovedSheet 結算薪資前是否要求出勤表已核准 (API 用;省略 = false)。
//   requireAnomalyAck   結算薪資前是否要求異常已確認 (API 用;省略 = true)。
//   hourlyDailyRounding 時薪制本俸逐日取整 (2026-12-11 業主,對齊時薪 Excel;**只對 method='hourly' 的員工生效**,
//                       月薪/日薪完全不讀):每天正常工時 = min(每日正常工時, 取整(workedMinutes − overtimeMinutes)),
//                       取整單位 unitMinutes、方向 mode。加班仍走既有 overtime.rounding。省略 = 照分鐘計 (現行)。
//   excelCalcAppliesTo  上面這個與 attendance.hourlyLunchDeductMode / hourlyIgnoreFlexStartCutoff (「Excel 計算口徑」三選項)
//                       以及出勤統計表時薪 Excel 版型的套用範圍 (2026-12-11 業主:之後月薪制也要用同一套):
//                       'hourly' (省略) = 只有薪資結構為時薪制的員工;'all' = 全部員工 (月薪制套用前須業主確認)。
const HourlyDailyRoundingSchema = z.object({
  unitMinutes: z.number().int().positive().max(240),
  mode: z.enum(["floor", "ceil", "round"]),
});
export type HourlyDailyRounding = z.infer<typeof HourlyDailyRoundingSchema>;

const PayrollSchema = z.object({
  method: z.enum(["monthly", "by_attendance_days", "hourly"]),
  overtimeFlatHourly: z.number().optional(),
  dailyRegularHours: z.number().default(8),
  hourlyWageDivisor: z.number().positive().optional(),
  requireApprovedSheet: z.boolean().optional(),
  requireAnomalyAck: z.boolean().optional(),
  hourlyDailyRounding: HourlyDailyRoundingSchema.optional(),
  excelCalcAppliesTo: z.enum(["hourly", "all"]).optional(),
  // 給付日期 (2026-12-11 業主 Excel 表尾「給付日期」):次月幾日,依員工薪資制度 (hourly=時薪制;monthly=其他制度)。
  // 省略 (或該制度沒填) = 不顯示 (現行行為)。亞斯特:時薪 5、月薪 10。只影響出勤統計表顯示,不影響計薪。
  payDay: z
    .object({
      hourly: z.number().int().min(1).max(31).optional(),
      monthly: z.number().int().min(1).max(31).optional(),
    })
    .optional(),
});

// 勞健保投保級距表 (M12,2026-09-23):一組級距含生效日,勞保與健保各一串**由小到大**的
// 投保薪資級距金額 (例 labor: [28590, 28800, 30300, 31800, …])。HR 設定薪資未帶投保
// 薪資時,API 以 bracketFor() 自動選「≥ 基數的最小級距」(超過最高級距取最高;時薪制
// 基數 = 時薪 × 每週約定時數 × 52 ÷ 12)。整串可省略 = 不自動選。
// 生效日 (effectiveFrom 'YYYY-MM-DD') 供逐年調整:resolveInsuranceBrackets(rules, date)
// 取生效日 ≤ date 的最新一組,陣列順序不拘。
const InsuranceBracketSetSchema = z.object({
  effectiveFrom: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "expected 'YYYY-MM-DD'"),
  labor: z.array(z.number().positive()),
  health: z.array(z.number().positive()),
});
export type InsuranceBracketSet = z.infer<typeof InsuranceBracketSetSchema>;

// 勞健保自付額：以員工的投保薪資為基數。費率逐年調整，故放在租戶規則設定裡而非寫死。
//   labor.rate         勞保普通事故＋就保合計費率 (例 0.125)
//   labor.employeeShare 員工自付比例 (例 0.2)
//   health.rate        健保費率 (例 0.0517)
//   health.employeeShare 員工自付比例 (例 0.3)
//   brackets           投保級距表 (含生效日;見上。省略 = 不自動選級距)
// 整段可省略；省略時不計保費（引擎回 0），既有租戶設定不會因此解析失敗。
const InsuranceSchema = z
  .object({
    labor: z.object({ rate: z.number(), employeeShare: z.number() }),
    health: z.object({ rate: z.number(), employeeShare: z.number() }),
    brackets: z.array(InsuranceBracketSetSchema).optional(),
  })
  .optional();

// 特休週年制 (W1,2026-09-23):特休桶以**到職日週年**為期間,由年度給假排程自動發放。
//   annualLeaveBasis      'anniversary' 週年制 (預設) / 'calendar' 曆年制 (排程只 skip,
//                         餘額桶維持 HR 手動)
//   annualLeaveTable      年資→天數表 [{minMonths, days}] (預設勞基法 §38:滿 6 個月 3 天、
//                         1 年 7、2 年 10、3 年 14、5 年 15、10 年 16);以「日」設定,發放時
//                         × payroll.dailyRegularHours 轉小時 (leave_balances 是小時)
//   annualLeaveIncrement  滿 afterMonths 後每滿一年 +perYearDays,上限 maxDays
//                         (預設 10 年後每年 +1、最多 30)
//   annualLeaveTypeCode   特休對應的 leave_types.code (預設 'annual')
// 整段可省略 = 全部預設 (見 resolveAnnualLeavePolicy)。
const AnnualLeaveTierSchema = z.object({
  minMonths: z.number().int().nonnegative(),
  days: z.number().nonnegative(),
});
export type AnnualLeaveTier = z.infer<typeof AnnualLeaveTierSchema>;

const AnnualLeaveIncrementSchema = z.object({
  afterMonths: z.number().int().nonnegative(),
  perYearDays: z.number().nonnegative(),
  maxDays: z.number().nonnegative(),
});
export type AnnualLeaveIncrement = z.infer<typeof AnnualLeaveIncrementSchema>;

export const AnnualLeaveBasisSchema = z.enum(["anniversary", "calendar"]);
export type AnnualLeaveBasis = z.infer<typeof AnnualLeaveBasisSchema>;

const LeaveSchema = z
  .object({
    annualLeaveBasis: AnnualLeaveBasisSchema.optional(),
    annualLeaveTable: z.array(AnnualLeaveTierSchema).optional(),
    annualLeaveIncrement: AnnualLeaveIncrementSchema.optional(),
    annualLeaveTypeCode: z.string().trim().min(1).optional(),
  })
  .optional();

// 請假 / 遲到早退扣款：
//   lateEarly.enabled  true 時扣 (遲到分鐘 + 早退分鐘) ÷ 60 × 時薪;省略 = false。
// 假別的扣薪比例**不放這裡**:由呼叫端隨每日 AttendanceDay.leaves 帶 deductRate
// (事假 1、病假 0.5…由假別主檔決定),引擎只負責乘。
const LeaveDeductionSchema = z
  .object({
    lateEarly: z.object({ enabled: z.boolean().default(false) }).optional(),
  })
  .optional();

// 出勤設定 (2026-10-11 業主決定「做滿 8 小時不含午休 1 小時」):
//   defaultLunch  未排班工作日的預設午休 { start 'HH:MM', minutes }。省略 = 12:00、60 分
//                 (resolveDefaultLunch)。未排班的工作日扣「在班區間與這段的重疊」:
//                 09:00–18:00 扣 60 → 8h、加班 0;13:30–18:00 不扣。未排班的例假日／國定假日
//                 不扣午休 (業主 2026-10-11 確認)。有排班的日子看班別自己的午休 (lunch-window.ts 的三條規則)。
// 整段可省略。
const DefaultLunchSchema = z.object({
  start: HHMM,
  minutes: z.number().int().min(0).max(240),
});
export type DefaultLunch = z.infer<typeof DefaultLunchSchema>;

// 彈性上班時窗 (2026-10-11 業主拍板),套在**未排班的工作日**:
//   startFrom   最早上班:之前打的上班卡不算工時 (工時從 max(上班卡, startFrom) 起算)
//   startUntil  最晚上班:之後才打上班卡算遲到 (以整分鐘比較,10:00:59 不算)
//   workMinutes 應工作分鐘 (不含午休):應下班 = clamp(上班卡, startFrom, startUntil)
//               + workMinutes + 與午休的重疊;下班卡早於應下班 = 早退
//   effectiveFrom 生效日 'YYYY-MM-DD' (含);之前的日子不套 (重算舊月份時不會冒出當時根本不存在
//               的遲到/早退)。省略 = 一律套用。
// 省略整段 = 預設啟用 08:00–10:00、480 分、2026-10-12 起 (resolveFlexWindow);明示 null = 關閉
// (未排班日退回「整天、不計遲到早退」)。加班照舊:扣午休後超過正常工時的部分。
const FlexWindowSchema = z
  .object({
    startFrom: HHMM,
    startUntil: HHMM,
    workMinutes: z.number().int().positive().max(1440),
    effectiveFrom: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "expected 'YYYY-MM-DD'").optional(),
  })
  .refine((v) => v.startFrom <= v.startUntil, { message: "startFrom must not be later than startUntil" });
export type FlexWindow = z.infer<typeof FlexWindowSchema>;

// 時薪制員工的出勤口徑 (2026-12-11 業主,對齊時薪 Excel;**只對薪資結構 method='hourly' 的員工生效**,
// 月薪/日薪員工的工時、加班、遲到早退完全不變):
//   hourlyLunchDeductMode       'overlap' (省略,現行) 扣在班區間與午休的重疊;'full_span_only' 只有某一段在班區間
//                               涵蓋整段午休 (例 12:00–13:00) 才扣整段,否則不扣 (中午 12:07 下班不扣 7 分)。
//                               只影響明確的午休 (預設午休/班別 break_start);舊推算班別不變。
//   hourlyIgnoreFlexStartCutoff true = 彈性上班 startFrom (08:00) 之前的打卡照實計入工時 (午休照扣;遲到/早退
//                               判斷不變)。省略 = false (現行:08:00 前不計)。
// 為什麼只對時薪制:工時同時決定月薪員工的加班分鐘與遲到早退,改全域會動到月薪員工的加班費;業主的 Excel
// 差異只出現在時薪制本俸,所以限縮在時薪制。
//   offDayBreak                 休息日／例假／國定假日出勤的休息時間 (2026-12-10 會議,勞基法 §35「繼續工作四小時,至少應有
//                               三十分鐘之休息」):每連續工作滿 everyMinutes 之後,從超過的部分扣最多 breakMinutes (剛好滿不扣;
//                               offDayBreakDeduction)。
//                               省略 = 預設 240／30、**2027-01-01 起** (resolveOffDayBreak;之前的日子完全不變);null = 關閉。
const OffDayBreakSchema = z.object({
  everyMinutes: z.number().int().min(60).max(1440),
  breakMinutes: z.number().int().min(0).max(240),
  effectiveFrom: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "expected 'YYYY-MM-DD'"),
});
export type OffDayBreak = z.infer<typeof OffDayBreakSchema>;

const AttendanceSchema = z
  .object({
    defaultLunch: DefaultLunchSchema.optional(),
    flex: FlexWindowSchema.nullable().optional(),
    hourlyLunchDeductMode: z.enum(["overlap", "full_span_only"]).optional(),
    hourlyIgnoreFlexStartCutoff: z.boolean().optional(),
    offDayBreak: OffDayBreakSchema.nullable().optional(),
  })
  .optional();

// 勞退 (2026-11-08):勞工退休金條例 §14 I 雇主每月提繳率「不得低於」6%;雇主提撥與勞工自提**同一個基數**(月提繳工資)。
//   employerRate  雇主提撥率,以比例儲存 (0.06 = 6%);允許 0.06–1 (上限 100% 防呆)。省略 = 0.06。
//   wageBrackets  勞工退休金月提繳分級表 (含生效日,可逐年調整);每組 levels 由小到大。省略 (或規則裡全部晚於計算月份)
//                 = 系統內建 DEFAULT_PENSION_WAGE_BRACKETS,依月份選版:114 年版 (2025-01-01 起)、115 年版 (2026-01-01 起)。
// 月提繳工資:員工薪資資料「勞退月提繳工資」有填就照填 (HR 申報值優先);留空 = (本薪 + 計入投保的固定津貼)
// 依分級表向上取到級距 (payroll-engine resolvePensionWage)。
// 雇主提撥是公司成本,不從員工實發扣除;只記在薪資單 breakdown 的「公司負擔」區 (employerPension)。
export const PENSION_EMPLOYER_RATE_MIN = 0.06;
export const PENSION_EMPLOYER_RATE_MAX = 1;
export const DEFAULT_PENSION_EMPLOYER_RATE = 0.06;

/**
 * 勞工退休金月提繳分級表 (114 年 1 月 1 日生效,共 62 級;第 1 級 1,500 元、第 62 級 150,000 元;第 25 級 28,800)。
 * 來源:勞動部 113 年 11 月 18 日勞動福3字第1130153681號令;勞保局「勞退月提繳分級表」
 * https://www.bli.gov.tw/0101077.html (檔案 https://www.bli.gov.tw/Files/24831)。
 */
export const PENSION_WAGE_LEVELS_2025: readonly number[] = [
  1500, 3000, 4500, 6000, 7500,
  8700, 9900, 11100, 12540, 13500,
  15840, 16500, 17280, 17880, 19047, 20008, 21009, 22000, 23100,
  24000, 25250, 26400, 27600, 28590, 28800,
  30300, 31800, 33300, 34800, 36300,
  38200, 40100, 42000, 43900, 45800,
  48200, 50600, 53000, 55400, 57800,
  60800, 63800, 66800, 69800, 72800,
  76500, 80200, 83900, 87600,
  92100, 96600, 101100, 105600, 110100,
  115500, 120900, 126300, 131700, 137100, 142500, 147900, 150000,
];

/**
 * 勞工退休金月提繳分級表 (115 年 1 月 1 日生效,共 62 級;第 1 級 1,500 元、第 62 級 150,000 元)。
 * 來源:勞動部 114 年 11 月 24 日勞動福3字第1140153598號令;勞保局「勞退月提繳分級表」
 * https://www.bli.gov.tw/0101077.html (檔案 https://www.bli.gov.tw/Files/25709)。
 * 實際工資落在某級距區間 → 取該級的月提繳工資 (= ≥ 實際工資的最小級距;147,901 元以上 = 150,000)。
 */
export const PENSION_WAGE_LEVELS_2026: readonly number[] = [
  1500, 3000, 4500, 6000, 7500,
  8700, 9900, 11100, 12540, 13500,
  15840, 16500, 17280, 17880, 19047, 20008, 21009, 22000, 23100,
  24000, 25250, 26400, 27600, 28590, 29500,
  30300, 31800, 33300, 34800, 36300,
  38200, 40100, 42000, 43900, 45800,
  48200, 50600, 53000, 55400, 57800,
  60800, 63800, 66800, 69800, 72800,
  76500, 80200, 83900, 87600,
  92100, 96600, 101100, 105600, 110100,
  115500, 120900, 126300, 131700, 137100, 142500, 147900, 150000,
];

const PensionWageBracketSetSchema = z.object({
  effectiveFrom: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "expected 'YYYY-MM-DD'"),
  levels: z.array(z.number().int().positive()).min(1),
});
export type PensionWageBracketSet = z.infer<typeof PensionWageBracketSetSchema>;

/** 系統內建的分級表 (依生效日由舊到新);早於最舊一版的月份也用最舊一版 (114 年版)。 */
export const DEFAULT_PENSION_WAGE_BRACKETS: readonly PensionWageBracketSet[] = [
  { effectiveFrom: "2025-01-01", levels: [...PENSION_WAGE_LEVELS_2025] },
  { effectiveFrom: "2026-01-01", levels: [...PENSION_WAGE_LEVELS_2026] },
];

const PensionSchema = z
  .object({
    employerRate: z.number().min(PENSION_EMPLOYER_RATE_MIN).max(PENSION_EMPLOYER_RATE_MAX).optional(),
    wageBrackets: z.array(PensionWageBracketSetSchema).optional(),
    // 勞工自提的基數 (2026-12-11 業主「其他照建議」):pension_wage (省略) = 勞退月提繳工資 (與雇主提撥同基數);
    // labor_insured = 勞保投保薪資 (沒有投保薪資 → 退回月提繳工資)。
    selfContribBase: z.enum(["pension_wage", "labor_insured"]).optional(),
  })
  .optional();

// 固定津貼課稅 (2026-11-08):
//   mealTaxFreeMonthly  伙食費每人每月免稅額 (整數元)。省略 = 3,000
//                       (營利事業所得稅查核準則第 88 條,112-12-11 修正、溯自 112-01-01 適用;原 2,400)。
export const DEFAULT_MEAL_TAX_FREE_MONTHLY = 3000;
const AllowanceSchema = z
  .object({
    mealTaxFreeMonthly: z.number().int().min(0).max(100000).optional(),
  })
  .optional();

export const RuleConfigSchema = z.object({
  attendance_bonus: AttendanceBonusSchema,
  overtime: OvertimeSchema,
  night: NightSchema,
  payroll: PayrollSchema,
  insurance: InsuranceSchema,
  leave_deduction: LeaveDeductionSchema,
  leave: LeaveSchema,
  attendance: AttendanceSchema,
  pension: PensionSchema,
  allowance: AllowanceSchema,
});

export type RuleConfig = z.infer<typeof RuleConfigSchema>;

/**
 * Parse-and-validate an unknown input into a typed RuleConfig.
 * Throws a ZodError when the input does not match the schema.
 */
export function parseRuleConfig(input: unknown): RuleConfig {
  return RuleConfigSchema.parse(input);
}

/* ------------------------------------------------ 預設值與 resolve helpers ----- */

export const DEFAULT_OVERTIME_ROUNDING: OvertimeRounding = {
  unitMinutes: 30,
  mode: "floor",
  minimumMinutes: 30,
};
export const DEFAULT_OVERTIME_MEAL_BREAK: ResolvedOvertimeMealBreak = {
  mode: "auto",
  afterMinutes: 180,
  deductMinutes: 30,
};
/** mode=opt_in 而 afterMinutes/deductMinutes 省略時的補值 (勾了晚餐就扣 60 分)。 */
export const DEFAULT_OPT_IN_MEAL_BREAK: ResolvedOvertimeMealBreak = {
  mode: "opt_in",
  afterMinutes: 0,
  deductMinutes: 60,
};

/**
 * 新租戶建議值 (2026-10-17 一例一休改版):加班照分鐘算、晚餐由員工勾選才扣 60 分。
 * resolver 對「省略」仍回舊預設 (舊 config 行為不變);新租戶要吃到新值,得把這兩個常數
 * 寫進 API 的 DEFAULT_RULE_CONFIG (apps/api/src/lib/default-rule-config.ts)。
 */
export const NEW_TENANT_OVERTIME_ROUNDING: OvertimeRounding = {
  unitMinutes: 1,
  mode: "floor",
  minimumMinutes: 0,
};
export const NEW_TENANT_OVERTIME_MEAL_BREAK: ResolvedOvertimeMealBreak = { ...DEFAULT_OPT_IN_MEAL_BREAK };

/** 客戶 Excel 的加班倍率 (勞基法 §24 / §39 / §40)。 */
export const OT_RATE_FIRST_2H = 1.334;
export const OT_RATE_NEXT = 1.666667;
export const OT_RATE_REST_DAY_OVER_8H = 2.666667;

type OvertimeRule = RuleConfig["overtime"]["rules"][number];

/**
 * 國定假日 / 特休出勤 / 例假共用的分段:前 8 小時 ×1 (加發一日,配 minChargeHours 8 =「做 1 給 8」),
 * 第 9–10 小時 ×1.334,之後 ×1.666667。
 */
const HOLIDAY_TIERS: NonNullable<OvertimeRule["tiers"]> = [
  { uptoHours: 8, multiplier: 1 },
  { uptoHours: 10, multiplier: OT_RATE_FIRST_2H },
  { multiplier: OT_RATE_NEXT },
];

/**
 * 例假出勤的法定預設 (設定裡沒有 when='regular_leave' 時採用):不論時數加發 8 小時 ×1,
 * 超過 8 小時同國定假日分段;另外引擎在 AttendanceDay.compDayOwed 標 1 (需補假一日)。
 */
export const DEFAULT_REGULAR_LEAVE_RULE: OvertimeRule = {
  when: "regular_leave",
  multiplier: 1,
  minChargeHours: 8,
  tiers: HOLIDAY_TIERS,
};

/**
 * 法定倍率整套規則 (照客戶 Excel;新租戶 / 改版後正式租戶建議值):
 *   平日   ≤2h ×1.334、之後 ×1.666667
 *   休息日 ≤2h ×1.334、3–8h ×1.666667、9h 起 ×2.666667
 *   國定假日 做 1 給 8 (8h ×1),8h 後前 2h ×1.334、之後 ×1.666667
 *   例假   同國定假日 + 需補假 (compDayOwed)
 */
export const STATUTORY_OVERTIME_RULES: OvertimeRule[] = [
  {
    when: "weekday_ot",
    multiplier: OT_RATE_FIRST_2H,
    tiers: [{ uptoHours: 2, multiplier: OT_RATE_FIRST_2H }, { multiplier: OT_RATE_NEXT }],
  },
  {
    when: "rest_day",
    multiplier: OT_RATE_FIRST_2H,
    tiers: [
      { uptoHours: 2, multiplier: OT_RATE_FIRST_2H },
      { uptoHours: 8, multiplier: OT_RATE_NEXT },
      { multiplier: OT_RATE_REST_DAY_OVER_8H },
    ],
  },
  { when: "fixed_holiday", multiplier: 1, minChargeHours: 8, tiers: HOLIDAY_TIERS },
  DEFAULT_REGULAR_LEAVE_RULE,
];

/**
 * 某情境適用的加班規則:設定裡有就用設定;regular_leave 沒設定 → DEFAULT_REGULAR_LEAVE_RULE
 * (不退回休息日);其他情境沒設定 → undefined (維持舊行為:不計加班)。
 * worktime-engine 的保底時數與 payroll-engine 的倍率都經這裡,兩邊不會分岔。
 */
export function resolveOvertimeRule(rules: RuleConfig, when: OvertimeWhen): OvertimeRule | undefined {
  const found = rules.overtime.rules.find((r) => r.when === when);
  if (when === "fixed_holiday" && found && resolveHolidayPricing(rules) === "legal") return legalFixedHolidayRule(found, rules);
  if (found) return found;
  return when === "regular_leave" ? DEFAULT_REGULAR_LEAVE_RULE : undefined;
}

/** 國定假日計價來源 (overtime.holidayPricing;省略 → legal 法定)。 */
export function resolveHolidayPricing(rules: RuleConfig): HolidayPricing {
  return rules.overtime.holidayPricing ?? "legal";
}

/**
 * 法定國定假日規則 (2026-12-11):設定沒有 tiers → 8 小時內 ×max(設定倍率, 1)、保底 max(設定, 8) 小時,
 * 第 9–10 小時 ×平日第 1 段、之後 ×平日第 2 段 (平日規則沒有 tiers 時用法定 1.334／1.666667)。
 * 設定有 tiers 或整條轉補休 → 照設定。
 */
function legalFixedHolidayRule(found: OvertimeRule, rules: RuleConfig): OvertimeRule {
  if (found.compTime || (found.tiers && found.tiers.length > 0)) return found;
  const weekday = rules.overtime.rules.find((r) => r.when === "weekday_ot");
  const t1 = weekday?.tiers?.[0]?.multiplier ?? OT_RATE_FIRST_2H;
  const t2 = weekday?.tiers?.[1]?.multiplier ?? OT_RATE_NEXT;
  return {
    ...found,
    multiplier: Math.max(found.multiplier, 1),
    minChargeHours: Math.max(found.minChargeHours ?? 0, 8),
    tiers: [
      { uptoHours: 8, multiplier: Math.max(found.multiplier, 1) },
      { uptoHours: 10, multiplier: t1 },
      { multiplier: t2 },
    ],
  };
}
export const DEFAULT_OVERTIME_DAILY_CAP_MINUTES = 240;
// 2026-12-11 業主：月加班警示門檻統一 36／40／46 小時（46＝勞基法單月上限）；月表「月累計加班警示」與
// 月級提醒異常（monthly_ot_threshold）同一個來源（11/01–12/10 曾為 30/36/40）。
// 只供 API 判警示／異常與畫面顯示，引擎不讀，不影響任何金額。
export const DEFAULT_OVERTIME_MONTHLY_ALERT_HOURS: readonly number[] = [36, 40, 46];
export const DEFAULT_HOURLY_WAGE_DIVISOR = 240;
export const DEFAULT_REQUIRE_APPROVED_SHEET = false;
export const DEFAULT_REQUIRE_ANOMALY_ACK = true;

/** 加班取整設定 (省略 → 預設 30 分 floor、未滿 30 分歸 0)。 */
export function resolveOvertimeRounding(rules: RuleConfig): OvertimeRounding {
  return rules.overtime.rounding ?? DEFAULT_OVERTIME_ROUNDING;
}

/**
 * 加班用餐扣除 (省略 → 舊預設 {auto, 180, 30};明示 null → 不扣,回 null)。
 * 物件沒帶 mode → auto;afterMinutes/deductMinutes 沒帶 → 依 mode 補 (auto 180/30、opt_in 0/60)。
 */
export function resolveOvertimeMealBreak(rules: RuleConfig): ResolvedOvertimeMealBreak | null {
  const v = rules.overtime.mealBreak;
  if (v === null) return null;
  if (v === undefined) return DEFAULT_OVERTIME_MEAL_BREAK;
  const mode = v.mode ?? "auto";
  const fallback = mode === "opt_in" ? DEFAULT_OPT_IN_MEAL_BREAK : DEFAULT_OVERTIME_MEAL_BREAK;
  return {
    mode,
    afterMinutes: v.afterMinutes ?? fallback.afterMinutes,
    deductMinutes: v.deductMinutes ?? fallback.deductMinutes,
  };
}

/** 單日加班上限 (分);引擎不裁切,供 API 判異常。 */
export function resolveOvertimeDailyCapMinutes(rules: RuleConfig): number {
  return rules.overtime.dailyCapMinutes ?? DEFAULT_OVERTIME_DAILY_CAP_MINUTES;
}

/** 月累計加班警示門檻 (小時);供 API 判異常。 */
export function resolveOvertimeMonthlyAlertHours(rules: RuleConfig): readonly number[] {
  return rules.overtime.monthlyAlertHours ?? DEFAULT_OVERTIME_MONTHLY_ALERT_HOURS;
}

/** 時薪除數 (時薪 = 本薪 ÷ divisor;省略 → 240)。 */
export function resolveHourlyWageDivisor(rules: RuleConfig): number {
  return rules.payroll.hourlyWageDivisor ?? DEFAULT_HOURLY_WAGE_DIVISOR;
}

/** 結算前置門檻 (API 用)。 */
export function resolvePayrollGates(rules: RuleConfig): {
  requireApprovedSheet: boolean;
  requireAnomalyAck: boolean;
} {
  return {
    requireApprovedSheet:
      rules.payroll.requireApprovedSheet ?? DEFAULT_REQUIRE_APPROVED_SHEET,
    requireAnomalyAck: rules.payroll.requireAnomalyAck ?? DEFAULT_REQUIRE_ANOMALY_ACK,
  };
}

/** 遲到早退是否扣款 (省略 → false)。 */
export function resolveLateEarlyDeductionEnabled(rules: RuleConfig): boolean {
  return rules.leave_deduction?.lateEarly?.enabled ?? false;
}

/** 未排班工作日的預設午休 (業主 2026-10-11 確認:12:00 起 60 分;例假日／國定假日不扣)。 */
export const DEFAULT_LUNCH: DefaultLunch = { start: "12:00", minutes: 60 };

/** 未排班工作日的預設午休 (省略 → 12:00、60 分)。 */
export function resolveDefaultLunch(rules: RuleConfig): DefaultLunch {
  return rules.attendance?.defaultLunch ?? DEFAULT_LUNCH;
}

/** 時薪制本俸逐日取整 (省略 → null = 照分鐘計,現行)。只對 method='hourly' 生效 (payroll-engine)。 */
export function resolveHourlyDailyRounding(rules: RuleConfig): HourlyDailyRounding | null {
  return rules.payroll.hourlyDailyRounding ?? null;
}

/** 時薪制員工的午休扣法 (省略 → 'overlap',現行)。只對時薪制員工生效 (worktime-engine 的 DayContext.hourlyPay)。 */
export function resolveHourlyLunchDeductMode(rules: RuleConfig): "overlap" | "full_span_only" {
  return rules.attendance?.hourlyLunchDeductMode ?? "overlap";
}

/** 時薪制員工忽略彈性上班 startFrom 的工時裁切 (省略 → false,現行)。 */
export function resolveHourlyIgnoreFlexStartCutoff(rules: RuleConfig): boolean {
  return rules.attendance?.hourlyIgnoreFlexStartCutoff === true;
}

/**
 * 給付日期 (payroll.payDay):薪資月份 period ('YYYY-MM') 的次月 N 日 ('YYYY-MM-DD';N 超過該月天數 → 月底)。
 * method='hourly' 讀 payDay.hourly,其他讀 payDay.monthly;沒設定 → null (不顯示,現行行為)。
 */
export function resolvePayDate(rules: RuleConfig, period: string, method: string | null | undefined): string | null {
  const cfg = rules.payroll.payDay;
  const day = method === "hourly" ? cfg?.hourly : cfg?.monthly;
  const m = /^(\d{4})-(\d{2})$/.exec(period);
  if (!day || !m) return null;
  const next = new Date(Date.UTC(Number(m[1]), Number(m[2]), 1));
  const last = new Date(Date.UTC(next.getUTCFullYear(), next.getUTCMonth() + 1, 0)).getUTCDate();
  const y = next.getUTCFullYear();
  const mo = String(next.getUTCMonth() + 1).padStart(2, "0");
  return `${y}-${mo}-${String(Math.min(day, last)).padStart(2, "0")}`;
}

/** Excel 計算口徑的套用範圍 (payroll.excelCalcAppliesTo;省略 → 'hourly' 只有時薪制)。 */
export function resolveExcelCalcAppliesTo(rules: RuleConfig): "hourly" | "all" {
  return rules.payroll.excelCalcAppliesTo ?? "hourly";
}

/**
 * 這位員工 (薪資制度 method;沒有薪資結構 = null) 是否套用 Excel 計算口徑與時薪 Excel 版型:
 * 範圍 'all' → 一律是;'hourly' → 只有 method='hourly'。三個選項各自還要有開才有作用。
 */
export function excelCalcAppliesToMethod(rules: RuleConfig, method: string | null | undefined): boolean {
  return resolveExcelCalcAppliesTo(rules) === "all" || method === "hourly";
}

/** 任一個「時薪制出勤口徑」選項有開 → 結算要知道誰是時薪制 (settlement 才去查薪資結構)。 */
export function hourlyAttendanceOptionsEnabled(rules: RuleConfig): boolean {
  return resolveHourlyLunchDeductMode(rules) !== "overlap" || resolveHourlyIgnoreFlexStartCutoff(rules);
}

/**
 * 彈性上班時窗預設 (業主 2026-10-11 拍板:08:00–10:00 之間上班、做滿 8 小時)。
 * 生效日 2026-10-12 (拍板後第一個工作日):之前的日子沒有這條規則,重算也不套。
 */
export const DEFAULT_FLEX_WINDOW: FlexWindow = {
  startFrom: "08:00",
  startUntil: "10:00",
  workMinutes: 480,
  effectiveFrom: "2026-10-12",
};

/**
 * 彈性上班時窗 (省略 → 預設啟用;明示 null → 關閉,回 null)。給了 date ('YYYY-MM-DD') 時,
 * 早於 effectiveFrom 的日子也回 null (那天沒有彈性上班)。
 */
export function resolveFlexWindow(rules: RuleConfig, date?: string): FlexWindow | null {
  const v = rules.attendance?.flex;
  const flex = v === undefined ? DEFAULT_FLEX_WINDOW : v;
  if (!flex) return null;
  if (date && flex.effectiveFrom && date < flex.effectiveFrom) return null;
  return flex;
}

/** 假日出勤休息時間的預設值 (2026-12-10 會議):連續工作滿 4 小時後,超過的部分最多扣 30 分,2027-01-01 起。 */
export const DEFAULT_OFF_DAY_BREAK: OffDayBreak = { everyMinutes: 240, breakMinutes: 30, effectiveFrom: "2027-01-01" };

/** 某天適用的假日出勤休息規則;明示 null、扣 0 分、或早於生效日 → null (不扣)。 */
export function resolveOffDayBreak(rules: RuleConfig, date: string): OffDayBreak | null {
  const v = rules.attendance?.offDayBreak;
  const rule = v === undefined ? DEFAULT_OFF_DAY_BREAK : v;
  if (!rule || rule.breakMinutes <= 0 || date < rule.effectiveFrom) return null;
  return rule;
}

/* ------------------------------------ 2026-09-23 需求補齊:加班上限/特休/級距 ----- */

export const DEFAULT_OVERTIME_BASIS: OvertimeBasis = "regularHours";
/** 月加班上限 (小時);業主決策 2:預設 40,法定 46。 */
export const DEFAULT_OVERTIME_MONTHLY_CAP_HOURS = 40;
export const DEFAULT_OVERTIME_BEYOND_CAP: OvertimeBeyondCap = "settle_separately";
export const DEFAULT_ANNUAL_LEAVE_BASIS: AnnualLeaveBasis = "anniversary";
/** 勞基法 §38 年資→特休天數 (以「日」計)。 */
export const DEFAULT_ANNUAL_LEAVE_TABLE: readonly AnnualLeaveTier[] = [
  { minMonths: 6, days: 3 },
  { minMonths: 12, days: 7 },
  { minMonths: 24, days: 10 },
  { minMonths: 36, days: 14 },
  { minMonths: 60, days: 15 },
  { minMonths: 120, days: 16 },
];
/** 滿 10 年後每滿一年 +1 日,上限 30 日 (勞基法 §38 ①六)。 */
export const DEFAULT_ANNUAL_LEAVE_INCREMENT: AnnualLeaveIncrement = {
  afterMonths: 120,
  perYearDays: 1,
  maxDays: 30,
};
export const DEFAULT_ANNUAL_LEAVE_TYPE_CODE = "annual";

/** 加班起算基準 (省略 → regularHours)。 */
export function resolveOvertimeBasis(rules: RuleConfig): OvertimeBasis {
  return rules.overtime.basis ?? DEFAULT_OVERTIME_BASIS;
}

/** 月加班上限 (小時;省略 → 40)。 */
export function resolveOvertimeMonthlyCapHours(rules: RuleConfig): number {
  return rules.overtime.monthlyCapHours ?? DEFAULT_OVERTIME_MONTHLY_CAP_HOURS;
}

/** 加班事前核准制 (省略 → false:沒設的規則版本一律不判,歷史月份不會突然冒出異常)。 */
export function resolveOvertimeRequirePreApproval(rules: RuleConfig): boolean {
  return rules.overtime.requirePreApproval === true;
}

/** 未核准加班不計入薪資 (省略 → false:照打卡計入)。 */
export function resolveOvertimeExcludeUnapproved(rules: RuleConfig): boolean {
  return rules.overtime.excludeUnapproved === true;
}

export const DEFAULT_REGULAR_LEAVE_PAY: RegularLeavePay = "max_rest_day";
export const DEFAULT_FIXED_HOLIDAY_PAY: FixedHolidayPay = "statutory";

/** 例假出勤加發計法 (省略 → max_rest_day:舊規則租戶週日金額不會比改制前少)。 */
export function resolveRegularLeavePay(rules: RuleConfig): RegularLeavePay {
  return rules.overtime.regularLeavePay ?? DEFAULT_REGULAR_LEAVE_PAY;
}

/** 國定假日出勤加發計法 (省略 → statutory「做 1 給 8」)。 */
export function resolveFixedHolidayPay(rules: RuleConfig): FixedHolidayPay {
  return rules.overtime.fixedHolidayPay ?? DEFAULT_FIXED_HOLIDAY_PAY;
}

/** 全勤獎金是否計入月薪制加班時薪基數 (省略 → false,需明確設 true 才計入,避免重算舊月份改變金額;2026-11-11 業主決定)。 */
export function resolveOvertimeIncludeAttendanceBonus(rules: RuleConfig): boolean {
  return rules.overtime.includeAttendanceBonus === true;
}

/** 超過月上限的處理 (省略 → settle_separately)。 */
export function resolveOvertimeBeyondCap(rules: RuleConfig): OvertimeBeyondCap {
  return rules.overtime.beyondCap ?? DEFAULT_OVERTIME_BEYOND_CAP;
}

export interface AnnualLeavePolicy {
  basis: AnnualLeaveBasis;
  /** 已依 minMonths 升冪排序 (設定端不必排)。 */
  table: readonly AnnualLeaveTier[];
  increment: AnnualLeaveIncrement;
  typeCode: string;
}

/** 特休政策 (每個鍵各自補預設;table 依 minMonths 升冪)。 */
export function resolveAnnualLeavePolicy(rules: RuleConfig): AnnualLeavePolicy {
  const leave = rules.leave;
  const table = [...(leave?.annualLeaveTable ?? DEFAULT_ANNUAL_LEAVE_TABLE)].sort(
    (a, b) => a.minMonths - b.minMonths,
  );
  return {
    basis: leave?.annualLeaveBasis ?? DEFAULT_ANNUAL_LEAVE_BASIS,
    table,
    increment: leave?.annualLeaveIncrement ?? DEFAULT_ANNUAL_LEAVE_INCREMENT,
    typeCode: leave?.annualLeaveTypeCode ?? DEFAULT_ANNUAL_LEAVE_TYPE_CODE,
  };
}

/**
 * 某日適用的投保級距表:生效日 ≤ date ('YYYY-MM-DD') 的最新一組 (陣列順序不拘);
 * 沒設定、或全部都晚於 date → null (＝不自動選級距)。
 */
export function resolveInsuranceBrackets(rules: RuleConfig, date: string): InsuranceBracketSet | null {
  const sets = rules.insurance?.brackets;
  if (!sets || sets.length === 0) return null;
  let picked: InsuranceBracketSet | null = null;
  for (const s of sets) {
    if (s.effectiveFrom > date) continue;
    if (!picked || s.effectiveFrom > picked.effectiveFrom) picked = s;
  }
  return picked;
}

/**
 * 純函式:基數 → 級距 (≥ amount 的最小級距;超過最高級距取最高;空清單 → null)。
 * 30,300 → 30,300;30,301 → 31,800 (勞保級距表);清單順序不拘。
 */
export function bracketFor(amount: number, list: readonly number[]): number | null {
  const sorted = list.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (sorted.length === 0) return null;
  for (const v of sorted) if (v >= amount) return v;
  return sorted[sorted.length - 1];
}

/**
 * 雇主勞退提撥率 (比例):規則有設就用 (schema 已擋在 0.06–1),沒設 = 6%。
 * 舊資料若繞過 schema 存了範圍外的值,一樣夾回 0.06–1,不讓薪資單出現低於法定的提撥。
 */
export function resolvePensionEmployerRate(rules: RuleConfig): number {
  const r = rules.pension?.employerRate;
  if (typeof r !== "number" || !Number.isFinite(r)) return DEFAULT_PENSION_EMPLOYER_RATE;
  return Math.min(PENSION_EMPLOYER_RATE_MAX, Math.max(PENSION_EMPLOYER_RATE_MIN, r));
}

/** 一串分級表裡生效日 ≤ date 的最新一組;沒有 → null。 */
function pickBracketSet(sets: readonly PensionWageBracketSet[], date: string): PensionWageBracketSet | null {
  let picked: PensionWageBracketSet | null = null;
  for (const s of sets) {
    if (s.effectiveFrom > date) continue;
    if (!picked || s.effectiveFrom > picked.effectiveFrom) picked = s;
  }
  return picked;
}

/**
 * 某日適用的勞退月提繳分級表 (由小到大):規則設了 wageBrackets 就取生效日 ≤ date 的最新一組;
 * 沒設、或規則裡全部晚於 date → 系統內建也**依日期選版** (114 年版／115 年版;早於 114 年版的日期用 114 年版)。
 */
export function resolvePensionWageLevels(rules: RuleConfig, date: string): { effectiveFrom: string; levels: number[] } {
  const set =
    pickBracketSet(rules.pension?.wageBrackets ?? [], date) ??
    pickBracketSet(DEFAULT_PENSION_WAGE_BRACKETS, date) ??
    DEFAULT_PENSION_WAGE_BRACKETS[0]!;
  return { effectiveFrom: set.effectiveFrom, levels: [...set.levels].sort((a, b) => a - b) };
}

/** 伙食費每月免稅額 (整數元):規則有設就用,沒設 = 3,000。 */
export function resolveMealTaxFreeMonthly(rules: RuleConfig): number {
  const v = rules.allowance?.mealTaxFreeMonthly;
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.round(v) : DEFAULT_MEAL_TAX_FREE_MONTHLY;
}

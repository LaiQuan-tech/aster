"use client";

/**
 * 修改一項規則的視窗：上面對照「目前設定／法規建議」，下面只放這一項的欄位與採用月份。
 * 欄位與存檔都接 useRuleSettings；「填入法規建議值」只改表單，不會存。
 */
import type { ReactNode } from "react";
import type { RuleConfig as EngineRules } from "@hr/rules";
import { MoneyInput } from "@/components/MoneyInput";
import { StickyTableScroll } from "@/components/StickyTableScroll";
import { BottomSheet, Button, ErrorText, inputCls, labelCls } from "@/components/admin-ui";
import type { OvertimeRoundingMode } from "@/lib/admin-api";
import type { AnnualLeaveBasis, FixedHolidayPay, OvertimeBasis, OvertimeBeyondCap, RegularLeavePay } from "@/lib/rule-config-api";
import { DEFAULT_ANNUAL_TIERS, fixedHolidayUsesLegalFloor, tierTableProblem, type OvertimeParamsForm } from "@/lib/rule-config-form";
import { RULE_EDITS, legalOvertimeFill, legalPensionFill, raiseAnnual, type OverviewRow, type RuleEditKey } from "@/lib/rule-overview";
import { EffectiveMonthFields, NumberInput, TierEditor, monthOf } from "./fields";
import { RuleFeedback } from "./RuleFeedback";
import type { RuleSettings } from "./useRuleSettings";

const hintCls = "mt-1 text-xs leading-5 text-gray-500";
const smallInput = "w-24 rounded-md border border-gray-300 px-2 py-1 text-base md:text-sm";

function Labeled({ label, hint, children }: { label: string; hint?: ReactNode; children: ReactNode }) {
  return (
    <div>
      <label className="block">
        <span className={labelCls}>{label}</span>
        {children}
      </label>
      {hint && <p className={hintCls}>{hint}</p>}
    </div>
  );
}

function Choice<T extends string>({ label, hint, value, options, onChange, disabled, testId }: { label: string; hint?: ReactNode; value: T; options: readonly (readonly [T, string])[]; onChange: (v: T) => void; disabled?: boolean; testId?: string }) {
  return (
    <Labeled label={label} hint={hint}>
      <select className={`${inputCls} disabled:bg-gray-50 disabled:text-gray-400`} value={value} disabled={disabled} data-testid={testId} onChange={(e) => onChange(e.target.value as T)}>
        {options.map(([v, text]) => (
          <option key={v} value={v}>{text}</option>
        ))}
      </select>
    </Labeled>
  );
}

function Check({ label, hint, checked, onChange }: { label: string; hint?: ReactNode; checked: boolean; onChange: (on: boolean) => void }) {
  return (
    <div>
      <label className="flex min-h-11 items-center gap-2 rounded-md border border-gray-200 px-3 py-2 text-sm text-gray-800">
        <input type="checkbox" className="h-4 w-4 shrink-0" checked={checked} onChange={(e) => onChange(e.target.checked)} />
        {label}
      </label>
      {hint && <p className={hintCls}>{hint}</p>}
    </div>
  );
}

function OvertimeFields({ editKey, s }: { editKey: RuleEditKey; s: RuleSettings }) {
  const card = s.ot!;
  const form = card.form;
  const config = s.shownConfig!;
  const patch = s.patchOt;
  const number = (key: keyof OvertimeParamsForm & ("unitMinutes" | "minimumMinutes" | "mealAfterMinutes" | "mealDeductMinutes" | "dailyCapMinutes" | "monthlyCapHours" | "hourlyWageDivisor" | "fixedHolidayMinChargeHours" | "flatHourly" | "dailyRegularHours" | "nightMultiplier" | "bonusBase" | "flexWorkMinutes" | "lunchMinutes"), label: string, hint?: ReactNode, rest: { min?: number; step?: string; disabled?: boolean } = {}) => (
    <Labeled label={label} hint={hint}>
      <NumberInput min={0} className={`${inputCls} disabled:bg-gray-50 disabled:text-gray-400`} value={form[key]} onChange={(e) => patch({ [key]: e.target.value })} {...rest} />
    </Labeled>
  );
  const tiers = (which: "weekdayTiers" | "restDayTiers" | "holidayTiers" | "regularLeaveTiers", title: string, label: string) => (
    <TierEditor
      title={title}
      hint="照實際加班時數一段一段算"
      tiers={form[which]}
      warning={tierTableProblem(card.loaded[which], label) && tierTableProblem(form[which], label)}
      onChange={(index, field, value) => patch({ [which]: form[which].map((t, i) => (i === index ? { ...t, [field]: value } : t)) })}
    />
  );
  switch (editKey) {
    case "weekdayRate":
      return tiers("weekdayTiers", "平日加班", "平日加班倍率");
    case "restDayRate":
      return tiers("restDayTiers", "休息日出勤", "休息日加班倍率");
    case "holidayMin":
      return number("fixedHolidayMinChargeHours", "國定假日做 1 給 8（小時）", fixedHolidayUsesLegalFloor(config) ? "出勤不足 8 小時以 8 小時計。這是法定下限，填小於 8 不會生效" : "出勤不足這個時數，仍以這個時數計；留空＝沒有保底");
    case "holidayPay":
      return (
        <Choice<FixedHolidayPay>
          label="國定假日出勤加發"
          value={form.fixedHolidayPay}
          onChange={(v) => patch({ fixedHolidayPay: v })}
          options={[["statutory", "做 1 給 8（預設）"], ["max_weekday", "做 1 給 8 與平日加班倍率取高者"]]}
        />
      );
    case "regularLeavePay":
      return (
        <Choice<RegularLeavePay>
          label="例假出勤加發"
          value={form.regularLeavePay}
          onChange={(v) => patch({ regularLeavePay: v })}
          options={[["max_rest_day", "法定與休息日算法取高者（預設）"], ["statutory", "只算法定（加發一日）"]]}
        />
      );
    case "monthlyCap":
      return number("monthlyCapHours", "月加班上限（小時）", "留空＝40 小時。送加班單超過就會標記", { step: "any" });
    case "dailyCap":
      return number("dailyCapMinutes", "單日加班上限（分）", "填分鐘數：4 小時＝240 分。留空＝240。只用來提醒，不會少算加班費");
    case "basis":
      return (
        <Choice<OvertimeBasis>
          label="加班起算"
          value={form.basis}
          onChange={(v) => patch({ basis: v })}
          options={[["regularHours", `超過每日正常工時（${config.payroll.dailyRegularHours ?? 8} 小時）`], ["shift", "超過當天班表工時"]]}
        />
      );
    case "rounding":
      return (
        <>
          {number("minimumMinutes", "最低計入（分）", "加班滿幾分鐘才算；0＝沒有門檻")}
          {number("unitMinutes", "取整單位（分）", "1＝照實際分鐘，不取整", { min: 1 })}
          <Choice<OvertimeRoundingMode>
            label="取整模式"
            value={form.mode}
            onChange={(v) => patch({ mode: v })}
            options={[["floor", "無條件捨去"], ["nearest", "四捨五入"], ["ceil", "無條件進位"]]}
          />
        </>
      );
    case "meal": {
      const disabled = !form.mealBreakEnabled;
      return (
        <>
          <Check label="啟用晚餐扣除" checked={form.mealBreakEnabled} onChange={(on) => patch({ mealBreakEnabled: on })} />
          <Choice<"auto" | "opt_in">
            label="晚餐扣除方式"
            disabled={disabled}
            value={form.mealMode}
            // 換方式時把門檻／扣除分鐘換成該方式的建議值（仍可再改）。
            onChange={(v) => patch(v === "opt_in" ? { mealMode: v, mealAfterMinutes: "0", mealDeductMinutes: "60" } : { mealMode: "auto", mealAfterMinutes: "180", mealDeductMinutes: "30" })}
            options={[["opt_in", "員工勾選「有用公司晚餐」才扣"], ["auto", "加班超過門檻就自動扣"]]}
            hint={form.mealMode === "opt_in" ? "當天有加班時，員工下班打卡會看到「今天有用公司晚餐」（預設不勾），人資可以在月表修正。" : undefined}
          />
          <div className="grid grid-cols-2 gap-3">
            {number("mealAfterMinutes", "加班超過幾分鐘才扣", undefined, { disabled })}
            {number("mealDeductMinutes", "扣除分鐘", undefined, { disabled })}
          </div>
        </>
      );
    }
    case "offDayBreak":
      return (
        <>
          <Check
            label="休息日、例假、國定假日出勤，連續工作滿 4 小時後扣休息（每次最多 30 分鐘）"
            checked={form.offDayBreakEnabled}
            onChange={(on) => patch({ offDayBreakEnabled: on })}
            hint="只扣超過 4 小時的部分：做 4 小時算 4 小時、做 5 小時算 4.5 小時、做 8 小時算 7.5 小時。中間有 30 分鐘以上的休息（休息卡、分次打卡、已扣的午休或晚餐）就重新計時，例如 08:00–12:00、13:00–17:00 算足 8 小時。國定假日和例假的保底不受影響。"
          />
          {form.offDayBreakEnabled && (
            <Labeled label="從哪一天的出勤開始扣" hint="這天以前的出勤不變">
              <input type="date" className={inputCls} value={form.offDayBreakFrom} onChange={(e) => patch({ offDayBreakFrom: e.target.value })} />
            </Labeled>
          )}
        </>
      );
    case "beyondCap":
      return (
        <Choice<OvertimeBeyondCap>
          label="超過上限"
          value={form.beyondCap}
          onChange={(v) => patch({ beyondCap: v })}
          options={[["settle_separately", "另外給付（不進薪資單）"], ["warn", "只提醒（薪資照算）"], ["pay_in_month", "照付進當月薪資（只提醒，不擋核准）"]]}
          hint="「另外給付」＝超過的時數記到加班另行給付（現金或補休），不算進出勤月表與薪資單。"
        />
      );
    case "alerts":
      return (
        <fieldset>
          <legend className={labelCls}>月加班提醒門檻（小時，由小到大）</legend>
          <div className="flex gap-2">
            {form.monthlyAlertHours.map((hours, i) => (
              <NumberInput
                key={i}
                min={0}
                aria-label={`第 ${i + 1} 個提醒門檻`}
                className={inputCls}
                value={hours}
                onChange={(e) => patch({ monthlyAlertHours: form.monthlyAlertHours.map((v, j) => (j === i ? e.target.value : v)) })}
              />
            ))}
          </div>
          <p className={hintCls}>預設 36、40、46 小時。全部留空＝不提醒</p>
          {form.monthlyAlertHours.every((v) => v.trim() === "") && <p className="mt-1 text-xs text-amber-700">目前全部留空：不會有月加班提醒</p>}
        </fieldset>
      );
    case "preApproval":
      return <Check label="加班須事前核准" checked={form.requirePreApproval} onChange={(on) => patch({ requirePreApproval: on })} hint="沒有核准的假日出勤、延長工時，會在月表列為待確認。" />;
    case "unapproved":
      return (
        <>
          <Check label="未核准的加班不計入薪資" checked={form.excludeUnapproved} onChange={(on) => patch({ excludeUnapproved: on })} hint="月表會顯示「未核准 X 分鐘，未計入」，打卡紀錄不會刪除。" />
          <p className="rounded-md bg-red-50 px-3 py-2 text-xs leading-5 text-red-700">
            勞動法風險：依勞動事件法第 38 條，出勤紀錄內的時間推定為經雇主同意執行職務；員工實際有工作卻不給加班費，可能違反勞基法第 24 條並受罰。開啟前請先諮詢勞資顧問。
          </p>
        </>
      );
    case "divisor":
      return number("hourlyWageDivisor", "時薪除數", "時薪 = 本薪 ÷ 這個數字。留空＝240", { min: 1 });
    case "wageBase":
      return <Check label="全勤獎金計入加班費基數" checked={form.includeAttendanceBonus} onChange={(on) => patch({ includeAttendanceBonus: on })} hint="月薪制：當月實際發放的全勤獎金，算進加班費與夜間加給的時薪。" />;
    case "lateEarly":
      return <Check label="遲到早退扣款" checked={form.lateEarlyEnabled} onChange={(on) => patch({ lateEarlyEnabled: on })} />;
    case "approvedSheet":
      return <Check label="結算薪資前須出勤表已核准" checked={form.requireApprovedSheet} onChange={(on) => patch({ requireApprovedSheet: on })} />;
    case "anomalyAck":
      return <Check label="結算薪資前須待確認項目已確認" checked={form.requireAnomalyAck} onChange={(on) => patch({ requireAnomalyAck: on })} />;
    case "hourlyRounding":
      return (
        <Check
          label="本俸逐日取整"
          checked={form.hourlyDailyRoundingEnabled}
          onChange={(on) => patch({ hourlyDailyRoundingEnabled: on })}
          hint={`勾選後，每天正常工時以 30 分鐘為單位無條件捨去，每天最多 ${config.payroll.dailyRegularHours ?? 8} 小時；本俸＝合計 × 時薪。不勾＝照分鐘計。改完要重算月表。`}
        />
      );
    case "hourlyLunch":
      return <Check label="午休跨過整段才扣" checked={form.hourlyLunchFullSpanOnly} onChange={(on) => patch({ hourlyLunchFullSpanOnly: on })} hint="不勾＝上班時間和午休重疊幾分鐘就扣幾分鐘。改完要重算月表。" />;
    case "hourlyEarly":
      return <Check label="彈性上班 08:00 前的打卡照實計入" checked={form.hourlyIgnoreFlexStartCutoff} onChange={(on) => patch({ hourlyIgnoreFlexStartCutoff: on })} hint="勾選後，從實際上班卡開始算工時。不勾＝08:00 前不算工時。改完要重算月表。" />;
    case "excelScope":
      return (
        <Choice<"hourly" | "all">
          label="套用範圍"
          value={form.excelCalcAppliesTo}
          onChange={(v) => patch({ excelCalcAppliesTo: v })}
          options={[["hourly", "只有時薪制員工"], ["all", "全部員工（月薪制套用前請先確認）"]]}
        />
      );
    case "payDay": {
      const day = (key: "payDayHourly" | "payDayMonthly", label: string) => (
        <Labeled label={label}>
          <input className={inputCls} inputMode="numeric" value={form[key]} onChange={(e) => patch({ [key]: e.target.value.replace(/\D/g, "").slice(0, 2) })} />
        </Labeled>
      );
      return (
        <>
          <div className="grid grid-cols-2 gap-3">
            {day("payDayHourly", "時薪制：次月幾日")}
            {day("payDayMonthly", "月薪制：次月幾日")}
          </div>
          <p className={hintCls}>例：11 月薪資、填 5 → 印 115.12.5。留空＝不顯示。</p>
        </>
      );
    }
    case "holidayRate":
      return (<>{tiers("holidayTiers", "國定假日出勤", "國定假日倍率")}
        <Check label="一律轉補休（不發加班費）" checked={form.holidayCompTime} onChange={(on) => patch({ holidayCompTime: on })} hint="補休要員工自願、公司同意，不能一律規定。" />
        {number("flatHourly", "固定加班時薪（元）", "留空＝照倍率算；有填就蓋掉所有倍率", { step: "any" })}</>);
    case "regularLeaveRate":
      return (<>{tiers("regularLeaveTiers", "例假日出勤", "例假日倍率")}
        <Check label="一律轉補休（不發加班費）" checked={form.regularLeaveCompTime} onChange={(on) => patch({ regularLeaveCompTime: on })} hint="補休要員工自願、公司同意，不能一律規定。" />
        </>);
    case "dailyRegular":
      return number("dailyRegularHours", "每日正常工時（小時）", "法定 8 小時以內；超過的部分才算加班", { step: "any" });
    case "night":
      return (<>
        <div className="grid grid-cols-2 gap-3">
          <Labeled label="夜間起"><input type="time" className={inputCls} value={form.nightFrom} onChange={(e) => patch({ nightFrom: e.target.value })} /></Labeled>
          <Labeled label="夜間迄"><input type="time" className={inputCls} value={form.nightTo} onChange={(e) => patch({ nightTo: e.target.value })} /></Labeled>
        </div>
        {number("nightMultiplier", "夜間加給倍率", "夜間時數 × 加班時薪 × 這個倍率", { step: "any" })}
      </>);
    case "attendanceBonus":
      return (<>
        {number("bonusBase", "全勤獎金（元）", "0＝沒有全勤獎金")}
        <fieldset>
          <legend className={labelCls}>遲到扣款（累計分鐘上限／扣元，空白上限＝超過全部）</legend>
          <div className="space-y-2">
            {form.bonusTiers.map((t, i) => (
              <div key={i} className="grid grid-cols-2 gap-2">
                <NumberInput min={0} aria-label={`第 ${i + 1} 段遲到上限`} className={inputCls} value={t.lateMinutesUpTo} onChange={(e) => patch({ bonusTiers: form.bonusTiers.map((v, j) => (j === i ? { ...v, lateMinutesUpTo: e.target.value } : v)) })} />
                <NumberInput min={0} aria-label={`第 ${i + 1} 段扣款`} className={inputCls} value={t.deduct} onChange={(e) => patch({ bonusTiers: form.bonusTiers.map((v, j) => (j === i ? { ...v, deduct: e.target.value } : v)) })} />
              </div>
            ))}
            <Button size="sm" variant="secondary" onClick={() => patch({ bonusTiers: [...form.bonusTiers, { lateMinutesUpTo: "", deduct: "" }] })}>＋一段</Button>
          </div>
        </fieldset>
      </>);
    case "flex":
      return (<>
        <Check label="啟用彈性上班" checked={form.flexEnabled} onChange={(on) => patch({ flexEnabled: on })} hint="只套用沒排班的上班日。" />
        {form.flexEnabled && (<>
          <div className="grid grid-cols-2 gap-3">
            <Labeled label="最早上班"><input type="time" className={inputCls} value={form.flexStartFrom} onChange={(e) => patch({ flexStartFrom: e.target.value })} /></Labeled>
            <Labeled label="最晚上班"><input type="time" className={inputCls} value={form.flexStartUntil} onChange={(e) => patch({ flexStartUntil: e.target.value })} /></Labeled>
          </div>
          {number("flexWorkMinutes", "應工作分鐘（不含午休）", "480＝8 小時")}
          <Labeled label="生效日（留空＝一律套用）"><input type="date" className={inputCls} value={form.flexEffectiveFrom} onChange={(e) => patch({ flexEffectiveFrom: e.target.value })} /></Labeled>
        </>)}
      </>);
    case "defaultLunch":
      return (<div className="grid grid-cols-2 gap-3">
        <Labeled label="午休開始"><input type="time" className={inputCls} value={form.lunchStart} onChange={(e) => patch({ lunchStart: e.target.value })} /></Labeled>
        {number("lunchMinutes", "午休分鐘", "0＝不扣")}
      </div>);
    default:
      return null;
  }
}

function AnnualFields({ editKey, s }: { editKey: RuleEditKey; s: RuleSettings }) {
  const form = s.annual!.form;
  const patch = s.patchAnnual;
  const { leaveTypes } = s;
  if (editKey === "annualBasis") {
    return (
      <Choice<AnnualLeaveBasis>
        label="制度"
        value={form.basis}
        onChange={(v) => patch({ basis: v })}
        options={[["anniversary", "到職日週年制（特休自動發放）"], ["calendar", "曆年制（特休不自動發放）"]]}
        hint="法律以到職日起算；曆年制要另外和員工約定。事假、病假的年度額度跟著同一個制度。"
      />
    );
  }
  if (editKey === "annualType") {
    const known = leaveTypes?.some((t) => t.code === form.typeCode);
    return (
      <>
        <Choice
          label="對應假別"
          value={known ? form.typeCode : ""}
          disabled={!leaveTypes?.length}
          onChange={(v) => patch({ typeCode: v })}
          options={[["", leaveTypes?.length ? "請選擇假別" : "請先新增假別"], ...(leaveTypes ?? []).map((t) => [t.code, t.name] as const)]}
        />
        {leaveTypes && form.typeCode && !known && <p className="text-xs text-amber-700">原設定的假別已不存在，請重新選擇有效假別。</p>}
      </>
    );
  }
  const setTier = (index: number, field: "minMonths" | "days", value: string) => patch({ tiers: form.tiers.map((t, i) => (i === index ? { ...t, [field]: value } : t)) });
  const number = (key: "afterMonths" | "perYearDays" | "maxDays", label: string, step?: string) => (
    <Labeled label={label}>
      <NumberInput min={0} step={step} className={inputCls} value={form[key]} onChange={(e) => patch({ [key]: e.target.value })} />
    </Labeled>
  );
  return (
    <>
      <div>
        <p className={labelCls}>年資對照表</p>
        <StickyTableScroll className="rounded-lg border border-gray-100">
          <table className="w-full text-left text-sm">
            <thead>
              <tr className="border-b border-gray-100 text-xs text-gray-500">
                <th className="py-1.5 pl-3">年資滿（月）</th>
                <th className="py-1.5">給假（日）</th>
                <th className="py-1.5 pr-3"><span className="sr-only">刪除</span></th>
              </tr>
            </thead>
            <tbody>
              {form.tiers.map((row, i) => (
                <tr key={i} className="border-t border-gray-50">
                  <td className="py-1.5 pl-3">
                    <NumberInput min={0} aria-label={`第 ${i + 1} 列年資滿幾個月`} className={smallInput} value={row.minMonths} onChange={(e) => setTier(i, "minMonths", e.target.value)} />
                  </td>
                  <td className="py-1.5">
                    <NumberInput min={0} step="any" aria-label={`第 ${i + 1} 列給幾日`} className={smallInput} value={row.days} onChange={(e) => setTier(i, "days", e.target.value)} />
                  </td>
                  <td className="py-1.5 pr-3 text-right">
                    <button type="button" onClick={() => patch({ tiers: form.tiers.filter((_, idx) => idx !== i) })} className="min-h-9 px-2 text-xs text-red-600 hover:underline">
                      刪除
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </StickyTableScroll>
        <div className="mt-2 flex flex-wrap items-center gap-3">
          <button type="button" onClick={() => patch({ tiers: [...form.tiers, { minMonths: "", days: "" }] })} className="rounded-md border border-gray-300 px-3 py-1.5 text-sm text-gray-700">
            新增一列
          </button>
          <button type="button" onClick={() => patch({ tiers: DEFAULT_ANNUAL_TIERS })} className="text-xs text-gray-600 underline">
            還原成法定年資表
          </button>
        </div>
      </div>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        {number("afterMonths", "滿幾個月後逐年遞增")}
        {number("perYearDays", "每滿一年加給（日）", "any")}
        {number("maxDays", "加給上限（日）", "any")}
      </div>
      {s.annualProblem && <ErrorText>{s.annualProblem}</ErrorText>}
    </>
  );
}

function PensionFields({ editKey, s }: { editKey: RuleEditKey; s: RuleSettings }) {
  const form = s.pension!.form;
  return (
    <>
      {editKey === "selfContrib" && (
        <Choice<"pension_wage" | "labor_insured">
          label="勞工自提基數"
          value={form.selfContribBase}
          onChange={(v) => s.patchPension({ selfContribBase: v })}
          options={[["pension_wage", "勞退月提繳工資（預設，與公司提撥相同）"], ["labor_insured", "勞保投保薪資"]]}
        />
      )}
      {editKey === "pensionRate" && (
        <Labeled label="雇主提撥率（%）" hint="可以填 6～100；留空＝6%。這是公司成本，不從員工薪水扣">
          <NumberInput min={6} max={100} step="any" placeholder="6" className={inputCls} value={form.employerRatePct} onChange={(e) => s.patchPension({ employerRatePct: e.target.value })} data-testid="employer-pension-rate" />
        </Labeled>
      )}
      {editKey === "mealTaxFree" && (
        <Labeled label="伙食費每月免稅額（元）" hint="留空＝3,000 元">
          <MoneyInput placeholder="3000" className={inputCls} value={form.mealTaxFree} onValueChange={(v) => s.patchPension({ mealTaxFree: v })} data-testid="meal-tax-free" />
        </Labeled>
      )}
      {s.pensionProblem && <ErrorText>{s.pensionProblem}</ErrorText>}
    </>
  );
}

export function RuleEditSheet({ row, rules, s, onClose, onSaved }: { row: (OverviewRow & { edit: RuleEditKey }) | null; rules: EngineRules; s: RuleSettings; onClose: () => void; onSaved: () => void }) {
  if (!row) return null;
  const { edit } = row;
  const { card } = RULE_EDITS[edit];
  // 只有比所選月份更晚採用的版本才帶不到這次修改；同月或更早的會當底稿，不用提醒。
  const chosenMonth = monthOf(s.effective[card], s.shownMonth);
  const later = s.scheduled.filter((v) => (v.effectiveFrom ?? "").slice(0, 7) > chosenMonth);

  function close() {
    if (s.saving) return;
    if (s.isDirty(card) && !window.confirm("有還沒儲存的修改，關閉就不見了。要關閉嗎？")) return;
    s.discardCard(card);
    s.clearFeedback();
    onClose();
  }

  function fillLegal() {
    if (edit === "annualDays") return s.patchAnnual(raiseAnnual(s.annual!.form));
    if (card === "pension") return s.patchPension(legalPensionFill(edit) ?? {});
    s.patchOt(legalOvertimeFill(edit, s.ot!.form, rules) ?? {});
  }

  return (
    <BottomSheet
      open
      onClose={close}
      title={`修改：${row.item}`}
      footer={
        <div className="flex justify-end gap-2">
          <Button variant="secondary" onClick={close} disabled={s.saving}>取消</Button>
          <Button variant="primary" disabled={s.locked} loading={s.saving} onClick={async () => { if (await s.saveCard(card, edit === "annualType")) onSaved(); }}>
            儲存
          </Button>
        </div>
      }
    >
      <div className="space-y-4">
        <dl className="grid grid-cols-2 gap-3 rounded-xl bg-gray-50 px-3 py-2.5 text-sm">
          <div>
            <dt className="text-xs text-gray-500">{s.viewing ? `第 ${s.viewing.version} 版的設定` : "目前設定"}</dt>
            <dd className="mt-0.5 whitespace-pre-line font-medium text-gray-900">{row.company}</dd>
          </div>
          <div>
            <dt className="text-xs text-gray-500">法規建議</dt>
            <dd className="mt-0.5 whitespace-pre-line font-medium text-gray-900">{row.statutory}</dd>
          </div>
        </dl>
        <RuleFeedback s={s} />
        <fieldset disabled={s.locked} className="min-w-0 space-y-4">
          {row.fillable && (
            <div>
              <Button variant="secondary" size="sm" onClick={fillLegal}>填入法規建議值</Button>
              <p className={hintCls}>只填進下面的欄位，按「儲存」才會生效。{["weekdayRate", "restDayRate", "annualDays"].includes(edit) ? "比法定好的部分會保留。" : ""}</p>
            </div>
          )}
          {card === "ot" ? <OvertimeFields editKey={edit} s={s} /> : card === "annual" ? <AnnualFields editKey={edit} s={s} /> : <PensionFields editKey={edit} s={s} />}
          <div className="border-t border-gray-100 pt-4">
            <EffectiveMonthFields now={s.shownMonth} value={s.effective[card]} onChange={(next) => s.setEffective(card, next)} groupName={`${card}-effective-mode`} />
            {later.length > 0 && (
              <p className="mt-2 text-xs leading-5 text-amber-800">
                {later.map((v) => `第 ${v.version} 版已排定 ${v.effectiveFrom?.slice(0, 7)} 起採用`).join("、")}。這次的修改不會自動帶進去，需要的話請再以那個月份存一次。
              </p>
            )}
          </div>
        </fieldset>
      </div>
    </BottomSheet>
  );
}

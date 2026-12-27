"use client";

/** 規則參數頁共用的輸入元件：數字框、分段倍率表、採用月份。 */
import type { InputHTMLAttributes } from "react";
import { StickyTableScroll } from "@/components/StickyTableScroll";
import { labelCls } from "@/components/admin-ui";
import { BAD_NUMBER, type TierFormRow } from "@/lib/rule-config-form";

export function TierEditor({
  title,
  hint,
  tiers,
  warning,
  onChange,
}: {
  title: string;
  hint: string;
  tiers: TierFormRow[];
  warning?: string | null;
  onChange: (index: number, field: "uptoHours" | "multiplier", value: string) => void;
}) {
  return (
    <div>
      <p className="mb-2 text-sm font-medium text-gray-700">{title}</p>
      <StickyTableScroll className="rounded-lg border border-gray-100">
        <table className="w-full text-left text-sm">
          <thead>
            <tr className="border-b border-gray-100 text-xs text-gray-500">
              <th className="py-1.5 pl-3">段別</th>
              <th className="py-1.5">上限（小時）</th>
              <th className="py-1.5 pr-3">倍率</th>
            </tr>
          </thead>
          <tbody>
            {tiers.map((row, i) => (
              <tr key={i} className="border-t border-gray-50">
                <td className="py-1.5 pl-3 text-xs text-gray-500">第 {i + 1} 段</td>
                <td className="py-1.5">
                  <NumberInput
                    min={0}
                    step="any"
                    placeholder="無上限"
                    aria-label={`${title} 第 ${i + 1} 段上限`}
                    value={row.uptoHours}
                    onChange={(e) => onChange(i, "uptoHours", e.target.value)}
                    className="w-24 rounded-md border border-gray-300 px-2 py-1 text-sm"
                  />
                </td>
                <td className="py-1.5 pr-3">
                  <NumberInput
                    min={0}
                    step="any"
                    aria-label={`${title} 第 ${i + 1} 段倍率`}
                    value={row.multiplier}
                    onChange={(e) => onChange(i, "multiplier", e.target.value)}
                    className="w-24 rounded-md border border-gray-300 px-2 py-1 text-sm"
                  />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </StickyTableScroll>
      {warning && <p className="mt-1 text-xs text-amber-700">目前存的倍率表有問題：{warning}</p>}
      <p className="mt-1 text-xs text-gray-400">{hint}。最後一段的上限留空＝沒有上限；整列留空＝沒有這一段</p>
    </div>
  );
}

/** 數字框：打了瀏覽器認不得的內容時回報 BAD_NUMBER，不當成留空（畫面上的字不動）。 */
export function NumberInput({ value, onChange, ...rest }: Omit<InputHTMLAttributes<HTMLInputElement>, "type" | "value" | "onChange"> & { value: string; onChange: (e: { target: { value: string } }) => void }) {
  const read = (e: { target: EventTarget & { value?: string; validity?: ValidityState } }) =>
    onChange({ target: { value: e.target.validity?.badInput ? BAD_NUMBER : (e.target.value ?? "") } });
  // 空白框直接打錯字時 value 前後都是空字串，React 不會發 onChange，要靠 onInput。
  return <input {...rest} type="number" value={value === BAD_NUMBER ? "" : value} onChange={read} onInput={read} />;
}

/* --------------------------------------------- 規則版本採用月份（C4） --- */
/** 後端以整個月選版，所以只選月份：本月／下個月／指定月份（'YYYY-MM'）。 */
export type EffectiveChoice = { mode: "now" | "nextMonth" | "custom"; month: string };
export type RuleSlot = "ot" | "annual" | "pension" | "json";
export const DEFAULT_EFFECTIVE: EffectiveChoice = { mode: "nextMonth", month: "" };

/** 今天所屬月份 'YYYY-MM'；時區與後端選版一致（台北）。 */
export function thisMonth(): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Taipei", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date()).slice(0, 7);
}

export function addMonths(month: string, n: number): string {
  const [y, m] = month.split("-").map(Number);
  const total = y! * 12 + (m! - 1) + n;
  return `${Math.floor(total / 12)}-${String((total % 12) + 1).padStart(2, "0")}`;
}

/** 選的時間 → 月份；還沒選＝空字串。`now`＝本月。 */
export function monthOf({ mode, month }: EffectiveChoice, now: string): string {
  return mode === "custom" ? month : mode === "now" ? now : addMonths(now, 1);
}

export function EffectiveMonthFields({ now, value, onChange, groupName }: { now: string; value: EffectiveChoice; onChange: (next: EffectiveChoice) => void; groupName: string }) {
  const months = Array.from({ length: 24 }, (_, i) => addMonths(now, i));
  if (value.month && !months.includes(value.month)) months.push(value.month);
  const options = [
    ["now", `本月（${now}）整個月都會採用`],
    ["nextMonth", `下個月（${addMonths(now, 1)}）起採用`],
    ["custom", "指定月份起採用"],
  ] as const;
  return (
    <div>
      <label className={labelCls}>從哪個月開始採用</label>
      <div className="flex flex-wrap items-center gap-4">
        {options.map(([mode, text]) => (
          <label key={mode} className="flex items-center gap-1.5 text-sm text-gray-700">
            <input type="radio" name={groupName} checked={value.mode === mode} onChange={() => onChange({ ...value, mode })} />
            {text}
          </label>
        ))}
        {value.mode === "custom" && (
          <select
            aria-label="採用月份"
            value={value.month}
            onChange={(e) => onChange({ ...value, month: e.target.value })}
            className="rounded-md border border-gray-300 px-2 py-1.5 text-sm"
          >
            <option value="">請選擇月份</option>
            {months.map((m) => (
              <option key={m} value={m}>{m}</option>
            ))}
          </select>
        )}
      </div>
    </div>
  );
}

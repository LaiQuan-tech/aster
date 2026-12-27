import { z } from "zod"

/**
 * 人工填寫金額的共用檢查（特休折現、加班超額另計、非員工所得；規則比照 routes/payroll-adjustments.ts 的 amountSchema）：
 * 有上限、最多兩位小數。`positive`＝必須大於 0（不可存成 0.00）；`integer`＝只能整數元（扣繳稅額、補充保費）。
 */
export const MAX_MANUAL_AMOUNT = 99_999_999.99

export function manualAmount(opts: { positive?: boolean; integer?: boolean } = {}) {
  return z
    .number()
    .finite()
    .refine((n) => (opts.positive ? n > 0 : n >= 0), opts.positive ? "金額要大於 0" : "金額不可為負數")
    .refine((n) => n <= MAX_MANUAL_AMOUNT, "金額超出範圍")
    .refine((n) => (opts.integer ? Number.isInteger(n) : Math.abs(n * 100 - Math.round(n * 100)) < 1e-6), opts.integer ? "金額只能填整數元" : "金額最多兩位小數")
}

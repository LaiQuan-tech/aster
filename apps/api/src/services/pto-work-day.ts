/**
 * 「整天特休」判定（特休出勤日 ptoWork 的門檻；2026-12-15）。結算（settlement.ts）是唯一呼叫者，
 * 判定結果寫在 attendance_days.anomaly.flags.ptoWork；薪資引擎、核准入帳（ledger.otDaySettledAsPtoWork）、
 * 補休帳對帳（ledger.reconcilePtoWorkCompTime）都只讀這個結果，不各自算分鐘，口徑一致。
 *
 * 門檻＝當日正常工時；時薪制有約定週工時 → min(正常工時, 週工時 ÷ 5 × 60)（部分工時「整天特休」不到 8 小時，
 * 與薪資引擎 dayDueMinutes 同口徑）。要有打卡（當天有出勤）才算特休出勤。
 */
export function isFullDayPto(input: {
  /** 當天已核准特休（code 'annual'）分鐘（settlement sliceLeave 切出來的）。 */
  ptoMinutes: number
  /** 當日正常工時分鐘（班別或 payroll.dailyRegularHours）。 */
  dayRegularMinutes: number
  /** 時薪制約定週工時換算的當日應到分鐘（週工時 ÷ 5 × 60）；沒有就不帶。 */
  agreedDailyMinutes?: number
}): boolean {
  const threshold =
    input.agreedDailyMinutes !== undefined && input.agreedDailyMinutes > 0
      ? Math.min(input.dayRegularMinutes, input.agreedDailyMinutes)
      : input.dayRegularMinutes
  return input.ptoMinutes > 0 && input.ptoMinutes >= threshold
}

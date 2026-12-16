/**
 * 出勤統計表：當月還沒有月表時，往前找最近有月表的月份（最多 12 個月）。
 *
 * 以前是 1、2、3…個月前逐支序列試（月初最多 12 個 RTT 白畫面）；現在每批 3 個月並行，
 * 一批裡有任何非空就停，取「最近」的那個——選取規則與序列版完全相同（最近的非空月份；都沒有 → null），
 * 只是最多多抓同一批裡較舊的 1～2 個月。
 */
export function prevPeriod(period: string, back: number): string {
  const [y, m] = period.split("-").map(Number);
  return new Date(Date.UTC(y!, m! - 1 - back, 1)).toISOString().slice(0, 7);
}

export async function findLatestNonEmptyPeriod<T>(
  period: string,
  fetchPeriod: (period: string) => Promise<T[]>,
  opts: { maxBack?: number; batch?: number; isStale?: () => boolean } = {},
): Promise<string | null> {
  const maxBack = opts.maxBack ?? 12;
  const batch = Math.max(1, opts.batch ?? 3);
  for (let start = 1; start <= maxBack; start += batch) {
    const backs = Array.from({ length: Math.min(batch, maxBack - start + 1) }, (_, i) => start + i);
    const results = await Promise.all(backs.map((back) => fetchPeriod(prevPeriod(period, back))));
    if (opts.isStale?.()) return null;
    const hit = results.findIndex((rows) => rows.length > 0);
    if (hit >= 0) return prevPeriod(period, backs[hit]!);
  }
  return null;
}

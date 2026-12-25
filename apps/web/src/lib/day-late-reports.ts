/**
 * 「當日總覽」的載入順序（純函式，測試在 __tests__/day-late-reports.test.ts；2026-12-26 效能）。
 *
 * 遲到說明 API 只能依月份查。以前等總覽回來、知道是哪個月才抓；現在用「選的日期，沒選＝台北的今天」先猜月份，
 * 跟總覽同時發。總覽回來的月份（租戶時區）跟猜的不同 → 丟掉猜的那份、改抓正確的月份。
 * 總覽先畫，遲到說明到了再補；遲到說明失敗不影響總覽。
 * 遲到說明比總覽早發出、晚套用：這段期間老闆做了決定（decisions 變了），手上那份就是決定前的，丟掉重抓，
 * 否則剛按的決定會變回「尚未決定」。
 */
export interface DayLoadDeps<O extends { from: string }, L> {
  /** 先猜的月份 `YYYY-MM`。 */
  guessMonth: string;
  fetchOverview: () => Promise<O>;
  fetchLate: (month: string) => Promise<L>;
  /** 這個畫面到目前為止做過幾次遲到決定。 */
  decisions: () => number;
  /** 這一輪還是不是最新的（換日期、換篩選、重新整理後舊的作廢）。 */
  isCurrent: () => boolean;
  onOverview: (res: O) => void;
  /** 總覽那個月份的遲到說明；null＝讀不到。 */
  onLate: (month: string, res: L | null) => void;
}

/** 總覽失敗會 reject（呼叫端顯示錯誤，遲到說明不動）。 */
export async function loadDayWithLate<O extends { from: string }, L>(deps: DayLoadDeps<O, L>): Promise<void> {
  const fetchLate = (month: string) => {
    const decisions = deps.decisions();
    return deps.fetchLate(month).then((res) => ({ res, decisions }), () => ({ res: null, decisions }));
  };
  const guessed = fetchLate(deps.guessMonth);
  const overview = await deps.fetchOverview();
  if (!deps.isCurrent()) return;
  deps.onOverview(overview);
  const month = overview.from.slice(0, 7);
  let late = await (month === deps.guessMonth ? guessed : fetchLate(month));
  while (deps.isCurrent() && late.decisions !== deps.decisions()) late = await fetchLate(month);
  if (deps.isCurrent()) deps.onLate(month, late.res);
}

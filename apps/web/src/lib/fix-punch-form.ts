/** 補卡表單的時間規則（2026-12-24；純函式）。後端 services/fix-punch-policy.ts 才是準，這裡只決定畫面。 */
import type { FixPunchContext } from "./ess-api";

export interface FixPunchTimeRule {
  /** submission＝以送出時間認定（唯讀）；backfill＝事後補上班卡；out＝下班卡。 */
  mode: "submission" | "backfill" | "out";
  /** 時間欄的預設值；空字串＝沒有預設，要自己填。 */
  defaultTime: string;
}

export function fixPunchTimeRule(input: {
  date: string;
  type: "in" | "out";
  /** 瀏覽器的今天；只在查不到後端規則時用。 */
  today: string;
  context: FixPunchContext | null;
}): FixPunchTimeRule {
  const context = input.context?.date === input.date ? input.context : null;
  if (input.type === "out") return { mode: "out", defaultTime: context?.outDefault ?? "" };
  const source = context?.inTimeSource ?? (input.date === input.today ? "submission" : "backfill");
  return { mode: source, defaultTime: "" };
}

/** 下班補卡不可填還沒發生的時間（後端 fix_punch_future_time 同一條）；today／now 是瀏覽器的今天與現在 HH:MM。 */
export function outInFuture(input: { date: string; time: string; today: string; now: string }): boolean {
  return input.date > input.today || (input.date === input.today && input.time > input.now);
}

/** 下班補卡填的時間晚於預設下班時間 → 提示另送加班單。 */
export function outLaterThanDefault(time: string, defaultTime: string): boolean {
  return /^\d{2}:\d{2}$/.test(time) && /^\d{2}:\d{2}$/.test(defaultTime) && time > defaultTime;
}

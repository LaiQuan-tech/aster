"use client";

/** 法規更新監測（後台「設定 → 法規更新」）的 API 呼叫與顯示規則。後端見 apps/api/src/routes/law-watch.ts。 */
import { apiErrorMessage, apiFetch } from "./api-client";

export interface LawWatchItem {
  id: string;
  title: string;
  date: string | null;
  url: string | null;
  draft?: boolean;
}

export interface LawWatchSource {
  key: string;
  name: string;
  group: "moj" | "bli" | "mol" | "laws_mol" | "dot" | "gazette";
  url: string;
  purpose: string;
  method: string;
  impacts: string[];
  status: "never" | "ok" | "failed";
  /** 太久沒有成功檢查（每天查的超過 3 天、每週查的超過 10 天；時間不足被延後的也算）。 */
  overdue: boolean;
  /** 每年出新表的來源：應該已公布、官網清單卻還找不到的西元年度；沒有＝null。 */
  awaitedYear: number | null;
  lastAttemptAt: string | null;
  lastSuccessAt: string | null;
  amendedOn: string | null;
  effectiveNote: string | null;
  latestItems: LawWatchItem[];
  consecutiveFailures: number;
  lastError: string | null;
  builtinLabel: string | null;
  /** 官網已有比系統內建版本新的內容。 */
  officialNewer: boolean;
  openChanges: number;
}

export interface LawWatchChange {
  id: string;
  sourceKey: string;
  sourceName: string;
  impacts: string[];
  amendedOn: string | null;
  previousAmendedOn: string | null;
  summary: string;
  items: LawWatchItem[];
  officialUrl: string;
  detectedAt: string;
  status: "open" | "resolved";
  resolvedAt: string | null;
  resolvedBy: string | null;
  resolveNote: string | null;
}

export interface LawWatchView {
  /** false＝資料表還沒建立。 */
  ready: boolean;
  canManage: boolean;
  cadence: "daily" | "weekly";
  /** 自動排程：enabled=false＝已關閉；stale＝超過 3 天沒執行。 */
  cron: { enabled: boolean; lastRunAt: string | null; stale: boolean };
  builtin: { connected: boolean; coveredYears: number[]; pending: Array<{ year: number; label: string }> };
  annualGap: { year: number; reasons: string[] } | null;
  sources: LawWatchSource[];
  changes: LawWatchChange[];
}

export interface LawWatchCheckResult {
  sources: Array<{ key: string; outcome: "baseline" | "unchanged" | "changed" | "failed" | "deferred"; error?: string }>;
}

export const getLawWatch = () => apiFetch<LawWatchView>("/law-watch");
export const checkLawWatch = () => apiFetch<LawWatchCheckResult>("/law-watch/check", { method: "POST", body: "{}" });
export const resolveLawChange = (id: string, note: string) =>
  apiFetch<{ ok: true }>(`/law-watch/changes/${encodeURIComponent(id)}/resolve`, { method: "POST", body: JSON.stringify({ note }) });

export const lawWatchError = (err: unknown) => apiErrorMessage(err, "操作失敗，請稍後再試");

export type LawTone = "gray" | "green" | "amber" | "red";

/** 來源狀態 Pill：失敗、逾期優先於「有待處理變動」，因為這兩種代表目前無法確認有沒有變動。 */
export function sourceStatus(s: Pick<LawWatchSource, "status" | "overdue" | "awaitedYear" | "openChanges" | "consecutiveFailures">): { text: string; tone: LawTone } {
  if (s.status === "failed") return { text: s.consecutiveFailures > 1 ? `檢查失敗（連續 ${s.consecutiveFailures} 次）` : "檢查失敗", tone: "red" };
  if (s.overdue) return { text: "逾期未檢查", tone: "red" };
  if (s.awaitedYear) return { text: "待確認", tone: "amber" };
  if (s.openChanges > 0) return { text: `${s.openChanges} 筆變動待處理`, tone: "amber" };
  if (s.status === "never") return { text: "尚未檢查", tone: "gray" };
  return { text: "無待處理變動", tone: "green" };
}

/** 頁首的排程狀態。 */
export function cronSummary(cron: LawWatchView["cron"]): { text: string; tone: LawTone } {
  const last = cron.lastRunAt ? `排程最後執行：${taipeiTime(cron.lastRunAt)}` : "排程尚未執行過";
  if (!cron.enabled) return { text: `自動檢查已關閉。${last}`, tone: "amber" };
  if (cron.stale) return { text: `自動檢查已停擺，超過 3 天沒有執行。${last}`, tone: "red" };
  return { text: last, tone: cron.lastRunAt ? "gray" : "amber" };
}

/** 「立即檢查」結束後的一句話；有失敗或沒檢查完就不是成功。 */
export function checkSummary(result: LawWatchCheckResult): { text: string; tone: "success" | "error" } {
  const count = (o: LawWatchCheckResult["sources"][number]["outcome"]) => result.sources.filter((s) => s.outcome === o).length;
  const parts = [
    [count("changed"), "個有更新待處理"],
    [count("unchanged"), "個無變動"],
    [count("baseline"), "個建立基準"],
    [count("failed"), "個檢查失敗"],
    [count("deferred"), "個時間不足、留待下次"],
  ] as const;
  const incomplete = count("failed") + count("deferred") > 0;
  const text = parts.filter(([n]) => n > 0).map(([n, label]) => `${n} ${label}`).join("、");
  return { text: `${incomplete ? "檢查未全部成功" : "檢查完成"}：${text}`, tone: incomplete ? "error" : "success" };
}

/** 台北時間 YYYY/MM/DD HH:mm。 */
export function taipeiTime(iso: string | null): string {
  if (!iso) return "—";
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return "—";
  return new Date(t + 8 * 3_600_000).toISOString().slice(0, 16).replace("T", " ").replace(/-/g, "/");
}

/** 只讓 https 的官方連結可點。 */
export function safeUrl(url: string | null | undefined): string | undefined {
  return url && /^https:\/\//i.test(url) ? url : undefined;
}

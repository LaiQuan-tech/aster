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
  group: "moj" | "bli" | "mol" | "laws_mol" | "dot" | "nhi";
  url: string;
  purpose: string;
  method: string;
  impacts: string[];
  status: "never" | "ok" | "failed";
  /** 太久沒有成功檢查（每月查一次，超過 35 天；時間不足被延後的也算）。 */
  overdue: boolean;
  /** 每年出新表的來源：應該已公布、官網清單卻還找不到的西元年度；沒有＝null。 */
  awaitedYear: number | null;
  lastAttemptAt: string | null;
  lastSuccessAt: string | null;
  amendedOn: string | null;
  effectiveNote: string | null;
  /** 最近一次成功查詢讀到的內容；還沒成功過＝null。 */
  read?: LawReadDetail | null;
  consecutiveFailures: number;
  lastError: string | null;
  builtinLabel: string | null;
  /** 官網已有比系統內建版本新的內容。 */
  officialNewer: boolean;
  openChanges: number;
}

/** 一次查詢從官方網頁讀到的內容。 */
export interface LawReadDetail {
  amendedOn: string | null;
  dateLabel: string;
  count: number;
  unit: "條" | "點" | "筆";
  effectiveNote: string | null;
  attachments: string[];
  items: LawWatchItem[];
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
  /** 自動排程：enabled=false＝已關閉；stale＝超過 3 天沒執行。 */
  cron: { enabled: boolean; lastRunAt: string | null; stale: boolean };
  builtin: { connected: boolean; coveredYears: number[]; pending: Array<{ year: number; label: string }> };
  annualGap: { year: number; reasons: string[] } | null;
  sources: LawWatchSource[];
  changes: LawWatchChange[];
}

export type LawOutcome = "baseline" | "unchanged" | "changed" | "failed" | "deferred";
export interface LawWatchCheckResult {
  sources: Array<{ key: string; outcome: LawOutcome; error?: string }>;
}

/** 查詢紀錄：每次實際查詢官方網站一筆。 */
export interface LawWatchRunSummary {
  id: string;
  trigger: "cron" | "manual";
  startedAt: string;
  finishedAt: string;
  /** 手動檢查是誰按的；自動＝null。 */
  actor: string | null;
  counts: Partial<Record<LawOutcome, number>>;
}
export interface LawWatchRunSource {
  key: string;
  name: string;
  url: string;
  outcome: LawOutcome;
  error: string | null;
  ms: number | null;
  read: LawReadDetail | null;
  change: string | null;
}
export interface LawWatchRunDetail extends LawWatchRunSummary {
  sources: LawWatchRunSource[];
}

export const getLawWatch = () => apiFetch<LawWatchView>("/law-watch");
export const getLawWatchRuns = (before?: string) =>
  apiFetch<{ runs: LawWatchRunSummary[]; hasMore: boolean }>(`/law-watch/runs${before ? `?before=${encodeURIComponent(before)}` : ""}`);
export const getLawWatchRun = (id: string) => apiFetch<LawWatchRunDetail>(`/law-watch/runs/${encodeURIComponent(id)}`);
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

export const OUTCOME_LABEL: Record<LawOutcome, { text: string; tone: LawTone }> = {
  changed: { text: "有變動", tone: "amber" },
  unchanged: { text: "無變動", tone: "green" },
  baseline: { text: "首次建立基準", tone: "gray" },
  failed: { text: "檢查失敗", tone: "red" },
  deferred: { text: "時間不足，留待下次", tone: "gray" },
};

/** 查詢紀錄一筆的摘要，例如「查了 29 個來源：有變動 1、檢查失敗 1、無變動 27」。 */
export function runSummary(run: Pick<LawWatchRunSummary, "counts">): string {
  const order: LawOutcome[] = ["changed", "failed", "unchanged", "baseline", "deferred"];
  const parts = order.filter((o) => (run.counts[o] ?? 0) > 0).map((o) => `${OUTCOME_LABEL[o].text} ${run.counts[o]}`);
  // 時間不足、留待下次的沒有真的查到，不算進「查了」。
  const total = order.filter((o) => o !== "deferred").reduce((sum, o) => sum + (run.counts[o] ?? 0), 0);
  return `查了 ${total} 個來源：${parts.join("、")}`;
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

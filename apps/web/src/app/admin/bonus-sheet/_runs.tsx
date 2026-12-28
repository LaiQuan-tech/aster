"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { StickyTableScroll } from "@/components/StickyTableScroll";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Button, Card, Empty, ErrorText, PrimaryButton, inputCls, labelCls } from "@/components/admin-ui";
import { BillingItemsTable, BonusAttentionLists, PendingBillingItems, ExcludedArchivedList, GrossProfitTable, ItemsTable, SkippedList, Stat, StatusBadge, WarningsList } from "../bonus-runs/_components";
import {
  createBonusRun,
  defaultBonusLabel,
  fmtMoney,
  getBonusSummary,
  humanizeBonusError,
  listBonusRuns,
  previewBonusRun,
  runGrandAmount,
  todayKey,
  type BonusRun,
  type BonusRunPreview,
  type BonusSummary,
} from "@/lib/bonus-api";

/**
 * 「獎金分潤」分頁上半部（原「獎金季發放」頁，2026-10-27 業主併入獎金分潤）：
 *   • 儀表板：歷年累計（只算已發放）——年度合計／歷年累計／最近一期／較上季，與各員工累計（年度篩選只影響儀表板）。
 *   • 發放批次：所有批次與狀態（草稿／待核准／已核准／已發放、沖銷），點期別進批次明細（送審、核准／退回、撤回、
 *     標記發放、匯出都在明細頁）；「＋ 新增季批次」試算→建立草稿。
 *     原儀表板的「各季發放」表（只列已發放）與這張清單重複，已拿掉——已發放的批次在這裡都看得到發放日、金額、人數、案數。
 *   • `onShowInSheet`（看得到總表的人才有）：每列「在總表看」把下方公司格式切到這一批；`shownRunId`＝目前總表顯示的批次，該列標示出來。
 * 規則：入帳幾成就發幾成、每季一批、草稿可改可刪、已發放凍結不可覆蓋（後端 services/bonus-run.ts 檔頭）。
 * 獎金池仍由專案頁人工填，這裡只做拆算與快照。API 是 requireHrAdmin；毛利類欄位依 canSeeProfit 遮罩（後端處理）。
 */
/** 從「還沒結算」提示帶進來的期別與基準日；每按一次是新物件，會再開一次對話框。 */
export type CreateSeed = { label: string; asOf: string };

export function BonusRunsSection({
  createSeed = null,
  shownRunId = null,
  onShowInSheet,
}: {
  createSeed?: CreateSeed | null;
  shownRunId?: string | null;
  onShowInSheet?: (runId: string) => void;
}) {
  const router = useRouter();
  const [runs, setRuns] = useState<BonusRun[]>([]);
  const [summary, setSummary] = useState<BonusSummary | null>(null);
  const [year, setYear] = useState<number | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // 新增季批次
  const [showCreate, setShowCreate] = useState(false);
  const [fLabel, setFLabel] = useState("");
  const [fAsOf, setFAsOf] = useState("");
  const [fNote, setFNote] = useState("");
  const [preview, setPreview] = useState<BonusRunPreview | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const [creating, setCreating] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const load = useCallback(async (y: number | null) => {
    setLoading(true);
    setError(null);
    try {
      const [list, sum] = await Promise.all([listBonusRuns(), getBonusSummary({ year: y })]);
      setRuns(list.runs);
      setSummary(sum.summary);
    } catch (err) {
      setError(humanizeBonusError(err, "載入失敗"));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load(year);
  }, [load, year]);

  const yearOptions = useMemo(() => {
    const ys = new Set<number>(summary?.years ?? []);
    ys.add(Number(todayKey().slice(0, 4)));
    return [...ys].sort((a, b) => b - a);
  }, [summary]);

  useEffect(() => {
    if (createSeed) openCreate(createSeed);
  }, [createSeed]);

  function openCreate(seed?: CreateSeed) {
    const today = todayKey();
    setFLabel(seed?.label ?? defaultBonusLabel(today));
    setFAsOf(seed?.asOf ?? today);
    setFNote("");
    setPreview(null);
    setFormError(null);
    setShowCreate(true);
  }

  async function runPreview() {
    setPreviewing(true);
    setFormError(null);
    try {
      const p = await previewBonusRun({ asOf: fAsOf, label: fLabel.trim() || undefined });
      setPreview(p);
      if (!fLabel.trim()) setFLabel(p.label);
    } catch (err) {
      setFormError(humanizeBonusError(err, "試算失敗"));
    } finally {
      setPreviewing(false);
    }
  }

  async function submitCreate() {
    if (!fLabel.trim() || !fAsOf) {
      setFormError("期別與基準日必填");
      return;
    }
    setCreating(true);
    setFormError(null);
    try {
      const detail = await createBonusRun({ asOf: fAsOf, label: fLabel.trim(), note: fNote.trim() || null });
      router.push(`/admin/bonus-runs/${detail.run.id}`);
    } catch (err) {
      setFormError(humanizeBonusError(err, "建立失敗"));
      setCreating(false);
    }
  }

  const cmp = summary?.comparison ?? null;

  // 頂部一目瞭然（2026-12-28 業主：「上面好複雜，要一目瞭然」）：待處理批次＋金額＋下一步一顆按鈕。
  // 下一步取流程最靠後的一批：已核准→去發放、送審中→去核准、草稿→繼續處理；都沒有就新增季批次。
  const openRuns = runs.filter((r) => r.status !== "paid");
  const openAmount = openRuns.reduce((s, r) => s + runGrandAmount(r.totals), 0);
  const nextRun =
    openRuns.find((r) => r.status === "approved") ?? openRuns.find((r) => r.status === "pending_approval") ?? openRuns.find((r) => r.status === "draft") ?? null;
  const nextLabel = nextRun
    ? nextRun.status === "approved"
      ? `去發放 ${nextRun.label}`
      : nextRun.status === "pending_approval"
        ? `去核准 ${nextRun.label}`
        : `繼續處理 ${nextRun.label} 草稿`
    : "＋ 新增季批次";
  const statusCount = (s: BonusRun["status"]) => openRuns.filter((r) => r.status === s).length;

  return (
    <div className="no-print space-y-4">
      {error && (
        <Card>
          <ErrorText>{error}</ErrorText>
        </Card>
      )}

      {/* ── 頂部摘要：待處理／金額／下一步 ─────────────────────── */}
      <Card>
        <div className="flex flex-wrap items-center gap-x-6 gap-y-2">
          <div>
            <p className="text-xs font-medium text-gray-500">待處理批次</p>
            <p className="text-lg font-semibold text-gray-900">
              {loading && runs.length === 0 ? "…" : `${openRuns.length} 批`}
              {openRuns.length > 0 && (
                <span className="ml-2 text-sm font-normal text-gray-500">
                  草稿 {statusCount("draft")}・送審中 {statusCount("pending_approval")}・已核准待發 {statusCount("approved")}
                </span>
              )}
            </p>
          </div>
          <div>
            <p className="text-xs font-medium text-gray-500">待發金額</p>
            <p className="text-lg font-semibold text-gray-900">{loading && runs.length === 0 ? "…" : `${fmtMoney(openAmount)} 元`}</p>
          </div>
          <div>
            <p className="text-xs font-medium text-gray-500">已發放累計</p>
            <p className="text-lg font-semibold text-gray-900">{summary ? `${fmtMoney(summary.allTimeTotal)} 元` : "…"}</p>
          </div>
          <div className="ml-auto">
            {nextRun ? (
              <Link
                href={`/admin/bonus-runs/${nextRun.id}`}
                className="inline-block rounded-xl px-4 py-2 text-sm font-medium text-white md:rounded-md"
                style={{ background: "var(--brand)" }}
              >
                {nextLabel}
              </Link>
            ) : (
              <PrimaryButton onClick={() => openCreate()}>{nextLabel}</PrimaryButton>
            )}
          </div>
        </div>
      </Card>

      {/* ── 歷年累計總表 ─────────────────────────────────────────── */}
      <Card>
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-base font-semibold text-gray-800">已發放累計</h2>
          <label className="flex items-center gap-2 text-sm text-gray-600">
            年度
            <select className={`${inputCls} w-auto`} value={year ?? ""} onChange={(e) => setYear(e.target.value ? Number(e.target.value) : null)}>
              <option value="">全部</option>
              {yearOptions.map((y) => (
                <option key={y} value={y}>
                  {y}
                </option>
              ))}
            </select>
          </label>
        </div>
        {loading && !summary ? (
          <Empty>載入中…</Empty>
        ) : !summary || summary.byQuarter.length === 0 ? (
          <Empty>{year ? `${year} 年` : "目前"}還沒有已發放的批次</Empty>
        ) : (
          <div className="space-y-4">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-[repeat(auto-fit,minmax(14rem,1fr))]">
              {year && <Stat label={`${year} 年發放合計`} value={`${fmtMoney(summary.yearTotal)} 元`} />}
              <Stat label="歷年累計" value={`${fmtMoney(summary.allTimeTotal)} 元`} />
              <Stat label={cmp?.latest ? `最近一期 ${cmp.latest.label}` : "最近一期"} value={cmp?.latest ? `${fmtMoney(cmp.latest.amount)} 元` : "—"} />
              <Stat
                label={cmp?.previous ? `較上季 ${cmp.previous.label}` : "較上季"}
                value={cmp?.delta == null ? "—" : `${cmp.delta >= 0 ? "+" : "−"}${fmtMoney(Math.abs(cmp.delta))} 元${cmp.deltaPct == null ? "" : `（${cmp.deltaPct >= 0 ? "+" : ""}${cmp.deltaPct}%）`}`}
                tone={cmp?.delta == null ? undefined : cmp.delta >= 0 ? "up" : "down"}
              />
            </div>
            {/* 各員工累計收合（2026-12-28 一目瞭然）：頂部只看總額，明細點開才看。 */}
            <details>
              <summary className="cursor-pointer text-sm font-medium underline-offset-2 hover:underline" style={{ color: "var(--brand)" }}>
                各員工累計（{summary.byEmployee.length} 人）{cmp?.latest && cmp.previous ? `・${cmp.latest.label} vs ${cmp.previous.label}` : ""}
              </summary>
              <StickyTableScroll>
                <table className="w-full whitespace-nowrap text-sm">
                  <thead>
                    <tr className="border-b text-left text-xs text-gray-500">
                      <th className="py-1.5 pr-2">員工</th>
                      <th className="py-1.5 pr-2 text-right">{year ? `${year} 年` : "本期範圍"}</th>
                      <th className="py-1.5 pr-2 text-right">歷年累計</th>
                      <th className="py-1.5 pr-2 text-right">較上季</th>
                    </tr>
                  </thead>
                  <tbody>
                    {summary.byEmployee.map((e) => {
                      const c = cmp?.byEmployee.find((x) => x.employeeId === e.employeeId);
                      return (
                        <tr key={e.employeeId} className="border-b last:border-0">
                          <td className="py-1.5 pr-2 text-gray-800">
                            {e.employeeName ?? e.employeeId}
                            {e.empNo && <span className="ml-1 text-xs text-gray-400">{e.empNo}</span>}
                          </td>
                          <td className="py-1.5 pr-2 text-right font-medium text-gray-900">{fmtMoney(e.amountYear)}</td>
                          <td className="py-1.5 pr-2 text-right text-gray-600">{fmtMoney(e.amountAllTime)}</td>
                          <td className={`py-1.5 pr-2 text-right ${c ? (c.delta >= 0 ? "text-emerald-700" : "text-red-600") : "text-gray-400"}`}>
                            {c ? `${c.delta >= 0 ? "+" : "−"}${fmtMoney(Math.abs(c.delta))}` : "—"}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </StickyTableScroll>
            </details>
          </div>
        )}
      </Card>

      {/* ── 批次列表 ─────────────────────────────────────────────── */}
      <Card>
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-base font-semibold text-gray-800">發放批次（{runs.length} 批）</h2>
            <p className="text-xs text-gray-500">點期別或「批次明細」進去送審、核准／退回、撤回、標記發放與匯出 Excel{onShowInSheet ? "；「在總表看」把下方公司格式切到這一批" : ""}。</p>
          </div>
          <PrimaryButton onClick={() => openCreate()}>＋ 新增季批次</PrimaryButton>
        </div>
        {loading && runs.length === 0 ? (
          <Empty>載入中…</Empty>
        ) : runs.length === 0 ? (
          <Empty>還沒有任何批次。按「＋ 新增季批次」試算本季應發。</Empty>
        ) : (
          <StickyTableScroll>
            <table className="w-full whitespace-nowrap text-sm">
              <thead>
                <tr className="border-b text-left text-xs text-gray-500">
                  <th className="py-1.5 pr-2">期別</th>
                  <th className="py-1.5 pr-2">狀態</th>
                  <th className="py-1.5 pr-2">基準日</th>
                  <th className="py-1.5 pr-2">發放日</th>
                  <th className="py-1.5 pr-2 text-right">本季應發</th>
                  <th className="py-1.5 pr-2 text-right">人數</th>
                  <th className="py-1.5 pr-2 text-right">案數</th>
                  <th className="py-1.5 pr-2 text-right">超發</th>
                  <th className="py-1.5 pr-2">備註</th>
                  <th className="py-1.5 pr-2 text-right">
                    <span className="sr-only">操作</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {runs.map((r) => (
                  <tr key={r.id} className={`border-b last:border-0 ${r.id === shownRunId ? "bg-sky-50/70" : ""}`} aria-current={r.id === shownRunId ? "true" : undefined}>
                    <td className="py-1.5 pr-2">
                      <Link href={`/admin/bonus-runs/${r.id}`} className="font-medium" style={{ color: "var(--brand)" }}>
                        {r.label}
                      </Link>
                      {r.kind === "reversal" && <span className="ml-1 rounded-full bg-rose-50 px-1.5 py-0.5 text-[11px] font-medium text-rose-700">沖銷</span>}
                      {r.reversedByRunId && (
                        <span className="ml-1 rounded-full bg-gray-100 px-1.5 py-0.5 text-[11px] text-gray-600">
                          {r.reversedByStatus === "paid" ? "已沖銷" : "沖銷中"}
                        </span>
                      )}
                    </td>
                    <td className="py-1.5 pr-2">
                      <StatusBadge status={r.status} />
                    </td>
                    <td className="py-1.5 pr-2 text-gray-600">{r.asOf}</td>
                    <td className="py-1.5 pr-2 text-gray-600">{r.paidOn ?? "—"}</td>
                    <td
                      className={`py-1.5 pr-2 text-right font-medium ${runGrandAmount(r.totals) < 0 ? "text-rose-700" : "text-gray-900"}`}
                      title={r.totals.billingAmount ? `季獎金 ${fmtMoney(r.totals.amount)}＋每期款獎金 ${fmtMoney(r.totals.billingAmount)}` : undefined}
                    >
                      {fmtMoney(runGrandAmount(r.totals))}
                      {r.totals.billingAmount ? <span className="block text-[11px] font-normal text-gray-500">含每期款 {fmtMoney(r.totals.billingAmount)}</span> : null}
                    </td>
                    <td className="py-1.5 pr-2 text-right text-gray-600">{r.totals.employeeCount}</td>
                    <td className="py-1.5 pr-2 text-right text-gray-600">{r.totals.projectCount}</td>
                    <td className={`py-1.5 pr-2 text-right ${r.totals.overpaidCount > 0 ? "font-medium text-red-600" : "text-gray-400"}`}>
                      {r.totals.overpaidCount > 0 ? `${r.totals.overpaidCount} 列` : "—"}
                    </td>
                    <td className="max-w-[16rem] truncate py-1.5 pr-2 text-gray-500">{r.note ?? ""}</td>
                    <td className="py-1.5 pr-2 text-right">
                      <div className="flex justify-end gap-3 text-xs">
                        {onShowInSheet &&
                          (r.id === shownRunId ? (
                            <span className="text-sky-700">總表顯示中</span>
                          ) : (
                            <button type="button" className="underline-offset-2 hover:underline" style={{ color: "var(--brand)" }} onClick={() => onShowInSheet(r.id)}>
                              在總表看
                            </button>
                          ))}
                        <Link href={`/admin/bonus-runs/${r.id}`} className="underline-offset-2 hover:underline" style={{ color: "var(--brand)" }}>
                          批次明細
                        </Link>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </StickyTableScroll>
        )}
      </Card>

      {/* ── 新增季批次（試算 → 建立草稿）─────────────────────────── */}
      {showCreate && (
        <div className="fixed inset-0 z-40 flex items-start justify-center overflow-y-auto bg-black/40 p-4" onClick={() => !creating && setShowCreate(false)}>
          <div className="my-6 w-full max-w-5xl rounded-2xl bg-white p-5 shadow-xl" onClick={(e) => e.stopPropagation()}>
            <div className="mb-3 flex items-center justify-between">
              <h3 className="text-lg font-semibold text-gray-900">新增季批次</h3>
              <Button type="button" variant="secondary" size="sm" onClick={() => setShowCreate(false)} disabled={creating}>關閉</Button>
            </div>
            <div className="grid gap-3 md:grid-cols-3">
              <div>
                <label className={labelCls}>期別（同期別只能一筆）</label>
                <input className={inputCls} value={fLabel} onChange={(e) => setFLabel(e.target.value)} placeholder="2026-Q3" />
              </div>
              <div>
                <label className={labelCls}>試算基準日（入帳截至）</label>
                <input type="date" className={inputCls} value={fAsOf} onChange={(e) => setFAsOf(e.target.value)} />
              </div>
              <div>
                <label className={labelCls}>備註</label>
                <input className={inputCls} value={fNote} onChange={(e) => setFNote(e.target.value)} placeholder="例：中秋節前發" />
              </div>
            </div>
            <div className="mt-3 flex flex-wrap items-center gap-2">
              <button
                type="button"
                className="rounded-xl border border-gray-300 px-4 py-2 text-sm font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-60 md:rounded-md"
                onClick={runPreview}
                disabled={previewing || !fAsOf}
              >
                {previewing ? "試算中…" : "試算（不寫入）"}
              </button>
              <PrimaryButton onClick={submitCreate} disabled={creating || !preview}>
                {creating ? "建立中…" : "建立草稿"}
              </PrimaryButton>
              <span className="text-xs text-gray-500">先試算看數字，確認後建立草稿；草稿仍可改基準日重算、可刪。</span>
            </div>
            <div className="mt-2">
              <ErrorText>{formError}</ErrorText>
            </div>

            {preview && (
              <div className="mt-4 space-y-3">
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-[repeat(auto-fit,minmax(14rem,1fr))]">
                  <Stat
                    label={preview.totals.billingAmount ? "本批實發合計" : "本季應發合計"}
                    value={`${fmtMoney(runGrandAmount(preview.totals))} 元`}
                    hint={`${preview.totals.employeeCount} 人・${preview.totals.projectCount} 案${preview.totals.billingAmount ? `・季獎金 ${fmtMoney(preview.totals.amount)}＋每期款獎金 ${fmtMoney(preview.totals.billingAmount)}` : ""}`}
                  />
                  <Stat label="累計應發／已發" value={`${fmtMoney(preview.totals.entitledCumulative)}／${fmtMoney(preview.totals.paidBefore)}`} />
                  {preview.totals.overpaidCount > 0 && <Stat label="超發列" value={`${preview.totals.overpaidCount} 列`} tone="down" />}
                </div>
                <WarningsList warnings={preview.snapshot.warnings ?? preview.totals.warnings} />
                {/* 毛利表與獎金比例欄只給看得到集團財務的人（2026-10-26）；其他 HR 照常試算、建立、送審。 */}
                {preview.canSeeProfit !== false && <GrossProfitTable items={preview.items} />}
                <ItemsTable items={preview.items} label={fLabel} canSeeProfit={preview.canSeeProfit !== false} canSeeSharePct={preview.canSeeSharePct !== false} />
                {(preview.billingItems?.length ?? 0) > 0 && (
                  <div>
                    <p className="mb-1 text-sm font-semibold text-gray-800">每期款獎金（已入帳，且發獎金日落在本季或之前未發，自動列入）</p>
                    <BillingItemsTable items={preview.billingItems!} />
                  </div>
                )}
                <PendingBillingItems items={preview.pendingBillingItems} />
                <BonusAttentionLists snapshot={preview.snapshot} />
                <SkippedList skipped={preview.totals.skipped.map((s) => ({ ...s, ...(preview.snapshot.skipped ?? []).find((x) => x.projectId === s.projectId) }))} />
                <ExcludedArchivedList snapshot={preview.snapshot} />
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

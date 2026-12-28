"use client";

/**
 * 法定假別（2026-12-24）：假別由系統自動建立、給薪依請假日期套用當時法規，這裡只列出目前的規則、
 * 對應到哪個公司假別、即將生效的變更，以及查不到明文、以保守方式處理的項目。
 * 名稱只是相近的公司假別不會自動套法定，列出來由 HR 按「指定」。
 */

import { useEffect, useState } from "react";
import { StickyTableScroll } from "@/components/StickyTableScroll";
import { STATUTORY_LEAVES, statutoryLeaveDef } from "@hr/rules";
import { ErrorText } from "@/components/admin-ui";
import { CollapsibleCard } from "@/components/CollapsibleCard";
import { getStatutoryLeavePresets, updateLeaveType, type StatutoryPresetItem, type StatutoryPresets } from "@/lib/admin-api";
import { friendlyError } from "@/lib/attendance-sheets-api";

const HAS_CJK = /[\u4e00-\u9fff]/;

/** 400 deduct_rate_below_statutory → API 附的中文說明；其他錯誤 → null。 */
export function deductRateErrorText(err: unknown): string | null {
  const e = err as { code?: string; body?: { message?: unknown } | null } | null;
  if (e?.code !== "deduct_rate_below_statutory") return null;
  return typeof e.body?.message === "string" ? e.body.message : "扣薪比例不能比法定扣得多";
}

const payText = (rate: number) => (rate <= 0 ? "全薪" : rate >= 1 ? "不給薪" : rate === 0.5 ? "半薪" : `扣 ${rate}`);

/** 狀態欄的滑鼠提示：這個狀態代表什麼、要不要處理。 */
function statusHint(i: StatutoryPresetItem): string {
  if (!i.existing) return "公司還沒有這個假別；系統會自動建立，不用手動新增";
  if (i.existing.disabled) return "已在下方假別列表停用，員工不能請；要恢復請到假別列表按「恢復」";
  return i.existing.name === i.name ? "員工可以請，給薪與日數照法規" : "這個法定假別對應到公司自己命名的假別，給薪與日數照法規";
}

function statusText(i: StatutoryPresetItem): string {
  if (!i.existing) return "系統會自動新增";
  if (i.existing.disabled) return "已停用";
  return i.existing.name === i.name ? "已啟用" : `使用公司假別「${i.existing.name}」`;
}

export function StatutoryPresetsCard({ onChanged }: { onChanged?: () => void }) {
  const [data, setData] = useState<StatutoryPresets | null>(null);
  const [savingId, setSavingId] = useState<string | null>(null);
  const [reload, setReload] = useState(0);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    getStatutoryLeavePresets()
      .then((res) => {
        if (alive) setData(res);
      })
      .catch((err) => {
        const text = friendlyError(err, "讀取法定假別失敗，請重新整理");
        if (alive) setError(HAS_CJK.test(text) ? text : "讀取法定假別失敗，請重新整理");
      });
    return () => {
      alive = false;
    };
  }, [reload]);

  async function assign(m: NonNullable<StatutoryPresets["possibleMatches"]>[number]) {
    if (!window.confirm(`把「${m.name}」指定為法定的「${statutoryLeaveDef(m.suggested).name}」？給薪與可請日數會照法規計算；還沒定案的月份重算薪資時，已核准的假單也會套用。`)) return;
    setSavingId(m.id);
    setError(null);
    try {
      await updateLeaveType(m.id, { statutoryKind: m.suggested });
      setReload((n) => n + 1);
      onChanged?.();
    } catch (err) {
      const message = (err as { body?: { message?: unknown } | null } | null)?.body?.message;
      setError(deductRateErrorText(err) ?? (typeof message === "string" ? message : "指定失敗，請稍後再試"));
    } finally {
      setSavingId(null);
    }
  }

  const upcoming = data
    ? STATUTORY_LEAVES.flatMap((d) => d.versions.filter((v) => v.from > data.asOf).map((v) => ({ from: v.from, name: d.name, rule: v.rule })))
    : [];
  const unverified = STATUTORY_LEAVES.flatMap((d) => (d.unverified ?? []).map((text) => ({ name: d.name, text })));

  return (
    <CollapsibleCard title="法定假別（系統自動維護）" hint="依勞基法、勞工請假規則、性別平等工作法" defaultOpen>
      <div className="space-y-3 text-sm text-gray-700">
        <p>
          法定假別由系統自動建立，不需要設定；停用的不會再建回來。計薪時依請假日期套用當時的法規；公司設定比法定好就用公司的，比法定差就用法定的。
        </p>
        {error && <ErrorText>{error}</ErrorText>}
        {!data && !error && <p className="text-gray-500">讀取中…</p>}
        {data && (
          <>
            {data.deductRateIssues.length > 0 && (
              <div className="rounded-lg bg-amber-50 px-3 py-2 text-amber-900">
                <p className="font-medium">以下假別設定扣得比法定多，薪資已自動改用法定：</p>
                <ul className="mt-1 list-disc pl-5">
                  {data.deductRateIssues.map((x) => (
                    <li key={x.id}>{`${x.name}：設定 ${x.current}，計薪用 ${x.expected}（${x.law}）`}</li>
                  ))}
                </ul>
              </div>
            )}
            {(data.possibleMatches ?? []).length > 0 && (
              <div className="rounded-lg bg-blue-50 px-3 py-2 text-blue-900">
                <p className="font-medium">以下公司假別可能是法定假別，目前照公司設定計算；是的話請按「指定」：</p>
                <ul className="mt-1 space-y-1">
                  {data.possibleMatches!.map((m) => (
                    <li key={m.id} className="flex flex-wrap items-center gap-2">
                      <span>{`${m.name} → ${statutoryLeaveDef(m.suggested).name}`}</span>
                      <button
                        type="button"
                        className="rounded border border-blue-300 bg-white px-2 py-0.5 text-xs disabled:opacity-50"
                        disabled={savingId !== null}
                        onClick={() => void assign(m)}
                      >
                        指定
                      </button>
                    </li>
                  ))}
                </ul>
              </div>
            )}
            <StickyTableScroll>
              <table className="min-w-full text-left text-xs">
                <thead className="text-gray-500">
                  <tr>
                    <th className="py-1 pr-3">假別</th>
                    <th className="py-1 pr-3">給薪</th>
                    <th className="py-1 pr-3">需憑證</th>
                    <th className="py-1 pr-3">法定規則</th>
                    <th className="py-1 pr-3">法源</th>
                    <th className="py-1">狀態</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100">
                  {data.items.map((i) => (
                    <tr key={i.code}>
                      <td className="py-1 pr-3 font-medium">{i.name}</td>
                      <td className="py-1 pr-3">{payText(i.deductRate)}</td>
                      <td className="py-1 pr-3">{i.requiresAttachment ? "是" : "否"}</td>
                      <td className="py-1 pr-3">{i.rule}</td>
                      <td className="py-1 pr-3">{i.law}</td>
                      <td className="py-1">
                        <span title={statusHint(i)} className={`cursor-help ${i.existing?.disabled ? "text-gray-400" : ""}`}>{statusText(i)}</span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </StickyTableScroll>
            {upcoming.length > 0 && (
              <div>
                <p className="font-medium">即將生效（到日期自動套用）</p>
                <ul className="mt-1 list-disc pl-5 text-xs">
                  {upcoming.map((u) => (
                    <li key={`${u.from}-${u.name}`}>{`${u.from} ${u.name}：${u.rule}`}</li>
                  ))}
                </ul>
              </div>
            )}
            <details className="text-xs text-gray-500">
              <summary className="cursor-pointer">法規沒有寫明、系統先這樣處理的項目</summary>
              <ul className="mt-1 list-disc pl-5">
                {unverified.map((u) => (
                  <li key={`${u.name}-${u.text}`}>{`${u.name}：${u.text}`}</li>
                ))}
              </ul>
            </details>
          </>
        )}
      </div>
    </CollapsibleCard>
  );
}

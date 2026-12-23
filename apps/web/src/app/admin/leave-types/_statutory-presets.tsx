"use client";

/**
 * 法定假別（唯讀，2026-12-24）：假別由系統自動建立、給薪依請假日期套用當時法規，這裡只列出目前的規則、
 * 對應到哪個公司假別、即將生效的變更，以及查不到明文、以保守方式處理的項目。
 */

import { useEffect, useState } from "react";
import { STATUTORY_LEAVES } from "@hr/rules";
import { ErrorText } from "@/components/admin-ui";
import { CollapsibleCard } from "@/components/CollapsibleCard";
import { getStatutoryLeavePresets, type DeductRateIssue, type StatutoryPresetItem } from "@/lib/admin-api";
import { friendlyError } from "@/lib/attendance-sheets-api";

const HAS_CJK = /[\u4e00-\u9fff]/;

/** 400 deduct_rate_below_statutory → API 附的中文說明；其他錯誤 → null。 */
export function deductRateErrorText(err: unknown): string | null {
  const e = err as { code?: string; body?: { message?: unknown } | null } | null;
  if (e?.code !== "deduct_rate_below_statutory") return null;
  return typeof e.body?.message === "string" ? e.body.message : "扣薪比例不能比法定扣得多";
}

const payText = (rate: number) => (rate <= 0 ? "全薪" : rate >= 1 ? "不給薪" : rate === 0.5 ? "半薪" : `扣 ${rate}`);

function statusText(i: StatutoryPresetItem): string {
  if (!i.existing) return "系統會自動新增";
  return i.existing.name === i.name ? "已啟用" : `使用公司假別「${i.existing.name}」`;
}

export function StatutoryPresetsCard() {
  const [data, setData] = useState<{ asOf: string; items: StatutoryPresetItem[]; deductRateIssues: DeductRateIssue[] } | null>(null);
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
  }, []);

  const upcoming = data
    ? STATUTORY_LEAVES.flatMap((d) => d.versions.filter((v) => v.from > data.asOf).map((v) => ({ from: v.from, name: d.name, rule: v.rule })))
    : [];
  const unverified = STATUTORY_LEAVES.flatMap((d) => (d.unverified ?? []).map((text) => ({ name: d.name, text })));

  return (
    <CollapsibleCard title="法定假別（系統自動維護）" hint="依勞基法、勞工請假規則、性別平等工作法" defaultOpen>
      <div className="space-y-3 text-sm text-gray-700">
        <p>
          法定假別由系統自動建立，不需要設定。計薪時依請假日期套用當時的法規；公司設定比法定好就用公司的，比法定差就用法定的。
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
            <div className="overflow-x-auto">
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
                      <td className="py-1">{statusText(i)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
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

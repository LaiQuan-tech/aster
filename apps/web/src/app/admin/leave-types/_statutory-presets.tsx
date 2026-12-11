"use client";

/**
 * 「一鍵補齊法定假別」（2026-12-11）：按鈕 → 讀預覽（GET /leave-types/statutory-presets）→ 列出將新增的假別、
 * 已存在的假別、既有假別扣薪比例與法定不符的提醒 → 業主按「確認新增」才 POST 寫入。
 * 已存在的 code／名稱一律不覆寫；可重按（只補缺的）。
 */

import { useState } from "react";
import { Button, ErrorText, PrimaryButton } from "@/components/admin-ui";
import { CollapsibleCard } from "@/components/CollapsibleCard";
import {
  applyStatutoryLeavePresets,
  getStatutoryLeavePresets,
  type DeductRateIssue,
  type StatutoryPresetItem,
} from "@/lib/admin-api";
import { friendlyError } from "@/lib/attendance-sheets-api";

/** API 錯誤轉中文（friendlyError 對照表；認不出來的英文代碼一律用中文 fallback，不把代碼丟給業主）。 */
function presetErrorText(err: unknown, fallback: string): string {
  const text = friendlyError(err, fallback);
  return /[\u4e00-\u9fff]/.test(text) ? text : fallback;
}

const payText = (rate: number) => (rate <= 0 ? "全薪" : rate >= 1 ? "不給薪" : rate === 0.5 ? "半薪" : `扣 ${rate}`);

export function StatutoryPresetsCard({ onApplied }: { onApplied: () => void | Promise<void> }) {
  const [items, setItems] = useState<StatutoryPresetItem[] | null>(null);
  const [issues, setIssues] = useState<DeductRateIssue[]>([]);
  const [loading, setLoading] = useState(false);
  const [applying, setApplying] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  const toAdd = (items ?? []).filter((i) => i.existing == null);
  const existing = (items ?? []).filter((i) => i.existing != null);

  async function preview() {
    setLoading(true);
    setError(null);
    setMessage(null);
    try {
      const res = await getStatutoryLeavePresets();
      setItems(res.items);
      setIssues(res.deductRateIssues);
    } catch (err) {
      setError(presetErrorText(err, "讀取法定假別失敗，請稍後再試"));
    } finally {
      setLoading(false);
    }
  }

  async function apply() {
    if (toAdd.length === 0) return;
    setApplying(true);
    setError(null);
    try {
      const res = await applyStatutoryLeavePresets(toAdd.map((i) => i.code));
      setMessage(res.created.length > 0 ? `已新增 ${res.created.length} 個假別：${res.created.map((c) => c.name).join("、")}` : "沒有需要新增的假別");
      setItems(null);
      await onApplied();
    } catch (err) {
      setError(presetErrorText(err, "新增法定假別失敗，請稍後再試；已存在的假別不會被修改"));
    } finally {
      setApplying(false);
    }
  }

  return (
    <CollapsibleCard title="法定假別（一鍵補齊）" hint="依勞基法、勞工請假規則、性別平等工作法" defaultOpen>
      <div className="space-y-3 text-sm text-gray-700">
        <p>
          按「一鍵補齊法定假別」會先列出系統還沒有的法定假別與給薪規則，確認後才新增。已存在的假別不會被修改；可重複按，只會補缺的。
        </p>
        <PrimaryButton onClick={() => void preview()} disabled={loading || applying}>
          {loading ? "讀取中…" : "一鍵補齊法定假別"}
        </PrimaryButton>
        {error && <ErrorText>{error}</ErrorText>}
        {message && <p className="rounded-lg bg-green-50 px-3 py-2 text-green-800" role="status">{message}</p>}

        {items && (
          <div className="space-y-3">
            {toAdd.length === 0 ? (
              <p className="rounded-lg bg-gray-50 px-3 py-2">法定假別都已存在，不需要新增。</p>
            ) : (
              <div>
                <p className="mb-2 font-medium">確認後將新增 {toAdd.length} 個假別：</p>
                <div className="overflow-x-auto">
                  <table className="min-w-full text-left text-xs">
                    <thead className="text-gray-500">
                      <tr>
                        <th className="py-1 pr-3">假別</th>
                        <th className="py-1 pr-3">給薪（扣薪比例）</th>
                        <th className="py-1 pr-3">需憑證</th>
                        <th className="py-1 pr-3">法定規則</th>
                        <th className="py-1">法源</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-gray-100">
                      {toAdd.map((i) => (
                        <tr key={i.code}>
                          <td className="py-1 pr-3 font-medium">{i.name}</td>
                          <td className="py-1 pr-3">{`${payText(i.deductRate)}（${i.deductRate}）`}</td>
                          <td className="py-1 pr-3">{i.requiresAttachment ? "是" : "否"}</td>
                          <td className="py-1 pr-3">{i.rule}</td>
                          <td className="py-1">{i.law}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                <div className="mt-3 flex flex-wrap gap-2">
                  <PrimaryButton onClick={() => void apply()} disabled={applying}>
                    {applying ? "新增中…" : `確認新增 ${toAdd.length} 個假別`}
                  </PrimaryButton>
                  <Button onClick={() => setItems(null)} disabled={applying}>
                    取消
                  </Button>
                </div>
              </div>
            )}
            {existing.some((i) => i.suspectedDuplicate) && (
              <div className="rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-900">
                <p className="font-medium">疑似重複（名稱相近，視為已存在、不新增；如果其實是不同假別，請先改名再按一次）：</p>
                <ul className="mt-1 list-disc pl-5">
                  {[
                    ...new Set(
                      existing
                        .filter((i) => i.suspectedDuplicate)
                        .map((i) => i.note ?? `法定「${i.name}」↔ 既有「${i.existing?.name ?? ""}」`),
                    ),
                  ].map((text) => (
                    <li key={text}>{text}</li>
                  ))}
                </ul>
              </div>
            )}
            {existing.length > 0 && (
              <p className="text-xs text-gray-500">
                已存在（不更動）：{existing.map((i) => `${i.name}${i.existing && i.existing.name !== i.name ? `（現有「${i.existing.name}」）` : ""}`).join("、")}
              </p>
            )}
            {issues.length > 0 && (
              <div className="rounded-lg bg-amber-50 px-3 py-2 text-amber-900">
                <p className="font-medium">以下既有假別的扣薪比例比法定扣得多，請在下方假別列表按「編輯」修改：</p>
                <ul className="mt-1 list-disc pl-5">
                  {issues.map((x) => (
                    <li key={x.id}>{`${x.name}：目前 ${x.current}，依法應為 ${x.expected}（${x.law}）`}</li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        )}
      </div>
    </CollapsibleCard>
  );
}

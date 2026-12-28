"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { Button, Card } from "@/components/admin-ui";
import { BONUS_GAP_LABELS, bonusGapHref, bonusGapsSummary, getBonusGaps, type BonusGaps } from "@/lib/bonus-api";

/** 待補清單（唯讀）。`version` 變了就重抓；失敗回 "error"，畫面不可顯示成「資料齊全」。 */
export function useBonusGaps(runId: string | null, enabled: boolean, version = ""): BonusGaps | "error" | null {
  const [state, setState] = useState<BonusGaps | "error" | null>(null);
  useEffect(() => {
    if (!enabled) {
      setState(null);
      return;
    }
    let active = true;
    getBonusGaps(runId)
      .then((g) => active && setState(g))
      .catch(() => active && setState("error"));
    return () => {
      active = false;
    };
  }, [runId, enabled, version]);
  return state;
}

const FIRST_ROWS = 10;

/**
 * 「本季獎金待補」：獎金頁頂部與批次明細共用。只提示、不擋任何動作，也不影響金額。
 * `onCreate` 有給才顯示「建立批次」（只有能做批次作業的人）。
 */
export function BonusGapsCard({ gaps, onCreate }: { gaps: BonusGaps | "error" | null; onCreate?: (seed: { label: string; asOf: string }) => void }) {
  const [all, setAll] = useState(false);
  if (gaps === null) return null;
  if (gaps === "error") {
    return (
      <Card className="no-print">
        <p role="alert" className="text-sm text-amber-800">獎金待補清單讀取失敗，請重新整理。</p>
      </Card>
    );
  }
  const rows = all ? gaps.gaps : gaps.gaps.slice(0, FIRST_ROWS);
  return (
    <Card className="no-print">
      {/* 頂部一目瞭然（2026-12-28 業主：「上面好複雜，要一目瞭然」）：一行待補筆數，
          明細收合、點開才看；「還沒結算→建立批次」是下一步，保持直接可按。 */}
      <h2 className="flex flex-wrap items-baseline gap-x-2 text-base font-semibold text-gray-800">
        {gaps.quarter.label} 獎金待補
        {gaps.gaps.length > 0 ? (
          <span className="rounded-full bg-amber-50 px-2 py-0.5 text-xs font-medium text-amber-800">{gaps.gaps.length} 筆待處理</span>
        ) : (
          <span className="text-sm font-normal text-gray-600">資料齊全</span>
        )}
      </h2>
      {gaps.unsettled.map((u) => (
        <div key={u.label} className="mt-2 flex flex-wrap items-center gap-2 text-sm text-amber-900">
          <span>
            {u.label === gaps.quarter.label ? "本季" : `${u.label} `}還沒結算：已有 {u.receiptCount} 筆入帳，還沒建立批次。
          </span>
          {onCreate && (
            <Button type="button" variant="secondary" size="sm" onClick={() => onCreate({ label: u.label, asOf: u.asOf })}>
              建立 {u.label} 批次
            </Button>
          )}
        </div>
      ))}
      {gaps.afterAsOf.map((a) => (
        <p key={a.runId} className="mt-2 text-sm text-amber-900">
          {a.label} 的基準日是 {a.asOf}，之後還有 {a.count} 筆入帳不會列入比例制。要列入請把基準日改晚再重算。
        </p>
      ))}
      {gaps.gaps.length > 0 && (
        <details className="mt-2">
          <summary className="cursor-pointer text-sm font-medium underline-offset-2 hover:underline" style={{ color: "var(--brand)" }}>
            查看待補明細（{gaps.gaps.length} 筆）
          </summary>
          <ul className="mt-1 divide-y divide-gray-100 text-sm">
          {rows.map((g, i) => (
            <li key={`${g.kind}-${g.projectId}-${i}`} className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5 py-2">
              <span className="shrink-0 rounded-full bg-amber-50 px-2 py-0.5 text-xs font-medium text-amber-800">{BONUS_GAP_LABELS[g.kind] ?? "待確認"}</span>
              <span className="min-w-0 flex-1 basis-72">
                <span className="font-medium text-gray-900">{[g.code, g.name].filter(Boolean).join(" ") || "未命名專案"}</span>
                <span className="block text-gray-600">{g.text}</span>
              </span>
              <Link href={bonusGapHref(g)} className="shrink-0 underline-offset-2 hover:underline" style={{ color: "var(--brand)" }}>
                去處理
              </Link>
            </li>
            ))}
          </ul>
          {gaps.gaps.length > FIRST_ROWS && (
            <Button type="button" variant="secondary" size="sm" className="mt-2" onClick={() => setAll((v) => !v)}>
              {all ? "收合" : `顯示全部 ${gaps.gaps.length} 筆`}
            </Button>
          )}
        </details>
      )}
    </Card>
  );
}

/** 送審／核准前的一句摘要（不擋）；沒有待補回空字串。讀取失敗要講，不能當成沒事。 */
export function gapsConfirmText(gaps: BonusGaps | "error" | null): string {
  if (gaps === "error") return "\n\n待補清單讀取失敗，無法確認資料是否齊全。";
  const s = gaps ? bonusGapsSummary(gaps) : "";
  return s ? `\n\n${s}` : "";
}

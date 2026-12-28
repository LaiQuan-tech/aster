"use client";

import { apiErrorMessage } from "@/lib/api-client";
import { useEffect, useState } from "react";
import { StickyTableScroll } from "@/components/StickyTableScroll";
import { formatMoney3 as money } from "@/lib/money";
import Link from "next/link";
import { Card, InlineError } from "@/components/ess-ui";
import { getMyProjectShares, memberRoleLabel, type MyProjectShare } from "@/lib/projects-api";
import { getMyBonusHistory, type MyBonusHistoryRow } from "@/lib/bonus-api";

export default function MyBonusPage() {
  const [shares, setShares] = useState<MyProjectShare[]>([]);
  // 專案毛利只有老闆／platform_admin／授權 HR 看得到（業主 2026-10-26）；其他人不顯示這一欄。
  const [canSeeProfit, setCanSeeProfit] = useState(false);
  // I-1：趴數只給老闆＋算獎金的人；舊 API 沒有旗標＝看得到。
  const [canSeeSharePct, setCanSeeSharePct] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [history, setHistory] = useState<{ rows: MyBonusHistoryRow[]; total: number; canSeeSharePct?: boolean } | null>(null);
  const [historyError, setHistoryError] = useState<string | null>(null);

  useEffect(() => {
    getMyProjectShares()
      .then((r) => {
        setShares(r.shares);
        setCanSeeProfit(r.canSeeProfit === true);
        setCanSeeSharePct(r.canSeeSharePct !== false);
      })
      .catch((err) => setError(apiErrorMessage(err, "載入失敗")));
    // D1 已發放紀錄：只列已發放（paid）批次裡自己的明細；草稿看不到。
    getMyBonusHistory()
      .then((h) => setHistory(h))
      .catch((err) => setHistoryError(apiErrorMessage(err, "載入失敗")));
  }, []);

  // 分潤改版 #1：預估應得（累計）＝估算服務；已發＝歷來已發放；待發＝兩者相減（下限 0）。
  // 毛利欄只在毛利制有意義：Excel 含稅入帳制（預設）整欄不顯示。
  /** 固定金額制的專案「我的分潤」顯示金額，不是趴數，照舊顯示。 */
  const showShareCol = canSeeSharePct || shares.some((x) => x.shareMode === "fixed_amount");
  const showProfitCol = canSeeProfit && shares.some((x) => x.basis === "gross_profit");
  const total = shares.reduce((s, x) => s + (x.estimatedAmount ?? x.computedAmount ?? 0), 0);
  const paidTotal = shares.reduce((s, x) => s + (x.paidAmount ?? 0), 0);
  const pendingTotal = shares.reduce((s, x) => s + (x.pendingAmount ?? 0), 0);

  return (
    <div className="space-y-4">
      <Card>
        <p className="mb-4 text-sm text-gray-500">各專案分給你的獎金（僅你自己與主管可見），共 {shares.length} 筆。</p>
        {error && <InlineError className="mb-3">{error}</InlineError>}

        {shares.length === 0 ? (
          <p className="rounded-xl bg-gray-50 p-4 text-sm text-gray-400">目前沒有任何專案分潤</p>
        ) : (
          <>
            {/* 手機：三列直排（標題左、金額右），金額完整顯示不截斷；sm 以上才並排三格。 */}
            <div className="mb-4 grid grid-cols-1 gap-2 sm:grid-cols-3">
              {(
                [
                  ["預估應得合計", total],
                  ["已發", paidTotal],
                  ["待發", pendingTotal],
                ] as const
              ).map(([name, value]) => (
                <div key={name} className="flex items-baseline justify-between gap-3 rounded-xl bg-gray-50 p-3 sm:block">
                  <p className="text-xs text-gray-400">{name}</p>
                  <p className="text-lg font-bold tabular-nums text-gray-900 sm:text-xl">{money(value)}</p>
                </div>
              ))}
            </div>
            <p className="mb-3 text-xs text-gray-400">
              {shares.some((s) => s.basis === "gross_profit")
                ? "預估應得＝依專案目前毛利與你的分潤，累計算到今天的金額，會隨入帳與成本變動；實際以每季發放為準。"
                : "預估應得＝依專案累計含稅入帳與你的分潤，累計算到今天的金額，會隨入帳變動；實際以每季發放為準。"}
            </p>
            {/* 手機：每個專案一張卡，金額全部攤開，不用左右捲；md 以上才用表格。 */}
            <ul className="space-y-2 md:hidden">
              {shares.map((s) => (
                <li key={s.memberId} className="rounded-xl border border-gray-100 bg-gray-50 p-3 text-sm">
                  <p className="break-words font-medium text-gray-800">
                    <Link href={`/ess/projects/${s.projectId}`} style={{ color: "var(--brand)" }}>
                      {s.projectName ?? s.projectId}
                    </Link>
                  </p>
                  <p className="mt-0.5 text-xs text-gray-500">
                    {memberRoleLabel(s.roleInProject)}
                    {showShareCol && (
                      <>
                        {" · "}
                        {canSeeSharePct ? "趴數" : "固定金額"}{" "}
                        {s.shareMode === "pool_pct" ? (s.sharePct != null ? `${s.sharePct}%` : "—") : money(s.shareAmount)}
                      </>
                    )}
                    {s.legacy && " · 舊制（手填獎金池）"}
                  </p>
                  <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
                    {showProfitCol && (
                      <>
                        <dt className="text-gray-500">目前毛利</dt>
                        <dd className="text-right tabular-nums text-gray-700">{s.basis === "gross_profit" ? money(s.grossProfit ?? null) : "—"}</dd>
                      </>
                    )}
                    <dt className="text-gray-500">預估應得</dt>
                    <dd className="text-right font-medium tabular-nums text-gray-900">{money(s.estimatedAmount ?? s.computedAmount)}</dd>
                    <dt className="text-gray-500">已發</dt>
                    <dd className="text-right tabular-nums text-gray-700">{money(s.paidAmount ?? null)}</dd>
                    <dt className="text-gray-500">待發</dt>
                    <dd className="text-right tabular-nums text-gray-700">{money(s.pendingAmount ?? null)}</dd>
                  </dl>
                </li>
              ))}
            </ul>
            <StickyTableScroll className="hidden md:block">
              <table className="w-full text-left text-sm">
                <thead>
                  <tr className="border-b text-xs text-gray-500">
                    <th className="py-2 pr-3">專案</th>
                    <th className="py-2 pr-3">角色</th>
                    {showShareCol && <th className="py-2 pr-3">{canSeeSharePct ? "趴數" : "固定金額"}</th>}
                    {showProfitCol && <th className="py-2 pr-3 text-right">目前毛利</th>}
                    <th className="py-2 pr-3 text-right">預估應得</th>
                    <th className="py-2 pr-3 text-right">已發</th>
                    <th className="py-2 pr-3 text-right">待發</th>
                  </tr>
                </thead>
                <tbody>
                  {shares.map((s) => (
                    <tr key={s.memberId} className="border-b last:border-0">
                      <td className="py-2 pr-3 font-medium text-gray-800">
                        <Link href={`/ess/projects/${s.projectId}`} style={{ color: "var(--brand)" }}>
                          {s.projectName ?? s.projectId}
                        </Link>
                        {s.legacy && <span className="ml-1 rounded-full bg-gray-100 px-1.5 py-0.5 text-xs text-gray-600" title="手填獎金池、未設獎金比例的舊制專案">舊制</span>}
                      </td>
                      <td className="py-2 pr-3 text-gray-700">{memberRoleLabel(s.roleInProject)}</td>
                      {showShareCol && <td className="py-2 pr-3 text-gray-700">
                        {s.shareMode === "pool_pct" ? (s.sharePct != null ? `${s.sharePct}%` : "—") : money(s.shareAmount)}
                      </td>}
                      {showProfitCol && <td className="py-2 pr-3 text-right text-gray-700">{s.basis === "gross_profit" ? money(s.grossProfit ?? null) : "—"}</td>}
                      <td className="py-2 pr-3 text-right font-medium text-gray-900">{money(s.estimatedAmount ?? s.computedAmount)}</td>
                      <td className="py-2 pr-3 text-right text-gray-700">{money(s.paidAmount ?? null)}</td>
                      <td className="py-2 pr-3 text-right text-gray-700">{money(s.pendingAmount ?? null)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </StickyTableScroll>
          </>
        )}
      </Card>

      <Card title={`已發放紀錄${history ? `（${history.rows.length} 筆）` : ""}`}>
        <p className="mb-4 text-sm text-gray-500">每季依專案入帳進度拆算、已實際發放給你的獎金（各季獨立快照，不會回頭改）。</p>
        {historyError && <InlineError className="mb-3">{historyError}</InlineError>}
        {!history ? (
          <p className="rounded-xl bg-gray-50 p-4 text-sm text-gray-400">載入中…</p>
        ) : history.rows.length === 0 ? (
          <p className="rounded-xl bg-gray-50 p-4 text-sm text-gray-400">還沒有已發放的季獎金</p>
        ) : (
          <>
            <div className="mb-4 rounded-xl bg-gray-50 p-4">
              <p className="text-xs text-gray-400">歷年已發放合計</p>
              <p className="text-2xl font-bold text-gray-900">{money(history.total)} 元</p>
            </div>
            {/* 手機：每筆發放一張卡（六欄的表在 360px 會被擠出畫面）；md 以上才用表格。 */}
            <ul className="space-y-2 md:hidden">
              {history.rows.map((r) => (
                <li key={r.id} className="rounded-xl border border-gray-100 bg-gray-50 p-3 text-sm">
                  <div className="flex items-baseline justify-between gap-3">
                    <span className="font-medium text-gray-800">{r.label}</span>
                    <span className="shrink-0 font-semibold tabular-nums text-gray-900">{money(r.amount)}</span>
                  </div>
                  <p className="mt-0.5 break-words">
                    <Link href={`/ess/projects/${r.projectId}`} style={{ color: "var(--brand)" }}>
                      {r.projectCode ? `${r.projectCode} ` : ""}
                      {r.projectName ?? r.projectId}
                    </Link>
                  </p>
                  <p className="mt-0.5 text-xs text-gray-500">
                    發放日 {r.paidOn ?? "—"}
                    {" · "}
                    {r.source === "billing"
                      ? "每期款獎金"
                      : r.shareMode === "fixed_amount" ? `固定 ${money(r.shareAmount)}` : r.sharePct == null ? (history.canSeeSharePct === false ? "季獎金" : "趴數 —") : `趴數 ${r.sharePct}%`}
                    {r.basis === "legacy_pool" && " · 舊制"}
                    {r.kind === "reversal" && <span className="text-rose-700"> · 沖銷（把先前多發的扣回）</span>}
                    {" · "}累計已發 {money(r.paidCumulative)}
                  </p>
                </li>
              ))}
            </ul>
            <StickyTableScroll className="hidden md:block">
              <table className="w-full text-left text-sm">
                <thead>
                  <tr className="border-b text-xs text-gray-500">
                    <th className="py-2 pr-3">期別</th>
                    <th className="py-2 pr-3">發放日</th>
                    <th className="py-2 pr-3">專案</th>
                    <th className="py-2 pr-3">{history.canSeeSharePct === false ? "類型" : "我的趴數"}</th>
                    <th className="py-2 pr-3">本季發放</th>
                    <th className="py-2 pr-3">累計已發</th>
                  </tr>
                </thead>
                <tbody>
                  {history.rows.map((r) => (
                    <tr key={r.id} className="border-b last:border-0">
                      <td className="py-2 pr-3 font-medium text-gray-800">{r.label}</td>
                      <td className="py-2 pr-3 text-gray-600">{r.paidOn ?? "—"}</td>
                      <td className="py-2 pr-3 text-gray-700">
                        <Link href={`/ess/projects/${r.projectId}`} style={{ color: "var(--brand)" }}>
                          {r.projectCode ? `${r.projectCode} ` : ""}
                          {r.projectName ?? r.projectId}
                        </Link>
                      </td>
                      <td className="py-2 pr-3 text-gray-600">
                        {r.source === "billing"
                          ? <span className="cursor-help rounded-full bg-sky-50 px-1.5 py-0.5 text-xs text-sky-700" title="依專案每期請款入帳發放的獎金，不看個人趴數">每期款獎金</span>
                          : r.shareMode === "fixed_amount" ? `固定 ${money(r.shareAmount)}` : r.sharePct == null ? (history.canSeeSharePct === false ? "季獎金" : "—") : `${r.sharePct}%`}
                        {r.basis === "legacy_pool" && <span className="ml-1 cursor-help rounded-full bg-gray-100 px-1.5 py-0.5 text-xs text-gray-600" title="手填獎金池、未設獎金比例的舊制專案">舊制</span>}
                        {r.kind === "reversal" && <span className="ml-1 cursor-help rounded-full bg-rose-50 px-1.5 py-0.5 text-xs text-rose-700" title="沖銷：把先前多發的金額扣回，金額為負">沖銷</span>}
                      </td>
                      <td className="py-2 pr-3 font-medium text-gray-900">{money(r.amount)}</td>
                      <td className="py-2 pr-3 text-gray-600">{money(r.paidCumulative)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </StickyTableScroll>
          </>
        )}
      </Card>
    </div>
  );
}

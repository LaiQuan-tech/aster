"use client";

import { apiErrorMessage } from "@/lib/api-client";
import Link from "next/link";
import { useEffect, useState } from "react";
import { Card, InlineError } from "@/components/ess-ui";
import { getLeaveBalances, getLeaveTypes, type LeaveBalance, type LeaveType } from "@/lib/ess-api";
import { balancePeriodLabel } from "@/lib/leave-balances-api";
import { formatLeaveDuration, formatLeaveRemaining } from "@/lib/leave-duration";
import { menstrualMergedNote } from "@/lib/leave-balance-summary";
import { otherLeaves } from "@/lib/other-leaves";
import { statutoryQuotaFor } from "@/lib/statutory-leave-cap";
import { todayKey } from "@/lib/ess-format";

/**
 * 我的假別額度：`leave_balances` 一列一個「期間桶」。特休週年制（W1，2026-09-23）後
 * 期間是到職日週年（例：2026-05-10 ～ 2027-05-09），不再是曆年，所以顯示期間而不是年度；
 * API 還沒回期間欄的舊資料由 balancePeriodLabel 退回顯示年度。
 *
 * 時數顯示成「天＋時」（2026-10-11 業主決定，例：剩 6 天、可用 7 天、已用 1 天；13 天 4 時），
 * 1 天 ＝ `dailyRegularHours` 小時（API 隨 /leave-balances 回，缺席用 8）。**只改顯示**：餘額桶與 API 欄位仍是小時。
 *
 * 法定額度（2026-12-08，lib/statutory-leave-cap.ts）：事假／家庭照顧假／育嬰假／婚假沒有 HR 額度（entitled＝0 的記帳桶）時，
 * 可用改顯示法定額度（事假 14 日含家庭照顧假），剩餘＝法定額度−已請；超過顯示「超過額度」（只提示，不擋送單）。
 *
 * 表格下方「其他可請的假」（lib/other-leaves.ts）：額度表沒列出的假別與說明；兩支 API 都讀到才顯示。
 */

export default function BalancesPage() {
  const [balances, setBalances] = useState<LeaveBalance[]>([]);
  const [hoursPerDay, setHoursPerDay] = useState<number | undefined>(undefined);
  const [types, setTypes] = useState<LeaveType[]>([]);
  // 生理假超過全年 3 日併入病假的時數（病假桶 id → 小時；已含在該桶「已用」裡）。
  const [merged, setMerged] = useState<Record<string, number>>({});
  const [error, setError] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    Promise.all([getLeaveBalances(), getLeaveTypes()])
      .then(([b, t]) => {
        setBalances(b.balances);
        setHoursPerDay(b.dailyRegularHours);
        setMerged(b.menstrualMergedByBucket ?? {});
        setTypes(t.leaveTypes);
        setLoaded(true);
      })
      .catch((err) => setError(apiErrorMessage(err, "載入失敗")));
  }, []);

  const typeName = (id: string) => types.find((t) => t.id === id)?.name ?? id.slice(0, 8);
  const fmt = (hours: number) => formatLeaveDuration(hours, hoursPerDay);
  // 剩餘照實顯示：負數（超用，例如 HR 手動減少後）不夾成 0，寫「超用 …」並標紅。
  const fmtRemaining = (hours: number) => formatLeaveRemaining(hours, hoursPerDay);
  const isOverused = (hours: number) => Math.round(hours * 60) < 0;
  const today = todayKey();
  const others = loaded ? otherLeaves(types, balances, today) : [];
  // 讀取失敗時上方已有錯誤訊息，不再寫「尚無資料」。
  const emptyText = error ? null : loaded ? "尚無假別額度資料" : "載入中…";
  /** 每個桶要顯示的數字：一般＝entitled＋deferred／used；法定假別（無 HR 額度）＝法定額度／已請（事假含家庭照顧假）。 */
  const view = (b: LeaveBalance) => {
    const start = b.period_start ?? `${b.year}-01-01`;
    const end = b.period_end ?? `${b.year}-12-31`;
    const ref = today < start ? start : today > end ? end : today;
    const stat = statutoryQuotaFor(balances, types, b.leave_type_id, ref, hoursPerDay);
    if (stat) {
      return {
        entitled: stat.capHours,
        used: stat.usedHours,
        remaining: stat.remainingHours,
        note: `${stat.label}${stat.familyCareHours > 0 ? `；已用含家庭照顧假 ${fmt(stat.familyCareHours)}` : ""}`,
        statutory: true,
      };
    }
    const entitled = Number(b.entitled) + Number(b.deferred);
    const used = Number(b.used);
    return { entitled, used, remaining: entitled - used, note: null as string | null, statutory: false };
  };
  // 法定額度超過：寫「超過額度 …」（不是「超用」，因為不擋、可協商／特休抵充）。
  const fmtStatRemaining = (hours: number) => (isOverused(hours) ? `超過額度 ${fmt(-hours)}` : fmtRemaining(hours));

  return (
    <div className="space-y-4">
      <Card>
        {error && <InlineError className="mb-3">{error}</InlineError>}
        <div className="space-y-3 md:hidden">
          {balances.map((b) => {
            const v = view(b);
            const { entitled, used, remaining } = v;
            const overused = isOverused(remaining);
            const percent = entitled > 0 ? Math.min(100, Math.round((used / entitled) * 100)) : 0;
            return (
              <article key={b.id} className="rounded-2xl border border-gray-100 bg-gray-50 p-4">
                <div className="flex items-start justify-between gap-3">
                  <div>
                    <h3 className="font-semibold text-gray-900">{typeName(b.leave_type_id)}</h3>
                    <p className="text-xs text-gray-400">{balancePeriodLabel(b)}</p>
                  </div>
                  <span
                    className={`rounded-full bg-white px-3 py-1 text-sm font-semibold ${overused ? "text-red-600" : ""}`}
                    style={overused ? undefined : { color: "var(--brand)" }}
                  >
                    {v.statutory ? (overused ? fmtStatRemaining(remaining) : `剩 ${fmtRemaining(remaining)}`) : overused ? fmtRemaining(remaining) : `剩 ${fmtRemaining(remaining)}`}
                  </span>
                </div>
                <div className="mt-4 h-2 overflow-hidden rounded-full bg-white">
                  <div className="h-full rounded-full" style={{ width: `${percent}%`, backgroundColor: "var(--brand)" }} />
                </div>
                <dl className="mt-3 grid grid-cols-2 gap-2 text-sm">
                  <div><dt className="text-xs text-gray-400">可用</dt><dd className="font-medium text-gray-800">{fmt(entitled)}</dd></div>
                  <div><dt className="text-xs text-gray-400">已用</dt><dd className="font-medium text-gray-800">{fmt(used)}</dd></div>
                </dl>
                {menstrualMergedNote(merged[b.id]) && (
                  <p className="mt-2 text-xs text-gray-500">{menstrualMergedNote(merged[b.id])}</p>
                )}
                {v.note && <p className="mt-2 text-xs text-gray-500">{v.note}</p>}
              </article>
            );
          })}
          {balances.length === 0 && emptyText && <p className="rounded-xl bg-gray-50 p-4 text-sm text-gray-400">{emptyText}</p>}
        </div>
        <table className="hidden w-full text-left text-sm md:table">
          <thead>
            <tr className="border-b border-gray-200 text-xs text-gray-500">
              <th className="py-2 pr-4">假別</th>
              <th className="py-2 pr-4">期間</th>
              <th className="py-2 pr-4">可用</th>
              <th className="py-2 pr-4">已用</th>
              <th className="py-2">剩餘</th>
            </tr>
          </thead>
          <tbody>
            {balances.map((b) => {
              const v = view(b);
              const { entitled, used } = v;
              return (
                <tr key={b.id} className="border-b border-gray-50">
                  <td className="py-2 pr-4 font-medium text-gray-800">{typeName(b.leave_type_id)}</td>
                  <td className="py-2 pr-4 whitespace-nowrap text-xs text-gray-500">{balancePeriodLabel(b)}</td>
                  <td className="py-2 pr-4">
                    {fmt(entitled)}
                    {v.note && <span className="block text-xs text-gray-500">{v.note}</span>}
                  </td>
                  <td className="py-2 pr-4">
                    {fmt(used)}
                    {menstrualMergedNote(merged[b.id]) && (
                      <span className="block text-xs text-gray-500">{menstrualMergedNote(merged[b.id])}</span>
                    )}
                  </td>
                  <td className={`py-2 font-medium ${isOverused(v.remaining) ? "text-red-600" : ""}`}>
                    {v.statutory ? fmtStatRemaining(v.remaining) : fmtRemaining(v.remaining)}
                  </td>
                </tr>
              );
            })}
            {balances.length === 0 && emptyText && (
              <tr>
                <td colSpan={5} className="py-3 text-gray-400">{emptyText}</td>
              </tr>
            )}
          </tbody>
        </table>
      </Card>
      {others.length > 0 && (
        <Card
          title="其他可請的假"
          action={
            <Link href="/ess/requests?kind=leave" className="font-medium" style={{ color: "var(--brand)" }}>
              去請假
            </Link>
          }
        >
          <ul className="divide-y divide-gray-100 text-sm">
            {others.map((o) => (
              <li key={o.key} className="py-3 first:pt-0 last:pb-0 md:grid md:grid-cols-[12rem_1fr] md:gap-4">
                <h3 className="font-semibold text-gray-900">{o.name}</h3>
                <div className="mt-1 space-y-1 text-gray-600 md:mt-0">
                  {o.notBefore && <p className="font-medium text-amber-700">{`${o.notBefore} 起才能請`}</p>}
                  {o.relations && (
                    <ul className="text-gray-800">
                      {o.relations.map((r) => (
                        <li key={r.days} className="flex gap-2">
                          <span className="shrink-0 font-medium">{`${r.days} 日`}</span>
                          <span>{r.relations}</span>
                        </li>
                      ))}
                    </ul>
                  )}
                  <p>{o.detail}</p>
                  {o.proof && <p className="text-xs text-gray-500">{`需附證明：${o.proof}`}</p>}
                </div>
              </li>
            ))}
          </ul>
        </Card>
      )}
    </div>
  );
}

"use client";

import { apiErrorMessage } from "@/lib/api-client";
import { pensionDaysNote } from "@/lib/payroll-insurance";
import { Fragment, useEffect, useState } from "react";
import { formatMoney } from "@/lib/money";
import { Card, InlineError, Pill } from "@/components/ess-ui";
import { getMyPayslips, type MyPayslip } from "@/lib/ess-api";
import type { PayslipSendFields } from "@/lib/cash-payouts-api";
import { adjustmentDisplayOf, signedMoney, TREATMENT_LABEL } from "@/lib/payroll-adjustments-api";
import { MyPayslipStatementCard } from "./MyPayslipStatementCard";
import { fixedAllowanceDisplayOf, pensionRatePct, type BreakdownAllowanceFields } from "@/lib/fixed-allowances-api";
import { leavePayRateLabel, leaveSummaryAmountLabel, leaveSummaryOf } from "@/lib/leave-summary";

/** 薪資單 breakdown 上員工端用得到的欄位（API 的 GET /payslips?scope=mine 本來就帶 breakdown；舊資料可能是 {}）。 */
interface MyBreakdown extends BreakdownAllowanceFields {
  pensionDays?: number;
  totalDeductions?: number;
  expenses?: number;
  net?: number;
  lines?: Array<{ label: string; amount: number }>;
  leaveSummary?: unknown;
}

/** M3：`sent_at`／`sent_to` 在 migration 0050 之後才有（lib/ess-api.ts 是 WP0 的檔，不改）。 */
type MyPayslipRow = MyPayslip & PayslipSendFields & { breakdown?: MyBreakdown | null };

/** 本頁唯一的金額格式：手機卡片、桌機表格、明細都用它，同一個數字才會一樣。 */
function fmt(n: number | string): string {
  return formatMoney(n, { maximumFractionDigits: 3 });
}

/**
 * 這張薪資單的逐項明細（員工看得到每一筆）：一次性加減項（前期更正）單獨列一塊，標題帶「(更正 YYYY-MM)」，
 * 再來是應發合計／應扣合計／實發，最後是逐項明細（正加項、負扣項；加減項也在裡面）。
 * 沒有 breakdown 的舊薪資單沒有明細可看。
 */
function PayslipDetail({ p }: { p: MyPayslipRow }) {
  const b = p.breakdown ?? null;
  const adjustments = adjustmentDisplayOf(b);
  const leaveSummary = leaveSummaryOf(b);
  const lines = b?.lines ?? [];
  const fixed = fixedAllowanceDisplayOf(b);
  if (!b || (lines.length === 0 && adjustments.all.length === 0 && fixed.length === 0 && leaveSummary.length === 0)) {
    return <p className="text-sm text-gray-400">這張薪資單沒有逐項明細。</p>;
  }
  return (
    <div className="space-y-3 text-sm" data-testid="my-payslip-detail">
      {adjustments.all.length > 0 && (
        <div data-testid="my-payslip-adjustments">
          <p className="mb-1 text-xs font-semibold text-gray-500">加減項（前期更正）</p>
          <ul className="divide-y divide-gray-100">
            {adjustments.all.map((a, i) => (
              <li key={a.id ?? i} className="flex flex-wrap items-baseline justify-between gap-x-3 py-1">
                <span className="text-gray-800">{a.label}</span>
                <span className="text-xs text-gray-400">{TREATMENT_LABEL[a.treatment]}</span>
                <span className={`tabular-nums ${a.signed < 0 ? "text-rose-700" : "text-emerald-700"}`}>{signedMoney(a.signed)}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
      {leaveSummary.length > 0 && (
        <div data-testid="my-payslip-leave-summary">
          <p className="mb-1 text-xs font-semibold text-gray-500">請假明細（逐假別）</p>
          <ul className="divide-y divide-gray-100">
            {leaveSummary.map((e) => (
              <li key={e.code} className="flex flex-wrap items-baseline justify-between gap-x-3 py-1">
                <span className="text-gray-800">
                  {e.name ?? e.code}
                  <span className="text-xs text-gray-400">（{leavePayRateLabel(e)}）</span>
                </span>
                <span className="text-xs text-gray-400">{e.days} 天（{e.hours} 小時）</span>
                <span className="tabular-nums">{leaveSummaryAmountLabel(e, fmt)}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
      {fixed.length > 0 && (
        <div data-testid="my-payslip-fixed-allowances">
          <p className="mb-1 text-xs font-semibold text-gray-500">固定津貼</p>
          <ul className="divide-y divide-gray-100">
            {fixed.map((f) => (
              <li key={f.key} className="flex flex-wrap items-baseline justify-between gap-x-3 py-1">
                <span className="text-gray-800">{f.name}</span>
                <span className="text-xs text-gray-400">{f.taxNote}</span>
                <span className="tabular-nums text-emerald-700">{fmt(f.amount)}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
      <dl className="grid grid-cols-2 gap-x-4 gap-y-1">
        <dt className="text-gray-500">應發合計</dt>
        <dd className="text-right tabular-nums">{fmt(Number(p.gross))}</dd>
        <dt className="text-gray-500">應扣合計</dt>
        <dd className="text-right tabular-nums">{fmt(Number(b.totalDeductions ?? 0))}</dd>
        {Number(b.expenses ?? 0) !== 0 && (
          <>
            <dt className="text-gray-500">代墊支出（不計薪資所得）</dt>
            <dd className="text-right tabular-nums">{fmt(Number(b.expenses))}</dd>
          </>
        )}
        <dt className="font-medium text-gray-700">實發金額</dt>
        <dd className="text-right font-medium tabular-nums">{fmt(typeof b.net === "number" ? b.net : Number(p.gross))}</dd>
      </dl>
      {typeof b.employerPension === "number" && (
        <div data-testid="my-payslip-employer">
          <p className="mb-1 text-xs font-semibold text-gray-500">公司負擔（不從實發扣除）</p>
          <div className="flex items-baseline justify-between gap-3">
            <span className="text-gray-700">
              雇主勞退提撥（月提繳工資 {fmt(Number(b.pensionWage ?? 0))} × {pensionRatePct(b.employerPensionRate)}{pensionDaysNote(b.pensionDays)}）
            </span>
            <span className="shrink-0 tabular-nums">{fmt(b.employerPension)}</span>
          </div>
        </div>
      )}
      {lines.length > 0 && (
        <div>
          <p className="mb-1 text-xs font-semibold text-gray-500">逐項明細</p>
          <ul className="divide-y divide-gray-100">
            {lines.map((l, i) => (
              <li key={i} className="flex items-baseline justify-between gap-3 py-1">
                <span className="min-w-0 break-words text-gray-700">{l.label}</span>
                <span className={`shrink-0 tabular-nums ${l.amount < 0 ? "text-rose-700" : ""}`}>{fmt(l.amount)}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

/** 狀態膠囊的說明（滑鼠移過去／長按顯示）。 */
function statusHint(status: string): string {
  return status === "finalized"
    ? "已定案：公司已確認這個月的薪資，金額不會再變；之後若有更正，會列在下個月的「加減項（前期更正）」"
    : "草稿：公司還在確認，金額可能再調整";
}

/** 「已寄至 xxx（09/23 10:05）」——收件地址讓同仁自己確認信箱對不對。 */
function sentLabel(p: MyPayslipRow): string | null {
  if (!p.sent_at) return null;
  const when = new Date(p.sent_at).toLocaleString("zh-TW", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
  return p.sent_to ? `已寄至 ${p.sent_to}（${when}）` : `已寄送（${when}）`;
}

export default function PayslipsPage() {
  const [rows, setRows] = useState<MyPayslipRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);

  useEffect(() => {
    getMyPayslips()
      .then((r) => setRows(r.payslips as MyPayslipRow[]))
      .catch((err) => setError(apiErrorMessage(err, "載入失敗")));
  }, []);

  // 員工只看得到已定案的（API 不回草稿）：一張都沒有時直接說明，不留空白表格。
  if (!error && !rows) return <p className="text-sm text-gray-400">載入中…</p>;
  if (!error && rows?.length === 0)
    return (
      <Card>
        <p className="font-medium text-gray-800">本月薪資確認中</p>
        <p className="mt-1 text-sm text-gray-500">公司確認後，薪資單就會出現在這裡。</p>
      </Card>
    );
  const slips = rows ?? [];

  return (
    <div className="space-y-4">
      <MyPayslipStatementCard />
      {slips.length > 0 && <p className="text-xs text-gray-500">還沒看到這個月？代表薪資確認中，公司確認後就會出現。</p>}
      <Card>
        {error && <InlineError className="mb-3">{error}</InlineError>}
        {/* 2026-12-11 業主：上方的表（時薪制＝出勤統計表、其他＝薪資明細表）是主體；逐張卡片收進「明細」摺疊區。 */}
        <details className="group">
          <summary className="cursor-pointer select-none text-sm font-medium text-gray-700">
            明細<span className="ml-1 text-xs text-gray-400">（逐月薪資單，共 {slips.length} 張）</span>
          </summary>
          <div className="mt-3">
        <div className="space-y-3 md:hidden">
          {slips.map((p) => (
            <article key={p.id} className="rounded-2xl border border-gray-100 bg-gray-50 p-4">
              <div className="mb-3 flex items-start justify-between gap-3">
                <div>
                  <h3 className="font-semibold text-gray-900">{p.period}</h3>
                  <p className="text-xs text-gray-400">我的薪資單</p>
                </div>
                <Pill tone={p.status === "finalized" ? "green" : "amber"} title={statusHint(p.status)}>
                  {p.status === "finalized" ? "已定案" : "草稿"}
                </Pill>
              </div>
              {typeof p.breakdown?.net === "number" ? (
                <>
                  <p className="text-xs text-gray-400">實發</p>
                  <p className="text-2xl font-bold tabular-nums text-gray-900">{fmt(p.breakdown.net)} 元</p>
                  <p className="mt-1 text-sm text-gray-700">
                    應發合計 <span className="tabular-nums">{fmt(p.gross)}</span> 元
                    {typeof p.breakdown.totalDeductions === "number" && (
                      <span className="text-xs text-gray-400">（應扣 {fmt(p.breakdown.totalDeductions)}）</span>
                    )}
                  </p>
                </>
              ) : (
                <>
                  {/* 舊薪資單沒有存實發，不能把應發標成實發。 */}
                  <p className="text-xs text-gray-400">應發合計</p>
                  <p className="text-2xl font-bold tabular-nums text-gray-900">{fmt(p.gross)} 元</p>
                </>
              )}
              <dl className="mt-3 grid grid-cols-3 gap-2 text-sm">
                <div><dt className="text-xs text-gray-400">本薪</dt><dd className="font-medium text-gray-800">{fmt(p.base)}</dd></div>
                <div><dt className="text-xs text-gray-400">加班</dt><dd className="font-medium text-gray-800">{fmt(p.overtime_pay)}</dd></div>
                <div><dt className="text-xs text-gray-400">全勤</dt><dd className="font-medium text-gray-800">{fmt(p.attendance_bonus)}</dd></div>
              </dl>
              {sentLabel(p) && (
                <p className="mt-3 text-xs text-emerald-700">✉ {sentLabel(p)}</p>
              )}
              <button
                type="button"
                onClick={() => setOpenId(openId === p.id ? null : p.id)}
                aria-expanded={openId === p.id}
                className="mt-3 text-sm font-medium"
                style={{ color: "var(--brand)" }}
              >
                {openId === p.id ? "收合明細" : "看明細"}
              </button>
              {openId === p.id && (
                <div className="mt-3 border-t border-gray-200 pt-3">
                  <PayslipDetail p={p} />
                </div>
              )}
            </article>
          ))}
          {slips.length === 0 && <p className="rounded-xl bg-gray-50 p-4 text-sm text-gray-400">目前沒有可看的薪資單</p>}
        </div>
        <table className="hidden w-full text-left text-sm md:table">
          <thead>
            <tr className="border-b border-gray-200 text-xs text-gray-500">
              <th className="py-2 pr-4">期間</th>
              <th className="py-2 pr-4">本薪</th>
              <th className="py-2 pr-4">加班費</th>
              <th className="py-2 pr-4">全勤獎金</th>
              <th className="py-2 pr-4">應發合計</th>
              <th className="py-2 pr-4">實發</th>
              <th className="py-2 pr-4">狀態</th>
              <th className="py-2 pr-4">寄送</th>
              <th className="py-2">明細</th>
            </tr>
          </thead>
          <tbody>
            {slips.map((p) => (
              <Fragment key={p.id}>
              <tr className="border-b border-gray-50">
                <td className="py-2 pr-4 font-medium text-gray-800">{p.period}</td>
                <td className="py-2 pr-4">{fmt(p.base)}</td>
                <td className="py-2 pr-4">{fmt(p.overtime_pay)}</td>
                <td className="py-2 pr-4">{fmt(p.attendance_bonus)}</td>
                <td className="py-2 pr-4">{fmt(p.gross)}</td>
                <td className="py-2 pr-4 font-medium">{typeof p.breakdown?.net === "number" ? fmt(p.breakdown.net) : "—"}</td>
                <td className="py-2 pr-4">
                  <Pill tone={p.status === "finalized" ? "green" : "amber"} title={statusHint(p.status)}>
                    {p.status === "finalized" ? "已定案" : "草稿"}
                  </Pill>
                </td>
                <td className="py-2 pr-4 text-xs text-gray-500">
                  {sentLabel(p) ? <span className="text-emerald-700">{sentLabel(p)}</span> : "—"}
                </td>
                <td className="py-2">
                  <button
                    type="button"
                    onClick={() => setOpenId(openId === p.id ? null : p.id)}
                    aria-expanded={openId === p.id}
                    className="text-sm font-medium hover:underline"
                    style={{ color: "var(--brand)" }}
                  >
                    {openId === p.id ? "收合" : "看明細"}
                  </button>
                </td>
              </tr>
              {openId === p.id && (
                <tr className="border-b border-gray-100 bg-gray-50/60">
                  <td colSpan={9} className="px-3 py-3">
                    <PayslipDetail p={p} />
                  </td>
                </tr>
              )}
              </Fragment>
            ))}
            {slips.length === 0 && (
              <tr>
                <td colSpan={9} className="py-3 text-gray-400">目前沒有可看的薪資單</td>
              </tr>
            )}
          </tbody>
        </table>
          </div>
        </details>
      </Card>
    </div>
  );
}

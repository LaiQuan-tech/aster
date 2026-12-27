"use client";

/**
 * 即時薪資（2026-12-27）：月結發薪頁員工清單的「即時薪資」欄與點開後的明細。
 *
 * 人資不用等月底執行薪資，平常就能看每個人這個月目前算出來的金額，核對系統有沒有算對。
 * 後端用正式結算的同一支引擎、同一份輸入，只算不存（lib/live-pay-api.ts、api services/live-pay.ts）。
 *   • useLivePay：另外讀、不擋主畫面；換月份時在途的舊回應丟掉。
 *   • LivePayCellView：清單那一格（金額＋算到哪天＋和薪資單同不同）。
 *   • LivePayDetail：明細（逐項金額、和薪資單並排對照、不同的標出來；完整明細重用薪資單的 PayslipDetailGrid）。
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { apiErrorMessage } from "@/lib/api-client";
import {
  getLivePay,
  livePayCell,
  livePayCompareText,
  livePayNotes,
  type LivePayEmployee,
  type LivePayLoad,
} from "@/lib/live-pay-api";
import { money, PayslipDetailGrid, type Breakdown } from "./payslip-bits";

export interface LivePayView {
  load: LivePayLoad;
  of: (employeeId: string) => LivePayEmployee | undefined;
}

/** 讀這個月的即時薪資。enabled＝false（月份還沒決定）時不讀；refreshKey 變了就重算。 */
export function useLivePay(period: string, enabled: boolean, refreshKey: number): LivePayView {
  const [result, setResult] = useState<{ period: string; load: LivePayLoad } | null>(null);
  const seq = useRef(0);
  useEffect(() => {
    if (!enabled) return;
    const mine = ++seq.current;
    getLivePay(period)
      .then((data) => {
        if (mine === seq.current) setResult({ period, load: { phase: "ready", data } });
      })
      .catch((err) => {
        if (mine === seq.current) setResult({ period, load: { phase: "error", message: apiErrorMessage(err, "即時薪資沒有讀到") } });
      });
  }, [period, enabled, refreshKey]);
  // 換月份的瞬間不拿上個月份的結果來顯示。
  const load: LivePayLoad = result && result.period === period ? result.load : { phase: "loading" };
  const byId = useMemo(() => {
    const map = new Map<string, LivePayEmployee>();
    if (load.phase === "ready") for (const e of load.data.employees) map.set(e.employeeId, e);
    return map;
  }, [load]);
  return { load, of: (employeeId) => byId.get(employeeId) };
}

const TONE_CLASS = { ok: "text-gray-900", warn: "text-amber-700", muted: "text-gray-400" } as const;

/** 清單那一格。 */
export function LivePayCellView({ view, employeeId }: { view: LivePayView; employeeId: string }) {
  const cell = livePayCell(view.load, view.of(employeeId), money);
  return (
    <span className="inline-flex flex-col items-end leading-tight" data-testid={`live-pay-cell-${employeeId}`}>
      <span className={`whitespace-nowrap ${TONE_CLASS[cell.tone]}`}>{cell.text}</span>
      {cell.sub && (
        <span className={`whitespace-nowrap text-[11px] ${cell.mismatch ? "font-medium text-amber-700" : "text-gray-400"}`} data-testid={cell.mismatch ? "live-pay-mismatch" : undefined}>
          {cell.sub}
        </span>
      )}
    </span>
  );
}

/** 點開員工後的即時薪資明細。 */
export function LivePayDetail({ view, employeeId }: { view: LivePayView; employeeId: string }) {
  const { load } = view;
  const employee = view.of(employeeId);
  return (
    <section className="mt-4 border-t border-gray-100 pt-4" data-testid="live-pay-detail" aria-label="即時薪資">
      <div className="mb-1 flex flex-wrap items-baseline gap-x-2">
        <h3 className="text-sm font-semibold text-gray-900">即時薪資</h3>
        <span className="text-xs text-gray-400">系統現在算出來的金額，只供核對，不會存檔</span>
      </div>
      {load.phase === "loading" ? (
        <p className="text-sm text-gray-400">計算中…</p>
      ) : load.phase === "error" ? (
        <p className="text-sm text-rose-700">{load.message}，請重新整理再看一次。</p>
      ) : load.data.state === "future" ? (
        <p className="text-sm text-gray-400">這個月還沒到，沒有可以算的資料。</p>
      ) : !employee || employee.status === "no_salary" ? (
        <p className="text-sm text-gray-500">還沒有薪資資料。先到員工資料填好薪資設定，這裡才算得出來。</p>
      ) : employee.status === "wage_missing" ? (
        <p className="text-sm text-amber-700">薪資設定不完整（例如時薪制沒有填時薪），算不出來。請到員工資料補齊。</p>
      ) : (
        <LivePayBody employee={employee} state={load.data.state} asOf={load.data.asOf} />
      )}
    </section>
  );
}

function LivePayBody({ employee, state, asOf }: { employee: LivePayEmployee; state: "current" | "past"; asOf: string | null }) {
  const compare = livePayCompareText(employee);
  const hasSlip = !!employee.payslip;
  // 金額是 0、兩邊也沒有不同的項目不列（夜間加給、全勤獎金等多數人沒有）；本薪、應發、扣款合計、實發一定列。
  const always = new Set(["base", "gross", "totalDeductions", "net"]);
  const items = (employee.items ?? []).filter((i) => always.has(i.key) || i.live !== 0 || (i.payslip ?? 0) !== 0 || i.differs);
  const total = new Set(["gross", "totalDeductions", "net"]);
  return (
    <div className="space-y-3">
      <ul className="space-y-0.5 text-xs text-gray-500">
        {livePayNotes(employee, state, asOf).map((note) => (
          <li key={note}>{note}</li>
        ))}
      </ul>
      {compare && (
        <p className={`rounded-md px-2.5 py-1.5 text-xs ${compare.mismatch ? "bg-amber-50 text-amber-800" : "bg-emerald-50 text-emerald-800"}`} data-testid="live-pay-compare">
          {compare.text}
        </p>
      )}
      <table className="w-full text-sm">
        <thead>
          <tr className="border-b border-gray-200 text-xs text-gray-500">
            <th className="py-1.5 pr-3 text-left font-normal">項目</th>
            <th className="py-1.5 text-right font-normal">即時算</th>
            {hasSlip && <th className="py-1.5 pl-3 text-right font-normal">薪資單</th>}
          </tr>
        </thead>
        <tbody>
          {items.map((i) => (
            <tr key={i.key} className={`border-b border-gray-50 ${i.differs ? "bg-amber-50" : ""}`} data-testid={i.differs ? `live-pay-diff-${i.key}` : undefined}>
              <td className={`py-1.5 pr-3 ${total.has(i.key) ? "font-medium text-gray-900" : "text-gray-700"}`}>
                {i.label}
                {i.differs && <span className="ml-1.5 text-[11px] font-medium text-amber-700">不同</span>}
              </td>
              <td className={`py-1.5 text-right tabular-nums ${total.has(i.key) ? "font-medium" : ""}`}>{money(i.live)}</td>
              {hasSlip && <td className="py-1.5 pl-3 text-right tabular-nums text-gray-500">{i.payslip === null ? "—" : money(i.payslip)}</td>}
            </tr>
          ))}
        </tbody>
      </table>
      {employee.breakdown && (
        <details>
          <summary className="cursor-pointer select-none text-xs text-gray-500">看每一筆是怎麼算的</summary>
          <div className="mt-2">
            <PayslipDetailGrid b={employee.breakdown as Breakdown} />
          </div>
        </details>
      )}
    </div>
  );
}

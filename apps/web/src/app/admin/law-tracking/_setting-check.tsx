import Link from "next/link";
import { Card } from "@/components/admin-ui";
import { Skeleton } from "@/components/ess-ui";
import type { SettingCheckResult, SettingCheckRow, SettingStatus } from "@/lib/law-setting-check";

/**
 * 「公司設定檢查」表的畫面（純顯示，不打 API）：桌機是表格，手機每一項疊成一張卡。
 * 狀態一律「顏色＋文字」；讀取失敗時只顯示失敗訊息，不顯示任何「沒有低於法定」的結論。
 */

const STATUS_CLS: Record<SettingStatus, string> = {
  fix: "bg-red-100 text-red-800 ring-red-300",
  manual: "bg-amber-100 text-amber-900 ring-amber-300",
  auto: "bg-sky-100 text-sky-900 ring-sky-300",
  ok: "bg-emerald-50 text-emerald-800 ring-emerald-200",
};
const STATUS_MARK: Record<SettingStatus, string> = { fix: "✕", manual: "？", auto: "↻", ok: "✓" };

function StatusBadge({ row }: { row: SettingCheckRow }) {
  return (
    <span className={`inline-flex items-center gap-1 whitespace-nowrap rounded-full px-2 py-0.5 text-xs font-semibold ring-1 ${STATUS_CLS[row.status]}`}>
      <span aria-hidden="true">{STATUS_MARK[row.status]}</span>
      {row.statusText}
    </span>
  );
}

function Where({ row }: { row: SettingCheckRow }) {
  if (!row.where) return null;
  return (
    <p className="mt-1">
      去哪裡調：
      <Link href={row.where.href} className="font-medium text-blue-700 underline">
        {row.where.label}
      </Link>
      {row.where.hint && <span>（{row.where.hint}）</span>}
    </p>
  );
}

function Note({ row }: { row: SettingCheckRow }) {
  return (
    <>
      <p>{row.note}</p>
      <Where row={row} />
      {row.law && <p className="mt-1 text-xs text-gray-500">依據：{row.law}</p>}
    </>
  );
}

export function SettingCheckContent({ result, error }: { result: SettingCheckResult | null; error: string | null }) {
  return (
    <Card>
      <h2 className="text-base font-semibold text-gray-900">公司設定檢查</h2>
      <p className="mt-1 text-sm text-gray-500">把公司現在的規則設定逐項和法定標準比。這裡只供查看，不會更改任何設定。</p>
      {error ? (
        <p role="alert" className="mt-3 rounded-lg bg-red-50 px-3 py-2 text-sm font-medium text-red-800">
          公司設定讀取失敗，目前無法判斷有沒有低於法定的設定。請重新整理再試。（{error}）
        </p>
      ) : !result ? (
        <div className="mt-3" aria-busy="true">
          <p className="text-sm text-gray-500">正在讀取公司設定…</p>
          <Skeleton lines={4} />
        </div>
      ) : (
        <>
          <p
            role="status"
            className={`mt-3 rounded-lg px-3 py-2 text-sm font-semibold ${
              result.fixCount > 0 ? "bg-red-50 text-red-800" : result.manualCount > 0 ? "bg-amber-50 text-amber-900" : "bg-emerald-50 text-emerald-800"
            }`}
          >
            {result.summary}
          </p>
          {result.notice && <p className="mt-2 rounded-lg bg-amber-50 px-3 py-2 text-sm font-medium text-amber-900">{result.notice}</p>}

          {/* 手機：每一項一張卡 */}
          <ul className="mt-3 space-y-3 md:hidden">
            {result.rows.map((row) => (
              <li key={row.key} className="rounded-xl border border-gray-200 p-3 text-sm leading-6 text-gray-700">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <p className="font-semibold text-gray-900">{row.item}</p>
                  <StatusBadge row={row} />
                </div>
                <dl className="mt-2 space-y-1">
                  <div>
                    <dt className="text-xs text-gray-500">公司現在的設定</dt>
                    <dd className="break-words">{row.company}</dd>
                  </div>
                  <div>
                    <dt className="text-xs text-gray-500">法定標準</dt>
                    <dd className="break-words">{row.statutory}</dd>
                  </div>
                  <div>
                    <dt className="text-xs text-gray-500">說明</dt>
                    <dd className="break-words">
                      <Note row={row} />
                    </dd>
                  </div>
                </dl>
              </li>
            ))}
          </ul>

          {/* 桌機：表格 */}
          <div className="mt-3 hidden overflow-x-auto md:block">
            <table className="w-full min-w-[56rem] text-left text-sm leading-6 text-gray-700">
              <thead className="border-b border-gray-200 text-xs text-gray-500">
                <tr>
                  <th scope="col" className="w-40 px-2 py-2 font-medium">項目</th>
                  <th scope="col" className="w-52 px-2 py-2 font-medium">公司現在的設定</th>
                  <th scope="col" className="w-52 px-2 py-2 font-medium">法定標準</th>
                  <th scope="col" className="w-36 px-2 py-2 font-medium">狀態</th>
                  <th scope="col" className="px-2 py-2 font-medium">說明</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100 align-top">
                {result.rows.map((row) => (
                  <tr key={row.key} className={row.status === "fix" ? "bg-red-50/40" : undefined}>
                    <th scope="row" className="px-2 py-2 font-semibold text-gray-900">{row.item}</th>
                    <td className="break-words px-2 py-2">{row.company}</td>
                    <td className="break-words px-2 py-2">{row.statutory}</td>
                    <td className="px-2 py-2">
                      <StatusBadge row={row} />
                    </td>
                    <td className="break-words px-2 py-2">
                      <Note row={row} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </Card>
  );
}

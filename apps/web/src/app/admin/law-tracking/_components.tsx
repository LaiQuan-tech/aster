import type { ReactNode } from "react";
import { Card, Pill } from "@/components/admin-ui";
import type { LeaveStandard, StandardRow, StandardSection } from "@/lib/law-tracking";

/** 法規追蹤的呈現元件（無狀態、無 API）：內容全部由 lib/law-tracking 的純函式產生。 */

function Compare({ company, statutory, applied }: { company?: string; statutory?: string; applied?: string }) {
  if (!company && !statutory) return null;
  const rows: Array<[string, string | undefined]> = [
    ["公司設定", company],
    ["法定標準", statutory],
    ["系統採用", applied],
  ];
  return (
    <dl className="mt-2 space-y-1 rounded-md bg-gray-50 px-3 py-2 text-sm">
      {rows.map(([label, value]) =>
        value ? (
          <div key={label} className="flex flex-col gap-x-3 sm:flex-row">
            <dt className="w-20 shrink-0 text-gray-500">{label}</dt>
            <dd className={`min-w-0 break-words ${label === "系統採用" ? "font-medium text-gray-900" : "text-gray-800"}`}>{value}</dd>
          </div>
        ) : null,
      )}
    </dl>
  );
}

function Warn({ children }: { children: ReactNode }) {
  return <p className="mt-2 rounded-md bg-amber-50 px-3 py-2 text-sm text-amber-800">{children}</p>;
}

function Examples({ items }: { items?: string[] }) {
  if (!items || items.length === 0) return null;
  return (
    <ul className="mt-2 space-y-1 text-sm text-gray-600">
      {items.map((item) => (
        <li key={item} className="break-words">
          例：{item}
        </li>
      ))}
    </ul>
  );
}

function Row({ row }: { row: StandardRow }) {
  return (
    <li className="py-4 first:pt-0 last:pb-0">
      <h3 className="text-sm font-semibold text-gray-900">{row.label}</h3>
      <p className="mt-1 break-words text-sm leading-6 text-gray-800">{row.text}</p>
      <Compare company={row.company} statutory={row.statutory} applied={row.applied} />
      {row.warn && <Warn>{row.warn}</Warn>}
      <Examples items={row.examples} />
    </li>
  );
}

export function StandardSectionCard({ section }: { section: StandardSection }) {
  return (
    <Card title={section.title}>
      {section.intro && <p className="mb-3 text-sm leading-6 text-gray-600">{section.intro}</p>}
      <ul className="divide-y divide-gray-100">
        {section.rows.map((row) => (
          <Row key={row.label} row={row} />
        ))}
      </ul>
    </Card>
  );
}

function AnnualTable({ annual }: { annual: NonNullable<LeaveStandard["annual"]> }) {
  return (
    <div className="mt-3 space-y-2">
      <p className="break-words text-sm leading-6 text-gray-800">{annual.basisText}</p>
      <table className="w-full text-left text-sm">
        <thead className="text-gray-500">
          <tr>
            <th className="py-1 pr-2 font-normal">年資</th>
            <th className="py-1 pr-2 font-normal">公司設定</th>
            <th className="py-1 font-normal">法定最低</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-gray-100">
          {annual.tiers.map((tier) => (
            <tr key={tier.seniority}>
              <td className="py-1 pr-2 text-gray-800">{tier.seniority}</td>
              <td className={`py-1 pr-2 ${tier.below ? "font-medium text-amber-800" : "text-gray-900"}`}>
                {tier.company}
                {tier.below ? "（要確認）" : ""}
              </td>
              <td className="py-1 text-gray-800">{tier.statutory}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <Compare company={annual.incrementCompany} statutory={annual.incrementStatutory} applied="照公司設定發放" />
      {annual.warn && <Warn>{annual.warn}</Warn>}
    </div>
  );
}

export function LeaveStandardItem({ item }: { item: LeaveStandard }) {
  return (
    <li className="py-4 first:pt-0 last:pb-0" data-testid={`leave-${item.key}`}>
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="text-sm font-semibold text-gray-900">{item.name}</h3>
        <Pill tone="gray">{item.quota}</Pill>
        {item.startsOn && <Pill tone="amber">{item.startsOn} 起才有</Pill>}
        {item.disabled && <Pill tone="amber">要確認：公司已停用，目前無法申請</Pill>}
      </div>
      {item.law && <p className="mt-0.5 text-xs text-gray-500">依據：{item.law}</p>}
      <p className="mt-1 break-words text-sm leading-6 text-gray-800">{item.rule}</p>

      {item.annual && <AnnualTable annual={item.annual} />}

      {item.disabled ? (
        <>
          {item.statutoryPay && <Compare statutory={item.statutoryPay} applied="公司已停用這個假別，員工目前無法申請" />}
          <Warn>這是法律規定要給的假，但公司的假別設定裡已經停用，系統不會自動開回來。要恢復請到「設定 → 假別」重新啟用。</Warn>
        </>
      ) : item.pay.length === 0
        ? item.statutoryPay && <Compare statutory={item.statutoryPay} applied={`${item.statutoryPay}（公司沒有另外設定，照法定）`} />
        : item.pay.map((p) => (
            <div key={p.companyName}>
              {p.companyName !== item.name && <p className="mt-2 text-xs text-gray-500">公司假別名稱：{p.companyName}</p>}
              <Compare company={p.company} statutory={p.statutory} applied={`${p.applied}（${p.note}）`} />
            </div>
          ))}

      {item.upcoming.map((u) => (
        <Warn key={u.from}>
          {u.from} 起改為：{u.text}
        </Warn>
      ))}

      {(item.facts.length > 0 || item.unverified.length > 0) && (
        <details className="mt-2">
          <summary className="cursor-pointer text-sm font-medium text-gray-700">其他規定</summary>
          <dl className="mt-2 space-y-1 text-sm">
            {item.facts.map((fact) => (
              <div key={fact.label} className="flex flex-col gap-x-3 sm:flex-row">
                <dt className="w-28 shrink-0 text-gray-500">{fact.label}</dt>
                <dd className="min-w-0 break-words text-gray-800">{fact.text}</dd>
              </div>
            ))}
          </dl>
          {item.unverified.length > 0 && (
            <div className="mt-2 text-sm text-gray-600">
              <p className="text-gray-500">法規沒有寫清楚、系統先保守處理的地方：</p>
              <ul className="list-disc space-y-1 pl-5">
                {item.unverified.map((text) => (
                  <li key={text} className="break-words">
                    {text}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </details>
      )}
    </li>
  );
}

export function LeaveStandardList({ title, intro, items }: { title: string; intro?: string; items: LeaveStandard[] }) {
  return (
    <Card title={`${title}（${items.length}）`}>
      {intro && <p className="mb-3 text-sm leading-6 text-gray-600">{intro}</p>}
      <ul className="divide-y divide-gray-100">
        {items.map((item) => (
          <LeaveStandardItem key={item.key} item={item} />
        ))}
      </ul>
    </Card>
  );
}

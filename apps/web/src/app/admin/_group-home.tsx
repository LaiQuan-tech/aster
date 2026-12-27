"use client";

import type { ReactNode } from "react";
import Link from "next/link";
import { Card, inputCls } from "@/components/admin-ui";
import { bossLinks, fmtCount, fmtWan, GROUP_OVERVIEW_ANCHOR, type HeadlineTile, type HomePeriod, type Load, type TodoItem } from "@/lib/boss-dashboard";
import { fmtMoney, MONTH_OPTIONS, yearOptions } from "@/lib/group-overview";
import {
  cashflowHref,
  cashflowProjectText,
  cashflowStatusLabel,
  payrollStateLabel,
  periodLabel,
  type AttendanceStatus,
  type CashflowRow,
  type GroupStatus,
} from "@/lib/group-status";
import { HeadlineGrid, Skeleton, TodoList } from "./_home-sections";

/**
 * 平台管理員首頁「集團狀況」（2026-12-27 業主：「方便了解集團的各專案、人員狀況、發薪結果＆出缺勤狀況，以及每筆款項匯出＆收入的狀況」）。
 * 純顯示：資料由 page.tsx 讀好傳進來。每一塊各自標「讀不到」，不會用 0 代替；顏色只給逾期與需要處理的事。
 */

const LINK_CLS = "shrink-0 text-sm font-medium hover:underline";
const BRAND = { color: "var(--brand)" } as const;

function Section({ title, action, className, children }: { title: ReactNode; action: { href: string; label: string }; className?: string; children: ReactNode }) {
  return (
    <Card className={className}>
      <div className="flex items-baseline justify-between gap-3">
        <h2 className="min-w-0 truncate text-base font-semibold text-gray-900">{title}</h2>
        <Link href={action.href} className={LINK_CLS} style={BRAND}>
          {action.label}
        </Link>
      </div>
      {children}
    </Card>
  );
}

const Loading = ({ rows = 4 }: { rows?: number }) => (
  <div className="mt-4 space-y-4">
    {Array.from({ length: rows }, (_, i) => (
      <Skeleton key={i} className="h-6 w-full" />
    ))}
  </div>
);
const Unreadable = () => <p className="mt-4 text-sm text-gray-500">暫時讀不到</p>;
const Nothing = ({ children }: { children: ReactNode }) => <p className="mt-4 text-sm text-gray-500">{children}</p>;

type BlockProps<T> = { loading: boolean; data: T | null | undefined };

/* ------------------------------------------------------------- 專案 --- */

function ProjectsCard({ loading, data, multiCompany }: BlockProps<NonNullable<GroupStatus["projects"]>> & { multiCompany: boolean }) {
  return (
    <Section title={data ? `專案　進行中 ${fmtCount(data.active)} 案` : "專案"} action={{ href: bossLinks.projects, label: "全部專案" }}>
      {loading ? (
        <Loading rows={5} />
      ) : !data ? (
        <Unreadable />
      ) : data.active === 0 ? (
        <Nothing>目前沒有進行中的專案</Nothing>
      ) : data.attention.length === 0 ? (
        <Nothing>沒有逾期或未收的專案</Nothing>
      ) : (
        <ul className="mt-2">
          {data.attention.map((p) => (
            <li key={p.id}>
              <Link href={bossLinks.project(p.id)} className="-mx-2 flex min-h-11 items-center gap-3 rounded-lg px-2 py-1.5 transition hover:bg-gray-50">
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm text-gray-900">{p.name}</span>
                  <span className="block truncate text-xs text-gray-500" title={p.contractAmount === null ? undefined : `合約 ${fmtMoney(p.contractAmount)} 元（未稅）`}>
                    {multiCompany ? `${p.companyName}・` : ""}
                    {p.contractAmount === null ? "尚無合約金額" : `合約 ${fmtWan(p.contractAmount)}`}
                  </span>
                </span>
                <span className="shrink-0 text-right">
                  <span className="block text-sm tabular-nums text-gray-900">{p.receivedPct === null ? "已收 —" : `已收 ${Math.floor(p.receivedPct)}%`}</span>
                  {p.overdueDays !== null ? <span className="block text-xs tabular-nums text-red-600">逾期 {fmtCount(p.overdueDays)} 天</span> : null}
                </span>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </Section>
  );
}

/* --------------------------------------------------- 人員與今天出缺勤 --- */

const DAY_CELLS: ReadonlyArray<{ key: "arrived" | "onLeave" | "late" | "absent"; label: string }> = [
  { key: "arrived", label: "已打卡" },
  { key: "onLeave", label: "請假／出差" },
  { key: "late", label: "遲到" },
  { key: "absent", label: "未打卡" },
];

function PeopleCard({
  people,
  loading,
  data,
}: BlockProps<AttendanceStatus> & { people: Load<{ active: number; hires: number; exits: number }> }) {
  const p = people.data;
  return (
    <Section title="人員與今天出缺勤" action={{ href: bossLinks.punchToday(), label: "打卡紀錄" }}>
      <Link href={bossLinks.employees} className="-mx-2 mt-2 flex min-h-11 items-baseline gap-2 rounded-lg px-2 py-1.5 hover:bg-gray-50">
        {people.loading ? (
          <Skeleton className="h-8 w-28" />
        ) : (
          <>
            <span className="text-sm text-gray-500">在職</span>
            <span className="text-2xl font-semibold tabular-nums text-gray-900">{p ? fmtCount(p.active) : "—"}</span>
            <span className="text-sm text-gray-500">{p ? `人，本月 +${fmtCount(p.hires)} / −${fmtCount(p.exits)}` : "暫時讀不到"}</span>
          </>
        )}
      </Link>
      {loading ? (
        <Loading rows={3} />
      ) : !data ? (
        <p className="mt-4 text-sm text-gray-500">今天出缺勤暫時讀不到</p>
      ) : data.dayOff ? (
        <p className="mt-4 text-sm text-gray-700">
          今天休假日（{data.dayOff}）{data.holidayWork > 0 ? `，${fmtCount(data.holidayWork)} 人出勤` : ""}
        </p>
      ) : data.expected === 0 ? (
        <p className="mt-4 text-sm text-gray-700">
          今天沒有應到人員
          {data.onLeave > 0 ? `，${fmtCount(data.onLeave)} 人請假或出差` : ""}
          {data.holidayWork > 0 ? `，${fmtCount(data.holidayWork)} 人休假日出勤` : ""}
        </p>
      ) : (
        <>
          <div className="mt-2 grid grid-cols-2 gap-x-8">
            {DAY_CELLS.map((c) => (
              <Link key={c.key} href={bossLinks.punchToday(c.key)} className="-mx-2 flex min-h-11 items-baseline justify-between gap-2 rounded-lg px-2 py-2.5 hover:bg-gray-50">
                <span className="text-sm text-gray-500">{c.label}</span>
                <span className={`text-lg font-semibold tabular-nums ${data[c.key] > 0 && c.key === "absent" ? "text-red-600" : data[c.key] > 0 && c.key === "late" ? "text-amber-600" : "text-gray-900"}`}>
                  {fmtCount(data[c.key])}
                </span>
              </Link>
            ))}
          </div>
          <p className="mt-2 text-xs text-gray-500">
            應到 {fmtCount(data.expected)} 人{data.notYet > 0 ? `，其中 ${fmtCount(data.notYet)} 人還沒到上班時間` : ""}
          </p>
        </>
      )}
    </Section>
  );
}

/* ------------------------------------------------------- 最近一期發薪 --- */

function PayrollCard({ loading, data }: BlockProps<NonNullable<GroupStatus["payroll"]>>) {
  const cur = data?.latest ?? null;
  const prev = data?.previous ?? null;
  const diff = cur && prev ? cur.gross - prev.gross : null;
  return (
    <Section title={cur ? `發薪　${periodLabel(cur.period)}` : "最近一期發薪"} action={{ href: bossLinks.payroll(cur?.period), label: "看薪資" }}>
      {loading ? (
        <Loading />
      ) : !data ? (
        <Unreadable />
      ) : !cur ? (
        <Nothing>尚無薪資單</Nothing>
      ) : (
        <>
          <dl className="mt-3 space-y-3 text-sm">
            {[
              ["應發合計", cur.gross],
              ["實發合計", cur.net],
            ].map(([label, amount]) => (
              <div key={label} className="flex items-baseline justify-between gap-3">
                <dt className="text-gray-500">{label}</dt>
                <dd className="text-2xl font-semibold tabular-nums text-gray-900" title={`${fmtMoney(amount as number)} 元`}>
                  {fmtWan(amount as number)}
                </dd>
              </div>
            ))}
            <div className="flex items-baseline justify-between gap-3">
              <dt className="text-gray-500">狀態</dt>
              <dd className="text-gray-900">
                {payrollStateLabel(cur)}，{fmtCount(cur.people)} 人
              </dd>
            </div>
          </dl>
          <p className="mt-3 text-xs text-gray-500">
            {diff === null || !prev
              ? "沒有上一期可以比較"
              : `應發較 ${Number(prev.period.slice(5))} 月 ${Math.round(diff) === 0 ? "持平" : `${diff > 0 ? "+" : "−"}${fmtWan(Math.abs(diff))}`}${
                  prev.people === cur.people ? "" : `，人數 ${fmtCount(prev.people)} → ${fmtCount(cur.people)}`
                }`}
          </p>
        </>
      )}
    </Section>
  );
}

/* --------------------------------------------------------- 最近款項 --- */

const shortDate = (d: string | null) => (d ? `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}` : "沒有日期");

function RecentRow({ row, thisYear }: { row: CashflowRow; thisYear: string }) {
  const isIn = row.direction === "in";
  const date = row.date && row.date.slice(0, 4) !== thisYear ? row.date.replaceAll("-", "/") : shortDate(row.date);
  return (
    <li>
      <Link
        href={cashflowHref(row)}
        className="-mx-2 grid grid-cols-[1fr_auto] items-center gap-x-3 rounded-lg px-2 py-2 transition hover:bg-gray-50 md:grid-cols-[5rem_1.5rem_minmax(0,1.3fr)_minmax(0,1fr)_7rem_4rem] md:py-2.5"
      >
        <span className="hidden text-sm tabular-nums text-gray-500 md:block">{date}</span>
        <span className="hidden text-sm text-gray-500 md:block">{isIn ? "收" : "付"}</span>
        <span className="min-w-0">
          <span className="block truncate text-sm text-gray-900">{row.projects.length > 0 ? cashflowProjectText(row) : row.item}</span>
          <span className="block truncate text-xs text-gray-500 md:hidden">
            {date}・{isIn ? "收" : "付"}・{row.party}
          </span>
        </span>
        <span className="hidden truncate text-sm text-gray-500 md:block">{row.party}</span>
        <span className="text-right text-sm font-medium tabular-nums text-gray-900">
          {isIn ? "+" : "−"}
          {fmtMoney(row.amount)}
          <span className="block text-xs font-normal text-gray-500 md:hidden">{cashflowStatusLabel(row)}</span>
        </span>
        <span className="hidden text-right text-sm text-gray-500 md:block">{cashflowStatusLabel(row)}</span>
      </Link>
    </li>
  );
}

function RecentCard({ loading, data, thisYear }: BlockProps<CashflowRow[]> & { thisYear: string }) {
  return (
    <Section title="最近款項" action={{ href: bossLinks.cashflow(), label: "看全部款項" }} className="lg:col-span-2">
      {loading ? (
        <Loading rows={6} />
      ) : !data ? (
        <Unreadable />
      ) : data.length === 0 ? (
        <Nothing>還沒有收款或匯出紀錄</Nothing>
      ) : (
        <>
          <ul className="mt-2">
            {data.map((r) => (
              <RecentRow key={r.id} row={r} thisYear={thisYear} />
            ))}
          </ul>
          <p className="mt-2 text-xs text-gray-500">收款為未稅金額，匯出為代扣前金額</p>
        </>
      )}
    </Section>
  );
}

/* ------------------------------------------------------------- 整頁 --- */

export function GroupHome({
  period,
  onPeriodChange,
  thisYear,
  status,
  qualityIssues,
  tiles,
  people,
  todo,
}: {
  period: HomePeriod;
  onPeriodChange: (p: HomePeriod) => void;
  thisYear: number;
  status: Load<GroupStatus>;
  /** 選定期間裡待核對的資料筆數。 */
  qualityIssues: number;
  tiles: HeadlineTile[];
  people: Load<{ active: number; hires: number; exits: number }>;
  todo: { items: TodoItem[]; state: Pick<Load<unknown>, "loading" | "error">; incomplete: boolean };
}) {
  const g = status.data;
  const loading = status.loading;
  const busy = loading || people.loading || tiles.some((t) => t.loading || t.stale);
  const selectCls = `${inputCls} !w-auto`;
  return (
    <div id={GROUP_OVERVIEW_ANCHOR} className="scroll-mt-20 space-y-4">
      <p role="status" className="sr-only">
        {busy ? "集團狀況載入中" : ""}
      </p>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <h1 className="mr-auto text-xl font-bold tracking-tight text-gray-900 md:text-2xl">集團狀況</h1>
        <select aria-label="年度" className={selectCls} value={period.year} onChange={(e) => onPeriodChange({ ...period, year: Number(e.target.value) })}>
          {yearOptions(thisYear).map((y) => (
            <option key={y} value={y}>
              {y} 年
            </option>
          ))}
        </select>
        <select
          aria-label="月份"
          className={selectCls}
          value={period.month ?? ""}
          onChange={(e) => onPeriodChange({ ...period, month: e.target.value ? Number(e.target.value) : null })}
        >
          {MONTH_OPTIONS.map((m) => (
            <option key={m.label} value={m.value ?? ""}>
              {m.label}
            </option>
          ))}
        </select>
        <Link href={bossLinks.groupOverview(period)} className={LINK_CLS} style={BRAND}>
          看明細
        </Link>
        {qualityIssues > 0 ? <span className="text-xs text-amber-700">{fmtCount(qualityIssues)} 筆資料待核對</span> : null}
      </div>

      <HeadlineGrid tiles={tiles} />

      <div className="grid gap-3 md:gap-4 lg:grid-cols-3">
        <ProjectsCard loading={loading} data={g?.projects} multiCompany={g?.multiCompany ?? false} />
        <PeopleCard people={people} loading={loading} data={g?.attendance} />
        <PayrollCard loading={loading} data={g?.payroll} />
      </div>

      <div className="grid items-start gap-3 md:gap-4 lg:grid-cols-3">
        <RecentCard loading={loading} data={g?.recent} thisYear={g?.today.slice(0, 4) ?? String(thisYear)} />
        {/* 手機單欄時先看待辦，再看款項。 */}
        <TodoList {...todo} className="max-lg:order-first" />
      </div>
    </div>
  );
}

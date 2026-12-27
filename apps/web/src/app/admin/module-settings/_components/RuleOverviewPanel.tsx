"use client";

/**
 * 規則參數「總覽」：上面一句總結＋目前採用哪一版，下面一張「項目｜目前設定｜法規建議｜狀態」對照表。
 * 手機把每一列疊成卡（同一份表格，用 CSS 換版面，role 補回表格語意）。長說明與法條點開才顯示。
 */
import Link from "next/link";
import { Fragment, useMemo, useState } from "react";
import { Button, Card, Skeleton } from "@/components/admin-ui";
import { todayTaipei } from "@/lib/employee-status";
import { RULE_EDITS, buildRuleOverview, rulesForOverview, type OverviewRow, type RuleEditKey } from "@/lib/rule-overview";
import { RuleEditSheet } from "./RuleEditSheet";
import { RuleFeedback } from "./RuleFeedback";
import type { RuleSettings } from "./useRuleSettings";

const STATUS_CLS: Record<OverviewRow["status"], string> = {
  fix: "rounded-full bg-amber-100 px-2 py-0.5 text-amber-900 ring-1 ring-amber-300",
  manual: "rounded-full bg-amber-100 px-2 py-0.5 text-amber-900",
  auto: "rounded-full bg-sky-50 px-2 py-0.5 text-sky-800",
  ok: "text-gray-600",
  custom: "text-gray-500",
};

function Status({ row }: { row: OverviewRow }) {
  return (
    <span className={`inline-block whitespace-nowrap text-xs font-semibold ${STATUS_CLS[row.status]} ${row.status === "ok" || row.status === "custom" ? "!font-normal" : ""}`}>
      {row.status === "ok" && <span aria-hidden="true">✓ </span>}
      {row.statusText}
    </span>
  );
}

const month = (date: string | null | undefined) => date?.slice(0, 7) ?? "";

function VersionLine({ s }: { s: RuleSettings }) {
  const { ruleConfig, viewing, scheduled } = s;
  if (!ruleConfig) return null;
  return (
    <div className="mt-3 space-y-2 border-t border-gray-100 pt-3 text-sm text-gray-700">
      <p>
        目前採用：
        <strong className="font-semibold text-gray-900">
          {ruleConfig.isDefault ? "系統預設值" : `第 ${ruleConfig.version} 版`}
          {!ruleConfig.isDefault && ruleConfig.effectiveFrom ? `，${month(ruleConfig.effectiveFrom)} 起` : ""}
        </strong>
        {scheduled.length === 0 && <span className="text-gray-500">（沒有已排定的下一版）</span>}
      </p>
      {scheduled.length > 0 && (
        <div className="rounded-lg bg-amber-50 px-3 py-2 text-amber-900">
          <p>
            已排定：{scheduled.map((v) => `第 ${v.version} 版 ${month(v.effectiveFrom)} 起採用`).join("、")}。
            {viewing ? `下表是第 ${viewing.version} 版的內容，還沒生效。` : "下表是目前生效的內容。"}
          </p>
          <p className="mt-1 flex flex-wrap gap-x-4 gap-y-1">
            {scheduled
              .filter((v) => v.version !== viewing?.version)
              .map((v) => (
                <button key={v.version} type="button" className="min-h-9 font-medium underline" disabled={s.locked} onClick={() => s.viewVersionForms(v)}>
                  載入第 {v.version} 版的內容來改
                </button>
              ))}
            {viewing && (
              <button type="button" className="min-h-9 font-medium underline" disabled={s.locked} onClick={() => s.viewVersionForms(null)}>
                回到目前生效的內容
              </button>
            )}
          </p>
        </div>
      )}
    </div>
  );
}

function Detail({ row }: { row: OverviewRow }) {
  const { detail } = row;
  return (
    <div className="space-y-1.5 text-sm leading-6 text-gray-700">
      <p>{detail.note}</p>
      {detail.company && <p><span className="text-gray-500">目前設定：</span>{detail.company}</p>}
      {detail.statutory && <p><span className="text-gray-500">法規：</span>{detail.statutory}</p>}
      {detail.law && <p className="text-xs text-gray-500">依據：{detail.law}</p>}
      
    </div>
  );
}

export function RuleOverviewPanel({ s }: { s: RuleSettings }) {
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const [editing, setEditing] = useState<RuleEditKey | null>(null);
  /** 剛存完的那一項：結果直接顯示在那一列下面，不用捲回頁首找。 */
  const [saved, setSaved] = useState<RuleEditKey | null>(null);
  const { ruleConfig, shownConfig, viewing, allLeaveTypes, shownMonth } = s;

  const view = useMemo(() => {
    if (!ruleConfig || !shownConfig || allLeaveTypes === undefined) return null;
    const rules = rulesForOverview(shownConfig);
    const today = todayTaipei();
    // 看已排定的版本時，以它開始採用的那天來比。
    const asOf = viewing?.effectiveFrom && viewing.effectiveFrom > today ? viewing.effectiveFrom : undefined;
    const version = viewing ? { version: viewing.version, effectiveFrom: viewing.effectiveFrom, isDefault: false } : ruleConfig;
    return { rules, overview: buildRuleOverview({ rules, leaveTypes: allLeaveTypes, today, asOf, version }) };
    // shownMonth：放著跨月時一起重算。
  }, [ruleConfig, shownConfig, viewing, allLeaveTypes, shownMonth]);

  if (!view) {
    return (
      <Card>
        <RuleFeedback s={s} />
        {!s.loadError && (
          <div aria-busy="true">
            <p className="text-sm text-gray-500">正在讀取公司設定…</p>
            <Skeleton lines={6} />
          </div>
        )}
      </Card>
    );
  }

  const { rules, overview } = view;
  const rows = overview.groups.flatMap((g) => g.rows);
  const editingRow = (editing && rows.find((r) => r.edit === editing)) || null;
  const savedShown = saved !== null && rows.some((r) => r.edit === saved);

  function toggle(key: string, force?: boolean) {
    setOpen((prev) => {
      const next = new Set(prev);
      if (force ?? !next.has(key)) next.add(key);
      else next.delete(key);
      return next;
    });
  }

  function jump(key: string) {
    toggle(key, true);
    document.getElementById(`rule-${key}`)?.scrollIntoView?.({ block: "center" });
  }

  function startEdit(key: RuleEditKey) {
    s.clearFeedback();
    // 每次都從目前的內容開始，一次只會改到這一項。
    s.discardCard(RULE_EDITS[key].card);
    setSaved(null);
    setEditing(key);
  }

  const nameList = (label: string, list: OverviewRow[], cls: string) =>
    list.length > 0 && (
      <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm">
        <span className="text-gray-500">{label}</span>
        {list.map((r) => (
          <button key={r.key} type="button" onClick={() => jump(r.key)} className={`min-h-8 rounded-full px-2.5 py-0.5 font-medium ${cls}`}>
            {r.item}
          </button>
        ))}
      </p>
    );

  return (
    <>
      <Card>
        <p role="status" className={`text-lg font-semibold leading-snug ${overview.fix.length > 0 ? "text-amber-900" : "text-gray-900"}`}>
          {overview.headline}
        </p>
        <div className="mt-2 space-y-2">
          {nameList("要確認", overview.fix, "bg-amber-50 text-amber-900 hover:bg-amber-100")}
          {nameList("要人工確認", overview.manual, "bg-amber-50 text-amber-900 hover:bg-amber-100")}
        </div>
        {overview.notices.map((text) => (
          <p key={text} className="mt-2 rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-900">{text}</p>
        ))}
        <VersionLine s={s} />
        {!editingRow && !savedShown && <div className="mt-3 empty:hidden"><RuleFeedback s={s} /></div>}
      </Card>

      <Card className="!p-0">
        <table role="table" className="block w-full !min-w-0 text-left text-sm text-gray-800 md:table md:table-fixed">
          <colgroup>
            <col className="md:w-[24%]" />
            <col className="md:w-[25%]" />
            <col className="md:w-[25%]" />
            <col className="md:w-[14%]" />
            <col className="md:w-[12%]" />
          </colgroup>
          <thead role="rowgroup" className="hidden md:table-header-group">
            <tr role="row" className="border-b border-gray-200 text-xs text-gray-500">
              {["項目", "目前設定", "法規建議", "狀態"].map((h) => (
                <th key={h} role="columnheader" scope="col" className="sticky top-0 z-10 bg-white px-3 py-2.5 font-medium shadow-[0_1px_0_#e5e7eb] first:pl-5">{h}</th>
              ))}
              <th role="columnheader" scope="col" className="sticky top-0 z-10 bg-white px-3 py-2.5 pr-5 shadow-[0_1px_0_#e5e7eb]"><span className="sr-only">修改</span></th>
            </tr>
          </thead>
          {overview.groups.map((group) => (
            <tbody key={group.title} role="rowgroup" className="block md:table-row-group">
              <tr role="row" className="block md:table-row">
                <th role="rowheader" scope="rowgroup" colSpan={5} className="block !whitespace-normal bg-gray-50 px-4 py-2 text-sm font-semibold text-gray-900 md:table-cell md:px-5">
                  {group.title}
                </th>
              </tr>
              {group.rows.map((row) => {
                const expanded = open.has(row.key);
                const showSaved = !editingRow && saved !== null && row.edit === saved;
                return (
                  <Fragment key={row.key}>
                    <tr
                      id={`rule-${row.key}`}
                      role="row"
                      data-status={row.status}
                      className={`grid grid-cols-4 gap-x-2 gap-y-2 border-t border-gray-100 px-4 py-3 md:table-row md:p-0 md:align-top ${row.status === "fix" ? "bg-amber-50/40" : ""}`}
                    >
                      <th role="rowheader" scope="row" className="order-1 col-span-3 flex items-start justify-between gap-2 !whitespace-normal font-medium md:table-cell md:py-2.5 md:pl-5 md:pr-3">
                        <button
                          type="button"
                          aria-expanded={expanded}
                          aria-controls={`rule-${row.key}-detail`}
                          onClick={() => toggle(row.key)}
                          className="group flex min-h-8 items-center gap-1 text-left font-medium text-gray-900 md:min-h-6"
                        >
                          <span className="group-hover:underline">{row.item}</span>
                          <span aria-hidden="true" className={`shrink-0 text-base leading-none text-gray-400 transition-transform motion-reduce:transition-none ${expanded ? "rotate-90" : ""}`}>›</span>
                        </button>
                        <span className="pt-1.5 md:hidden"><Status row={row} /></span>
                      </th>
                      <td role="cell" className="order-3 col-span-2 !whitespace-normal md:px-3 md:py-2.5">
                        <span className="block text-xs text-gray-500 md:hidden">目前設定</span>
                        <span className="whitespace-pre-line leading-6 tabular-nums text-gray-900">{row.company}</span>
                      </td>
                      <td role="cell" className="order-4 col-span-2 !whitespace-normal md:px-3 md:py-2.5">
                        <span className="block text-xs text-gray-500 md:hidden">法規建議</span>
                        <span className={`whitespace-pre-line leading-6 tabular-nums ${row.status === "custom" ? "text-gray-500" : "text-gray-700"}`}>{row.statutory}</span>
                      </td>
                      <td role="cell" className="hidden md:table-cell md:px-3 md:py-3">
                        <Status row={row} />
                      </td>
                      <td role="cell" className="order-2 flex min-h-8 items-center justify-end text-right md:table-cell md:py-2 md:pl-1 md:pr-5">
                        {row.edit ? (
                          <Button
                            size="sm"
                            variant={row.status === "fix" ? "primary" : "secondary"}
                            disabled={s.locked}
                            aria-label={`修改${row.item}`}
                            onClick={() => startEdit(row.edit!)}
                          >
                            修改
                          </Button>
                        ) : row.link ? (
                          <Link href={row.link.href} className="inline-flex min-h-8 items-center text-sm font-medium text-blue-700 underline">
                            {row.link.label}
                          </Link>
                        ) : (
                          <span className="text-xs text-gray-500">{row.fixedBy ? "不用另外改" : "—"}</span>
                        )}
                      </td>
                    </tr>
                    {(expanded || showSaved) && (
                      <tr role="row" id={`rule-${row.key}-detail`} className="block md:table-row">
                        <td role="cell" colSpan={5} className="block space-y-2 !whitespace-normal px-4 pb-3 md:table-cell md:px-5">
                          {showSaved && <RuleFeedback s={s} />}
                          {expanded && <Detail row={row} />}
                        </td>
                      </tr>
                    )}
                  </Fragment>
                );
              })}
            </tbody>
          ))}
        </table>
      </Card>

      <RuleEditSheet
        key={editing}
        row={editingRow as (OverviewRow & { edit: RuleEditKey }) | null}
        rules={rules}
        s={s}
        onClose={() => setEditing(null)}
        onSaved={() => {
          setSaved(editing);
          setEditing(null);
        }}
      />
    </>
  );
}

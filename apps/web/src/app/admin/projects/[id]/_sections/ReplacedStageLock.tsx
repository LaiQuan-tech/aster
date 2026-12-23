"use client";

import { useState } from "react";
import Link from "next/link";
import { Card, ErrorText, PrimaryButton, inputCls } from "@/components/admin-ui";
import { putBillingShares, type BillingExt, type BillingSharesState } from "@/lib/projects-ext-api";
import { apiErrorMessage } from "@/lib/api-client";
import { fmtMoney } from "./shared";

/** 舊階段鎖定（2026-12-10 會議）：頁首橫幅，說明哪些不能改、哪些還能做。後端守門見 services/project-lock.ts。 */
export function ReplacedStageBanner({ replacedByProjectId }: { replacedByProjectId: string | null }) {
  return (
    <div role="status" data-testid="project-locked-banner" className="rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900">
      <p className="font-semibold">已鎖定：此專案已被新階段取代並封存（結案）</p>
      <p className="mt-1">
        合約金額、期款、成員與趴數、下包金額都不能再改。已請款或已開票的期款仍可登錄入帳，入帳後照本案的成員趴數進季獎金。
        要修改請老闆或平台管理員先取消封存。
      </p>
      {replacedByProjectId && (
        <Link href={`/admin/projects/${replacedByProjectId}`} className="mt-2 inline-block font-medium underline">
          前往新階段
        </Link>
      )}
    </div>
  );
}

/**
 * 鎖定後申請單是唯讀的，但尾款入帳後仍要補「發獎金日」才會進季獎金——只開放改日期，
 * 分潤的人與金額原樣送回（後端也會擋改動）。
 */
export function LockedBonusDatesCard({
  projectId,
  shares,
  billings,
  load,
}: {
  projectId: string;
  shares: BillingSharesState;
  billings: readonly BillingExt[];
  load: () => Promise<void>;
}) {
  const [dates, setDates] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const rows = shares.billings.filter((b) => b.shares.length > 0 && !b.paid);
  if (!shares.canEdit || rows.length === 0) return null;
  const changed = rows.filter((b) => dates[b.billingId] !== undefined && dates[b.billingId] !== (b.bonusPaidOn ?? ""));

  async function save() {
    setSaving(true);
    setError(null);
    try {
      await putBillingShares(
        projectId,
        changed.map((b) => ({
          billingId: b.billingId,
          bonusPaidOn: dates[b.billingId] || null,
          shares: b.shares.map((s) => ({ employeeId: s.employeeId, amount: s.amount, note: s.note })),
        })),
      );
      setDates({});
      await load();
    } catch (err) {
      setError(apiErrorMessage(err, "儲存發獎金日失敗"));
    } finally {
      setSaving(false);
    }
  }

  return (
    <Card>
      <h2 className="text-sm font-semibold text-gray-700">每期款獎金發放日</h2>
      <p className="mt-1 text-xs text-gray-500">分潤的人與金額已鎖定，只能填發獎金日；該期入帳後才會列入季獎金批次。</p>
      <ul className="mt-3 space-y-2 text-sm">
        {rows.map((b) => {
          const billing = billings.find((x) => x.id === b.billingId);
          const label = `第 ${billing?.installmentNo ?? "?"} 期`;
          return (
            <li key={b.billingId} className="flex flex-wrap items-center gap-3">
              <span className="w-20">{label}</span>
              <span className="w-28 text-right tabular-nums">{fmtMoney(b.total)}</span>
              <input
                type="date"
                aria-label={`${label}發獎金日`}
                className={`${inputCls} w-44`}
                value={dates[b.billingId] ?? b.bonusPaidOn ?? ""}
                onChange={(e) => setDates((d) => ({ ...d, [b.billingId]: e.target.value }))}
              />
              <span className="text-xs text-gray-500">{billing?.receivedOn ? `已入帳 ${billing.receivedOn}` : "未入帳"}</span>
            </li>
          );
        })}
      </ul>
      <ErrorText>{error}</ErrorText>
      {changed.length > 0 && (
        <div className="mt-3">
          <PrimaryButton onClick={() => void save()} disabled={saving}>{saving ? "儲存中…" : "儲存發獎金日"}</PrimaryButton>
        </div>
      )}
    </Card>
  );
}

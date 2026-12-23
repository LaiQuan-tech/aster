"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { Button, Card, ErrorText, PrimaryButton, inputCls } from "@/components/admin-ui";
import { putBillingShares, type BillingExt, type BillingSharesState } from "@/lib/projects-ext-api";
import { apiErrorMessage } from "@/lib/api-client";
import { getReplacedUnpaid, putReplacedUnpaid, type ReplacedUnpaidDecision, type ReplacedUnpaidResponse } from "@/lib/replaced-unpaid-api";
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

/** 被新階段取代前沒發的獎金：列出金額，老闆決定納入季獎金或不納入（之後可改）。沒有未發就不顯示。取消封存期間也要看得到，所以不看是否鎖定。 */
export function ReplacedUnpaidCard({ projectId }: { projectId: string }) {
  const [data, setData] = useState<ReplacedUnpaidResponse | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    setData(null);
    setError(null);
    getReplacedUnpaid(projectId)
      .then((res) => active && setData(res))
      .catch((err) => {
        // 部門主管看得到分潤卡但不看這份清單（後端 403）→ 不顯示，不算錯誤。
        if (active && (err as { status?: number } | null)?.status !== 403) setError(apiErrorMessage(err, "未發獎金載入失敗"));
      });
    return () => {
      active = false;
    };
  }, [projectId]);

  const unpaid = data?.unpaid ?? null;
  if (!unpaid) return error ? <ErrorText>{error}</ErrorText> : null;

  async function decide(decision: ReplacedUnpaidDecision | null) {
    if (!unpaid) return;
    setSaving(true);
    setError(null);
    try {
      setData(await putReplacedUnpaid(projectId, { decision, expectedTotal: unpaid.total }));
    } catch (err) {
      setError(apiErrorMessage(err, "儲存失敗"));
    } finally {
      setSaving(false);
    }
  }

  return <ReplacedUnpaidView unpaid={unpaid} canDecide={data?.canDecide === true} saving={saving} error={error} onDecide={(d) => void decide(d)} />;
}

export function ReplacedUnpaidView({ unpaid, canDecide, saving, error, onDecide }: {
  unpaid: NonNullable<ReplacedUnpaidResponse["unpaid"]>;
  canDecide: boolean;
  saving: boolean;
  error: string | null;
  onDecide: (decision: ReplacedUnpaidDecision | null) => void;
}) {
  const status = unpaid.decision === "include" ? "老闆已決定納入季獎金" : unpaid.decision === "exclude" ? "老闆已決定不納入" : "待老闆確認";
  return (
    <div data-testid="replaced-unpaid" className="rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900">
      <p className="font-semibold">被新階段取代前沒發的獎金：{fmtMoney(unpaid.total)} 元（{status}）</p>
      <p className="mt-1 text-xs">這些入帳在 {unpaid.replacedOn} 被取代前就登錄，但沒有任何已發放的批次算過。封存後的尾款不受影響，照常列入。</p>
      <ul className="mt-2 space-y-0.5 text-xs">
        {unpaid.members.map((m) => (
          <li key={m.employeeId}>{m.name ?? "—"}：{fmtMoney(m.amount)} 元</li>
        ))}
      </ul>
      {!canDecide && unpaid.decision === null && <p className="mt-2 text-xs">只有老闆能決定要不要納入。</p>}
      {canDecide && (
        <div className="mt-3 flex flex-wrap gap-2">
          {unpaid.decision !== "include" && <Button type="button" variant="secondary" size="sm" disabled={saving} onClick={() => onDecide("include")}>納入季獎金</Button>}
          {unpaid.decision !== "exclude" && <Button type="button" variant="secondary" size="sm" disabled={saving} onClick={() => onDecide("exclude")}>不納入</Button>}
          {unpaid.decision !== null && <Button type="button" variant="secondary" size="sm" disabled={saving} onClick={() => onDecide(null)}>取消決定</Button>}
        </div>
      )}
      <ErrorText>{error}</ErrorText>
    </div>
  );
}

/** 追加減／加做的新階段沒有獎金比例（複製時不帶）→ 要提示；看不到比例的人不判斷。 */
export function missingBonusRate(p: { kind?: string; shareMode: string; bonusRatePct: number | null; legacyBonusPool: number | null; profitHidden: boolean }): boolean {
  return (p.kind === "change" || p.kind === "addition") && p.shareMode === "pool_pct" && !p.profitHidden && p.bonusRatePct === null && p.legacyBonusPool === null;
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
                className={`${inputCls} max-w-44`}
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

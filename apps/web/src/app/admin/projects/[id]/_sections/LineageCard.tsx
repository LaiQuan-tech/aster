"use client";

import { apiErrorMessage } from "@/lib/api-client";
import { useEffect, useState, type FormEvent } from "react";
import { MoneyInput } from "@/components/MoneyInput";
import Link from "next/link";
import { Button, Card, ErrorText, PrimaryButton, inputCls, labelCls } from "@/components/admin-ui";
import { statusLabel } from "@/lib/projects-api";
import {
  duplicateProject,
  getDuplicateDefaults,
  getProjectLineage,
  humanizeDuplicateError,
  DUPLICATE_KIND_LABELS,
  PROJECT_KIND_LABELS,
  type DuplicateDefaults,
  type DuplicateKind,
  type DuplicateProjectResponse,
  type LineageResponse,
  type ProjectDetail,
} from "@/lib/projects-ext-api";
import { fmtMoney } from "./shared";

type UnpaidBonusInfo = {
  /** true＝估算服務暫時無法確認原案獎金（bonus_check_unavailable）。 */
  unavailable?: boolean;
  unpaidCount: number;
  unpaidTotal?: number;
  unpaid?: Array<{ employeeId: string; name: string | null; estimatedAmount: number; paidAmount: number; unpaidAmount: number }>;
  canForce: boolean;
};

/** 409 original_has_unpaid_bonus／bonus_check_unavailable 的回應內容（api-client 把回應 body 掛在 err.body）。 */
function unpaidBonusInfoOf(err: unknown): UnpaidBonusInfo | null {
  const body = (err as { body?: unknown } | null)?.body as Record<string, unknown> | undefined;
  if (!body) return null;
  if (body.error === "bonus_check_unavailable") return { unavailable: true, unpaidCount: 0, canForce: body.canForce === true };
  if (body.error !== "original_has_unpaid_bonus") return null;
  return {
    unpaidCount: Number(body.unpaidCount ?? 0),
    unpaidTotal: typeof body.unpaidTotal === "number" ? body.unpaidTotal : undefined,
    unpaid: Array.isArray(body.unpaid) ? (body.unpaid as UnpaidBonusInfo["unpaid"]) : undefined,
    canForce: body.canForce === true,
  };
}

/**
 * C2 變更歷史（同源案時間線）＋「複製為追加減／加做」對話框。
 *
 * 客戶的邏輯：合約變更不改原案，複製成新案 `{根案 code}-{n}`、原案封存但保留。
 * 這張卡讓人在任何一案上都看得到整條鏈：根案 → -1 → -2……，本案高亮，
 * 封存案灰字＋理由。資料自己抓（GET /projects/:id/lineage），不進 page.tsx 的
 * 大 load()——複製後導到新案時，卡片用 projectId 重抓即可。
 */

interface LineageCardProps {
  projectId: string;
  /** 使用者看得到頁首「複製為追加減／加做」按鈕時才 true；只有這時空白提示才叫人按它。 */
  canDuplicate?: boolean;
}

export function LineageCard({ projectId, canDuplicate = false }: LineageCardProps) {
  const [lineage, setLineage] = useState<LineageResponse | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    setLineage(null);
    setError(null);
    getProjectLineage(projectId)
      .then((res) => {
        if (active) setLineage(res);
      })
      .catch((err) => {
        if (active) setError(apiErrorMessage(err, "載入變更歷史失敗"));
      });
    return () => {
      active = false;
    };
  }, [projectId]);

  const projects = lineage?.projects ?? [];
  const chainLength = projects.length;

  // 只有本案一案（沒有任何追加減／加做）：不佔一張卡，收成一行小字；載入中不顯示，避免閃一張空卡。
  if (!error && (!lineage || chainLength <= 1)) {
    if (!lineage) return null;
    return (
      <p className="px-1 text-xs text-gray-400" data-testid="lineage-single">
        變更歷史：本案尚無追加減／加做的複製案
        {canDuplicate ? "；要變更合約金額請用右上角「複製為追加減／加做」" : ""}。
      </p>
    );
  }

  return (
    <Card>
      <div className="mb-3 flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="text-sm font-semibold text-gray-700">變更歷史（同源案）</h2>
        <span className="text-xs text-gray-400">
          合約變更不改原案：複製成新案「根案編號-n」，原案封存但保留供查。
        </span>
      </div>

      {error && <ErrorText>{error}</ErrorText>}

      {lineage && chainLength > 1 && (
        <ol className="relative ml-2 border-l border-gray-200 pl-5" data-testid="lineage-timeline">
          {projects.map((p) => {
            const current = p.id === projectId;
            const archived = !!p.archivedAt;
            return (
              <li key={p.id} className="relative mb-4 last:mb-0" data-testid={`lineage-${p.code ?? p.id}`}>
                <span
                  className={`absolute -left-[27px] top-1.5 h-3 w-3 rounded-full border-2 ${
                    current ? "border-[var(--brand)] bg-[var(--brand)]" : archived ? "border-gray-300 bg-gray-100" : "border-gray-400 bg-white"
                  }`}
                />
                <div
                  className={`rounded-lg border px-3 py-2 ${
                    current ? "border-[var(--brand)] bg-amber-50/40" : "border-gray-100"
                  } ${archived ? "text-gray-400" : "text-gray-800"}`}
                >
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm">
                    {current ? (
                      <span className="font-semibold">{p.code ?? "（無編號）"}</span>
                    ) : (
                      <Link href={`/admin/projects/${p.id}`} className="font-semibold hover:underline">
                        {p.code ?? "（無編號）"}
                      </Link>
                    )}
                    <span className={`rounded-full px-2 py-0.5 text-xs ${archived ? "bg-gray-100 text-gray-400" : "bg-gray-100 text-gray-600"}`}>
                      {PROJECT_KIND_LABELS[p.kind] ?? p.kind}
                    </span>
                    {current && (
                      <span className="rounded-full px-2 py-0.5 text-xs font-medium text-white" style={{ backgroundColor: "var(--brand)" }}>
                        本案
                      </span>
                    )}
                    {archived && <span className="rounded-full bg-gray-100 px-2 py-0.5 text-xs text-gray-500">{p.locked ? "已封存・已鎖定" : "已封存"}</span>}
                    <span className="truncate">{p.name}</span>
                  </div>
                  <div className={`mt-1 flex flex-wrap gap-x-4 gap-y-0.5 text-xs ${archived ? "text-gray-400" : "text-gray-500"}`}>
                    <span>狀態：{statusLabel(p.status)}</span>
                    {p.openedOn && <span>開案 {p.openedOn}</span>}
                    {lineage.finance && <span>合約總額 {p.contractTotal === null ? "—" : fmtMoney(p.contractTotal)}</span>}
                  </div>
                  {archived && p.archiveReason && (
                    <p className="mt-1 text-xs text-gray-400">封存理由：{p.archiveReason}</p>
                  )}
                </div>
              </li>
            );
          })}
        </ol>
      )}
    </Card>
  );
}

/* ────────────────────────────────────────────────────────────────────
 * 複製對話框
 * ──────────────────────────────────────────────────────────────────── */

interface DuplicateProjectDialogProps {
  open: boolean;
  project: ProjectDetail;
  onClose: () => void;
  /** 成功後由 page.tsx 導到新案。 */
  onDone: (res: DuplicateProjectResponse) => void;
}

export function DuplicateProjectDialog({ open, project, onClose, onDone }: DuplicateProjectDialogProps) {
  const [kind, setKind] = useState<DuplicateKind>("change");
  const [amount, setAmount] = useState("");
  const [reason, setReason] = useState("");
  const [archiveOriginal, setArchiveOriginal] = useState(true);
  const [copyEngineers, setCopyEngineers] = useState(true);
  const [copySubcontracts, setCopySubcontracts] = useState(true);
  const [copyBillings, setCopyBillings] = useState(true);
  const [copyMembers, setCopyMembers] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // 驗收 #8：原案還有未發放獎金 → 後端 409 original_has_unpaid_bonus；老闆可選擇強制複製並封存。
  const [unpaid, setUnpaid] = useState<UnpaidBonusInfo | null>(null);

  // 新階段金額預帶「原合約 − 已請款」；使用者已經輸入就不覆蓋。讀不到時照舊自行填。
  const [defaults, setDefaults] = useState<DuplicateDefaults | null>(null);
  useEffect(() => {
    if (!open) return;
    let active = true;
    setDefaults(null);
    setAmount("");
    getDuplicateDefaults(project.id)
      .then((d) => {
        if (!active) return;
        setDefaults(d);
        if (d.suggestedAmount !== null) setAmount((cur) => (cur === "" ? String(d.suggestedAmount) : cur));
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [open, project.id]);

  if (!open) return null;

  const amountNum = Number(amount.replace(/,/g, ""));
  const canSubmit = amount.trim() !== "" && Number.isFinite(amountNum) && amountNum >= 0 && reason.trim() !== "" && !saving;

  async function send(force: boolean) {
    setSaving(true);
    setError(null);
    try {
      const res = await duplicateProject(project.id, {
        kind,
        amount: amountNum,
        reason: reason.trim(),
        archiveOriginal,
        copy: { engineers: copyEngineers, subcontracts: copySubcontracts, billings: copyBillings, members: copyMembers },
        ...(force ? { force: true } : {}),
      });
      setUnpaid(null);
      onDone(res);
    } catch (err) {
      const info = unpaidBonusInfoOf(err);
      setUnpaid(info);
      setError(info ? null : humanizeDuplicateError(err, "複製失敗"));
    } finally {
      setSaving(false);
    }
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!canSubmit) return;
    await send(false);
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-black/40 p-4 sm:items-center"
      role="dialog"
      aria-modal="true"
      aria-labelledby="duplicate-dialog-title"
      onClick={onClose}
    >
      <form
        onSubmit={submit}
        onClick={(e) => e.stopPropagation()}
        className="max-h-[calc(100dvh-2rem)] w-full max-w-lg overflow-y-auto overscroll-contain rounded-2xl bg-white p-4 shadow-xl sm:p-6"
        data-testid="duplicate-dialog"
      >
        <h2 id="duplicate-dialog-title" className="text-lg font-semibold text-gray-900">
          複製為追加減／加做
        </h2>
        <p className="mt-1 text-sm text-gray-500">
          原案 <span className="font-medium text-gray-700">{project.code ?? project.name}</span> 不會被修改：系統複製成新案
          「根案編號-n」，依下方金額新建一筆合約，並<span className="font-medium text-gray-700">將原案結案、封存並鎖定金額</span>
          （年度總表的原案改以已請款的金額採計，其餘由新案採計；已請款的期款仍可登錄入帳）。原案與新案同時有效會讓同一份合約被採計兩次，所以預設封存；
          要保留兩案都在列表上，取消下方勾選。
        </p>

        <div className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div>
            <label className={labelCls} htmlFor="dup-kind">類型</label>
            <select id="dup-kind" className={inputCls} value={kind} onChange={(e) => setKind(e.target.value as DuplicateKind)}>
              {(Object.keys(DUPLICATE_KIND_LABELS) as DuplicateKind[]).map((k) => (
                <option key={k} value={k}>{DUPLICATE_KIND_LABELS[k]}</option>
              ))}
            </select>
            <p className="mt-1 text-xs text-gray-400">追加減 → 新案掛「追加減帳」；加做 → 新案掛「合約」。</p>
          </div>
          <div>
            <label className={labelCls} htmlFor="dup-amount">新合約金額（未稅）*</label>
            <MoneyInput
              id="dup-amount"
              className={inputCls}
              value={amount}
              onValueChange={(v) => setAmount(v)}
              placeholder="例如 2,000,000"
            />
            {defaults && defaults.contractTotal !== null && (
              <p className="mt-1 text-xs text-gray-500" data-testid="dup-amount-formula">
                原合約 {fmtMoney(defaults.contractTotal)} − 已請款 {fmtMoney(defaults.claimedTotal)} ＝ {fmtMoney(defaults.contractTotal - defaults.claimedTotal)}
                {defaults.contractTotal < defaults.claimedTotal ? "（已請款超過原合約，預帶 0）" : ""}，可修改。
              </p>
            )}
          </div>
          <div className="sm:col-span-2">
            <label className={labelCls} htmlFor="dup-reason">變更理由 *</label>
            <input
              id="dup-reason"
              className={inputCls}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder="例如：合約由 1000 萬變更為 2000 萬（業主追加二期）"
            />
          </div>
        </div>

        <div className="mt-4 space-y-2 text-sm text-gray-700">
          <label className="flex items-center gap-2">
            <input type="checkbox" checked={archiveOriginal} onChange={(e) => setArchiveOriginal(e.target.checked)} className="h-4 w-4 rounded border-gray-300" />
            將原案封存（年度總表只採計已請款的部分）
          </label>
          <p className="text-xs text-gray-400">複製項目（合約不複製，一律依上方金額新建；請款／開票／入帳與付款紀錄不會帶過去）：</p>
          <div className="grid grid-cols-2 gap-x-4 gap-y-1">
            <label className="flex items-center gap-2">
              <input type="checkbox" checked={copyBillings} onChange={(e) => setCopyBillings(e.target.checked)} className="h-4 w-4 rounded border-gray-300" />
              請款期程（期別＋百分比）
            </label>
            <label className="flex items-center gap-2">
              <input type="checkbox" checked={copySubcontracts} onChange={(e) => setCopySubcontracts(e.target.checked)} className="h-4 w-4 rounded border-gray-300" />
              副委託／技師（結構）
            </label>
            <label className="flex items-center gap-2">
              <input type="checkbox" checked={copyEngineers} onChange={(e) => setCopyEngineers(e.target.checked)} className="h-4 w-4 rounded border-gray-300" />
              工程師指派
            </label>
            <label className="flex items-center gap-2">
              <input type="checkbox" checked={copyMembers} onChange={(e) => setCopyMembers(e.target.checked)} className="h-4 w-4 rounded border-gray-300" />
              成員與分潤比例
            </label>
          </div>
        </div>

        <p className="mt-3 rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-900" data-testid="dup-bonus-rate-note">
          新案尚未設定獎金比例：獎金比例不會帶過去，建立後請老闆在新案的「獎金分潤」設定，否則新案入帳不會計算季獎金。
        </p>

        {unpaid && (
          <div role="alert" className="mt-4 rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900">
            {unpaid.unavailable ? (
              <>
                <p className="font-medium">暫時無法確認原案獎金是否已發清</p>
                <p className="mt-1 text-xs">請取消上方「將原案封存」後再複製，或由老闆強制複製並封存。</p>
              </>
            ) : (
              <>
                <p className="font-medium">原案還有未發放的獎金{unpaid.unpaidTotal != null ? `（合計 ${fmtMoney(unpaid.unpaidTotal)} 元）` : `（${unpaid.unpaidCount} 位成員）`}</p>
                <p className="mt-1 text-xs">請先發放原案獎金再複製並封存，或取消上方「將原案封存」。</p>
              </>
            )}
            {unpaid.unpaid && unpaid.unpaid.length > 0 && (
              <ul className="mt-2 space-y-0.5 text-xs">
                {unpaid.unpaid.map((m) => (
                  <li key={m.employeeId}>{m.name ?? m.employeeId}：應得 {fmtMoney(m.estimatedAmount)}、已發 {fmtMoney(m.paidAmount)}、未發 {fmtMoney(m.unpaidAmount)}</li>
                ))}
              </ul>
            )}
            {unpaid.canForce && (
              <button
                type="button"
                className="mt-2 rounded-md border border-amber-400 bg-white px-3 py-1.5 text-xs font-medium text-amber-900 hover:bg-amber-100 disabled:opacity-50"
                disabled={saving}
                onClick={() => send(true)}
              >
                仍要強制複製並封存（老闆，會留稽核紀錄）
              </button>
            )}
          </div>
        )}
        <ErrorText>{error}</ErrorText>

        <div className="mt-5 flex flex-wrap items-center justify-end gap-3">
          <Button type="button" variant="secondary" onClick={onClose} disabled={saving} className="md:min-h-10">取消</Button>
          <PrimaryButton type="submit" disabled={!canSubmit}>{saving ? "複製中…" : "建立新案"}</PrimaryButton>
        </div>
      </form>
    </div>
  );
}

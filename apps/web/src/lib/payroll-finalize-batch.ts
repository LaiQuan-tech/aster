/**
 * 薪資「全部定案」：並行（上限 3）逐張呼叫 POST /payslips/:id/finalize。
 *
 * 為什麼可以並行（2026-12-16 讀 apps/api/src/routes/payroll.ts 確認）：
 *   - 每張只動自己那一列（payslips.id）、同員同月的出勤月表鎖定與一筆 audit log；不讀寫其他張薪資單，也不改金額。
 *   - 重送同一張：已定案 → 409 already_finalized、狀態不變（狀態冪等）。這裡把 already_finalized 視為成功，
 *     所以「逾時但其實成功、再重試」也會得到相同結果。同一張不會同時送兩次（每張只排一次）。
 * 與舊版（序列、遇錯即停）的差異：遇錯不會停下，其他張照樣定案；回傳哪些成功、哪些失敗（含原因），
 * 失敗的可以在工資清冊逐張重新定案，或再按一次「全部定案」只重試剩下的草稿。
 * 每一張的結果與「序列逐張、失敗略過」完全相同（彼此獨立）。
 */
import { approvedDiffConfirmText, approvedDiffsOf, type ApprovedAmountDiff } from "./payroll-insurance";

export const FINALIZE_CONCURRENCY = 3;

export interface FinalizeBatchResult {
  succeeded: string[];
  failed: { id: string; error: unknown }[];
}

function isAlreadyFinalized(err: unknown): boolean {
  const e = err as { code?: string; message?: string } | null;
  return e?.code === "already_finalized" || (typeof e?.message === "string" && e.message.includes("already_finalized"));
}

export async function finalizePayslipsBatch(
  ids: readonly string[],
  finalize: (id: string) => Promise<unknown>,
  concurrency: number = FINALIZE_CONCURRENCY,
): Promise<FinalizeBatchResult> {
  const limit = Math.max(1, Math.min(concurrency, 5));
  const outcome = new Map<string, { ok: true } | { ok: false; error: unknown }>();
  let next = 0;
  async function worker() {
    while (next < ids.length) {
      const id = ids[next++]!;
      try {
        await finalize(id);
        outcome.set(id, { ok: true });
      } catch (error) {
        outcome.set(id, isAlreadyFinalized(error) ? { ok: true } : { ok: false, error });
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, ids.length) }, worker));
  const result: FinalizeBatchResult = { succeeded: [], failed: [] };
  for (const id of ids) {
    const o = outcome.get(id)!;
    if (o.ok) result.succeeded.push(id);
    else result.failed.push({ id, error: o.error });
  }
  return result;
}

type Finalize = (id: string, opts?: { confirmApprovedDiff?: ApprovedAmountDiff }) => Promise<unknown>;

/**
 * 全部定案，遇到「和月表核准時金額不同」（409 approved_amount_changed）的那幾張：列出誰、核准時、現在，
 * ask 回 true 才把看過的差異帶回去再送；期間金額又變（再回 409）就用新的差異再問一次。
 * 不確認就留在 failed、薪資單維持草稿（2026-12-24）。
 */
export async function finalizeBatchWithConfirm(
  ids: readonly string[],
  finalize: Finalize,
  nameOf: (employeeId: string) => string,
  ask: (text: string) => boolean,
): Promise<FinalizeBatchResult> {
  let result = await finalizePayslipsBatch(ids, (id) => finalize(id));
  for (;;) {
    const seen = new Map<string, ApprovedAmountDiff>();
    for (const f of result.failed) {
      const diff = approvedDiffsOf(f.error)?.[0];
      if (diff) seen.set(f.id, diff);
    }
    if (seen.size === 0 || !ask(approvedDiffConfirmText([...seen.values()], nameOf))) return result;
    const again = await finalizePayslipsBatch([...seen.keys()], (id) => finalize(id, { confirmApprovedDiff: seen.get(id) }));
    result = {
      succeeded: [...result.succeeded, ...again.succeeded],
      failed: [...result.failed.filter((f) => !seen.has(f.id)), ...again.failed],
    };
  }
}

/** 單張定案，同樣的確認流程。回 false＝HR 沒確認、沒有定案；其他錯誤照丟。 */
export async function finalizeWithConfirm(
  id: string,
  finalize: Finalize,
  nameOf: (employeeId: string) => string,
  ask: (text: string) => boolean,
): Promise<boolean> {
  const { failed } = await finalizeBatchWithConfirm([id], finalize, nameOf, ask);
  if (failed.length === 0) return true;
  if (approvedDiffsOf(failed[0]!.error)?.[0]) return false;
  throw failed[0]!.error;
}

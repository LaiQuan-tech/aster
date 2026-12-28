"use client";

/**
 * 報銷區塊（原 /admin/expenses 整頁，2026-11-09 併入「費用與給付」）。
 *
 * 不做逐筆事前審核：submitted → 月結一次性核銷 settled（需在執行薪資前）。這個區塊保留原頁全部功能：
 * 本期合計（實報實銷／定額補貼分開）、待確認項目、本期單據（可展開憑證）、報銷類別設定、一次性核銷本期。
 * 期別由合併頁頂部的月份選擇決定。逐筆退件在合併頁的明細面板。
 */
import { useLoadSeq } from "@/lib/use-load-seq";
import { apiErrorMessage } from "@/lib/api-client";
import { SearchableSelect } from "@/components/SearchableSelect";
import { Fragment, useCallback, useEffect, useMemo, useState } from "react";
import { StickyTableScroll } from "@/components/StickyTableScroll";
import { MoneyInput } from "@/components/MoneyInput";
import {
  Card,
  ErrorText,
  Empty,
  PrimaryButton,
  inputCls,
  labelCls,
} from "@/components/admin-ui";
import { CollapsibleCard } from "@/components/CollapsibleCard";
import {
  getExpenseAttachments,
  getEmployees,
  settleExpenses,
  upsertExpenseCategory,
  type ExpenseAttachment,
  type ExpenseCategory,
  type ExpenseClaim,
  type ExpenseReview,
  type ExpenseSettlement,
  type Employee,
} from "@/lib/admin-api";
import { money } from "@/lib/cash-payouts-api";
import { claimDetailRows } from "@/lib/expense-claim-detail";
import { receiptCellOf } from "@/lib/expense-receipt-cell";
import { expenseSettleSummary, reviewIssueCount } from "@/lib/finance-hub";
import {
  hubExpenseCategories,
  hubExpenseClaims,
  hubExpenseReview,
  hubExpenseSettlements,
} from "@/lib/finance-hub-data";

export function ExpensesSection({
  period,
  refreshKey = 0,
  onChanged,
  onSelectClaim,
}: {
  period: string;
  refreshKey?: number;
  onChanged?: () => void;
  /** 點單據列的「處理」→ 合併頁開明細面板（退件在那裡）。 */
  onSelectClaim?: (claimId: string) => void;
}) {
  const [review, setReview] = useState<ExpenseReview | null>(null);
  const [settlement, setSettlement] = useState<ExpenseSettlement | null>(null);
  const [categories, setCategories] = useState<ExpenseCategory[]>([]);
  const [claims, setClaims] = useState<ExpenseClaim[]>([]);
  const [employees, setEmployees] = useState<Employee[]>([]);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  const [loadFailed, setLoadFailed] = useState(false);
  const beginLoad = useLoadSeq(period);
  const load = useCallback(async () => {
    const isLatest = beginLoad();
    if (!isLatest()) return;
    setLoading(true);
    setError(null);
    try {
      const [rev, sets, cats, cls] = await Promise.all([
        hubExpenseReview(period),
        hubExpenseSettlements(period),
        hubExpenseCategories(),
        hubExpenseClaims(period),
      ]);
      if (!isLatest()) return;
      setLoadFailed(false);
      setReview(rev);
      setSettlement(sets.settlements[0] ?? null);
      setCategories(cats.categories);
      setClaims(cls.claims);
    } catch (err) {
      if (!isLatest()) return;
      setLoadFailed(true);
      setSettlement(null);
      setClaims([]);
      setError(apiErrorMessage(err, "載入失敗"));
      setReview(null);
    } finally {
      if (isLatest()) setLoading(false);
    }
  }, [period, beginLoad]);

  useEffect(() => {
    void load();
  }, [load, refreshKey]);

  useEffect(() => {
    getEmployees()
      .then((e) => setEmployees(e.employees))
      .catch(() => null);
  }, []);

  /** 異常清單與單據列表一律顯示姓名；查不到才退回 id 前 8 碼。 */
  const empName = useCallback(
    (id: string) => employees.find((e) => e.id === id)?.name ?? id.slice(0, 8),
    [employees],
  );
  const catName = useCallback(
    (id: string) => categories.find((c) => c.id === id)?.name ?? id.slice(0, 8),
    [categories],
  );

  const isSettled = settlement?.status === "settled";
  const issueCount = useMemo(() => reviewIssueCount(review), [review]);
  const settleSummary = useMemo(() => expenseSettleSummary(claims), [claims]);

  async function onSettle() {
    if (!review) return;
    const scope = `將核銷 ${settleSummary.count} 張、合計 ${money(settleSummary.total)} 元（${period}）。\n`;
    const warn =
      issueCount > 0
        ? `${scope}本期仍有 ${issueCount} 筆待確認項目。核銷後該期即鎖定，不得再增減。\n\n仍要核銷嗎？`
        : `${scope}核銷後該期即鎖定，不得再增減。確定核銷？`;
    if (!window.confirm(warn)) return;
    const note = window.prompt("核銷備註（可留空）：") ?? undefined;
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      const res = await settleExpenses(period, note || undefined);
      setMessage(
        `已核銷 ${res.claimCount} 筆：實報實銷 ${money(res.reimbursementTotal)} 元、` +
          `定額補貼 ${money(res.allowanceTotal)} 元`,
      );
      await load();
      onChanged?.();
    } catch (err) {
      setError(apiErrorMessage(err, "核銷失敗"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <Card>
        <div className="flex flex-wrap items-center gap-3">
          <span className="text-sm text-gray-600">
            結算期別 <strong>{period}</strong>
            <span className="ml-1 text-xs text-gray-400">（頂部月份切換）</span>
          </span>
          <PrimaryButton onClick={() => void load()} disabled={loading}>
            {loading ? "載入中…" : "重新整理"}
          </PrimaryButton>
          <div className="grow" />
          {isSettled ? (
            <span className="rounded-md bg-gray-100 px-3 py-2 text-sm text-gray-600">
              此期已核銷於 {settlement?.settled_at?.slice(0, 10) ?? "—"}，已鎖定
            </span>
          ) : (
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-xs text-gray-500">
                將核銷 {settleSummary.count} 張・合計 {money(settleSummary.total)} 元
              </span>
              <PrimaryButton onClick={() => void onSettle()} disabled={busy || !review}>
                {busy ? "核銷中…" : "一次性核銷本期"}
              </PrimaryButton>
            </div>
          )}
        </div>
        {error && <ErrorText>{error}</ErrorText>}
        {message && <p className="mt-3 text-sm text-green-700">{message}</p>}
      </Card>

      {/* 兩種性質分開呈現 —— 這不是排版偏好，是稅務歸屬不同。 */}
      <Card>
        <h2 className="mb-4 text-sm font-medium text-gray-500">本期合計</h2>
        <div className="grid gap-4 md:grid-cols-2">
          <div className="rounded-lg border border-gray-200 p-4">
            <div className="text-xs text-gray-500">實報實銷</div>
            <div className="mt-1 text-2xl font-semibold">
              {money(review?.reimbursementTotal ?? 0)}
            </div>
            <p className="mt-2 text-xs leading-relaxed text-gray-500">
              非所得，不課稅、不計入投保薪資。不進應發，直接加在實發。
            </p>
          </div>
          <div className="rounded-lg border border-amber-300 bg-amber-50 p-4">
            <div className="text-xs text-amber-800">定額補貼</div>
            <div className="mt-1 text-2xl font-semibold text-amber-900">
              {money(review?.allowanceTotal ?? 0)}
            </div>
            <p className="mt-2 text-xs leading-relaxed text-amber-800">
              <strong>屬薪資所得</strong>，須併入扣繳，且應計入勞健保投保薪資。
              本期有補貼者需覆核是否要重新申報投保級距。
            </p>
          </div>
        </div>
      </Card>

      <Card>
        <h2 className="mb-4 text-sm font-medium text-gray-500">
          待確認項目{issueCount > 0 ? `（${issueCount}）` : ""}
        </h2>

        {!review || issueCount === 0 ? (
          <Empty>{loadFailed ? "讀不到資料，請重試" : "本期沒有待確認項目。"}</Empty>
        ) : (
          <div className="space-y-6">
            {review.issues.missingReceipt.length > 0 && (
              <section>
                <h3 className="text-sm font-medium text-gray-800">
                  缺憑證（{review.issues.missingReceipt.length}）
                </h3>
                <p className="mb-2 text-xs text-gray-500">
                  類別要求憑證卻未附。沒有憑證的給付，國稅局傾向認定為薪資。
                </p>
                <ul className="space-y-1 text-sm">
                  {review.issues.missingReceipt.map((r) => (
                    <li key={r.claimId} className="rounded border border-gray-200 px-3 py-2">
                      {empName(r.employeeId)} · {money(r.amount)} 元
                    </li>
                  ))}
                </ul>
              </section>
            )}

            {review.issues.overCap.length > 0 && (
              <section>
                <h3 className="text-sm font-medium text-gray-800">
                  超過月限額（{review.issues.overCap.length}）
                </h3>
                <p className="mb-2 text-xs text-gray-500">不擋填報，只標示。</p>
                <ul className="space-y-1 text-sm">
                  {review.issues.overCap.map((r) => (
                    <li
                      key={`${r.employeeId}-${r.categoryId}`}
                      className="rounded border border-gray-200 px-3 py-2"
                    >
                      {empName(r.employeeId)} · {catName(r.categoryId)} ·
                      合計 {money(r.total)} / 上限 {money(r.cap)}
                    </li>
                  ))}
                </ul>
              </section>
            )}

            {review.issues.attendanceMismatch.length > 0 && (
              <section>
                <h3 className="text-sm font-medium text-red-800">
                  報銷與出勤不符（{review.issues.attendanceMismatch.length}）
                </h3>
                <p className="mb-2 text-xs leading-relaxed text-red-700">
                  夜間交通費報銷，但該日沒有對應的加班紀錄。
                  報銷單據在勞檢與訴訟中會被用來證明實際工時 ——
                  出勤顯示準時下班、同日卻有深夜車資，兩份紀錄互相矛盾，
                  而矛盾比單純漏記更難解釋。請確認是補工時還是退件。
                </p>
                <ul className="space-y-1 text-sm">
                  {review.issues.attendanceMismatch.map((r) => (
                    <li
                      key={r.claimId}
                      className="rounded border border-red-200 bg-red-50 px-3 py-2"
                    >
                      {r.incurredOn} · {empName(r.employeeId)} · {money(r.amount)} 元
                      <span className="ml-2 text-xs text-red-700">{r.hint}</span>
                    </li>
                  ))}
                </ul>
              </section>
            )}

            {(review.issues.companyPaidTicket?.length ?? 0) > 0 && (
              <section>
                <h3 className="text-sm font-medium text-gray-800">
                  公司已代刷車票，請確認沒有重複報（{review.issues.companyPaidTicket?.length}）
                </h3>
                <ul className="mt-1 space-y-1 text-sm">
                  {review.issues.companyPaidTicket?.map((r) => (
                    <li key={r.claimId} className="rounded border border-amber-200 bg-amber-50 px-3 py-2">
                      {r.incurredOn} · {empName(r.employeeId)} · {money(r.amount)} 元
                      <span className="ml-2 text-xs text-amber-800">代刷：{r.ticket}</span>
                    </li>
                  ))}
                </ul>
              </section>
            )}

            {(review.issues.tripNotApproved?.length ?? 0) > 0 && (
              <section>
                <h3 className="text-sm font-medium text-gray-800">
                  綁定的出差單未核准（{review.issues.tripNotApproved?.length}）
                </h3>
                <p className="mb-2 text-xs text-gray-500">
                  綁定的公出／出差申請還在簽核，或已駁回、撤回卻沒能自動撤回的報銷（例如綁的預支已核銷、
                  月份已鎖，或自動撤回時出錯）。這類費用本身不需事前審核，請決定照付還是退件。
                </p>
                <ul className="space-y-1 text-sm">
                  {review.issues.tripNotApproved?.map((r) => (
                    <li key={r.claimId} className="rounded border border-amber-200 bg-amber-50 px-3 py-2">
                      {r.incurredOn} · {empName(r.employeeId)} · {money(r.amount)} 元
                      <span className="ml-2 text-xs text-amber-800">{r.hint}</span>
                    </li>
                  ))}
                </ul>
              </section>
            )}
          </div>
        )}
      </Card>

      <ClaimList
        claims={claims}
        empName={empName}
        catName={catName}
        categories={categories}
        onSelectClaim={isSettled ? undefined : onSelectClaim}
      />

      <CategoryManager categories={categories} onChanged={() => void load()} />
    </>
  );
}

const CLAIM_STATUS_LABEL: Record<string, string> = {
  submitted: "待月結",
  settled: "已核銷",
  rejected: "已退件",
  cancelled: "已撤回",
};

/**
 * 本期單據列表。**「缺憑證」只告訴 HR 哪些沒附，這裡才看得到已附的是什麼。**
 * 憑證採點開才載入（signed URL 有效期只有一小時，一次全抓會大量浪費且過期）。
 */
function ClaimList({
  claims,
  empName,
  catName,
  categories,
  onSelectClaim,
}: {
  claims: ExpenseClaim[];
  empName: (id: string) => string;
  catName: (id: string) => string;
  categories: ExpenseCategory[];
  onSelectClaim?: (claimId: string) => void;
}) {
  const [openId, setOpenId] = useState<string | null>(null);
  /** 展開明細的那一張（與「憑證」分開展開，任何狀態都能看）。 */
  const [detailId, setDetailId] = useState<string | null>(null);
  const [attachments, setAttachments] = useState<Record<string, ExpenseAttachment[]>>({});
  const [loadingId, setLoadingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function toggle(claimId: string) {
    if (openId === claimId) {
      setOpenId(null);
      return;
    }
    setOpenId(claimId);
    if (attachments[claimId]) return;
    setLoadingId(claimId);
    setError(null);
    try {
      const res = await getExpenseAttachments(claimId);
      setAttachments((prev) => ({ ...prev, [claimId]: res.attachments }));
    } catch (err) {
      setError(apiErrorMessage(err, "載入憑證失敗"));
    } finally {
      setLoadingId(null);
    }
  }

  const needsReceipt = (categoryId: string) =>
    categories.find((c) => c.id === categoryId)?.requires_receipt !== false;

  return (
    <Card>
      <h2 className="mb-1 text-sm font-medium text-gray-500">本期單據（{claims.length}）</h2>
      <p className="mb-4 text-xs text-gray-500">「明細」看備註、綁定的出差單與預支、撤回或退件理由；「憑證（N）」看附件；「處理」可退件。</p>

      {error && <ErrorText>{error}</ErrorText>}

      {claims.length === 0 ? (
        <Empty>本期沒有單據。</Empty>
      ) : (
        <StickyTableScroll>
          <table className="w-full min-w-[760px] text-sm">
            <thead>
              <tr className="border-b border-gray-200 text-left text-xs text-gray-500">
                <th className="py-2">發生日</th>
                <th className="py-2">員工</th>
                <th className="py-2">類別</th>
                <th className="py-2">性質</th>
                <th className="py-2 text-right">金額</th>
                <th className="py-2">狀態</th>
                <th className="py-2" />
              </tr>
            </thead>
            <tbody>
              {claims.map((c) => (
                <Fragment key={c.id}>
                  <tr className="border-b border-gray-100">
                    <td className="py-2 text-xs">{c.incurred_on}</td>
                    <td className="py-2">{empName(c.employee_id)}</td>
                    <td className="py-2 text-xs">{catName(c.category_id)}</td>
                    <td className="py-2">
                      {c.nature === "allowance" ? (
                        <span className="rounded bg-amber-100 px-2 py-0.5 text-xs text-amber-900">
                          定額補貼
                        </span>
                      ) : (
                        <span className="text-xs text-gray-600">實報實銷</span>
                      )}
                    </td>
                    <td className="py-2 text-right">{money(Number(c.amount))}</td>
                    <td className="py-2 text-xs">
                      {CLAIM_STATUS_LABEL[c.status] ?? c.status}
                      {c.status === "rejected" && c.status_reason ? (
                        <span className="ml-1 text-gray-400">（{c.status_reason}）</span>
                      ) : null}
                    </td>
                    <td className="space-x-3 whitespace-nowrap py-2 text-right">
                      {claimDetailRows(c).length > 0 && (
                        <button
                          type="button"
                          aria-expanded={detailId === c.id}
                          onClick={() => setDetailId(detailId === c.id ? null : c.id)}
                          className="text-xs text-blue-600 underline"
                        >
                          {detailId === c.id ? "收合" : "明細"}
                        </button>
                      )}
                      {onSelectClaim && c.status === "submitted" ? (
                        <button
                          type="button"
                          onClick={() => onSelectClaim(c.id)}
                          className="text-xs text-blue-600 underline"
                        >
                          處理
                        </button>
                      ) : null}
                      {(() => {
                        // 有憑證才給連結（GET /expenses 帶 attachment_count；舊 API 沒數字照舊）。
                        const cell = receiptCellOf(
                          (c as ExpenseClaim & { attachment_count?: number | null }).attachment_count,
                          needsReceipt(c.category_id),
                          openId === c.id,
                        );
                        if (cell.kind === "link")
                          return (
                            <button
                              type="button"
                              onClick={() => void toggle(c.id)}
                              className="text-xs text-blue-600 underline"
                            >
                              {cell.label}
                            </button>
                          );
                        if (cell.kind === "missing") return <span className="text-xs text-red-700">缺憑證</span>;
                        return <span className="text-xs text-gray-400">免附</span>;
                      })()}
                    </td>
                  </tr>
                  {detailId === c.id && (
                    <tr className="border-b border-gray-100 bg-gray-50">
                      <td colSpan={7} className="px-3 py-2">
                        <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-xs">
                          {claimDetailRows(c).map((row) => (
                            <Fragment key={row.label}>
                              <dt className="text-gray-500">{row.label}</dt>
                              <dd className="whitespace-pre-wrap break-words text-gray-900">{row.value}</dd>
                            </Fragment>
                          ))}
                        </dl>
                      </td>
                    </tr>
                  )}
                  {openId === c.id && (
                    <tr className="border-b border-gray-100 bg-gray-50">
                      <td colSpan={7} className="px-3 py-2">
                        {loadingId === c.id ? (
                          <span className="text-xs text-gray-500">載入中…</span>
                        ) : (attachments[c.id] ?? []).length === 0 ? (
                          <span className="text-xs text-red-700">
                            此單沒有憑證。沒有憑證的給付，國稅局傾向認定為薪資。
                          </span>
                        ) : (
                          <ul className="space-y-1">
                            {(attachments[c.id] ?? []).map((a) => (
                              <li key={a.id} className="text-xs">
                                {a.fileName}
                                <span className="ml-2 text-gray-500">
                                  {Math.round(a.sizeBytes / 1024)} KB
                                </span>
                                {a.url ? (
                                  <a
                                    href={a.url}
                                    target="_blank"
                                    rel="noreferrer"
                                    className="ml-2 text-blue-600 underline"
                                  >
                                    開啟
                                  </a>
                                ) : null}
                              </li>
                            ))}
                          </ul>
                        )}
                      </td>
                    </tr>
                  )}
                </Fragment>
              ))}
            </tbody>
          </table>
        </StickyTableScroll>
      )}
    </Card>
  );
}

/**
 * 類別目錄。`nature` 是本模組最關鍵的設定：設錯等於漏報薪資所得 ＋ 高薪低報，
 * 故在畫面上把兩種性質的後果直接寫出來，而不是只給一個下拉選單。
 */
function CategoryManager({
  categories,
  onChanged,
}: {
  categories: ExpenseCategory[];
  onChanged: () => void;
}) {
  const [categoryId, setCategoryId] = useState("");
  const [name, setName] = useState("");
  const [nature, setNature] = useState<"reimbursement" | "allowance">("reimbursement");
  const [requiresReceipt, setRequiresReceipt] = useState(true);
  const [crossCheck, setCrossCheck] = useState(false);
  const [requiresTrip, setRequiresTrip] = useState(false);
  const [cap, setCap] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  function selectCategory(id: string) {
    setCategoryId(id);
    const selected = categories.find((category) => category.id === id);
    if (!selected) {
      setName("");
      setNature("reimbursement");
      setRequiresReceipt(true);
      setCrossCheck(false);
      setRequiresTrip(false);
      setCap("");
      return;
    }
    setName(selected.name);
    setNature(selected.nature);
    setRequiresReceipt(selected.requires_receipt);
    setCrossCheck(selected.cross_check_attendance);
    setRequiresTrip(selected.requires_trip_approval);
    setCap(selected.monthly_cap ?? "");
  }

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await upsertExpenseCategory({
        ...(categoryId ? { id: categoryId } : {}),
        name: name.trim(),
        nature,
        requiresReceipt,
        crossCheckAttendance: crossCheck,
        requiresTripApproval: requiresTrip,
        monthlyCap: cap.trim() ? Number(cap) : undefined,
      });
      setCategoryId("");
      setName("");
      setNature("reimbursement");
      setRequiresReceipt(true);
      setCrossCheck(false);
      setCap("");
      setRequiresTrip(false);
      onChanged();
    } catch (err) {
      setError(apiErrorMessage(err, "儲存失敗"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <Card>
        <h2 className="mb-4 text-sm font-medium text-gray-500">報銷類別</h2>

        {categories.length === 0 ? (
          <Empty>尚未建立任何類別。</Empty>
        ) : (
          <StickyTableScroll>
            <table className="w-full min-w-[640px] text-sm">
              <thead>
                <tr className="border-b border-gray-200 text-left text-xs text-gray-500">
                  <th className="py-2">名稱</th>
                  <th className="py-2">稅務性質</th>
                  <th className="py-2">憑證</th>
                  <th className="py-2">出勤檢核</th>
                  <th className="py-2">軌道</th>
                  <th className="py-2">月限額</th>
                </tr>
              </thead>
              <tbody>
                {categories.map((c) => (
                  <tr key={c.id} className="border-b border-gray-100">
                    <td className="py-2">{c.name}</td>
                    <td className="py-2">
                      {c.nature === "allowance" ? (
                        <span className="rounded bg-amber-100 px-2 py-0.5 text-xs text-amber-900">
                          定額補貼 · 屬薪資所得
                        </span>
                      ) : (
                        <span className="rounded bg-gray-100 px-2 py-0.5 text-xs text-gray-700">
                          實報實銷 · 非所得
                        </span>
                      )}
                    </td>
                    <td className="py-2 text-xs">{c.requires_receipt ? "必附" : "免附"}</td>
                    <td className="py-2 text-xs">{c.cross_check_attendance ? "是" : "—"}</td>
                    <td className="py-2 text-xs">
                      {c.requires_trip_approval ? (
                        <span className="rounded bg-blue-100 px-2 py-0.5 text-blue-900">
                          出差軌 · 須先核准
                        </span>
                      ) : (
                        <span className="text-gray-500">日常軌</span>
                      )}
                    </td>
                    <td className="py-2 text-xs">
                      {c.monthly_cap ? money(Number(c.monthly_cap)) : "無上限"}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </StickyTableScroll>
        )}
      </Card>

      <CollapsibleCard title="新增／編輯類別">
        <form onSubmit={onSubmit} className="space-y-4">
          <div className="grid gap-4 md:grid-cols-2">
            <div>
              <label className={labelCls} htmlFor="cat-choice">
                選擇既有類別
              </label>
              <SearchableSelect id="cat-choice" options={categories.map((category) => ({ id: category.id, label: category.name, searchText: category.name }))} value={categoryId} onChange={selectCategory} placeholder="輸入類別名稱搜尋" emptyLabel="新增類別" ariaLabel="選擇既有類別" />
            </div>
            <div>
              <label className={labelCls} htmlFor="cat-name">
                名稱
              </label>
              <input
                id="cat-name"
                value={name}
                onChange={(e) => setName(e.target.value)}
                required
                placeholder="夜間計程車"
                className={inputCls}
              />
            </div>
          </div>

          <fieldset>
            <legend className={labelCls}>稅務性質</legend>
            <div className="space-y-2">
              <label className="flex items-start gap-2 rounded border border-gray-200 p-3 text-sm">
                <input
                  type="radio"
                  name="nature"
                  checked={nature === "reimbursement"}
                  onChange={() => setNature("reimbursement")}
                  className="mt-1"
                />
                <span>
                  <strong>實報實銷</strong>（有憑證、金額＝實際支出）
                  <span className="mt-1 block text-xs text-gray-500">
                    非所得，不課稅、不計入投保薪資。不進應發，直接加在實發。
                  </span>
                </span>
              </label>
              <label className="flex items-start gap-2 rounded border border-amber-300 bg-amber-50 p-3 text-sm">
                <input
                  type="radio"
                  name="nature"
                  checked={nature === "allowance"}
                  onChange={() => setNature("allowance")}
                  className="mt-1"
                />
                <span>
                  <strong>定額補貼</strong>（每月固定金額，不論實際花費）
                  <span className="mt-1 block text-xs text-amber-800">
                    <strong>屬薪資所得</strong>，須併入扣繳，且應計入勞健保投保薪資。
                    設成「實報實銷」等於漏報薪資所得並高薪低報。
                  </span>
                </span>
              </label>
            </div>
          </fieldset>

          <p className="rounded-lg bg-gray-50 px-3 py-2 text-xs leading-relaxed text-gray-600">
            <strong>兩軌政策</strong>：日常常態費用不需逐筆事前審核，月結一次核銷；
            長途出差則須先經簽核同意。勾選「須綁已核准的出差單」的類別，
            同仁填報時必須指定一張已核准的出差單——
            <strong>沒有這道限制，出差費用可以拆成日常報銷繞過事前審核。</strong>
          </p>

          <div className="flex flex-wrap gap-6">
            <label className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={requiresReceipt}
                onChange={(e) => setRequiresReceipt(e.target.checked)}
              />
              需附憑證
            </label>
            <label className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={crossCheck}
                onChange={(e) => setCrossCheck(e.target.checked)}
              />
              與出勤交叉檢核（夜間交通費類）
            </label>
            <label className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={requiresTrip}
                onChange={(e) => setRequiresTrip(e.target.checked)}
              />
              須綁已核准的出差單
            </label>
            <div>
              <label className={labelCls} htmlFor="cat-cap">
                月限額（留空＝無上限）
              </label>
              <MoneyInput
                id="cat-cap"
                value={cap}
                onValueChange={(v) => setCap(v)}
                className={inputCls}
              />
            </div>
          </div>

          {error && <ErrorText>{error}</ErrorText>}
          <PrimaryButton type="submit" disabled={busy}>
            {busy ? "儲存中…" : "建立 / 更新類別"}
          </PrimaryButton>
        </form>
      </CollapsibleCard>
    </>
  );
}

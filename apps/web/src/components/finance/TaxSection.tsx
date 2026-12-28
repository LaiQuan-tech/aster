"use client";

/** 報表與申報區塊（原 /admin/payroll-tax 整頁，2026-11-09 併入「費用與給付」；功能不變，全部 requireHrAdmin）。 */

import { useSubmitOnce } from "@/lib/use-submit-once";
import { useLoadSeq } from "@/lib/use-load-seq";
import { useCallback, useEffect, useState, type FormEvent } from "react";
import { StickyTableScroll } from "@/components/StickyTableScroll";
import { formatMoney } from "@/lib/money";
import { MoneyInput } from "@/components/MoneyInput";
import { BottomSheet, Card, Empty, ErrorText, PrimaryButton } from "@/components/admin-ui";
import { BatchImportButton } from "@/components/BatchImport";
import { CollapsibleCard } from "@/components/CollapsibleCard";
import { apiDownload, apiErrorMessage } from "@/lib/api-client";
import {
  getEmployees,
  getSalaryAdjustments,
  getNonEmployeeIncome,
  createNonEmployeeIncome,
  patchNonEmployeeIncome,
  computeTax,
  type Employee,
  type SalaryAdjustment,
  type NonEmployeeIncome,
} from "@/lib/admin-api";

import { EmployeeCombobox } from "@/components/EmployeeCombobox";
import { employeeStatusNote } from "@/lib/employee-status";
import { columnHasData } from "@/lib/visible-columns";
import {
  NEI_STATUTORY_WARNING,
  emptyNeiForm,
  neiBody,
  neiFormOf,
  neiFormState,
  neiOverrideOf,
  type NeiForm,
} from "@/lib/non-employee-income";
const inputCls =
  "w-full rounded-md border border-gray-300 px-3 py-2 text-sm focus:border-gray-400 focus:outline-none";
const labelCls = "mb-1 block text-xs font-medium text-gray-500";

export function TaxSection() {
  const [error, setError] = useState<string | null>(null);
  const { submitting: creatingNei, submitOnce } = useSubmitOnce((err) => setError(apiErrorMessage(err, "新增失敗")));
  const [employees, setEmployees] = useState<Employee[]>([]);

  // 調薪紀錄（批次調薪改走 BatchImportButton 的 Excel 範本面板）
  const [adjustments, setAdjustments] = useState<SalaryAdjustment[]>([]);
  const [adjustmentEmployeeId, setAdjustmentEmployeeId] = useState("");

  // 非員工所得
  const [nei, setNei] = useState<NonEmployeeIncome[]>([]);
  // 可以修改、可以手改扣繳與補充保費（資料庫更新 0214 套用後 API 才回 true）。
  const [neiEditable, setNeiEditable] = useState(false);
  const [neiForm, setNeiForm] = useState<NeiForm>(emptyNeiForm);
  const [neiMessage, setNeiMessage] = useState<string | null>(null);
  const [editing, setEditing] = useState<NonEmployeeIncome | null>(null);

  // 補充保費試算
  const [calcAmount, setCalcAmount] = useState("50000");
  const [withholdingAmount, setWithholdingAmount] = useState("60000");
  const [calcResult, setCalcResult] = useState<string | null>(null);
  const [withholdingResult, setWithholdingResult] = useState<string | null>(null);

  const empName = useCallback((id: string) => {
    const employee = employees.find((item) => item.id === id);
    if (!employee) return id.slice(0, 8);
    return employee.emp_no ? `${employee.emp_no} · ${employee.name}` : employee.name;
  }, [employees]);

  const [loadFailed, setLoadFailed] = useState(false);
  const beginLoad = useLoadSeq(adjustmentEmployeeId);
  const loadAdjustments = useCallback(async () => {
    const isLatest = beginLoad();
    if (!isLatest()) return;
    try {
      const res = await getSalaryAdjustments(adjustmentEmployeeId || undefined);
      if (!isLatest()) return;
      setLoadFailed(false);
      setAdjustments(res["salary-adjustments"]);
    } catch (err) {
      if (!isLatest()) return;
      setLoadFailed(true);
      setAdjustments([]);
      setError(apiErrorMessage(err, "載入調薪紀錄失敗"));
    }
  }, [adjustmentEmployeeId, beginLoad]);

  const loadNei = useCallback(async () => {
    try {
      const res = await getNonEmployeeIncome();
      setNei(res["non-employee-income"]);
      setNeiEditable(!!res.editable);
    } catch (err) {
      setError(apiErrorMessage(err, "載入失敗"));
    }
  }, []);

  useEffect(() => {
    getEmployees().then((res) => setEmployees(res.employees)).catch(() => null);
    void loadNei();
  }, [loadNei]);

  useEffect(() => {
    void loadAdjustments();
  }, [loadAdjustments]);

  async function onCreateNei(e: FormEvent) {
    e.preventDefault();
    if (neiFormState(neiForm).error) return;
    try {
      const res = await createNonEmployeeIncome(neiBody(neiEditable ? neiForm : { ...neiForm, tax: null, premium: null }, false));
      setNeiForm(emptyNeiForm());
      setNeiMessage(["已新增", ...(res.warnings ?? [])].join("；"));
      setError(null);
      await loadNei();
    } catch (err) {
      setError(apiErrorMessage(err, "新增失敗"));
    }
  }

  async function onCalc() {
    try {
      const res = await computeTax({
        kind: "bonus_premium",
        monthlyInsuredSalary: 40000,
        cumulativeBonusBefore: 0,
        thisBonus: Number(calcAmount),
      });
      setCalcResult(`補充保費：NT$ ${res.premium ?? 0}（投保 40,000 假設）`);
    } catch (err) {
      setError(apiErrorMessage(err, "試算失敗"));
    }
  }

  async function onWithholdingCalc() {
    try {
      const res = await computeTax({
        kind: "withholding",
        monthlyPayment: Number(withholdingAmount),
        rate: 0.05,
        threshold: 0,
      });
      setWithholdingResult(`扣繳稅額：NT$ ${res.withholding ?? 0}（5% 試算）`);
    } catch (err) {
      setError(apiErrorMessage(err, "扣繳試算失敗"));
    }
  }

  return (
    <>
      <Card>
        <h2 className="mb-3 text-sm font-medium text-gray-500">申報作業匯出</h2>
        <div className="flex gap-3">
          <PrimaryButton type="button" onClick={() => apiDownload("/tax-filing/export?type=withholding", "扣繳申報明細.csv").catch((e) => setError(apiErrorMessage(e, "下載失敗")))}>
            扣繳申報明細 CSV
          </PrimaryButton>
          <PrimaryButton type="button" onClick={() => apiDownload("/tax-filing/export?type=supplementary", "補充保費明細.csv").catch((e) => setError(apiErrorMessage(e, "下載失敗")))}>
            補充保費明細 CSV
          </PrimaryButton>
        </div>
      </Card>
      {error && <div className="mb-3"><ErrorText>{error}</ErrorText></div>}

      <Card>
        <div className="mb-4 flex items-center justify-between gap-3">
          <h2 className="text-sm font-medium text-gray-500">調薪紀錄查詢</h2>
          {/* 批次調薪改成「下載 Excel 範本 → 填完上傳」的面板（原本是一張貼 CSV 的卡片）。 */}
          <BatchImportButton kind="salary-adjustments" label="批次調薪" onDone={loadAdjustments} />
        </div>
        <div className="mb-4 flex flex-wrap items-end gap-3">
          <div>
            <label className={labelCls}>員工</label>
            <EmployeeCombobox
              className="w-72 max-w-full"
              options={employees.map((employee) => ({ id: employee.id, label: empName(employee.id), searchText: `${employee.emp_no ?? ""} ${employee.name}`, note: employeeStatusNote(employee) }))}
              value={adjustmentEmployeeId}
              onChange={setAdjustmentEmployeeId}
              emptyLabel="全部員工"
              ariaLabel="員工"
            />
          </div>
          <PrimaryButton type="button" onClick={() => void loadAdjustments()}>查詢</PrimaryButton>
        </div>
        {adjustments.length === 0 ? (
          <Empty>{loadFailed ? "讀不到資料，請重試" : "尚無調薪紀錄"}</Empty>
        ) : (
          <StickyTableScroll>
            <table className="w-full text-left text-sm">
              <thead>
                <tr className="border-b border-gray-200 text-xs text-gray-500">
                  <th className="py-2 pr-4">員工</th>
                  <th className="py-2 pr-4">生效日</th>
                  <th className="py-2 pr-4">新薪資</th>
                  {columnHasData(adjustments, (a) => a.reason) && <th className="py-2">原因</th>}
                </tr>
              </thead>
              <tbody>
                {adjustments.map((adjustment) => (
                  <tr key={adjustment.id} className="border-b border-gray-50">
                    <td className="py-2 pr-4 font-medium text-gray-800">{empName(adjustment.employee_id)}</td>
                    <td className="py-2 pr-4">{adjustment.effective_date}</td>
                    <td className="py-2 pr-4">{formatMoney(adjustment.new_salary)}</td>
                    {columnHasData(adjustments, (a) => a.reason) && <td className="py-2">{adjustment.reason ?? ""}</td>}
                  </tr>
                ))}
              </tbody>
            </table>
          </StickyTableScroll>
        )}
      </Card>

      <CollapsibleCard title="新增非員工所得">
        <form onSubmit={(e) => { e.preventDefault(); void submitOnce(() => onCreateNei(e)); }} className="space-y-3">
          <NeiFields form={neiForm} onChange={setNeiForm} editable={neiEditable} />
          <PrimaryButton type="submit" disabled={creatingNei || !!neiFormState(neiForm).error}>新增非員工所得</PrimaryButton>
          {neiMessage && <p role="status" className="text-sm text-green-700">{neiMessage}</p>}
        </form>
      </CollapsibleCard>

      <Card>
        <h2 className="mb-1 text-sm font-medium text-gray-500">非員工所得（自動計算扣繳稅額與補充保費）</h2>
        {neiEditable && <p className="mb-4 text-xs text-gray-400">扣繳稅額和補充保費是系統算的，按「修改」可以改成別的數字（要寫原因）；申報匯出用改後的數字。</p>}
        {nei.length === 0 ? (
          <Empty>尚無資料</Empty>
        ) : (
          <StickyTableScroll>
            <table className="w-full text-left text-sm">
              <thead>
                <tr className="border-b border-gray-200 text-xs text-gray-500">
                  <th className="py-2 pr-4">受款人</th>
                  <th className="py-2 pr-4">證號</th>
                  <th className="py-2 pr-4">所得類別</th>
                  <th className="py-2 pr-4">給付日</th>
                  <th className="py-2 pr-4">金額</th>
                  <th className="py-2 pr-4">扣繳</th>
                  <th className="py-2 pr-4">補充保費</th>
                  {columnHasData(nei, (r) => r.note) && <th className="py-2 pr-4">備註</th>}
                  {neiEditable && <th className="py-2">操作</th>}
                </tr>
              </thead>
              <tbody>
                {nei.map((row) => {
                  const changed = neiOverrideOf(row);
                  return (
                    <tr key={row.id} className="border-b border-gray-50 align-top">
                      <td className="py-2 pr-4 font-medium text-gray-800">{row.payee_name}</td>
                      <td className="py-2 pr-4">{row.id_number ?? "—"}</td>
                      <td className="py-2 pr-4">{row.income_type ?? "—"}</td>
                      <td className="py-2 pr-4">{row.pay_date ?? "—"}</td>
                      <td className="py-2 pr-4">{formatMoney(row.amount)}</td>
                      <td className="py-2 pr-4">
                        {formatMoney(row.tax_withheld)}
                        {changed.tax !== null && <div className="text-xs text-amber-700">系統算 {formatMoney(changed.tax)} → 已改為 {formatMoney(row.tax_withheld)}</div>}
                      </td>
                      <td className="py-2 pr-4">
                        {formatMoney(row.supplementary_premium)}
                        {changed.premium !== null && <div className="text-xs text-amber-700">系統算 {formatMoney(changed.premium)} → 已改為 {formatMoney(row.supplementary_premium)}</div>}
                        {(changed.tax !== null || changed.premium !== null) && changed.reason && <div className="text-xs text-gray-500">原因：{changed.reason}</div>}
                      </td>
                      {columnHasData(nei, (r) => r.note) && <td className="py-2 pr-4">{row.note ?? ""}</td>}
                      {neiEditable && (
                        <td className="py-2">
                          <button type="button" className="text-sm font-medium" style={{ color: "var(--brand)" }} onClick={() => { setNeiMessage(null); setEditing(row); }}>
                            修改
                          </button>
                        </td>
                      )}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </StickyTableScroll>
        )}
      </Card>
      {editing && (
        <NeiEditSheet
          row={editing}
          onClose={() => setEditing(null)}
          onDone={(text) => {
            setEditing(null);
            setNeiMessage(text);
            void loadNei();
          }}
        />
      )}

      <Card>
        <h2 className="mb-4 text-sm font-medium text-gray-500">二代健保補充保費試算（高額獎金）</h2>
        <div className="flex items-end gap-3">
          <div>
            <label className={labelCls}>本次獎金</label>
            <MoneyInput className={inputCls} value={calcAmount} onValueChange={(v) => setCalcAmount(v)} />
          </div>
          <PrimaryButton type="button" onClick={onCalc}>
            試算
          </PrimaryButton>
        </div>
        {calcResult && <p className="mt-3 text-sm text-gray-700">{calcResult}</p>}
      </Card>

      <Card>
        <h2 className="mb-4 text-sm font-medium text-gray-500">所得稅扣繳試算</h2>
        <div className="flex items-end gap-3">
          <div>
            <label className={labelCls}>給付總額</label>
            <MoneyInput className={inputCls} value={withholdingAmount} onValueChange={(v) => setWithholdingAmount(v)} />
          </div>
          <PrimaryButton type="button" onClick={onWithholdingCalc}>
            試算
          </PrimaryButton>
        </div>
        {withholdingResult && <p className="mt-3 text-sm text-gray-700">{withholdingResult}</p>}
      </Card>
    </>
  );
}

/** 非員工所得表單欄位（新增與修改共用）。扣繳稅額、補充保費預設帶系統算的，改了要寫原因，並提醒這是依法要扣的金額。 */
export function NeiFields({ form, onChange, editable }: { form: NeiForm; onChange: (next: NeiForm) => void; editable: boolean }) {
  const set = (patch: Partial<NeiForm>) => onChange({ ...form, ...patch });
  const state = neiFormState(form);
  const numberField = (label: string, key: "tax" | "premium", system: number, changed: boolean) => (
    <div>
      <label className={labelCls}>{label}</label>
      <MoneyInput className={inputCls} value={form[key] ?? String(system)} onValueChange={(v) => set({ [key]: v })} aria-label={label} />
      <p className="mt-1 text-xs text-gray-500">
        {changed ? `系統算 ${formatMoney(system)} → 改為 ${formatMoney(key === "tax" ? state.tax : state.premium)}` : `系統算 ${formatMoney(system)}，可以直接改`}
        {changed && (
          <button type="button" className="ml-2 text-gray-700 underline underline-offset-2" onClick={() => set({ [key]: null })}>
            還原成系統數字
          </button>
        )}
      </p>
    </div>
  );
  return (
    <div className="space-y-3">
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-4">
        <div>
          <label className={labelCls}>受款人</label>
          <input className={inputCls} value={form.payee} onChange={(e) => set({ payee: e.target.value })} placeholder="講師甲" />
        </div>
        <div>
          <label className={labelCls}>身分證 / 統編</label>
          <input className={inputCls} value={form.idNumber} onChange={(e) => set({ idNumber: e.target.value })} placeholder="A123456789" />
        </div>
        <div>
          <label className={labelCls}>所得類別</label>
          <input className={inputCls} value={form.incomeType} onChange={(e) => set({ incomeType: e.target.value })} placeholder="執行業務" />
        </div>
        <div>
          <label className={labelCls}>金額</label>
          <MoneyInput className={inputCls} value={form.amount} onValueChange={(v) => set({ amount: v })} placeholder="50000" />
        </div>
        <div>
          <label className={labelCls}>扣繳率</label>
          <input className={inputCls} type="number" step="0.01" min="0" max="1" value={form.withholdRate} onChange={(e) => set({ withholdRate: e.target.value })} />
        </div>
        <div>
          <label className={labelCls}>給付日期</label>
          <input className={inputCls} type="date" value={form.payDate} onChange={(e) => set({ payDate: e.target.value })} />
        </div>
        <div className="sm:col-span-2">
          <label className={labelCls}>備註</label>
          <input className={inputCls} value={form.note} onChange={(e) => set({ note: e.target.value })} />
        </div>
        {editable && numberField("扣繳稅額", "tax", state.systemTax, state.taxChanged)}
        {editable && numberField("二代健保補充保費", "premium", state.systemPremium, state.premiumChanged)}
        {editable && state.changed && (
          <div className="sm:col-span-2">
            <label className={labelCls}>改數字的原因（必填）</label>
            <input className={inputCls} maxLength={300} value={form.reason} onChange={(e) => set({ reason: e.target.value })} placeholder="例如：依國稅局核定、受款人已在工會投保" />
          </div>
        )}
      </div>
      {!editable && form.amount && (
        <p className="text-xs text-gray-500">系統會算：扣繳稅額 {formatMoney(state.systemTax)}、補充保費 {formatMoney(state.systemPremium)}</p>
      )}
      {editable && state.changed && <p role="alert" className="rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-800">{NEI_STATUTORY_WARNING}</p>}
    </div>
  );
}

function NeiEditSheet({ row, onClose, onDone }: { row: NonEmployeeIncome; onClose: () => void; onDone: (message: string) => void }) {
  const [form, setForm] = useState<NeiForm>(() => neiFormOf(row));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const state = neiFormState(form);

  const submit = async () => {
    if (state.error) return;
    setBusy(true);
    setError(null);
    try {
      const res = await patchNonEmployeeIncome(row.id, neiBody(form, true));
      onDone([`已修改 ${form.payee.trim()}`, ...res.warnings].join("；"));
    } catch (err) {
      setError(apiErrorMessage(err, "修改失敗"));
      setBusy(false);
    }
  };

  return (
    <BottomSheet open onClose={onClose} title={`修改非員工所得：${row.payee_name}`}>
      <div className="space-y-4">
        <p className="text-sm text-gray-500">改了金額或扣繳率，系統會重算扣繳稅額和補充保費；你手動改過的數字會留著。給付日那個月已完成發薪就不能改。</p>
        <NeiFields form={form} onChange={setForm} editable />
        {error && <ErrorText>{error}</ErrorText>}
        {state.error && <p className="text-sm text-gray-500">{state.error}</p>}
        <PrimaryButton type="button" onClick={() => void submit()} disabled={busy || !!state.error}>
          {busy ? "儲存中…" : "儲存"}
        </PrimaryButton>
      </div>
    </BottomSheet>
  );
}

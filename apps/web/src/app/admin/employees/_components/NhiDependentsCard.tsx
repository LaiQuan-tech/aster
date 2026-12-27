"use client";

/**
 * 員工薪資區「健保眷屬」（2026-12-27 重做）：一份名單、一顆「＋ 新增眷屬」，直接寫出每月健保自付多少、怎麼算。
 * 算的是名單裡「加保中」的人；沒有名單時可以「只填人數」（employees.nhi_dependents_override），填了就以人數為準，
 * 畫面會標明並可一鍵改回名單。計算規則在後端 services/nhi-dependents-count.ts 與 @hr/rules nhiEmployeePremium，這裡只顯示。
 */
import { useCallback, useEffect, useId, useRef, useState, type FormEvent } from "react";
import { Button, ConfirmDialog, ErrorText } from "@/components/admin-ui";
import { addNhiDependent, deleteNhiDependent, getNhiDependents, updateNhiDependent, type NhiDependent } from "@/lib/admin-api";
import {
  getNhiDependentsCount,
  nhiCountErrorMessage,
  nhiPremiumText,
  nhiSaveNotices,
  NHI_COUNT_MAX,
  NHI_COUNT_MIN,
  NHI_RELATIONSHIPS,
  parseNhiCountInput,
  saveNhiDependentsCount,
  type NhiDependentsCount,
} from "@/lib/nhi-dependents-count";
import { buildNhiDependentBody, dependentErrorMessage } from "@/lib/payroll-dependents";
import { hasValue } from "@/lib/visible-columns";
import { dangerLinkCls, formBoxCls, LinkButton, ListRow, SectionRow } from "./payroll-ui";

const inputCls = "w-full rounded-md border border-gray-300 bg-white px-3 py-2 text-sm focus:border-gray-400 focus:outline-none";
const labelCls = "mb-1 block text-xs font-medium text-gray-500";
const RERUN_NOTE = "之後算薪資會照新的人數扣；已經算好的月份要重新計算才會更新。";

export function NhiDependentsCard({
  employeeId,
  perPerson,
  employerPays = false,
}: {
  employeeId: string;
  /** 本人每月健保自付額；0＝不在本公司投保；null＝還算不出來。 */
  perPerson: number | null;
  /** 勞健保自付額由公司負擔。 */
  employerPays?: boolean;
}) {
  const ids = useId();
  const [list, setList] = useState<NhiDependent[] | null>(null);
  const [count, setCount] = useState<NhiDependentsCount | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [mode, setMode] = useState<"add" | "count" | null>(null);
  const [name, setName] = useState("");
  const [relationship, setRelationship] = useState("");
  const [idNumber, setIdNumber] = useState("");
  const [countInput, setCountInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [toDelete, setToDelete] = useState<NhiDependent | null>(null);
  const alive = useRef(true);

  const load = useCallback(async () => {
    try {
      const [deps, next] = await Promise.all([getNhiDependents(employeeId), getNhiDependentsCount(employeeId)]);
      if (!alive.current) return;
      setList(deps["nhi-dependents"]);
      setCount(next);
      setLoadError(null);
    } catch (err) {
      if (alive.current) setLoadError(nhiCountErrorMessage(err, "讀取"));
    }
  }, [employeeId]);
  useEffect(() => {
    alive.current = true;
    void load();
    return () => {
      alive.current = false;
    };
  }, [load]);

  /** 做一件會改人數的事：成功後重讀名單與人數，失敗就把原因寫出來（填到一半的內容保留）。 */
  async function run(work: () => Promise<string>, failed: (err: unknown) => string): Promise<boolean> {
    if (busy) return false;
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      const done = await work();
      await load();
      setMessage(done);
      return true;
    } catch (err) {
      setError(failed(err));
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function onAdd(event: FormEvent) {
    event.preventDefault();
    const built = buildNhiDependentBody(employeeId, { name, relationship, idNumber, insured: true });
    if (!built.ok) {
      setError(built.error);
      return;
    }
    const ok = await run(
      async () => {
        await addNhiDependent(built.body);
        return `已加入${built.body.name}。${RERUN_NOTE}`;
      },
      (err) => dependentErrorMessage(err, "新增眷屬"),
    );
    if (!ok) return;
    setName("");
    setRelationship("");
    setIdNumber("");
    setMode(null);
  }

  const saveCount = (value: number | null) =>
    run(
      async () => {
        const saved = await saveNhiDependentsCount(employeeId, value);
        const notices = nhiSaveNotices(saved.impacts);
        return `${value === null ? "已改用名單計算" : `已改為 ${value} 位`}。${notices.length > 0 ? `${notices.join("；")}。` : RERUN_NOTE}`;
      },
      (err) => nhiCountErrorMessage(err, "儲存"),
    );

  async function onSaveCount(event: FormEvent) {
    event.preventDefault();
    const parsed = parseNhiCountInput(countInput);
    if (!parsed.ok || parsed.value === null) {
      setError(parsed.ok ? "請填人數；沒有眷屬請填 0" : parsed.error);
      return;
    }
    if (await saveCount(parsed.value)) setMode(null);
  }

  const toggleInsured = (d: NhiDependent) =>
    run(
      async () => {
        await updateNhiDependent(d.id, { insured: !d.insured });
        return `${d.name}${d.insured ? "已停保，不再扣健保費" : "已恢復加保"}。${RERUN_NOTE}`;
      },
      (err) => dependentErrorMessage(err, "修改"),
    );

  async function onDelete() {
    if (!toDelete) return;
    const target = toDelete;
    await run(
      async () => {
        await deleteNhiDependent(target.id);
        return `已刪除${target.name}。${RERUN_NOTE}`;
      },
      (err) => dependentErrorMessage(err, "刪除"),
    );
    setToDelete(null);
  }

  function open(next: "add" | "count") {
    setError(null);
    setMessage(null);
    if (next === "count") setCountInput(count?.override != null ? String(count.override) : "");
    setMode((current) => (current === next ? null : next));
  }

  const ready = list !== null && count !== null;
  const byCount = count?.override != null;

  return (
    <SectionRow
      testId="nhi-dependents"
      title="健保眷屬"
      summary={ready ? `${count.effective} 位` : loadError ? null : "讀取中…"}
      actions={
        ready && (
          <LinkButton onClick={() => open("add")} aria-expanded={mode === "add"} aria-controls={`${ids}-add`}>
            {mode === "add" ? "取消" : "＋ 新增眷屬"}
          </LinkButton>
        )
      }
    >
      {loadError && (
        <div className="mt-1 flex flex-wrap items-center gap-3">
          <ErrorText>{loadError}</ErrorText>
          <LinkButton onClick={() => void load()}>重試</LinkButton>
        </div>
      )}
      {ready && (
        <p className="mt-1 text-sm text-gray-700" data-testid="nhi-premium">
          {nhiPremiumText(perPerson, count.effective, employerPays)}
        </p>
      )}

      {mode === "add" && (
        <form id={`${ids}-add`} onSubmit={onAdd} onChange={() => setError(null)} className={formBoxCls}>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div>
              <label htmlFor={`${ids}-name`} className={labelCls}>姓名</label>
              <input id={`${ids}-name`} className={inputCls} value={name} onChange={(e) => setName(e.target.value)} autoComplete="off" autoFocus />
            </div>
            <div>
              <label htmlFor={`${ids}-rel`} className={labelCls}>和員工的關係</label>
              <select id={`${ids}-rel`} className={inputCls} value={relationship} onChange={(e) => setRelationship(e.target.value)}>
                <option value="">請選擇</option>
                {NHI_RELATIONSHIPS.map((r) => (
                  <option key={r} value={r}>{r}</option>
                ))}
              </select>
            </div>
            <div>
              <label htmlFor={`${ids}-idno`} className={labelCls}>身分證字號（選填）</label>
              <input id={`${ids}-idno`} className={inputCls} value={idNumber} onChange={(e) => setIdNumber(e.target.value.toUpperCase())} autoComplete="off" spellCheck={false} />
            </div>
          </div>
          <div className="mt-3 flex flex-wrap items-center gap-3">
            <Button size="sm" type="submit" loading={busy}>加入</Button>
            <span className="text-xs text-gray-500">勞保和勞退只看員工本人，眷屬不用填。</span>
          </div>
        </form>
      )}

      {ready && list.length > 0 && (
        <ul className={`mt-1 divide-y divide-gray-100 ${byCount ? "opacity-60" : ""}`}>
          {list.map((d) => (
            <ListRow
              key={d.id}
              main={d.name}
              meta={[d.relationship, d.id_number, d.insured ? "加保中" : "已停保（不扣）"].filter(hasValue).join("｜")}
              actions={
                <>
                  <LinkButton disabled={busy} onClick={() => void toggleInsured(d)}>{d.insured ? "停保" : "恢復加保"}</LinkButton>
                  <button type="button" disabled={busy} className={dangerLinkCls} onClick={() => { setError(null); setMessage(null); setToDelete(d); }}>刪除</button>
                </>
              }
            />
          ))}
        </ul>
      )}

      {ready && byCount && (
        <p className="mt-2 rounded-md bg-amber-50 px-3 py-2 text-xs text-amber-800" data-testid="nhi-by-count">
          目前用「只填人數」計算（{count.override} 位），上面的名單不會影響扣款。
          <LinkButton className="ml-2" disabled={busy} onClick={() => void saveCount(null)}>改用名單計算（{count.detailCount} 位）</LinkButton>
        </p>
      )}

      {ready && count.available && mode !== "add" && (byCount || list.length === 0) && (
        <div className="mt-1">
          <button type="button" className="text-xs text-gray-500 hover:underline" onClick={() => open("count")} aria-expanded={mode === "count"} aria-controls={`${ids}-count`}>
            {mode === "count" ? "取消" : byCount ? "修改人數" : "沒有眷屬資料？先只填人數"}
          </button>
          {mode === "count" && (
            <form id={`${ids}-count`} onSubmit={onSaveCount} noValidate className={formBoxCls}>
              <label htmlFor={`${ids}-n`} className={labelCls}>加保的眷屬有幾位（不含員工本人）</label>
              <div className="flex items-center gap-2">
                <input
                  id={`${ids}-n`}
                  className={`${inputCls} !w-24`}
                  type="number"
                  inputMode="numeric"
                  min={NHI_COUNT_MIN}
                  max={NHI_COUNT_MAX}
                  value={countInput}
                  onChange={(e) => { setCountInput(e.target.value); setError(null); }}
                />
                <Button size="sm" type="submit" loading={busy}>儲存</Button>
              </div>
            </form>
          )}
        </div>
      )}

      {message && <p role="status" className="mt-2 text-xs text-green-700">{message}</p>}
      {error && <ErrorText className="mt-2">{error}</ErrorText>}
      <ConfirmDialog
        open={toDelete !== null}
        title="刪除這位眷屬？"
        message={`${toDelete?.name ?? ""}的資料會直接刪除、無法復原。如果只是退保，按「停保」就好，資料會留著。`}
        confirmLabel="刪除"
        danger
        busy={busy}
        onConfirm={() => void onDelete()}
        onCancel={() => setToDelete(null)}
      />
    </SectionRow>
  );
}

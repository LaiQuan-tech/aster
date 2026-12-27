"use client";

import { Fragment, useId, type RefObject } from "react";
import { StickyTableScroll } from "@/components/StickyTableScroll";
import { MoneyInput } from "@/components/MoneyInput";
import { useInvoicedAck } from "@/components/InvoicedAckDialog";
import { conflictKindOf } from "@/lib/invoiced-ack";
import { Button, Card, PrimaryButton, ErrorText, Empty, inputCls, labelCls } from "@/components/admin-ui";
import {
  uploadProjectDocument,
  CONTRACT_SCAN_ACCEPT,
  type ProjectDocument,
  createContract,
  updateContract,
  deleteContract,
  DOC_TYPE_LABELS,
  OUR_ROLE_LABELS,
  OUR_ROLE_SHORT_LABELS,
  type Contract,
  type DocType,
  type OurRole,
} from "@/lib/projects-api";
import type { ProjectDetail } from "@/lib/projects-ext-api";
import { fmtMoney, humanError, todayKey, type Setter } from "./shared";
import { columnHasData } from "@/lib/visible-columns";
import { contractDefaults, followContractDefaults, signedOnHint } from "@/lib/project-form-links";
import { quotationNotLatestHint } from "@/lib/project-application-sheet";

interface ContractsCardProps {
  projectId: string;
  project: ProjectDetail;
  contracts: Contract[];
  /** 掃描檔依合約 id 分組（page.tsx 算好傳入；作廢合約的掃描檔不在這裡，退回專案文件區）。 */
  scansByContract: Map<string, ProjectDocument[]>;
  cDocType: DocType;
  setCDocType: Setter<DocType>;
  cOurRole: OurRole;
  setCOurRole: Setter<OurRole>;
  cTitle: string;
  setCTitle: Setter<string>;
  cCounterparty: string;
  setCCounterparty: Setter<string>;
  cAmount: string;
  setCAmount: Setter<string>;
  cSignedOn: string;
  setCSignedOn: Setter<string>;
  cCopies: string;
  setCCopies: Setter<string>;
  /** 「新增文件」表單的合約內容／說明草稿（只有 canSeeContractDocs 的人看得到這個欄位）。 */
  cContentNote: string;
  setCContentNote: Setter<string>;
  /** 正在編輯的合約內容欄位：合約 id → 草稿文字（放 page.tsx，load() 重掛時不會丟）。 */
  noteDrafts: Record<string, string>;
  setNoteDrafts: Setter<Record<string, string>>;
  /**
   * 合約掃描檔與合約內容欄位只有 HR／該案 lead／經理與主辦成員看得到（會計與部門主管看不到，
   * 後端也不會回）。false 時整個隱藏：掃描檔、上傳／刪除、內容欄位。
   */
  canSeeContractDocs: boolean;
  savingContract: boolean;
  setSavingContract: Setter<boolean>;
  /**
   * 「＋ 新增文件」表單是否展開。放在 page.tsx（和上面的草稿欄位一起）：那頁每次 `load()` 都會
   * 把整頁卸載重掛，卡片自己的 state 會被重置，送出成功後就會自動收起，不利連續新增。
   */
  showAddForm: boolean;
  setShowAddForm: Setter<boolean>;
  contractFileRef: RefObject<HTMLInputElement | null>;
  pendingContractId: RefObject<string | null>;
  removeDoc: (doc: ProjectDocument) => Promise<void>;
  error: string | null;
  setError: Setter<string | null>;
  load: () => Promise<void>;
}

/** 合約與報價單（模組四第 3 條）：列表／印花稅貼花／掃描檔／作廢，以及新增文件表單。 */
export function ContractsCard({
  projectId,
  project,
  contracts,
  scansByContract,
  cDocType,
  setCDocType,
  cOurRole,
  setCOurRole,
  cTitle,
  setCTitle,
  cCounterparty,
  setCCounterparty,
  cAmount,
  setCAmount,
  cSignedOn,
  setCSignedOn,
  cCopies,
  setCCopies,
  cContentNote,
  setCContentNote,
  noteDrafts,
  setNoteDrafts,
  canSeeContractDocs,
  savingContract,
  setSavingContract,
  showAddForm,
  setShowAddForm,
  contractFileRef,
  pendingContractId,
  removeDoc,
  error,
  setError,
  load,
}: ContractsCardProps) {
  const addPanelId = useId();
  /** 合約金額變動會讓已開票期別金額改變時（409），跳確認視窗、填理由後重送。 */
  const invoicedAck = useInvoicedAck();
  /** 有資料才顯示（2026-12 業主）：整批文件都沒填「對方」就整欄隱藏，部分沒填留白。 */
  const showCounterparty = columnHasData(contracts, (c) => c.counterparty);
  /** 新增報價單沒填簽訂日、已有一張有簽訂日的報價單 → 提示它不會成為最新（銷售金額仍以那張計）。 */
  const quotationHint = quotationNotLatestHint(contracts, cDocType, cSignedOn);

  /** 409 conflict_retry：committed（後端已寫入）或沒存都要重新載入；回 true＝已處理（呼叫端不再顯示其他訊息）。 */
  async function handleConflict(err: unknown): Promise<boolean> {
    if (!conflictKindOf(err)) return false;
    try {
      await load();
    } catch {
      // 重新載入失敗：照樣顯示訊息
    }
    setError(humanError(err, "儲存失敗"));
    return true;
  }

  /** 帶入預設（只在新增表單）：名稱依類型、對方帶專案客戶，都可以改。簽訂日不預設：填了會改變採用哪張報價單，也代表已簽約。 */
  function fillDefaults() {
    const auto = contractDefaults(cDocType, cOurRole, project.client?.name);
    setCTitle(auto.title);
    setCCounterparty(auto.counterparty);
    setCSignedOn("");
  }

  /** 收合再打開不重設：已經填過的內容保留；全空白（第一次打開）才帶預設。 */
  function toggleAddForm() {
    if (!showAddForm && !cTitle && !cCounterparty && !cSignedOn) fillDefaults();
    setShowAddForm((open) => !open);
  }

  /** 換類型或我方角色：名稱、對方還是自動帶的才跟著換。 */
  function changeKind(docType: DocType, ourRole: OurRole) {
    const clientName = project.client?.name;
    const next = followContractDefaults(
      { title: cTitle, counterparty: cCounterparty },
      contractDefaults(cDocType, cOurRole, clientName),
      contractDefaults(docType, ourRole, clientName),
    );
    setCDocType(docType);
    setCOurRole(ourRole);
    setCTitle(next.title);
    setCCounterparty(next.counterparty);
  }

  function resetAddForm() {
    fillDefaults();
    setCAmount("");
    setCCopies("1");
    setCContentNote("");
  }

  async function addContract() {
    if (!cTitle.trim()) {
      setError("請輸入文件名稱");
      return;
    }
    setSavingContract(true);
    setError(null);
    try {
      await invoicedAck.run((ack) => createContract(projectId, {
        docType: cDocType,
        ourRole: cOurRole,
        title: cTitle.trim(),
        counterparty: cCounterparty.trim() || null,
        amount: cAmount === "" ? null : Number(cAmount),
        signedOn: cSignedOn || null,
        copies: Number(cCopies) || 1,
        // 內容欄位只有有權者能寫（沒權限的人表單上根本沒有這欄；帶了後端也回 403）。
        ...(canSeeContractDocs && cContentNote.trim() ? { contentNote: cContentNote.trim() } : {}),
      }, ack));
      resetAddForm();
      await load();
    } catch (err) {
      // 已存檔（committed）：文件其實建好了，清掉表單避免重送造成重複。
      if (conflictKindOf(err) === "committed") resetAddForm();
      if (await handleConflict(err)) return;
      setError(humanError(err, "新增文件失敗"));
    } finally {
      setSavingContract(false);
    }
  }

  async function markStamped(c: Contract, paidOn: string | null) {
    setError(null);
    try {
      await updateContract(c.id, { stampDutyPaidOn: paidOn });
      await load();
    } catch (err) {
      setError(humanError(err, "更新失敗"));
    }
  }

  /** B1：貼花方式三選一——我方貼／對方貼／各自貼。簽約後常常才確認，
   * 後端 PATCH 會連同印花稅額一起重算。 */
  async function changeOurRole(c: Contract, ourRole: OurRole) {
    if (ourRole === c.ourRole) return;
    setError(null);
    try {
      await invoicedAck.run((ack) => updateContract(c.id, { ourRole }, ack));
      await load();
    } catch (err) {
      if (await handleConflict(err)) return;
      setError(humanError(err, "更新失敗"));
    }
  }

  /** B1：「不用貼」開關——on 時強制 stampDutyRequired='no'（§6 免稅憑證等
   * 系統判不了的情形）；off 時回到 'auto' 讓規則重新判定，不是留在某個
   * 人工覆寫值上。 */
  async function toggleStampDutyNotRequired(c: Contract, notRequired: boolean) {
    setError(null);
    try {
      await updateContract(c.id, { stampDutyRequired: notRequired ? "no" : "auto" });
      await load();
    } catch (err) {
      setError(humanError(err, "更新失敗"));
    }
  }

  async function editStampDutyNote(c: Contract) {
    const note = window.prompt("印花稅備註（例如：各自貼一份／已取得免稅憑證）", c.stampDutyNote ?? "");
    if (note === null) return;
    setError(null);
    try {
      await updateContract(c.id, { stampDutyNote: note.trim() || null });
      await load();
    } catch (err) {
      setError(humanError(err, "更新失敗"));
    }
  }

  async function removeContract(c: Contract) {
    const reason = window.prompt(`作廢「${c.title}」的理由？`);
    if (!reason?.trim()) return;
    setError(null);
    try {
      await invoicedAck.run((ack) => deleteContract(c.id, reason.trim(), ack));
      await load();
    } catch (err) {
      if (await handleConflict(err)) return;
      setError(humanError(err, "作廢失敗"));
    }
  }

  function startNote(c: Contract) {
    setNoteDrafts((drafts) => ({ ...drafts, [c.id]: c.contentNote ?? "" }));
  }

  function cancelNote(c: Contract) {
    setNoteDrafts((drafts) => {
      const { [c.id]: _discarded, ...rest } = drafts;
      return rest;
    });
  }

  async function saveNote(c: Contract) {
    const draft = noteDrafts[c.id];
    if (draft === undefined) return;
    setError(null);
    try {
      await updateContract(c.id, { contentNote: draft.trim() || null });
      cancelNote(c);
      await load();
    } catch (err) {
      setError(humanError(err, "儲存合約內容失敗"));
    }
  }

  function pickContractScan(contractId: string) {
    pendingContractId.current = contractId;
    contractFileRef.current?.click();
  }

  async function onUploadContractScan(file: File | undefined) {
    const contractId = pendingContractId.current;
    pendingContractId.current = null;
    if (contractFileRef.current) contractFileRef.current.value = "";
    if (!file || !contractId) return;
    setError(null);
    try {
      await uploadProjectDocument(projectId, file, contractId);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "上傳失敗");
    }
  }

  return (
    <Card>
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <h2 className="text-sm font-semibold text-gray-700">合約與報價單</h2>
        {project.hasSignedContract ? (
          <span className="rounded-full bg-green-50 px-2 py-0.5 text-xs text-green-700">已簽約</span>
        ) : (
          <span className="rounded-full bg-gray-100 px-2 py-0.5 text-xs text-gray-500">尚未簽約</span>
        )}
      </div>

      {contracts.length === 0 ? (
        <Empty>尚無文件</Empty>
      ) : (
        <StickyTableScroll>
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b text-left text-gray-500">
                <th className="py-2 pr-3">類型</th>
                <th className="py-2 pr-3">名稱</th>
                {showCounterparty && <th className="py-2 pr-3">對方</th>}
                <th className="py-2 pr-3 text-right">金額</th>
                <th className="py-2 pr-3">簽訂日</th>
                <th className="py-2 pr-3 text-right">印花稅</th>
                <th className="py-2 pr-3">貼花方式／狀態</th>
                <th className="py-2 pr-3">掃描檔</th>
                <th className="py-2 pr-3"></th>
              </tr>
            </thead>
            <tbody>
              {contracts.map((c) => (
                <Fragment key={c.id}>
                  {/* 有內容欄位那一列時，合約列不畫底線（內容列才畫），讓兩列看起來是同一筆。 */}
                  <tr className={canSeeContractDocs ? "" : "border-b last:border-0"}>
                    <td className="py-2 pr-3">
                      <span className={`rounded-full px-2 py-0.5 text-xs ${c.docType === "contract" ? "bg-blue-50 text-blue-700" : c.docType === "change_order" ? "bg-amber-50 text-amber-700" : "bg-gray-100 text-gray-600"}`}>
                        {DOC_TYPE_LABELS[c.docType]}
                      </span>
                      {c.version > 1 && <span className="ml-1 text-xs text-gray-400">v{c.version}</span>}
                    </td>
                    <td className="py-2 pr-3 font-medium text-gray-900">{c.title}</td>
                    {showCounterparty && <td className="py-2 pr-3 text-gray-600">{c.counterparty ?? ""}</td>}
                    <td className="py-2 pr-3 text-right text-gray-600">{fmtMoney(c.amount)}</td>
                    <td className="py-2 pr-3 text-gray-600">{c.signedOn ?? "—"}</td>
                    <td className="py-2 pr-3 text-right text-gray-600">
                      {!c.dutiable ? (
                        <span className="text-xs text-gray-400">不課</span>
                      ) : c.stampDutyAmount == null ? (
                        <span className="text-xs text-red-600" title="應貼花但沒有金額，算不出稅額">
                          缺金額
                        </span>
                      ) : (
                        fmtMoney(c.stampDutyAmount)
                      )}
                    </td>
                    <td className="py-2 pr-3">
                      <div className="flex flex-col items-start gap-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <select
                            className="rounded border border-gray-200 px-1 py-0.5 text-xs text-gray-600"
                            value={c.ourRole}
                            onChange={(e) => changeOurRole(c, e.target.value as OurRole)}
                            title="貼花方式：我方貼／對方貼／各自貼"
                          >
                            {(Object.keys(OUR_ROLE_SHORT_LABELS) as OurRole[]).map((v) => (
                              <option key={v} value={v}>
                                {OUR_ROLE_SHORT_LABELS[v]}
                              </option>
                            ))}
                          </select>
                          <label className="flex items-center gap-1 text-xs text-gray-500">
                            <input
                              type="checkbox"
                              checked={c.stampDutyRequired === "no"}
                              onChange={(e) => toggleStampDutyNotRequired(c, e.target.checked)}
                            />
                            不用貼
                          </label>
                        </div>
                        {!c.dutiable ? (
                          <span className="text-xs text-gray-400">—</span>
                        ) : c.stampDutyPaidOn ? (
                          <button
                            type="button"
                            className="text-xs text-green-700 hover:underline"
                            onClick={() => markStamped(c, null)}
                            title="點一下取消標記"
                          >
                            已貼 {c.stampDutyPaidOn}
                          </button>
                        ) : (
                          <button
                            type="button"
                            className="rounded border border-gray-200 px-2 py-0.5 text-xs text-gray-600 hover:bg-gray-50"
                            onClick={() => markStamped(c, todayKey())}
                          >
                            標記已貼花
                          </button>
                        )}
                        <button
                          type="button"
                          className="max-w-[9rem] truncate text-left text-xs text-gray-400 hover:text-gray-600"
                          onClick={() => editStampDutyNote(c)}
                          title={c.stampDutyNote ?? "新增印花稅備註"}
                        >
                          {c.stampDutyNote ? `備註：${c.stampDutyNote}` : "＋ 備註"}
                        </button>
                      </div>
                    </td>
                    <td className="py-2 pr-3">
                      {canSeeContractDocs ? (
                        <div className="flex flex-wrap items-center gap-2">
                          {(scansByContract.get(c.id) ?? []).map((doc) => (
                            <span key={doc.id} className="inline-flex items-center gap-1">
                              <a href={doc.url ?? "#"} target="_blank" rel="noreferrer" className="text-xs" style={{ color: "var(--brand)" }} title={`${Math.round(doc.sizeBytes / 1024)} KB`}>
                                {doc.fileName}
                              </a>
                              <button type="button" className="text-xs text-gray-300 hover:text-red-600" onClick={() => removeDoc(doc)} title="刪除掃描檔">
                                ×
                              </button>
                            </span>
                          ))}
                          <button
                            type="button"
                            className="rounded border border-gray-200 px-2 py-0.5 text-xs text-gray-600 hover:bg-gray-50"
                            onClick={() => pickContractScan(c.id)}
                            title="只收 PDF 與圖片（JPG、PNG、HEIC、WebP），單檔 10 MB 以內"
                          >
                            上傳掃描檔
                          </button>
                        </div>
                      ) : (
                        <span className="text-xs text-gray-300" title="合約掃描檔只有該案經理、承辦、HR 與老闆看得到">
                          —
                        </span>
                      )}
                    </td>
                    <td className="py-2 pr-3 text-right">
                      {!project.locked && (
                      <button
                        type="button"
                        className="text-xs text-gray-400 hover:text-red-600"
                        onClick={() => removeContract(c)}
                      >
                        作廢
                      </button>
                      )}
                    </td>
                  </tr>
                  {canSeeContractDocs && (
                    <tr className="border-b last:border-0">
                      <td colSpan={showCounterparty ? 9 : 8} className="pb-3 pr-3">
                        {noteDrafts[c.id] !== undefined ? (
                          <div className="rounded-lg bg-slate-50 p-2">
                            <label className="mb-1 block text-xs text-gray-500" htmlFor={`contract-note-${c.id}`}>
                              合約內容／說明（只有該案經理、承辦、HR 與老闆看得到）
                            </label>
                            <textarea
                              id={`contract-note-${c.id}`}
                              className={inputCls}
                              rows={4}
                              maxLength={2000}
                              value={noteDrafts[c.id]}
                              onChange={(e) => setNoteDrafts((drafts) => ({ ...drafts, [c.id]: e.target.value }))}
                            />
                            <div className="mt-2 flex items-center gap-3">
                              <Button type="button" variant="secondary" className="md:min-h-10" onClick={() => cancelNote(c)}>取消</Button>
                              <PrimaryButton onClick={() => saveNote(c)}>儲存內容</PrimaryButton>
                              <span className="ml-auto text-xs text-gray-400">{noteDrafts[c.id].length}/2000</span>
                            </div>
                          </div>
                        ) : (
                          <div className="flex items-start gap-2 text-xs">
                            <span className="shrink-0 pt-0.5 text-gray-400">合約內容／說明</span>
                            {c.contentNote ? (
                              <p className="min-w-0 flex-1 whitespace-pre-wrap break-words text-gray-700">{c.contentNote}</p>
                            ) : (
                              <span className="flex-1 text-gray-300">（尚未填寫）</span>
                            )}
                            <button type="button" className="shrink-0 text-gray-500 hover:underline" onClick={() => startNote(c)}>
                              {c.contentNote ? "編輯" : "＋ 填寫"}
                            </button>
                          </div>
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

      <input
        ref={contractFileRef}
        type="file"
        accept={CONTRACT_SCAN_ACCEPT}
        className="hidden"
        onChange={(e) => onUploadContractScan(e.target.files?.[0])}
      />

      <div className="mt-4 border-t pt-4" hidden={!!project.locked}>
        <Button variant="secondary" size="sm"
          type="button"
          onClick={toggleAddForm}
          aria-expanded={showAddForm}
          aria-controls={addPanelId}>
          {showAddForm ? "收合" : "＋ 新增文件"}
        </Button>
        {/* 預設收起；收合只是 hidden、不卸載。送出成功後照舊清空欄位但維持展開，方便連續新增。 */}
        <div id={addPanelId} hidden={!showAddForm} className="mt-3 rounded-xl bg-slate-50 p-3">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div>
              <label className={labelCls}>類型</label>
              <select className={inputCls} value={cDocType} onChange={(e) => changeKind(e.target.value as DocType, cOurRole)} title="報價單不是契據，不課印花稅">
                {(Object.keys(DOC_TYPE_LABELS) as DocType[]).map((v) => (
                  <option key={v} value={v}>{DOC_TYPE_LABELS[v]}</option>
                ))}
              </select>
            </div>
            <div>
              <label className={labelCls}>我方角色</label>
              <select
                className={inputCls}
                value={cOurRole}
                onChange={(e) => changeKind(cDocType, e.target.value as OurRole)}
                title="承攬契據由承攬人貼花，發包出去的由下包貼；各自貼＝雙方各執一份、各自負責己方，我方仍需貼"
              >
                {(Object.keys(OUR_ROLE_LABELS) as OurRole[]).map((v) => (
                  <option key={v} value={v}>{OUR_ROLE_LABELS[v]}</option>
                ))}
              </select>
            </div>
            <div>
              <label className={labelCls}>文件名稱 *</label>
              <input className={inputCls} value={cTitle} onChange={(e) => setCTitle(e.target.value)} placeholder="例如：官網改版承攬契約" />
            </div>
            <div>
              <label className={labelCls}>對方（業主／下包）</label>
              <input className={inputCls} value={cCounterparty} onChange={(e) => setCCounterparty(e.target.value)} placeholder="選填" />
            </div>
            <div>
              <label className={labelCls}>金額</label>
              <MoneyInput allowNegative className={inputCls} value={cAmount} onValueChange={(v) => setCAmount(v)} placeholder="追加減帳可填負數" />
            </div>
            <div>
              <label className={labelCls}>簽訂日</label>
              <input className={inputCls} type="date" value={cSignedOn} onChange={(e) => setCSignedOn(e.target.value)} title="沒有簽訂日就不算已簽約，也不會進印花稅清單" />
              <p className="mt-1 text-xs text-gray-400">{signedOnHint(cDocType, cOurRole)}</p>
              {quotationHint && (
                <p className="mt-1 text-xs text-amber-700" data-testid="quotation-not-latest-hint">
                  {quotationHint}
                </p>
              )}
            </div>
            <div>
              <label className={labelCls}>份數</label>
              <input className={inputCls} type="number" min="1" value={cCopies} onChange={(e) => setCCopies(e.target.value)} title="同一憑證繕寫兩份以上，各份均應貼用" />
            </div>
            {canSeeContractDocs && (
              <div className="sm:col-span-3">
                <label className={labelCls}>合約內容／說明</label>
                <textarea
                  className={inputCls}
                  rows={3}
                  maxLength={2000}
                  value={cContentNote}
                  onChange={(e) => setCContentNote(e.target.value)}
                  placeholder="選填：合約重點、付款條件、特殊約定…"
                  title="只有該案經理、承辦、HR 與老闆看得到；建立後也可以在合約列上編輯"
                />
              </div>
            )}
          </div>
          <div className="mt-3 flex items-center gap-3">
            <PrimaryButton onClick={addContract} disabled={savingContract}>
              {savingContract ? "新增中…" : "新增文件"}
            </PrimaryButton>
            <span className="text-xs text-gray-400">
              報價單不課印花稅；沒填簽訂日不算已簽約。印花稅為系統試算，請會計師確認。
            </span>
          </div>
        </div>
      </div>
      <ErrorText>{error}</ErrorText>
      {invoicedAck.dialog}
    </Card>
  );
}

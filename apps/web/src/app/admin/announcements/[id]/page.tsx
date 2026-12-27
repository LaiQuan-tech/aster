"use client";

import { useCallback, useEffect, useId, useRef, useState } from "react";
import { StickyTableScroll } from "@/components/StickyTableScroll";
import { useParams } from "next/navigation";
import { Button,
  Card,
  PrimaryButton,
  ErrorText,
  Empty,
  inputCls,
  labelCls,
} from "@/components/admin-ui";
import { apiErrorMessage } from "@/lib/api-client";
import { CollapsibleCard } from "@/components/CollapsibleCard";
import {
  getAnnouncementVersions,
  getSignatureSheets,
  recordPaperSignature,
  uploadSignatureSheet,
  getEmployees,
  type AnnouncementVersion,
  type AnnouncementAck,
  type SignatureSheet,
  type Employee,
} from "@/lib/admin-api";
import {
  getAnnouncementAckSummary,
  getAnnouncementAttachments,
  openAnnouncementFile,
  removeAnnouncementAttachment,
  seedAnnouncementAcks,
  setSheetEmployeeVisible,
  uploadAnnouncementAttachment,
  type AnnouncementFile,
} from "@/lib/people-extras-api";

import { EmployeeCombobox } from "@/components/EmployeeCombobox";
import { employedInPeriod, employeeStatusNote } from "@/lib/employee-status";
import { TAIPEI_TZ, todayKey } from "@/lib/ess-format";
const CHANGE_LABEL: Record<AnnouncementVersion["change_type"], string> = {
  initial: "首版",
  amendment: "條款增修",
  annual_rollover: "跨年度",
};

export default function AnnouncementDetailPage() {
  const params = useParams<{ id: string }>();
  const announcementId = params.id;

  const [versions, setVersions] = useState<AnnouncementVersion[]>([]);
  const [selectedVersionId, setSelectedVersionId] = useState<string | null>(null);
  const [signed, setSigned] = useState<AnnouncementAck[]>([]);
  const [pending, setPending] = useState<AnnouncementAck[]>([]);
  const [consentRate, setConsentRate] = useState<{ signed: number; total: number } | null>(null);
  /** W5：在職員工數＝客戶說的「20 個人 5 個沒簽」的那個 20。 */
  const [activeCount, setActiveCount] = useState<number | null>(null);
  const [seeding, setSeeding] = useState(false);
  const [sheets, setSheets] = useState<SignatureSheet[]>([]);
  const [attachments, setAttachments] = useState<AnnouncementFile[]>([]);
  const [checks, setChecks] = useState<Awaited<ReturnType<typeof getAnnouncementAckSummary>>["checks"]>(null);
  const [employees, setEmployees] = useState<Employee[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const loadVersions = useCallback(async () => {
    try {
      const res = await getAnnouncementVersions(announcementId);
      setVersions(res.versions);
      setSelectedVersionId((prev) => prev ?? res.versions[res.versions.length - 1]?.id ?? null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "載入版本失敗");
    }
  }, [announcementId]);

  const loadVersionDetail = useCallback(async () => {
    if (!selectedVersionId) return;
    try {
      const [acks, sh, att] = await Promise.all([
        getAnnouncementAckSummary(announcementId, selectedVersionId),
        getSignatureSheets(selectedVersionId),
        getAnnouncementAttachments(selectedVersionId),
      ]);
      setSigned(acks.signed);
      setPending(acks.pending);
      setConsentRate(acks.consentRate);
      setActiveCount(acks.activeEmployeeCount);
      setSheets(sh.sheets);
      setChecks(acks.checks ?? null);
      setAttachments(att.attachments);
    } catch (err) {
      setError(err instanceof Error ? err.message : "載入簽收失敗");
    }
  }, [announcementId, selectedVersionId]);

  useEffect(() => {
    void loadVersions();
    getEmployees()
      .then((e) => setEmployees(e.employees))
      .catch(() => null);
  }, [loadVersions]);

  useEffect(() => {
    void loadVersionDetail();
  }, [loadVersionDetail]);

  const selected = versions.find((v) => v.id === selectedVersionId) ?? null;

  /**
   * 補建待簽名單（W5）：2026-09-23 之前發佈的需簽收公告，待簽列只在「員工自己開過／
   * HR 登錄」時才長出來，分母是錯的。這顆按鈕對現行版補齊全體在職員工。
   */
  async function seedAcks() {
    if (!selected) return;
    setSeeding(true);
    setError(null);
    try {
      const res = await seedAnnouncementAcks(announcementId, selected.id);
      setMessage(
        res.seeded > 0
          ? `已補建 ${res.seeded} 筆待簽（在職 ${res.activeEmployeeCount} 人）。`
          : `名單已經齊全（在職 ${res.activeEmployeeCount} 人）。`,
      );
      await loadVersionDetail();
    } catch (err) {
      const msg = err instanceof Error ? err.message : "補建失敗";
      setError(msg.includes("signature_not_required") ? "這一版不需簽收，無需補建名單。" : msg);
    } finally {
      setSeeding(false);
    }
  }

  /** 附加檔與掃描檔可見性的共同動作：做完重載、失敗顯示原因。 */
  async function runFileAction(action: () => Promise<unknown>, done: string) {
    setBusy(true);
    setError(null);
    try {
      await action();
      setMessage(done);
      await loadVersionDetail();
    } catch (err) {
      setError(apiErrorMessage(err, "操作失敗"));
    } finally {
      setBusy(false);
    }
  }
  const empName = (id: string) =>
    employees.find((e) => e.id === id)?.name ?? id.slice(0, 8);

  return (
    <>
      {(error || message) && (
        <Card>
          {error && <ErrorText>{error}</ErrorText>}
          {message && <p className="mt-3 text-sm text-green-700">{message}</p>}
        </Card>
      )}

      <Card>
        <h2 className="mb-1 text-sm font-medium text-gray-500">內容版本鏈</h2>
        <p className="mb-4 text-xs text-gray-500">
          勞檢或訴訟時「請提出當時生效的第幾版」，答案在這裡。舊版內容不會被覆寫。
        </p>
        {versions.length === 0 ? (
          <Empty>尚無版本紀錄。</Empty>
        ) : (
          <StickyTableScroll>
            <table className="w-full min-w-[760px] text-sm">
              <thead>
                <tr className="border-b border-gray-200 text-left text-xs text-gray-500">
                  <th className="py-2">版</th>
                  <th className="py-2">進版原因</th>
                  <th className="py-2">生效期間</th>
                  <th className="py-2">需簽收</th>
                  <th className="py-2">不利益變更</th>
                  <th className="py-2">內容指紋</th>
                  <th className="py-2" />
                </tr>
              </thead>
              <tbody>
                {versions.map((v) => (
                  <tr
                    key={v.id}
                    className={`border-b border-gray-100 ${
                      v.id === selectedVersionId ? "bg-blue-50" : ""
                    }`}
                  >
                    <td className="py-2 font-medium">第 {v.version_no} 版</td>
                    <td className="py-2 text-xs">
                      {CHANGE_LABEL[v.change_type]}
                      {v.change_note ? (
                        <span className="block text-gray-500">{v.change_note}</span>
                      ) : null}
                    </td>
                    <td className="py-2 text-xs">
                      {v.effective_from ?? "—"} ~ {v.effective_to ?? "仍生效"}
                    </td>
                    <td className="py-2 text-xs">{v.requires_signature ? "是" : "—"}</td>
                    <td className="py-2 text-xs">
                      {v.is_adverse_change ? (
                        <span className="rounded bg-red-100 px-2 py-0.5 text-red-800">是</span>
                      ) : (
                        "—"
                      )}
                    </td>
                    <td className="py-2">
                      <code className="text-xs text-gray-500">
                        {v.content_hash?.slice(0, 10) ?? "—"}
                      </code>
                    </td>
                    <td className="py-2 text-right">
                      <button
                        type="button"
                        onClick={() => setSelectedVersionId(v.id)}
                        className="text-xs text-blue-600 underline"
                      >
                        檢視
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </StickyTableScroll>
        )}
      </Card>

      {selected && (
        <>
          <Card>
            <h2 className="mb-1 text-sm font-medium text-gray-500">
              第 {selected.version_no} 版 · 簽收盤點
            </h2>
            {selected.is_adverse_change ? (
              <p className="mb-4 rounded-lg bg-red-50 px-3 py-2 text-xs leading-relaxed text-red-800">
                本版涉及<strong>勞動條件不利益變更</strong>。實務見解上，不利益變更原則上需
                勞工個別同意，否則對不同意者不生效力。下方「同意率」只計在職員工的
                「同意變更」，新人到職接受不列入分母也不列入分子——
                混算會讓同意率失真，而那個比率正是變更是否生效的關鍵事實。
              </p>
            ) : null}

            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
              <p className="text-sm text-gray-600">
                已簽 <span className="font-semibold text-gray-900">{signed.length}</span>
                {activeCount !== null && (
                  <>
                    {" "}／ 在職 <span className="font-semibold text-gray-900">{activeCount}</span> 人
                  </>
                )}
                {consentRate && (
                  <span className="ml-3">
                    同意率（僅計同意變更）{" "}
                    <span className="font-semibold text-gray-900">
                      {consentRate.signed} / {consentRate.total}
                    </span>
                  </span>
                )}
              </p>
              {selected.requires_signature && (
                <button
                  type="button"
                  onClick={() => void seedAcks()}
                  disabled={seeding}
                  className="text-sm text-blue-600 hover:underline disabled:opacity-50"
                  title="對全體在職員工補齊這一版的待簽列（已簽的不會被覆蓋）"
                >
                  {seeding ? "補建中…" : "補建待簽名單"}
                </button>
              )}
            </div>

            <div className="grid gap-6 md:grid-cols-2">
              <section>
                <h3 className="mb-2 text-sm font-medium text-amber-900">尚未簽署（{pending.length}）</h3>
                {pending.length === 0 ? (
                  <Empty>全員皆已簽署。</Empty>
                ) : (
                  <ul className="space-y-1 text-sm">
                    {pending.map((a) => (
                      <li
                        key={a.id}
                        className="rounded border border-amber-200 bg-amber-50 px-3 py-2"
                      >
                        {empName(a.employee_id)}
                        <span className="ml-2 text-xs text-amber-800">
                          {a.kind === "accept_on_hire" ? "到職接受" : "同意變更"}
                        </span>
                        {a.viewed_at ? (
                          <span className="ml-2 text-xs text-gray-500">
                            已查閱 {a.viewed_at.slice(0, 10)}
                          </span>
                        ) : null}
                      </li>
                    ))}
                  </ul>
                )}
              </section>

              <section>
                <h3 className="mb-2 text-sm font-medium text-gray-800">已簽署</h3>
                {signed.length === 0 ? (
                  <Empty>尚無簽署紀錄。</Empty>
                ) : (
                  <ul className="space-y-1 text-sm">
                    {signed.map((a) => (
                      <li key={a.id} className="rounded border border-gray-200 px-3 py-2">
                        {empName(a.employee_id)}
                        <span className="ml-2 text-xs text-gray-500">
                          {a.signed_at?.slice(0, 10)}
                        </span>
                        <span className="ml-2 text-xs text-gray-400">
                          {a.kind === "accept_on_hire" ? "到職接受" : "同意變更"}
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            </div>
          </Card>

          {checks && (
            <Card>
              <h2 className="mb-1 text-sm font-medium text-gray-500">員工線上打勾（我已看過）</h2>
              <p className="mb-3 text-xs text-gray-500">
                員工在公告頁自己按的；只代表看過，不等於紙本簽名，也不計入上面的同意率。
              </p>
              <div className="grid gap-6 md:grid-cols-2">
                <section>
                  <h3 className="mb-2 text-sm font-medium text-amber-900">還沒打勾（{checks.unchecked.length}）</h3>
                  {checks.unchecked.length === 0 ? (
                    <Empty>在職同仁都打勾了。</Empty>
                  ) : (
                    <ul className="flex flex-wrap gap-2 text-sm">
                      {checks.unchecked.map((id) => (
                        <li key={id} className="rounded border border-amber-200 bg-amber-50 px-2 py-1">{empName(id)}</li>
                      ))}
                    </ul>
                  )}
                </section>
                <section>
                  <h3 className="mb-2 text-sm font-medium text-gray-800">已打勾（{checks.checked.length}）</h3>
                  {checks.checked.length === 0 ? (
                    <Empty>還沒有人打勾。</Empty>
                  ) : (
                    <ul className="flex flex-wrap gap-2 text-sm">
                      {checks.checked.map((c) => (
                        <li key={c.employeeId} className="rounded border border-gray-200 px-2 py-1">
                          {empName(c.employeeId)}
                          <span className="ml-1 text-xs text-gray-500">{new Date(c.checkedAt).toLocaleDateString("zh-TW")}</span>
                        </li>
                      ))}
                    </ul>
                  )}
                </section>
              </div>
            </Card>
          )}

          <Card>
            <h2 className="mb-1 text-sm font-medium text-gray-500">附加檔（全體員工可看）</h2>
            <p className="mb-3 text-xs text-gray-500">單檔 3 MB 以內。編輯公告產生新版時，附加檔會自動帶到新版。</p>
            {attachments.length === 0 ? (
              <Empty>沒有附加檔。</Empty>
            ) : (
              <ul className="mb-3 divide-y text-sm">
                {attachments.map((f) => (
                  <li key={f.id} className="flex items-center justify-between gap-3 py-2">
                    <button
                      type="button"
                      className="min-w-0 break-all text-left text-blue-600 hover:underline"
                      onClick={() => openAnnouncementFile("attachment", f.id).catch((err) => setError(apiErrorMessage(err, "開啟失敗")))}
                    >
                      {f.fileName}
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      className="shrink-0 text-xs text-red-600 hover:underline disabled:opacity-50"
                      onClick={() => {
                        if (confirm(`移除附加檔「${f.fileName}」？員工將看不到這份檔案。`)) void runFileAction(() => removeAnnouncementAttachment(f.id), "已移除附加檔");
                      }}
                    >
                      移除
                    </button>
                  </li>
                ))}
              </ul>
            )}
            <input
              type="file"
              aria-label="新增附加檔"
              disabled={busy}
              className="mt-3 w-full text-sm"
              onChange={(e) => {
                const input = e.target;
                const file = input.files?.[0];
                if (file) void runFileAction(() => uploadAnnouncementAttachment(selected.id, file), `已新增附加檔「${file.name}」`).then(() => { input.value = ""; });
              }}
            />
          </Card>

          <PaperSignatureForm
            versionId={selected.id}
            employees={employees}
            onDone={(msg) => {
              setMessage(msg);
              void loadVersionDetail();
            }}
            onError={setError}
          />

          <Card>
            <h2 className="mb-1 text-sm font-medium text-gray-500">紙本簽名單掃描檔</h2>
            <p className="mb-4 text-xs leading-relaxed text-gray-500">
              補簽後<strong>加一份新的</strong>，不覆蓋舊檔——每一份都是「某時點誰已簽」的
              切片。覆蓋會讓那個時間軸消失，紙本一旦毀損也無從還原。
            </p>

            {sheets.length === 0 ? (
              <Empty>尚未上傳掃描檔。</Empty>
            ) : (
              <ul className="mb-4 space-y-1 text-sm">
                {sheets.map((s) => (
                  <li key={s.id} className="rounded border border-gray-200 px-3 py-2">
                    <span className="font-medium">第 {s.sheetNo} 份</span>
                    <span className="ml-2">{s.fileName}</span>
                    <span className="ml-2 text-xs text-gray-500">
                      {s.uploadedAt.slice(0, 10)}
                    </span>
                    {s.note ? (
                      <span className="ml-2 text-xs text-gray-500">· {s.note}</span>
                    ) : null}
                    {s.url ? (
                      <a
                        href={s.url}
                        target="_blank"
                        rel="noreferrer"
                        className="ml-2 text-xs text-blue-600 underline"
                      >
                        開啟
                      </a>
                    ) : null}
                    {typeof s.employeeVisible === "boolean" && (
                      <label className="ml-3 inline-flex items-center gap-1 text-xs text-gray-600">
                        <input
                          type="checkbox"
                          checked={s.employeeVisible}
                          disabled={busy}
                          onChange={(e) => {
                            const visible = e.target.checked;
                            void runFileAction(() => setSheetEmployeeVisible(s.id, visible), visible ? "員工現在看得到這份掃描檔" : "已改成員工看不到");
                          }}
                        />
                        員工看得到
                      </label>
                    )}
                  </li>
                ))}
              </ul>
            )}

            <SheetUploader
              versionId={selected.id}
              busy={busy}
              setBusy={setBusy}
              onDone={(msg) => {
                setMessage(msg);
                void loadVersionDetail();
              }}
              onError={setError}
            />
          </Card>
        </>
      )}
    </>
  );
}

/**
 * 登錄紙本簽署。`signedAt` 必須人工輸入：傳閱單頂上是公告日期，
 * 新人數月後在後續欄位補簽，那張紙不記錄他何時簽 —— 而不利益變更
 * 需要證明「每個人何時同意」。
 */
function PaperSignatureForm({
  versionId,
  employees,
  onDone,
  onError,
}: {
  versionId: string;
  employees: Employee[];
  onDone: (msg: string) => void;
  onError: (msg: string) => void;
}) {
  const [employeeId, setEmployeeId] = useState("");
  // 預設今天＝台北日期（以前 UTC 切片，台北 00:00–08:00 會預設成昨天）。
  const [signedAt, setSignedAt] = useState(() => todayKey(TAIPEI_TZ));
  const [kind, setKind] = useState<"consent_to_change" | "accept_on_hire">(
    "consent_to_change",
  );
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    try {
      await recordPaperSignature(versionId, {
        employeeId,
        kind,
        signedAt: new Date(`${signedAt}T00:00:00.000Z`).toISOString(),
        note: note.trim() || undefined,
      });
      setNote("");
      onDone("已登錄紙本簽署");
    } catch (err) {
      onError(err instanceof Error ? err.message : "登錄失敗");
    } finally {
      setBusy(false);
    }
  }

  return (
    <CollapsibleCard
      title="登錄紙本簽署"
      hint={
        <>
          簽署日期請填<strong>實際簽名那天</strong>，不是公告日期。
          傳閱單頂上印的是公告日，補簽者何時簽那張紙看不出來；
          而不利益變更需要證明「每個人何時同意」。
        </>
      }
    >
      <form onSubmit={onSubmit} className="space-y-4">
        <div className="grid gap-4 md:grid-cols-3">
          <div>
            <label className={labelCls} htmlFor="sig-emp">
              員工
            </label>
            <EmployeeCombobox
              id="sig-emp"
              // 補登簽署：在職者＋實際簽署日當天仍在職的離職者（標「已離職」）。
              options={employedInPeriod(employees, signedAt, signedAt, [employeeId]).map((e) => ({ id: e.id, label: e.name, searchText: `${(e as { emp_no?: string | null }).emp_no ?? ""} ${e.name}`, note: employeeStatusNote(e) }))}
              value={employeeId}
              onChange={setEmployeeId}
              required
              emptyLabel="請選擇"
            />
          </div>
          <div>
            <label className={labelCls} htmlFor="sig-date">
              實際簽署日
            </label>
            <input
              id="sig-date"
              type="date"
              value={signedAt}
              onChange={(e) => setSignedAt(e.target.value)}
              required
              className={inputCls}
            />
          </div>
          <div>
            <label className={labelCls} htmlFor="sig-kind">
              簽名性質
            </label>
            <select
              id="sig-kind"
              value={kind}
              onChange={(e) =>
                setKind(e.target.value as "consent_to_change" | "accept_on_hire")
              }
              className={inputCls}
            >
              <option value="consent_to_change">同意變更（在職員工）</option>
              <option value="accept_on_hire">到職接受（新進人員）</option>
            </select>
          </div>
        </div>
        <div>
          <label className={labelCls} htmlFor="sig-note">
            備註（選填）
          </label>
          <input
            id="sig-note"
            value={note}
            onChange={(e) => setNote(e.target.value)}
            maxLength={250}
            className={inputCls}
          />
        </div>
        <PrimaryButton type="submit" disabled={busy || !employeeId}>
          {busy ? "登錄中…" : "登錄簽署"}
        </PrimaryButton>
      </form>
    </CollapsibleCard>
  );
}

function SheetUploader({
  versionId,
  busy,
  setBusy,
  onDone,
  onError,
}: {
  versionId: string;
  busy: boolean;
  setBusy: (b: boolean) => void;
  onDone: (msg: string) => void;
  onError: (msg: string) => void;
}) {
  const [file, setFile] = useState<File | null>(null);
  const [note, setNote] = useState("");
  const [employeeVisible, setEmployeeVisible] = useState(true);
  // file input 是不受控的（值在 DOM 裡、不在 state），要清掉選好的檔案得直接動 DOM，所以留一個 ref。
  const fileInputRef = useRef<HTMLInputElement>(null);
  // 「＋ 新增一份掃描檔」預設收起（比照員工詳細資料的學歷／證照）。收合只是 hidden、不卸載：
  // file input 是不受控的，卸載會讓選好的檔案從畫面消失、但 file state 還在，變成看不到卻能送出。
  const [open, setOpen] = useState(false);
  const panelId = useId();

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!file) return;
    setBusy(true);
    try {
      const res = await uploadSignatureSheet(versionId, file, note.trim() || undefined, employeeVisible);
      setFile(null);
      setNote("");
      // 只清 state 的話，input 仍顯示舊檔名、按鈕卻因 file 為空變 disabled，看起來像壞掉；input 也要一併重設。
      // 失敗（catch）不重設：已選的檔案留著，方便直接重試。
      if (fileInputRef.current) fileInputRef.current.value = "";
      onDone(`已上傳第 ${res.sheetNo} 份掃描檔`);
    } catch (err) {
      onError(err instanceof Error ? err.message : "上傳失敗");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="border-t border-gray-200 pt-4">
      <Button variant="secondary" size="sm"
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        aria-controls={panelId}>
        {open ? "收合" : "＋ 新增一份掃描檔"}
      </Button>
      <div id={panelId} hidden={!open} className="mt-3">
        <form onSubmit={onSubmit} className="space-y-3 rounded-xl bg-slate-50 p-3">
          <div className="grid gap-4 md:grid-cols-2">
            <div>
              <label className={labelCls} htmlFor="sheet-file">
                掃描檔
              </label>
              <input
                ref={fileInputRef}
                id="sheet-file"
                type="file"
                accept="image/*,application/pdf"
                onChange={(e) => setFile(e.target.files?.[0] ?? null)}
                className="w-full text-sm"
              />
            </div>
            <div>
              <label className={labelCls} htmlFor="sheet-note">
                說明（例：補入 3 位新進同仁簽名）
              </label>
              <input
                id="sheet-note"
                value={note}
                onChange={(e) => setNote(e.target.value)}
                maxLength={250}
                className={inputCls}
              />
            </div>
          </div>
          <label className="flex items-center gap-2 text-sm text-gray-700">
            <input type="checkbox" checked={employeeVisible} onChange={(e) => setEmployeeVisible(e.target.checked)} />
            開放員工在公告頁查看這份掃描檔（上面有大家的簽名）
          </label>
          <PrimaryButton type="submit" disabled={busy || !file}>
            {busy ? "上傳中…" : "新增一份掃描檔"}
          </PrimaryButton>
        </form>
      </div>
    </div>
  );
}

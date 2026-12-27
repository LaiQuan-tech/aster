"use client";

/**
 * ESS「我的資料」健保眷屬卡（2026-12-27）：員工自己新增／退保眷屬，
 * 薪資結算依加保／退保日逐月自動計入健保自付額（上限 3 口）。
 * 手機優先：欄位直式排列、按鈕滿寬、觸控目標 ≥44px。
 */
import { useEffect, useState, type FormEvent } from "react";
import { Button, Card, InlineError } from "@/components/ess-ui";
import { apiErrorMessage } from "@/lib/api-client";
import {
  addMyNhiDependent,
  buildMyNhiDependentBody,
  deleteMyNhiDependent,
  getMyNhiDependents,
  myNhiEnrollmentLabel,
  myNhiSaveNotices,
  myNhiSummary,
  patchMyNhiDependent,
  type MyNhiDependentsView,
} from "@/lib/my-nhi-dependents";

const input =
  "min-h-11 w-full rounded-md border border-gray-300 px-3 py-2 text-base focus:border-gray-400 focus:outline-none";
const label = "mb-1 block text-xs font-medium text-gray-500";

const emptyDraft = { name: "", relationship: "", idNumber: "", enrolledFrom: "", enrolledTo: "", note: "" };

export function MyNhiDependentsCard() {
  const [view, setView] = useState<MyNhiDependentsView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [showForm, setShowForm] = useState(false);
  const [draft, setDraft] = useState(emptyDraft);
  const [busy, setBusy] = useState(false);
  const [retireId, setRetireId] = useState<string | null>(null);
  const [retireDate, setRetireDate] = useState("");
  const [noteId, setNoteId] = useState<string | null>(null);
  const [noteText, setNoteText] = useState("");

  useEffect(() => {
    getMyNhiDependents()
      .then(setView)
      .catch((err) => setError(apiErrorMessage(err, "載入健保眷屬失敗")));
  }, []);

  function applyResult(next: MyNhiDependentsView, done: string) {
    setView(next);
    const notices = myNhiSaveNotices(next);
    setMsg([done, ...notices].join("；"));
    setError(null);
  }

  async function onAdd(e: FormEvent) {
    e.preventDefault();
    const built = buildMyNhiDependentBody(draft);
    if (!built.ok) {
      setError(built.error);
      return;
    }
    setBusy(true);
    try {
      const next = await addMyNhiDependent(built.body);
      applyResult(next, "已新增眷屬，健保費會從加保當月起計入薪資明細");
      setDraft(emptyDraft);
      setShowForm(false);
    } catch (err) {
      setError(apiErrorMessage(err, "新增眷屬失敗"));
    } finally {
      setBusy(false);
    }
  }

  async function onRetire(id: string) {
    if (!retireDate) {
      setError("請選擇退保日");
      return;
    }
    setBusy(true);
    try {
      const next = await patchMyNhiDependent(id, { enrolledTo: retireDate });
      applyResult(next, "已設定退保日，退保當月起不再計入健保費（月底最後一日退保則當月照計）");
      setRetireId(null);
      setRetireDate("");
    } catch (err) {
      setError(apiErrorMessage(err, "設定退保日失敗"));
    } finally {
      setBusy(false);
    }
  }

  async function onSaveNote(id: string) {
    setBusy(true);
    try {
      applyResult(await patchMyNhiDependent(id, { note: noteText.trim() || null }), "已儲存備註");
      setNoteId(null);
    } catch (err) {
      setError(apiErrorMessage(err, "儲存備註失敗"));
    } finally {
      setBusy(false);
    }
  }

  async function onDelete(id: string, name: string) {
    if (!window.confirm(`確定刪除眷屬「${name}」？刪除後薪資結算不再計入這一口；只是退保的話，建議改用「退保」保留紀錄。`)) return;
    setBusy(true);
    try {
      const next = await deleteMyNhiDependent(id);
      applyResult(next, "已刪除眷屬");
    } catch (err) {
      setError(apiErrorMessage(err, "刪除眷屬失敗"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card title="健保眷屬">
      <p className="mb-3 text-sm text-gray-500">
        眷屬掛在你的健保下，保費會自動計入每月薪資明細（每口同本人自付額，計費上限 3 口）。
      </p>
      {error && <InlineError className="mb-3">{error}</InlineError>}
      {msg && (
        <p className="mb-3 text-sm text-green-700" role="status">
          {msg}
        </p>
      )}
      {!view && !error && <p className="text-sm text-gray-400">載入中…</p>}
      {view && (
        <>
          <p className="mb-3 text-sm text-gray-700">{myNhiSummary(view)}</p>
          {!view.enrollmentDatesAvailable && (
            <p className="mb-3 text-sm text-amber-700">加保／退保日功能待系統套用更新，目前新增的眷屬會直接計入本月健保費。</p>
          )}
          <ul className="divide-y divide-gray-100">
            {view.dependents.map((d) => (
              <li key={d.id} className="py-3 text-sm">
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <span>
                    <span className="font-medium text-gray-800">{d.name}</span>
                    {d.relationship && <span className="ml-2 text-gray-500">{d.relationship}</span>}
                    <span className="ml-2 text-xs text-gray-400">{myNhiEnrollmentLabel(d)}</span>
                  </span>
                  <span className="flex gap-2">
                    {view.noteAvailable && (
                      <button
                        type="button"
                        className="min-h-11 px-2 text-sm font-medium text-gray-600"
                        aria-expanded={noteId === d.id}
                        onClick={() => {
                          setNoteId(noteId === d.id ? null : d.id);
                          setNoteText(d.note ?? "");
                        }}
                      >
                        備註
                      </button>
                    )}
                    {!d.enrolled_to && (
                      <button
                        type="button"
                        className="min-h-11 px-2 text-sm font-medium"
                        style={{ color: "var(--brand)" }}
                        onClick={() => {
                          setRetireId(retireId === d.id ? null : d.id);
                          setRetireDate("");
                        }}
                      >
                        退保
                      </button>
                    )}
                    <button
                      type="button"
                      className="min-h-11 px-2 text-sm text-red-600"
                      disabled={busy}
                      onClick={() => void onDelete(d.id, d.name)}
                    >
                      刪除
                    </button>
                  </span>
                </div>
                {d.note && noteId !== d.id && <p className="mt-1 whitespace-pre-wrap break-words text-gray-600">備註：{d.note}</p>}
                {noteId === d.id && (
                  <div className="mt-2 flex flex-col gap-2 sm:flex-row sm:items-end">
                    <div className="flex-1">
                      <label className={label} htmlFor={`note-${d.id}`}>
                        備註
                      </label>
                      <input
                        id={`note-${d.id}`}
                        className={input}
                        maxLength={200}
                        value={noteText}
                        onChange={(e) => setNoteText(e.target.value)}
                      />
                    </div>
                    <Button loading={busy} onClick={() => void onSaveNote(d.id)}>
                      儲存備註
                    </Button>
                  </div>
                )}
                {retireId === d.id && (
                  <div className="mt-2 flex flex-col gap-2 sm:flex-row sm:items-end">
                    <div className="flex-1">
                      <label className={label} htmlFor={`retire-${d.id}`}>
                        退保日
                      </label>
                      <input
                        id={`retire-${d.id}`}
                        type="date"
                        className={input}
                        value={retireDate}
                        onChange={(e) => setRetireDate(e.target.value)}
                      />
                    </div>
                    <Button loading={busy} onClick={() => void onRetire(d.id)}>
                      確認退保
                    </Button>
                  </div>
                )}
              </li>
            ))}
            {view.dependents.length === 0 && <li className="py-2 text-sm text-gray-400">尚無健保眷屬</li>}
          </ul>
          {showForm ? (
            <form onSubmit={onAdd} className="mt-4 space-y-3 rounded-lg bg-gray-50 p-4">
              <div>
                <label className={label} htmlFor="nhi-name">
                  眷屬姓名
                </label>
                <input
                  id="nhi-name"
                  className={input}
                  value={draft.name}
                  onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                  required
                />
              </div>
              <div>
                <label className={label} htmlFor="nhi-relationship">
                  關係（例：配偶、子、女、父、母）
                </label>
                <input
                  id="nhi-relationship"
                  className={input}
                  value={draft.relationship}
                  onChange={(e) => setDraft({ ...draft, relationship: e.target.value })}
                />
              </div>
              <div>
                <label className={label} htmlFor="nhi-id-number">
                  身分證字號（選填）
                </label>
                <input
                  id="nhi-id-number"
                  className={input}
                  value={draft.idNumber}
                  onChange={(e) => setDraft({ ...draft, idNumber: e.target.value })}
                />
              </div>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div>
                  <label className={label} htmlFor="nhi-from">
                    加保日（留空＝本月起計）
                  </label>
                  <input
                    id="nhi-from"
                    type="date"
                    className={input}
                    value={draft.enrolledFrom}
                    onChange={(e) => setDraft({ ...draft, enrolledFrom: e.target.value })}
                  />
                </div>
                <div>
                  <label className={label} htmlFor="nhi-to">
                    退保日（選填）
                  </label>
                  <input
                    id="nhi-to"
                    type="date"
                    className={input}
                    value={draft.enrolledTo}
                    onChange={(e) => setDraft({ ...draft, enrolledTo: e.target.value })}
                  />
                </div>
              </div>
              {view.noteAvailable && (
                <div>
                  <label className={label} htmlFor="nhi-note">
                    備註（選填）
                  </label>
                  <input
                    id="nhi-note"
                    className={input}
                    maxLength={200}
                    placeholder="例如：領有身心障礙證明、已在別家公司加保"
                    value={draft.note}
                    onChange={(e) => setDraft({ ...draft, note: e.target.value })}
                  />
                </div>
              )}
              <div className="flex flex-col gap-2 sm:flex-row">
                <Button type="submit" loading={busy} block>
                  新增眷屬
                </Button>
                <Button type="button" variant="secondary" block onClick={() => setShowForm(false)}>
                  取消
                </Button>
              </div>
            </form>
          ) : (
            <Button className="mt-4" block onClick={() => setShowForm(true)}>
              ＋ 新增健保眷屬
            </Button>
          )}
        </>
      )}
    </Card>
  );
}

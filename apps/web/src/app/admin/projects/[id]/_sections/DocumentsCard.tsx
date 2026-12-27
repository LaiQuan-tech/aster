"use client";

import { useEffect, useState, type RefObject } from "react";
import { Card, Empty } from "@/components/admin-ui";
import { apiErrorMessage } from "@/lib/api-client";
import { ProjectDocLink } from "@/components/ProjectDocLink";
import {
  getDeletedProjectDocuments,
  restoreProjectDocument,
  uploadProjectDocument,
  type DeletedProjectDocument,
  type ProjectDocument,
} from "@/lib/projects-api";
import type { Setter } from "./shared";

interface DocumentsCardProps {
  projectId: string;
  fileRef: RefObject<HTMLInputElement | null>;
  /** 只列專案層級的文件；有效合約的掃描檔跟著合約列顯示（見 ContractsCard）。 */
  projectLevelDocs: ProjectDocument[];
  /** 看得到合約掃描檔的人（HR／老闆／該案 lead／經理與主辦成員）才會在這裡看到「作廢合約的掃描檔」。 */
  canSeeContractDocs: boolean;
  removeDoc: (doc: ProjectDocument) => Promise<void>;
  setError: Setter<string | null>;
  load: () => Promise<void>;
}

/**
 * 專案文件（知識庫，全公司可下載）：上傳／列表／刪除。
 * 一般專案文件不限檔案類型（docx／xlsx／dwg／zip 都收，單檔 10 MB 以內），但不收執行檔與腳本
 * （exe／bat／sh／js／apk…，2026-10-11；選到會直接顯示說明，後端也會擋）；合約掃描檔不在這裡上傳，
 * 也不受全公司可下載的規則：只有該案經理、承辦、HR 與老闆看得到（在「合約與報價單」各列上傳，只收 PDF 與圖片）。
 */
export function DocumentsCard({ projectId, fileRef, projectLevelDocs, canSeeContractDocs, removeDoc, setError, load }: DocumentsCardProps) {
  async function onUpload(file: File | undefined) {
    if (!file) return;
    setError(null);
    try {
      await uploadProjectDocument(projectId, file);
      if (fileRef.current) fileRef.current.value = "";
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "上傳失敗");
    }
  }

  return (
    <Card>
      <h2 className="mb-1 text-sm font-semibold text-gray-700">專案文件（全公司可下載）</h2>
      <p className="mb-3 text-xs text-gray-400">
        單檔 10 MB 以內，不收執行檔與腳本（.exe、.bat、.sh、.js）。合約掃描檔請到上方「合約與報價單」各列上傳。
      </p>
      <input
        ref={fileRef}
        type="file"
        className="mb-3 block text-sm"
        onChange={(e) => onUpload(e.target.files?.[0])}
      />
      {projectLevelDocs.length === 0 ? (
        <Empty>尚無文件</Empty>
      ) : (
        <ul className="divide-y">
          {projectLevelDocs.map((doc) => (
            <li key={doc.id} className="flex items-center justify-between py-2 text-sm">
              <div className="min-w-0">
                <ProjectDocLink projectId={projectId} doc={doc} onError={setError} />
                <span className="ml-2 text-xs text-gray-400">{Math.round(doc.sizeBytes / 1024)} KB</span>
                {canSeeContractDocs && doc.contractId && <span className="ml-2 rounded bg-gray-100 px-1.5 py-0.5 text-xs text-gray-500">作廢合約的掃描檔（僅限有權者）</span>}
              </div>
              <button onClick={() => removeDoc(doc)} className="text-xs text-red-600 hover:underline">刪除</button>
            </li>
          ))}
        </ul>
      )}
      <DeletedDocuments projectId={projectId} setError={setError} onRestored={load} version={projectLevelDocs} />
    </Card>
  );
}

/** 已刪除的檔案（含合約掃描檔，只列看得到的人）：展開才載入，可還原。 */
function DeletedDocuments({ projectId, setError, onRestored, version }: {
  projectId: string;
  setError: Setter<string | null>;
  onRestored: () => Promise<void>;
  /** 文件列表換新時重新載入（剛刪掉的要馬上出現在這裡）。 */
  version: unknown;
}) {
  const [open, setOpen] = useState(false);
  const [docs, setDocs] = useState<DeletedProjectDocument[] | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    let alive = true;
    getDeletedProjectDocuments(projectId)
      .then((r) => { if (alive) setDocs(r.documents); })
      .catch((err) => {
        if (!alive) return;
        setDocs([]);
        setError(apiErrorMessage(err, "已刪除的檔案載入失敗"));
      });
    return () => { alive = false; };
  }, [open, projectId, version, setError]);

  async function restore(doc: DeletedProjectDocument) {
    setBusyId(doc.id);
    setError(null);
    try {
      await restoreProjectDocument(projectId, doc.id);
      await onRestored();
      setDocs((list) => list?.filter((d) => d.id !== doc.id) ?? null);
    } catch (err) {
      setError(apiErrorMessage(err, "還原失敗"));
    } finally {
      setBusyId(null);
    }
  }

  return (
    <div className="mt-3 border-t border-gray-100 pt-3">
      <button type="button" className="text-xs text-gray-500 hover:underline" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        {open ? "收起已刪除的檔案" : "已刪除的檔案（可還原）"}
      </button>
      {open && (docs === null ? (
        <p className="mt-2 text-xs text-gray-400">載入中…</p>
      ) : docs.length === 0 ? (
        <p className="mt-2 text-xs text-gray-400">沒有已刪除的檔案</p>
      ) : (
        <ul className="mt-2 divide-y">
          {docs.map((doc) => (
            <li key={doc.id} className="flex flex-wrap items-center justify-between gap-2 py-2 text-xs text-gray-500">
              <span className="min-w-0">
                <span className="text-gray-700">{doc.fileName}</span>
                {doc.contractId && <span className="ml-2 rounded bg-gray-100 px-1.5 py-0.5">合約掃描檔</span>}
                <span className="ml-2">
                  {new Date(doc.deletedAt).toLocaleDateString("zh-TW")} {doc.deletedByName ?? ""} 刪除
                  {doc.retainUntil ? `，保留至 ${doc.retainUntil}` : ""}
                </span>
              </span>
              <button type="button" disabled={busyId !== null} onClick={() => restore(doc)} className="text-gray-700 hover:underline disabled:opacity-50">
                {busyId === doc.id ? "還原中…" : "還原"}
              </button>
            </li>
          ))}
        </ul>
      ))}
    </div>
  );
}

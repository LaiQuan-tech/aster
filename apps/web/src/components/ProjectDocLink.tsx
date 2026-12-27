"use client";

import { useState } from "react";
import { apiErrorMessage } from "@/lib/api-client";
import { openProjectDocument, type ProjectDocument } from "@/lib/projects-api";

/**
 * 專案文件的檔名連結。一般文件：列表已附簽名網址，直接開。
 * 合約掃描檔：列表不給網址，點「開啟／下載」時才向後端取一次性短效網址，並留下「誰、何時、開啟或下載」紀錄。
 */
export function ProjectDocLink({ projectId, doc, onError, className = "font-medium" }: {
  projectId: string;
  doc: ProjectDocument;
  onError: (message: string) => void;
  className?: string;
}) {
  const [busy, setBusy] = useState(false);
  const title = `${Math.round(doc.sizeBytes / 1024)} KB`;
  if (!doc.contractId) {
    return (
      <a href={doc.url ?? "#"} target="_blank" rel="noreferrer" className={className} style={{ color: "var(--brand)" }} title={title}>
        {doc.fileName}
      </a>
    );
  }
  async function go(mode: "open" | "download") {
    if (busy) return;
    setBusy(true);
    try {
      await openProjectDocument(projectId, doc.id, mode);
    } catch (err) {
      onError(apiErrorMessage(err, "開啟失敗"));
    } finally {
      setBusy(false);
    }
  }
  return (
    <span className="inline-flex items-center gap-1.5">
      <button type="button" disabled={busy} onClick={() => go("open")} className={`${className} text-left hover:underline`} style={{ color: "var(--brand)" }} title={`${title}（開啟會留下紀錄）`}>
        {doc.fileName}
      </button>
      <button type="button" disabled={busy} onClick={() => go("download")} className="text-xs text-gray-400 hover:text-gray-700 hover:underline" title="下載會留下紀錄">
        下載
      </button>
    </span>
  );
}

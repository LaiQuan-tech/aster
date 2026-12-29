"use client";

/** 打卡宣導「已按知道了」的名單：點開才讀，先列目前這份內容，改版前按的另外收著。只有 HR／平台管理員讀得到（API 把關）。 */
import { apiErrorMessage } from "@/lib/api-client";
import { useState } from "react";
import { ErrorText } from "@/components/admin-ui";
import { getPunchNoticeAcks, type PunchNoticeAck } from "@/lib/admin-api";
import { fmtLocaleDateTime } from "@/lib/ess-format";
import { splitNoticeAcks } from "@/lib/punch-settings";

function AckList({ rows }: { rows: readonly PunchNoticeAck[] }) {
  return (
    <ul className="mt-2 divide-y divide-gray-100 text-sm text-gray-700">
      {rows.map((a) => (
        <li key={`${a.employeeId}-${a.version}`} className="flex flex-wrap justify-between gap-x-3 py-1.5">
          <span>{a.employeeName ?? "（已移除的員工）"}</span>
          <span className="text-xs text-gray-500">
            {fmtLocaleDateTime(a.acknowledgedAt)}
            {a.dismissedAt ? "・不再提示" : ""}
          </span>
        </li>
      ))}
    </ul>
  );
}

export function PunchNoticeAcks() {
  const [data, setData] = useState<{ current: PunchNoticeAck[]; older: PunchNoticeAck[] } | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function load() {
    setError(null);
    try {
      const res = await getPunchNoticeAcks();
      setData(splitNoticeAcks(res.acks, res.currentVersion));
    } catch (err) {
      setError(apiErrorMessage(err, "名單載入失敗"));
    }
  }

  return (
    <details onToggle={(e) => e.currentTarget.open && void load()}>
      <summary className="cursor-pointer text-sm text-gray-700">已按「知道了」的名單{data ? `（${data.current.length} 人）` : ""}</summary>
      {error ? (
        <ErrorText>{error}</ErrorText>
      ) : !data ? (
        <p className="mt-2 text-sm text-gray-500">載入中…</p>
      ) : (
        <>
          {data.current.length > 0 ? <AckList rows={data.current} /> : <p className="mt-2 text-sm text-gray-500">目前這份宣導還沒有人按。</p>}
          {data.older.length > 0 && (
            <details className="mt-2">
              <summary className="cursor-pointer text-xs text-gray-500">以前版本的紀錄（{data.older.length} 筆）</summary>
              <AckList rows={data.older} />
            </details>
          )}
        </>
      )}
    </details>
  );
}

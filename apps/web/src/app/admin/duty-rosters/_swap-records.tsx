"use client";

import { apiErrorMessage } from "@/lib/api-client";
import { useEffect, useState } from "react";
import { Card, Empty } from "@/components/admin-ui";
import { DUTY_LABEL } from "@/lib/people-extras-api";
import {
  SWAP_MODE_LABEL,
  SWAP_STATUS_LABEL,
  listDutySwapsAdmin,
  type DutySwap,
} from "@/lib/duty-swap-api";

/**
 * 換班紀錄（sql/0206）——後台排班頁下方，管理員看員工自己換班的結果。
 * 待處理的排在紀錄裡標「待回覆」；完整異動另有稽核紀錄（duty_swap_requests）。
 * sql/0206 未套用時顯示待套用提示，不影響上方排班表。
 */
export function DutySwapRecords() {
  const [state, setState] = useState<{ ready: boolean; swaps: DutySwap[]; message?: string } | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    listDutySwapsAdmin()
      .then((res) => {
        if (active) setState(res);
      })
      .catch((err) => {
        if (active) setError(apiErrorMessage(err, "載入換班紀錄失敗"));
      });
    return () => {
      active = false;
    };
  }, []);

  return (
    <Card>
      <h2 className="text-sm font-medium text-gray-500">換班紀錄（員工手機端）</h2>
      <p className="mt-1 text-xs text-gray-400">
        員工在手機端互換日期、請同事代班或開放認領；對方同意後排班自動更新。最近 100 筆。
      </p>
      {error ? (
        <p className="mt-3 text-sm text-red-600">{error}</p>
      ) : state === null ? (
        <Empty>載入中…</Empty>
      ) : !state.ready ? (
        <p className="mt-3 text-sm text-amber-700">{state.message ?? "換班功能待套用資料庫更新（sql/0206）。"}</p>
      ) : state.swaps.length === 0 ? (
        <Empty>還沒有換班紀錄</Empty>
      ) : (
        <div className="mt-3 overflow-x-auto">
          <table className="w-full min-w-[640px] text-sm">
            <thead>
              <tr className="border-b border-gray-200 text-left text-xs text-gray-500">
                <th className="py-2 pr-3">日期</th>
                <th className="py-2 pr-3">職務</th>
                <th className="py-2 pr-3">方式</th>
                <th className="py-2 pr-3">申請人</th>
                <th className="py-2 pr-3">對方／接班</th>
                <th className="py-2 pr-3">狀態</th>
                <th className="py-2">提出時間</th>
              </tr>
            </thead>
            <tbody>
              {state.swaps.map((swap) => (
                <tr key={swap.id} className="border-b border-gray-100 text-gray-800">
                  <td className="py-2 pr-3 whitespace-nowrap">
                    {swap.work_date}
                    {swap.target_work_date ? ` ↔ ${swap.target_work_date}` : ""}
                  </td>
                  <td className="py-2 pr-3">{DUTY_LABEL[swap.duty_type]}</td>
                  <td className="py-2 pr-3 whitespace-nowrap">{SWAP_MODE_LABEL[swap.mode]}</td>
                  <td className="py-2 pr-3">{swap.requesterName ?? "—"}</td>
                  <td className="py-2 pr-3">{swap.acceptedByName ?? swap.counterpartName ?? "（開放認領）"}</td>
                  <td className="py-2 pr-3 whitespace-nowrap">
                    <span
                      className={
                        swap.effective_status === "accepted"
                          ? "text-green-700"
                          : swap.effective_status === "pending"
                            ? "text-amber-700"
                            : "text-gray-500"
                      }
                    >
                      {SWAP_STATUS_LABEL[swap.effective_status]}
                    </span>
                  </td>
                  <td className="py-2 whitespace-nowrap text-gray-500">
                    {swap.created_at.slice(0, 16).replace("T", " ")}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
}

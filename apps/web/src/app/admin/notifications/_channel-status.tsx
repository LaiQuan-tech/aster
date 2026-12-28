"use client";

import { apiErrorMessage } from "@/lib/api-client";
import { useEffect, useState } from "react";
import { Card } from "@/components/admin-ui";
import {
  channelStateText,
  getNotificationChannelStatus,
  punchReminderText,
  type NotificationChannelStatus,
} from "@/lib/notification-channel-status";

/**
 * 通知管道狀態卡（2026-12-27）：加班／請假簽核通知與未打卡提醒，到底會不會真的
 * 寄 Email／推 LINE。資料來自 GET /notifications/channel-status（只回有沒有設定）。
 */
export function NotificationChannelStatusCard() {
  const [status, setStatus] = useState<NotificationChannelStatus | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    getNotificationChannelStatus()
      .then((s) => active && setStatus(s))
      .catch((err: unknown) => active && setError(apiErrorMessage(err, "載入通知管道狀態失敗")));
    return () => {
      active = false;
    };
  }, []);

  const rows: Array<[string, string]> = status
    ? [
        ["站內通知", "會送（申請送出即通知簽核人）"],
        ["簽核通知 Email", channelStateText(status.approval.email)],
        ["簽核通知 LINE", channelStateText(status.approval.line)],
        ["未打卡提醒", punchReminderText(status.punchReminders)],
      ]
    : [];

  return (
    <Card>
      <h2 className="text-base font-semibold text-gray-900">通知管道狀態</h2>
      <p className="mt-1 text-sm text-gray-500">
        加班、請假等申請送出後會通知簽核人；下表是目前實際會走的管道。未打卡提醒的時間與管道在「模組設定」調整。
      </p>
      {error ? (
        <p className="mt-3 text-sm text-red-600">{error}</p>
      ) : !status ? (
        <p className="mt-3 text-sm text-gray-500">載入中…</p>
      ) : (
        <>
          <dl className="mt-3 grid gap-2 text-sm sm:grid-cols-2">
            {rows.map(([label, text]) => (
              <div key={label} className="rounded-lg bg-gray-50 px-3 py-2">
                <dt className="font-medium text-gray-700">{label}</dt>
                <dd className="mt-0.5 text-gray-600">{text}</dd>
              </div>
            ))}
          </dl>
          {status.warnings.length > 0 && (
            <ul className="mt-3 list-disc space-y-1 pl-5 text-sm text-amber-700">
              {status.warnings.map((w) => (
                <li key={w}>{w}</li>
              ))}
            </ul>
          )}
        </>
      )}
    </Card>
  );
}

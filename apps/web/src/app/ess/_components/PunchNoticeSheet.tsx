"use client";

/**
 * 打卡成功後的宣導（2026-12-24）：忘打卡認定原則、加班需申請。打卡已經完成才出現，任何失敗都只關掉視窗。
 * 「我知道了」＝留存已告知；「不再提示」＝這一版不再出現（後台改文字後會再提示一次）。
 */
import { useState } from "react";
import { BottomSheet, Button } from "@/components/ess-ui";
import { ackPunchNotice, type PunchNoticeInfo } from "@/lib/ess-api";

export function PunchNoticeSheet({ notice, onClose }: { notice: PunchNoticeInfo | null; onClose: () => void }) {
  const [busy, setBusy] = useState(false);

  async function ack(dismiss: boolean) {
    if (!notice?.version || busy) return onClose();
    setBusy(true);
    try {
      await ackPunchNotice(notice.version, dismiss);
    } catch (err) {
      console.warn("[打卡提醒] 記錄失敗，下次打卡會再顯示", err);
    } finally {
      setBusy(false);
      onClose();
    }
  }

  return (
    <BottomSheet
      open={!!notice}
      onClose={onClose}
      title={notice?.title ?? "提醒"}
      footer={
        <div className="grid grid-cols-2 gap-3">
          <Button variant="secondary" disabled={busy} onClick={() => void ack(true)}>
            不再提示
          </Button>
          <Button disabled={busy} onClick={() => void ack(false)}>
            我知道了
          </Button>
        </div>
      }
    >
      <p className="whitespace-pre-line text-base leading-relaxed text-gray-700 sm:text-sm">{notice?.body}</p>
    </BottomSheet>
  );
}

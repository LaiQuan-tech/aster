"use client";

/**
 * LINE 通知綁定（2026-12-24）：產生一次性綁定碼 → 員工加官方帳號好友、把碼傳過去 → 後端驗證後綁到本人。
 * 只在 GET /me/line-binding 回 available 時由外層畫出來。
 */
import { useState } from "react";
import { Button } from "@/components/ess-ui";
import { createLineBindCode, getLineBinding, removeLineBinding, type LineBindingStatus } from "@/lib/ess-api";
import { fmtHm } from "@/lib/ess-format";

export function LineBindingBlock({ status, onChange }: { status: LineBindingStatus; onChange: (next: LineBindingStatus) => void }) {
  const [code, setCode] = useState<{ code: string; expiresAt: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function run(action: () => Promise<void>, fallback: string) {
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (err) {
      const statusCode = (err as { status?: number } | null)?.status;
      setError(statusCode === 429 ? "操作太頻繁，請稍後再試" : fallback);
    } finally {
      setBusy(false);
    }
  }

  const refresh = () =>
    run(async () => {
      const next = await getLineBinding();
      if (next.bound) setCode(null);
      else setError("還沒收到綁定碼，請確認已傳給官方帳號");
      onChange(next);
    }, "查詢失敗，請稍後再試");

  return (
    <div className="mt-3 rounded-xl bg-gray-50 px-3.5 py-3 text-sm text-gray-700">
      {status.bound ? (
        <div className="flex items-center justify-between gap-3">
          <p>LINE 已綁定</p>
          <Button
            variant="ghost"
            size="md"
            disabled={busy}
            onClick={() =>
              void run(async () => {
                await removeLineBinding();
                onChange({ ...status, bound: false });
              }, "解除失敗，請稍後再試")
            }
          >
            解除綁定
          </Button>
        </div>
      ) : (
        <>
          <p>尚未綁定 LINE，綁定後才會收到 LINE 通知。</p>
          {code ? (
            <div className="mt-2 space-y-2">
              <p>
                1. {status.addFriendUrl ? (
                  <a href={status.addFriendUrl} target="_blank" rel="noreferrer" className="underline">
                    加公司官方帳號好友
                  </a>
                ) : (
                  "加公司官方帳號好友"
                )}
              </p>
              <p>2. 把這組綁定碼傳給官方帳號（一對一聊天，不要傳到群組）：</p>
              <p className="select-all text-center font-mono text-lg font-semibold tracking-wider">{code.code}</p>
              <p className="text-xs text-gray-500">{fmtHm(code.expiresAt)} 前有效，只能用一次，請勿給別人。</p>
              <Button variant="secondary" size="md" block disabled={busy} onClick={() => void refresh()}>
                我已傳送，重新整理
              </Button>
            </div>
          ) : (
            <Button
              variant="secondary"
              size="md"
              className="mt-2"
              disabled={busy}
              onClick={() => void run(async () => setCode(await createLineBindCode()), "產生綁定碼失敗，請稍後再試")}
            >
              產生綁定碼
            </Button>
          )}
        </>
      )}
      {error && <p className="mt-2 text-red-600">{error}</p>}
    </div>
  );
}

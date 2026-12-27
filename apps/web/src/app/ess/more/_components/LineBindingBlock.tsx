"use client";

/**
 * LINE 通知綁定（2026-12-24）：產生一次性綁定碼 → 員工加官方帳號好友、把碼傳過去 → 後端驗證後綁到本人。
 * 一鍵綁定（2026-12-27）：按「用 LINE 綁定」→ 產碼並打開 LINE、碼已填好，按送出就完成；回到本頁自動更新。
 * 查不到官方帳號 ID（openUrl 空）或在電腦上 → 照下面的碼手動傳。
 * 只在 GET /me/line-binding 回 available 時由外層畫出來。
 */
import { useEffect, useState } from "react";
import { Button } from "@/components/ess-ui";
import { createLineBindCode, getLineBinding, removeLineBinding, type LineBindCode, type LineBindingStatus } from "@/lib/ess-api";
import { fmtHm } from "@/lib/ess-format";

export function LineBindingBlock({ status, onChange }: { status: LineBindingStatus; onChange: (next: LineBindingStatus) => void }) {
  const [code, setCode] = useState<LineBindCode | null>(null);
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

  // 從 LINE 回來就自動查一次；還沒綁到不出錯誤訊息（可能只是切個 App）。
  useEffect(() => {
    if (!code) return;
    const onVisible = () => {
      if (document.visibilityState !== "visible") return;
      getLineBinding()
        .then((next) => {
          if (!next.bound) return;
          setCode(null);
          setError(null);
          onChange(next);
        })
        .catch(() => undefined);
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [code, onChange]);

  const start = () =>
    run(async () => {
      const next = await createLineBindCode();
      setCode(next);
      if (next.openUrl) window.location.href = next.openUrl;
    }, "產生綁定碼失敗，請稍後再試");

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
              {code.openUrl && (
                <>
                  <a
                    href={code.openUrl}
                    className="flex min-h-11 items-center justify-center rounded-xl px-4 text-base font-medium text-white"
                    style={{ backgroundColor: "var(--brand)" }}
                  >
                    打開 LINE，按送出
                  </a>
                  <p className="text-xs text-gray-500">LINE 沒有打開，或用電腦操作時，請用手機照下面步驟：</p>
                </>
              )}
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
              onClick={() => void start()}
            >
              用 LINE 綁定
            </Button>
          )}
        </>
      )}
      {error && <p className="mt-2 text-red-600">{error}</p>}
    </div>
  );
}

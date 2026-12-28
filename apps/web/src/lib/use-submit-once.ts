import { useCallback, useRef, useState } from "react";

/**
 * 送出一次（2026-12-28）：連點只跑第一次、失敗把錯誤交給 onError，按鈕用 `submitting` 停用。
 * 用 ref 擋：狀態要等下一次畫面更新才會變，擋不住同一瞬間的第二次點擊。
 */
export function useSubmitOnce(onError: (err: unknown) => void) {
  const [submitting, setSubmitting] = useState(false);
  const running = useRef(false);
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;
  const submitOnce = useCallback(async (run: () => Promise<unknown>): Promise<void> => {
    if (running.current) return;
    running.current = true;
    setSubmitting(true);
    try {
      await run();
    } catch (err) {
      onErrorRef.current(err);
    } finally {
      running.current = false;
      setSubmitting(false);
    }
  }, []);
  return { submitting, submitOnce };
}

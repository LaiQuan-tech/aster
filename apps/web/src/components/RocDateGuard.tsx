"use client";

import { useEffect, useState } from "react";
import { rocDateToAd } from "@hr/rules";

/**
 * 民國年誤填防呆（2026-12-27）：全站日期欄離開時，年份是民國年（0115）就自動換成西元並提示。
 * 沒換到的（例如直接按 Enter）由 API 擋下（middleware/date-guard.ts）。
 */
export function RocDateGuard() {
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    const fix = (event: FocusEvent) => {
      const input = event.target;
      if (!(input instanceof HTMLInputElement) || input.type !== "date" || input.readOnly || input.disabled) return;
      const ad = rocDateToAd(input.value);
      if (!ad) return;
      const roc = Number(input.value.slice(0, 4));
      // 用原生 setter 再發 input 事件，React 的受控欄位才會更新。
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, ad);
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.dispatchEvent(new Event("change", { bubbles: true }));
      setNotice(`民國 ${roc} 年已換成西元 ${ad.slice(0, 4)} 年`);
    };
    document.addEventListener("focusout", fix);
    return () => document.removeEventListener("focusout", fix);
  }, []);

  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(null), 5000);
    return () => clearTimeout(timer);
  }, [notice]);

  return (
    <div role="status" className="pointer-events-none fixed inset-x-0 bottom-20 z-[100] flex justify-center px-4 md:bottom-6">
      {notice && <span className="rounded-lg bg-gray-900/90 px-4 py-2 text-sm text-white shadow-lg">{notice}</span>}
    </div>
  );
}

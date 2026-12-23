"use client";

import { useEffect } from "react";
import type { Session } from "@supabase/auth-js";
import { getMe } from "@/lib/ess-api";
import { isGoogleSession, rejectAccount, shouldRejectAccount } from "@/lib/google-login";

/** 沒有包 AuthGate 的登入後頁面（AI 授權、操作確認）用：Google 登入的人先確認是員工，不是就登出。 */
export function useRejectNonEmployee(session: Session | null): void {
  const userId = session?.user.id;
  useEffect(() => {
    if (!session || !isGoogleSession(session)) return;
    let active = true;
    getMe().catch((err) => {
      if (active && shouldRejectAccount(err, session)) void rejectAccount();
    });
    return () => {
      active = false;
    };
    // 同一個人換新 token 不必重查
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [userId]);
}

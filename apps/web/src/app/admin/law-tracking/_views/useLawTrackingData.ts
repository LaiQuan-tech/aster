"use client";

import { useEffect, useState } from "react";
import type { RuleConfig } from "@hr/rules";
import { getLeaveTypes, getRuleConfig, type LeaveType, type RuleConfigResponse } from "@/lib/admin-api";
import { apiErrorMessage } from "@/lib/api-client";

export interface LawTrackingData {
  /** 現行生效的規則（GET /rule-config：與薪資同一套選版，預設值已補齊）。 */
  rules: RuleConfig;
  version: Pick<RuleConfigResponse, "version" | "effectiveFrom" | "isDefault">;
  leaveTypes: LeaveType[];
}

/** 記假標準與算薪邏輯共用的資料：現行規則＋假別主檔（連停用的一起讀，才知道哪個法定假別被公司停用）。只讀。 */
export function useLawTrackingData(withLeaveTypes: boolean): { data: LawTrackingData | null; error: string | null } {
  const [data, setData] = useState<LawTrackingData | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    Promise.all([getRuleConfig(), withLeaveTypes ? getLeaveTypes(true) : Promise.resolve({ leaveTypes: [] as LeaveType[] })])
      .then(([rule, types]) => {
        if (!active) return;
        setData({
          rules: rule.config as unknown as RuleConfig,
          version: { version: rule.version, effectiveFrom: rule.effectiveFrom, isDefault: rule.isDefault },
          leaveTypes: types.leaveTypes,
        });
      })
      .catch((err) => active && setError(apiErrorMessage(err, "讀取失敗，請重新整理")));
    return () => {
      active = false;
    };
  }, [withLeaveTypes]);

  return { data, error };
}

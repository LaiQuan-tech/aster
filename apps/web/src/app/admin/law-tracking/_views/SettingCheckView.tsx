"use client";

import { useMemo } from "react";
import { todayTaipei } from "@/lib/employee-status";
import { buildSettingChecks } from "@/lib/law-setting-check";
import { SettingCheckContent } from "../_setting-check";
import { useLawTrackingData } from "./useLawTrackingData";

/** 法規追蹤 → 法規更新紀錄最上方的「公司設定檢查」：讀現行規則與假別主檔（唯讀），即時和法定標準比。 */
export function SettingCheckView() {
  const { data, error } = useLawTrackingData(true);
  const result = useMemo(
    () => (data ? buildSettingChecks({ rules: data.rules, leaveTypes: data.leaveTypes, today: todayTaipei(), version: data.version }) : null),
    [data],
  );
  return <SettingCheckContent result={result} error={error} />;
}

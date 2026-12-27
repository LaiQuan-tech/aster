"use client";

/**
 * 所得稅代扣設定（2026-12-27 業主決策：自動啟用、管理員可手動關閉）。
 * 預設啟用、依財政部薪資所得扣繳稅額表查表（扶養人數＝員工的所得稅扶養親屬筆數）；
 * 也可改未填免稅額申報表的 5%。關閉後薪資單不扣所得稅。存 tenants.features.payroll.incomeTax。
 */
import { useEffect, useState } from "react";
import { Card, useToast } from "@/components/admin-ui";
import { saveTenantSettings } from "@/lib/admin-api";
import { apiErrorMessage } from "@/lib/api-client";
import { getBrandingCached, invalidateBranding } from "@/lib/ess-state";
import { incomeTaxSettingsOf, withholdingTableFor } from "@hr/rules";

export function IncomeTaxCard() {
  const toast = useToast();
  const [enabled, setEnabled] = useState(true);
  const [method, setMethod] = useState<"table" | "flat5">("table");
  const [loaded, setLoaded] = useState(false);
  const [saving, setSaving] = useState(false);
  const table = withholdingTableFor(new Date().getFullYear());

  useEffect(() => {
    getBrandingCached()
      .then((b) => {
        const s = incomeTaxSettingsOf(b.features);
        setEnabled(s.enabled);
        setMethod(s.method);
      })
      .catch(() => {})
      .finally(() => setLoaded(true));
  }, []);

  async function save(nextEnabled: boolean, nextMethod: "table" | "flat5") {
    setSaving(true);
    try {
      await saveTenantSettings({ features: { payroll: { incomeTax: { enabled: nextEnabled, method: nextMethod } } } });
      invalidateBranding();
      setEnabled(nextEnabled);
      setMethod(nextMethod);
      toast.show(nextEnabled ? "所得稅代扣已啟用，下次執行薪資生效" : "所得稅代扣已關閉，下次執行薪資不扣", "success");
    } catch (err) {
      toast.show(apiErrorMessage(err, "儲存失敗"), "error");
    } finally {
      setSaving(false);
    }
  }

  return (
    <Card>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-base font-semibold text-gray-900">所得稅代扣</h2>
          <p className="mt-1 max-w-2xl text-sm text-gray-600">
            目前{enabled ? "啟用中" : "已關閉"}。
            {method === "table"
              ? `依財政部${table.label}薪資所得扣繳稅額表查表：無扶養親屬者月薪達 ${table.thresholdNoDependents.toLocaleString("zh-TW")} 元起扣，扶養人數越多起扣越高（扶養人數取員工的所得稅扶養親屬筆數）。`
              : "依未填免稅額申報表方式：全月薪資 × 5%，算出的稅額不超過 2,000 元免扣。"}
            薪資明細會列「所得稅代扣」一列；已定案的薪資單不會回頭改。
          </p>
        </div>
        <label className="flex items-center gap-2 text-sm font-medium text-gray-900">
          <input
            type="checkbox"
            className="h-5 w-5"
            checked={enabled}
            disabled={!loaded || saving}
            onChange={(e) => void save(e.target.checked, method)}
          />
          啟用代扣
        </label>
      </div>
      <div className="mt-3 flex flex-wrap gap-2" role="radiogroup" aria-label="扣繳方式">
        {([
          ["table", `查稅額表（${table.label}，有填免稅額申報表）`],
          ["flat5", "全月薪資 5%（未填申報表）"],
        ] as const).map(([value, label]) => (
          <button
            key={value}
            type="button"
            disabled={!loaded || saving || !enabled}
            onClick={() => void save(enabled, value)}
            className={`rounded-md border px-3 py-2 text-sm ${method === value ? "border-blue-600 bg-blue-50 text-blue-800" : "border-gray-300 text-gray-700"} disabled:opacity-50`}
          >
            {label}
          </button>
        ))}
      </div>
    </Card>
  );
}

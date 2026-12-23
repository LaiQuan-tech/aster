"use client";

/**
 * 設定 → 進階功能 →「協力技師科別」：專案申請單的技師欄位與年度總表的科別欄依這份清單產生
 * （project_settings.disciplines，HR 限定，後端 PUT /project-settings 另外擋）。
 * 下包的「專業科目」是另一份清單，在 選項清單 → 下包專業科目。
 */
import { useEffect, useState } from "react";
import Link from "next/link";
import { Button, Card, ErrorText, InlineError, PrimaryButton, Skeleton, inputCls } from "@/components/admin-ui";
import { apiErrorMessage } from "@/lib/api-client";
import { getProjectSettings, updateProjectSettings } from "@/lib/projects-api";
import { TECHNICIAN_DISCIPLINE_LABEL_MAX, TECHNICIAN_DISCIPLINE_MAX, normalizeTechnicianDisciplines } from "@/lib/technician-disciplines";

export function TechnicianDisciplinesCard() {
  const [rows, setRows] = useState<string[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    let active = true;
    getProjectSettings()
      .then((res) => active && setRows(res.settings.disciplines ?? []))
      .catch((err) => active && setLoadError(apiErrorMessage(err, "載入失敗")));
    return () => {
      active = false;
    };
  }, []);

  if (loadError) return <InlineError>協力技師科別載入失敗：{loadError}</InlineError>;
  if (!rows) return <Skeleton className="h-32" />;

  function change(next: string[]) {
    setRows(next);
    setSaved(false);
    setError(null);
  }

  async function save() {
    const checked = normalizeTechnicianDisciplines(rows ?? []);
    if ("error" in checked) return setError(checked.error);
    setSaving(true);
    setError(null);
    try {
      const res = await updateProjectSettings({ disciplines: checked.value });
      setRows(res.settings.disciplines ?? checked.value);
      setSaved(true);
    } catch (err) {
      setError(apiErrorMessage(err, "儲存失敗"));
    } finally {
      setSaving(false);
    }
  }

  return (
    <Card>
      <h2 className="text-sm font-semibold text-gray-700">協力技師科別</h2>
      <p className="mt-1 text-xs text-gray-500">
        專案申請單的技師欄位與年度總表的科別欄依這份清單產生，最多 {TECHNICIAN_DISCIPLINE_MAX} 科。移除科別不會刪除既有專案已填的技師。下包的專業科目請到{" "}
        <Link href="/admin/option-lists" className="underline">選項清單</Link>{" "}管理。
      </p>
      <ul className="mt-3 grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
        {rows.map((label, index) => (
          <li key={index} className="flex items-center gap-2">
            <input
              className={inputCls}
              aria-label={`第 ${index + 1} 個科別`}
              maxLength={TECHNICIAN_DISCIPLINE_LABEL_MAX}
              value={label}
              onChange={(e) => change(rows.map((r, i) => (i === index ? e.target.value : r)))}
            />
            <button type="button" className="shrink-0 text-xs text-gray-400 hover:text-red-600" onClick={() => change(rows.filter((_, i) => i !== index))}>
              移除
            </button>
          </li>
        ))}
      </ul>
      <div className="mt-3 flex flex-wrap items-center gap-3">
        <Button type="button" variant="secondary" disabled={rows.length >= TECHNICIAN_DISCIPLINE_MAX} onClick={() => change([...rows, ""])}>＋ 新增科別</Button>
        <PrimaryButton onClick={() => void save()} disabled={saving}>{saving ? "儲存中…" : "儲存科別"}</PrimaryButton>
        {saved && <span className="text-sm text-green-700">已儲存</span>}
      </div>
      <ErrorText>{error}</ErrorText>
    </Card>
  );
}

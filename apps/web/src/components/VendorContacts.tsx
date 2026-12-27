"use client";
import { useState } from "react";
import { Button, ErrorText, inputCls, labelCls, useToast } from "@/components/admin-ui";
import { RosterSection } from "@/components/roster-detail";
import { saveVendorContacts, type VendorContact } from "@/lib/company-api";
import { apiErrorMessage } from "@/lib/api-client";

/**
 * 多筆承辦窗口（2026-12-27 業主：一筆一筆新增）。每筆姓名／職稱／Mobil，
 * 整份清單一次存（PUT /vendors/:id/contacts，第一筆同步回舊欄位供搜尋）。
 * 0201 未套（ready=false）：只能看第一筆，新增停用並說明，不默默丟資料。
 */
export function VendorContacts({ vendorId, initial, ready, canEdit, onSaved }: {
  vendorId: string;
  initial: VendorContact[];
  ready: boolean;
  canEdit: boolean;
  onSaved: () => void;
}) {
  const toast = useToast();
  const [rows, setRows] = useState<VendorContact[]>(initial.length ? initial : [{ name: null, title: null, mobile: null }]);
  const [baseline, setBaseline] = useState(JSON.stringify(initial));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const dirty = JSON.stringify(rows.map(clean)) !== baseline;

  function clean(c: VendorContact): VendorContact {
    const s = (v: string | null) => (v && v.trim() ? v.trim() : null);
    return { name: s(c.name), title: s(c.title), mobile: s(c.mobile) };
  }
  const set = (i: number, k: keyof VendorContact, v: string) =>
    setRows((rs) => rs.map((r, j) => (j === i ? { ...r, [k]: v } : r)));

  async function save() {
    setSaving(true);
    setError(null);
    try {
      const contacts = rows.map(clean).filter((c) => c.name || c.title || c.mobile);
      const r = await saveVendorContacts(vendorId, contacts);
      setRows(r.contacts.length ? r.contacts : [{ name: null, title: null, mobile: null }]);
      setBaseline(JSON.stringify(r.contacts));
      toast.show("承辦窗口已儲存", "success");
      onSaved();
    } catch (err) {
      setError(apiErrorMessage(err, "承辦窗口儲存失敗"));
    } finally {
      setSaving(false);
    }
  }

  return (
    <RosterSection title="承辦窗口" hint="一筆一筆新增；第一筆會顯示在列表並可搜尋。" disabled={!canEdit}>
      {!ready && (
        <p className="rounded-md bg-amber-50 px-3 py-2 text-sm text-amber-800 sm:col-span-2">
          多筆窗口需要先套用資料庫更新（migration 0201）。套用前這裡只能看目前的第一筆窗口。
        </p>
      )}
      <div className="space-y-3 sm:col-span-2">
        {rows.map((c, i) => (
          <div key={i} className="grid grid-cols-1 gap-2 rounded-md border border-gray-200 p-3 sm:grid-cols-[1fr_1fr_1fr_auto]">
            <div>
              <label className={labelCls} htmlFor={`contact-name-${i}`}>姓名{i === 0 ? "（第一筆）" : ""}</label>
              <input id={`contact-name-${i}`} className={inputCls} value={c.name ?? ""} maxLength={300}
                onChange={(e) => set(i, "name", e.target.value)} placeholder="例：王小明" />
            </div>
            <div>
              <label className={labelCls} htmlFor={`contact-title-${i}`}>職稱</label>
              <input id={`contact-title-${i}`} className={inputCls} value={c.title ?? ""} maxLength={60}
                onChange={(e) => set(i, "title", e.target.value)} placeholder="例：經理" />
            </div>
            <div>
              <label className={labelCls} htmlFor={`contact-mobile-${i}`}>Mobil</label>
              <input id={`contact-mobile-${i}`} className={inputCls} value={c.mobile ?? ""} maxLength={200}
                onChange={(e) => set(i, "mobile", e.target.value)} placeholder="例：0912-345-678" />
            </div>
            {canEdit && ready && (
              <div className="flex items-end">
                <button type="button" className="text-xs text-gray-400 hover:text-red-600"
                  onClick={() => setRows((rs) => rs.filter((_, j) => j !== i))}>刪除這筆</button>
              </div>
            )}
          </div>
        ))}
        {canEdit && ready && (
          <div className="flex flex-wrap items-center gap-3">
            <Button variant="secondary" size="sm" onClick={() => setRows((rs) => [...rs, { name: null, title: null, mobile: null }])}>
              ＋ 新增一位窗口
            </Button>
            <Button variant="primary" size="sm" disabled={!dirty || saving} onClick={() => void save()}>
              {saving ? "儲存中…" : "儲存窗口"}
            </Button>
            {dirty && <span className="text-xs text-gray-400">有未儲存的窗口變更</span>}
          </div>
        )}
        {error && <ErrorText>{error}</ErrorText>}
      </div>
    </RosterSection>
  );
}

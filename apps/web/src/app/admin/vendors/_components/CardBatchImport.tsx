"use client";

/**
 * 名片批次上傳（2026-12-27 業主決策）：多選上傳 → 逐張 AI 辨識（筆數進度）→
 * 審核清單逐筆確認／修正（必填引導、重複廠商檢查）→ 批次建廠商，失敗可重試、不重複建已成功的。
 * 辨識只給建議值，人確認後才建檔（兩步原則）。
 */
import { useRef, useState } from "react";
import { Card, Pill, PrimaryButton, Button, inputCls, labelCls, useToast } from "@/components/admin-ui";
import { createVendor, listVendors, scanVendorCard, type Vendor } from "@/lib/company-api";
import { apiErrorMessage } from "@/lib/api-client";

interface Draft {
  key: string;
  fileName: string;
  status: "scanning" | "ready" | "scan_failed" | "created" | "create_failed" | "skipped";
  error?: string;
  name: string;
  contactName: string;
  phone: string;
  mobile: string;
  email: string;
  taxId: string;
  address: string;
  category: string;
  cardStoragePath?: string;
  duplicateOf?: string | null;
  include: boolean;
}

const empty = (key: string, fileName: string): Draft => ({
  key, fileName, status: "scanning", name: "", contactName: "", phone: "", mobile: "",
  email: "", taxId: "", address: "", category: "", include: true,
});

export function CardBatchImport({ onCreated }: { onCreated: () => void }) {
  const toast = useToast();
  const fileRef = useRef<HTMLInputElement>(null);
  const [drafts, setDrafts] = useState<Draft[]>([]);
  const [busy, setBusy] = useState(false);
  const filesRef = useRef<Map<string, File>>(new Map());

  const counts = {
    total: drafts.length,
    ready: drafts.filter((d) => d.status === "ready").length,
    created: drafts.filter((d) => d.status === "created").length,
    failed: drafts.filter((d) => d.status === "scan_failed" || d.status === "create_failed").length,
    missingName: drafts.filter((d) => d.status === "ready" && d.include && !d.name.trim()).length,
  };

  async function scanOne(draft: Draft, existing: Vendor[]) {
    const file = filesRef.current.get(draft.key);
    if (!file) return;
    try {
      const r = await scanVendorCard(file);
      const f = "name" in r.fields ? r.fields : null;
      const taxId = f?.taxId ?? "";
      const name = f?.name ?? "";
      const dup = existing.find((v) => (taxId && v.taxId === taxId) || (name && v.name.trim() === name.trim()));
      setDrafts((prev) => prev.map((d) => d.key === draft.key ? {
        ...d, status: "ready", error: r.warning ? `辨識不完整（${r.warning}），請手動補齊` : undefined,
        name, contactName: f?.contactName ?? "", phone: f?.phone ?? "", mobile: f?.mobile ?? "",
        email: f?.email ?? "", taxId, address: f?.address ?? "", category: f?.category ?? "",
        cardStoragePath: r.cardStoragePath, duplicateOf: dup ? dup.name : null, include: !dup,
      } : d));
    } catch (err) {
      setDrafts((prev) => prev.map((d) => d.key === draft.key
        ? { ...d, status: "scan_failed", error: apiErrorMessage(err, "辨識失敗") } : d));
    }
  }

  async function pick(files: FileList | null) {
    if (!files || files.length === 0) return;
    const picked = Array.from(files).slice(0, 30);
    if (files.length > 30) toast.show("一次最多 30 張，已取前 30 張", "error");
    const fresh = picked.map((f, i) => empty(`${Date.now()}-${i}`, f.name));
    fresh.forEach((d, i) => filesRef.current.set(d.key, picked[i]!));
    setDrafts((prev) => [...prev, ...fresh]);
    setBusy(true);
    let existing: Vendor[] = [];
    try { existing = (await listVendors()).vendors; } catch { /* 重複檢查失敗不擋辨識 */ }
    for (const d of fresh) await scanOne(d, existing);
    setBusy(false);
  }

  async function retryScan(d: Draft) {
    setDrafts((prev) => prev.map((x) => x.key === d.key ? { ...x, status: "scanning", error: undefined } : x));
    let existing: Vendor[] = [];
    try { existing = (await listVendors()).vendors; } catch { /* ignore */ }
    await scanOne(d, existing);
  }

  const patch = (key: string, p: Partial<Draft>) =>
    setDrafts((prev) => prev.map((d) => (d.key === key ? { ...d, ...p } : d)));

  async function createAll() {
    const targets = drafts.filter((d) => d.include && (d.status === "ready" || d.status === "create_failed"));
    if (targets.some((d) => !d.name.trim())) { toast.show("有勾選的名片還沒填廠商名稱（必填），請補齊或取消勾選", "error"); return; }
    if (!confirm(`批次建立 ${targets.length} 家廠商？重複或未勾選的會略過。`)) return;
    setBusy(true);
    let ok = 0, fail = 0;
    for (const d of targets) {
      try {
        await createVendor({
          name: d.name.trim(), contactName: d.contactName || null, phone: d.phone || null,
          mobile: d.mobile || null, email: d.email || null, taxId: d.taxId || null,
          address: d.address || null, category: d.category || null,
          ...(d.cardStoragePath ? { cardStoragePath: d.cardStoragePath } : {}),
        } as Parameters<typeof createVendor>[0]);
        ok += 1;
        patch(d.key, { status: "created", error: undefined });
      } catch (err) {
        fail += 1;
        patch(d.key, { status: "create_failed", error: apiErrorMessage(err, "建立失敗") });
      }
    }
    setBusy(false);
    toast.show(`批次建廠商完成：成功 ${ok} 家${fail ? `、失敗 ${fail} 家（可修正後再按一次，只會重試失敗的）` : ""}`, "success");
    if (ok > 0) onCreated();
  }

  return (
    <Card>
      <div className="flex flex-wrap items-center gap-3">
        <div>
          <h2 className="text-base font-semibold text-gray-900">名片批次上傳</h2>
          <p className="text-sm text-gray-600">一次多選名片照片，逐張辨識後在清單逐筆確認，再批次建廠商。辨識只是建議值，不會自動建檔。</p>
        </div>
        <div className="ml-auto flex gap-2">
          <input ref={fileRef} type="file" accept="image/*" multiple className="hidden"
            onChange={(e) => { void pick(e.target.files); e.target.value = ""; }} />
          <PrimaryButton type="button" disabled={busy} onClick={() => fileRef.current?.click()}>
            {busy ? "處理中…" : "多選名片上傳"}
          </PrimaryButton>
          {drafts.length > 0 && (
            <Button type="button" disabled={busy || counts.ready === 0} onClick={() => void createAll()}>
              批次建廠商（{drafts.filter((d) => d.include && (d.status === "ready" || d.status === "create_failed")).length} 家）
            </Button>
          )}
        </div>
      </div>
      {drafts.length > 0 && (
        <p className="mt-2 text-sm tabular-nums text-gray-600">
          共 {counts.total} 張・可確認 {counts.ready} 張・已建立 {counts.created} 家・失敗 {counts.failed} 張
          {counts.missingName > 0 && <span className="text-red-600">・{counts.missingName} 張缺廠商名稱（必填）</span>}
        </p>
      )}
      <div className="mt-3 space-y-3">
        {drafts.map((d) => (
          <div key={d.key} className="rounded-lg border border-gray-200 p-3">
            <div className="flex flex-wrap items-center gap-2 text-sm">
              <label className="flex items-center gap-2 font-medium text-gray-900">
                <input type="checkbox" className="h-4 w-4" checked={d.include}
                  disabled={d.status === "created" || d.status === "scanning"}
                  onChange={(e) => patch(d.key, { include: e.target.checked })} />
                {d.fileName}
              </label>
              {d.status === "scanning" && <Pill tone="blue">辨識中…</Pill>}
              {d.status === "ready" && <Pill tone="amber">要確認</Pill>}
              {d.status === "created" && <Pill tone="green">已建立</Pill>}
              {(d.status === "scan_failed" || d.status === "create_failed") && <Pill tone="red">失敗</Pill>}
              {d.duplicateOf && <Pill tone="amber">疑似重複：已有「{d.duplicateOf}」（預設不建，要建請勾選）</Pill>}
              {d.status === "scan_failed" && (
                <button type="button" className="text-sm text-blue-700 underline" onClick={() => void retryScan(d)}>重新辨識</button>
              )}
            </div>
            {d.error && <p className="mt-1 text-sm text-red-600">{d.error}</p>}
            {(d.status === "ready" || d.status === "create_failed") && (
              <div className="mt-2 grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-4">
                {([
                  ["name", "廠商名稱（必填）", "text"],
                  ["contactName", "聯絡人", "text"],
                  ["phone", "電話", "tel"],
                  ["mobile", "手機", "tel"],
                  ["email", "Email", "email"],
                  ["taxId", "統一編號（8 碼）", "numeric"],
                  ["category", "行業別", "text"],
                  ["address", "地址", "text"],
                ] as const).map(([field, label, kind]) => (
                  <div key={field}>
                    <label className={labelCls}>{label}</label>
                    <input
                      className={`${inputCls} ${field === "name" && !d.name.trim() ? "border-red-400" : ""}`}
                      type={kind === "numeric" ? "text" : kind}
                      inputMode={kind === "numeric" ? "numeric" : kind === "tel" ? "tel" : kind === "email" ? "email" : undefined}
                      maxLength={field === "taxId" ? 8 : undefined}
                      value={d[field]}
                      onChange={(e) => patch(d.key, { [field]: field === "taxId" ? e.target.value.replace(/\D/g, "") : e.target.value })}
                      placeholder={field === "name" ? "必填，辨識不到請手填" : ""}
                    />
                    {field === "taxId" && d.taxId && d.taxId.length !== 8 && (
                      <p className="mt-0.5 text-xs text-red-600">統編要 8 碼數字，目前 {d.taxId.length} 碼</p>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        ))}
      </div>
    </Card>
  );
}

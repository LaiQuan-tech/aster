"use client";

import { apiErrorMessage } from "@/lib/api-client";
import { useEffect, useMemo, useRef, useState } from "react";
import { Button, PrimaryButton, inputCls } from "@/components/admin-ui";
import { GuidedField, GuidedProgress, GuidedSection, GuidedTextInput } from "@/components/GuidedQuickCreate";
import { createVendor, scanVendorCard, type Vendor, type VendorInput, type VendorRosterKind } from "@/lib/company-api";
import {
  EMPTY_QUICK_NEW_VENDOR,
  QUICK_NEW_VENDOR_DRAFT_KEY,
  checkQuickNewVendor,
  draftHasContent,
  quickNewVendorBody,
  vendorDraftFromStore,
  vendorDraftToStore,
  type QuickNewVendorFields,
} from "@/lib/quick-create-validation";
import { VENDOR_ROSTER_KINDS, VENDOR_ROSTER_KIND_LABELS } from "@/lib/roster-columns";
import { existingValues } from "@/lib/roster-suggestions";
import { normalizeSearchText } from "@/lib/searchable-select";
import { similarNameErrorText, withSimilarNameConfirm } from "@/lib/vendor-name-binding";

/**
 * 「＋ 新增廠商」引導式建檔表單（下拉找不到廠商時就地開啟，不離開目前表單）。
 * 必填集與理由見 lib/quick-create-validation.ts：建完會計不用追補欄位即可匯款
 * （收款帳戶依內控送覆核，覆核前放款單存草稿，表單內明示）。
 *   • 分區填寫（基本／聯絡／付款與收款帳戶）、必填標 ＊、完成度＋缺項清單、填完才能儲存
 *   • 名片辨識（既有 card-scan）帶入建議值，人核對後才存
 *   • 草稿暫存 localStorage：關閉再開還在；收款帳號不暫存（安全），重開需重填帳號
 *   • 名冊已有同名 → 直接選用不重複建；名稱相近（409）→ 問「確為不同公司」說明後重送
 */
export function QuickNewVendorForm({
  vendors,
  initialName = "",
  onCreate,
  onPicked,
  onCancel,
  className = "",
}: {
  vendors: readonly Vendor[];
  /** 預填的名稱（下拉打了名冊沒有的字）。 */
  initialName?: string;
  /** 真正建檔（POST /vendors）；省略＝直接呼叫 createVendor。成功回傳新廠商。 */
  onCreate?: (body: VendorInput & { confirmDistinctReason?: string }) => Promise<Vendor>;
  /** 建好（或名冊已有同名而直接選用）之後要選上的廠商。 */
  onPicked: (vendor: Vendor, created: boolean) => void;
  onCancel?: () => void;
  className?: string;
}) {
  const [fields, setFields] = useState<QuickNewVendorFields>({
    ...EMPTY_QUICK_NEW_VENDOR,
    name: initialName,
    accountHolder: initialName,
  });
  const [touched, setTouched] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [scanMsg, setScanMsg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** 與目前名稱不相容的舊草稿（等使用者決定還原或捨棄；決定前不覆寫草稿）。 */
  const [pendingDraft, setPendingDraft] = useState<QuickNewVendorFields | null>(null);
  const [draftRestored, setDraftRestored] = useState(false);
  const draftReadyRef = useRef(false);
  const fileRef = useRef<HTMLInputElement>(null);

  const check = useMemo(() => checkQuickNewVendor(fields), [fields]);
  const issueOf = (field: string) =>
    touched.has(field) ? (check.issues.find((i) => i.field === field)?.message ?? null) : null;
  const existing = useMemo(() => {
    const key = normalizeSearchText(fields.name);
    if (!key) return null;
    return vendors.find((v) => normalizeSearchText(v.name) === key) ?? null;
  }, [vendors, fields.name]);
  const categorySuggestions = useMemo(() => existingValues(vendors, (v) => v.category), [vendors]);
  const paymentSuggestions = useMemo(
    () => Array.from(new Set(["現金", "月結 30 天", "月結 60 天", "票期 30 天", ...existingValues(vendors, (v) => v.paymentTerms)])),
    [vendors],
  );

  // 草稿還原：名稱相容（沒打名字、或草稿就是這家）就自動還原；不相容先問使用者。
  useEffect(() => {
    let draft: QuickNewVendorFields | null = null;
    try {
      draft = vendorDraftFromStore(window.localStorage.getItem(QUICK_NEW_VENDOR_DRAFT_KEY));
    } catch {
      /* localStorage 不可用就當沒有草稿 */
    }
    if (draft && draftHasContent(draft)) {
      const compatible =
        !initialName.trim() || !draft.name.trim() || normalizeSearchText(draft.name) === normalizeSearchText(initialName);
      if (compatible) {
        setFields({ ...draft, name: draft.name.trim() ? draft.name : initialName });
        setDraftRestored(true);
        draftReadyRef.current = true;
      } else {
        setPendingDraft(draft);
      }
    } else {
      draftReadyRef.current = true;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 只在開啟表單時還原一次
  }, []);

  // 草稿暫存（帳號不存，見 vendorDraftToStore）。
  useEffect(() => {
    if (!draftReadyRef.current) return;
    try {
      if (draftHasContent(fields)) window.localStorage.setItem(QUICK_NEW_VENDOR_DRAFT_KEY, vendorDraftToStore(fields));
      else window.localStorage.removeItem(QUICK_NEW_VENDOR_DRAFT_KEY);
    } catch {
      /* 忽略 */
    }
  }, [fields]);

  const set = <K extends keyof QuickNewVendorFields>(k: K, v: QuickNewVendorFields[K]) =>
    setFields((f) => ({ ...f, [k]: v }));
  const touch = (field: string) => setTouched((s) => new Set(s).add(field));

  function clearDraft() {
    try {
      window.localStorage.removeItem(QUICK_NEW_VENDOR_DRAFT_KEY);
    } catch {
      /* 忽略 */
    }
    setPendingDraft(null);
    setDraftRestored(false);
    draftReadyRef.current = true;
    setFields({ ...EMPTY_QUICK_NEW_VENDOR, name: initialName, accountHolder: initialName });
    setTouched(new Set());
  }

  async function onPickCard(file: File | undefined) {
    if (!file) return;
    setScanning(true);
    setScanMsg("辨識中…");
    try {
      const r = await scanVendorCard(file);
      const f = r.fields as Record<string, string | boolean | null>;
      if (Object.keys(f).length === 0) {
        setScanMsg(`影像已存，但辨識失敗（${r.warning ?? "未知原因"}），請手填。`);
        set("cardStoragePath", r.cardStoragePath);
      } else {
        setFields((cur) => ({
          ...cur,
          name: (f.name as string) || cur.name,
          accountHolder: cur.accountHolder || ((f.name as string) ?? ""),
          contactName: (f.contactName as string) || cur.contactName,
          title: (f.title as string) || cur.title,
          phone: (f.phone as string) || cur.phone,
          mobile: (f.mobile as string) || cur.mobile,
          email: (f.email as string) || cur.email,
          address: (f.address as string) || cur.address,
          taxId: (f.taxId as string) || cur.taxId,
          category: (f.category as string) || cur.category,
          cardStoragePath: r.cardStoragePath,
        }));
        setScanMsg(`已帶入名片辨識結果（${r.model}），請逐欄核對再儲存。${f.taxIdValid === false ? " ⚠️ 統編檢查碼不符，可能辨識錯字。" : ""}`);
      }
    } catch (err) {
      setScanMsg(apiErrorMessage(err, "辨識失敗"));
    } finally {
      setScanning(false);
      if (fileRef.current) fileRef.current.value = "";
    }
  }

  async function submit() {
    const body = quickNewVendorBody(fields);
    if (!body || busy) return;
    if (existing) {
      onPicked(existing, false);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const create = onCreate ?? (async (b: VendorInput & { confirmDistinctReason?: string }) => (await createVendor(b)).vendor);
      const vendor = await withSimilarNameConfirm(
        (_conflict, reason) => create(reason ? { ...body, confirmDistinctReason: reason } : body),
        (message) => window.prompt(message),
      );
      try {
        window.localStorage.removeItem(QUICK_NEW_VENDOR_DRAFT_KEY);
      } catch {
        /* 忽略 */
      }
      onPicked(vendor, true);
    } catch (err) {
      setError(similarNameErrorText(err) ?? (apiErrorMessage(err, "新增廠商失敗")));
    } finally {
      setBusy(false);
    }
  }

  const text = (
    field: keyof QuickNewVendorFields & string,
    label: string,
    opts: { required?: boolean; placeholder?: string; maxLength?: number; inputMode?: "numeric" | "tel" | "email"; list?: string; hint?: string; wide?: boolean } = {},
  ) => (
    <GuidedField label={label} required={opts.required} error={issueOf(field)} hint={opts.hint} wide={opts.wide}>
      <GuidedTextInput
        ariaLabel={label}
        value={String(fields[field] ?? "")}
        onChange={(v) => set(field, v as never)}
        onBlur={() => touch(field)}
        placeholder={opts.placeholder}
        maxLength={opts.maxLength}
        inputMode={opts.inputMode}
        list={opts.list}
        invalid={!!issueOf(field)}
      />
    </GuidedField>
  );

  return (
    <div className={`space-y-3 rounded-lg border border-dashed border-slate-300 p-3 ${className}`} data-testid="quick-new-vendor">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm font-semibold text-gray-800">新增廠商（填完必填才能儲存，建好自動選中）</p>
        <div className="flex items-center gap-2">
          <input ref={fileRef} type="file" accept="image/*" capture="environment" className="hidden" onChange={(e) => void onPickCard(e.target.files?.[0])} />
          <Button type="button" variant="secondary" size="sm" disabled={scanning || busy} onClick={() => fileRef.current?.click()}>
            {scanning ? "辨識中…" : "📷 拍名片帶入"}
          </Button>
          {onCancel && (
            <Button type="button" variant="secondary" size="sm" disabled={busy} onClick={onCancel}>
              取消
            </Button>
          )}
        </div>
      </div>
      {scanMsg && (
        <p className="rounded-md bg-blue-50 px-3 py-2 text-sm text-blue-800" aria-live="polite">
          {scanMsg}
        </p>
      )}
      {pendingDraft && (
        <div className="rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-800" role="status">
          有一份未完成的新增廠商草稿（{pendingDraft.name || "未填名稱"}）。
          <button
            type="button"
            className="ml-2 font-medium underline"
            onClick={() => {
              setFields(pendingDraft);
              setPendingDraft(null);
              setDraftRestored(true);
              draftReadyRef.current = true;
            }}
          >
            還原草稿
          </button>
          <button type="button" className="ml-2 underline" onClick={clearDraft}>
            捨棄草稿
          </button>
        </div>
      )}
      {draftRestored && !pendingDraft && (
        <p className="text-xs text-gray-500" role="status">
          已還原上次未填完的草稿（收款帳號不暫存，請重新填帳號）。
          <button type="button" className="ml-1 underline" onClick={clearDraft}>
            清除草稿重填
          </button>
        </p>
      )}
      {existing && (
        <p className="rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-800" role="alert">
          名冊已有同名廠商「{existing.name}」，不用重複建檔。
          <button type="button" className="ml-2 font-medium underline" onClick={() => onPicked(existing, false)}>
            直接選用這家
          </button>
        </p>
      )}

      <GuidedProgress check={check} saveLabel="建立並選用" />

      <GuidedSection title="1. 基本資料">
        {text("name", "公司名稱", { required: true, maxLength: 120, wide: true })}
        {text("shortName", "簡稱", { required: true, maxLength: 40, placeholder: "下拉搜尋顯示用，例：廣修", hint: "之後在下拉打簡稱就找得到這家。" })}
        <GuidedField label="名冊類別" required>
          <select
            aria-label="名冊類別"
            className={inputCls}
            value={fields.rosterKind}
            onChange={(e) => set("rosterKind", e.target.value as VendorRosterKind)}
          >
            {VENDOR_ROSTER_KINDS.map((k) => (
              <option key={k} value={k}>
                {VENDOR_ROSTER_KIND_LABELS[k]}
              </option>
            ))}
          </select>
        </GuidedField>
        {text("category", "類別", { required: true, maxLength: 60, placeholder: "可選既有的，也可自己填", list: "quick-vendor-categories" })}
        <datalist id="quick-vendor-categories">
          {categorySuggestions.map((v) => (
            <option key={v} value={v} />
          ))}
        </datalist>
        {text("taxId", "統編", {
          required: fields.rosterKind === "supplier",
          placeholder: "8 碼",
          inputMode: "numeric",
          maxLength: 8,
          hint: fields.rosterKind === "supplier" ? "開立發票／扣繳申報用。" : "個人技師／送審單位可免填，填了會驗檢查碼。",
        })}
        {text("subCategory", "細目（選填）", { maxLength: 60 })}
        {text("code", "編號（選填）", { maxLength: 40 })}
        {text("address", "公司地址（選填）", { maxLength: 300 })}
      </GuidedSection>

      <GuidedSection title="2. 聯絡窗口">
        {text("contactName", "承辦窗口", { required: true, maxLength: 300 })}
        {text("title", "職稱（選填）", { maxLength: 60 })}
        {text("phone", "電話", { maxLength: 200, inputMode: "tel", hint: "電話或手機至少填一支。" })}
        {text("mobile", "手機", { maxLength: 200, inputMode: "tel" })}
        {text("email", "E-mail", { required: true, maxLength: 500, inputMode: "email", hint: "匯款通知／對帳寄送用。", wide: true })}
      </GuidedSection>

      <GuidedSection title="3. 付款與收款帳戶">
        {text("paymentTerms", "付款方式", { required: true, maxLength: 100, placeholder: "例：月結 30 天", list: "quick-vendor-payment-terms" })}
        <datalist id="quick-vendor-payment-terms">
          {paymentSuggestions.map((v) => (
            <option key={v} value={v} />
          ))}
        </datalist>
        <div />
        {text("bankName", "銀行", { required: true, placeholder: "例：兆豐銀行（分行寫在後面）", maxLength: 120 })}
        {text("bankCode", "銀行代碼", { required: true, placeholder: "例：017", inputMode: "numeric", maxLength: 3 })}
        {text("bankAccount", "帳號", { required: true, inputMode: "numeric", maxLength: 24, hint: "帳號不暫存草稿，關閉表單後需重填。" })}
        {text("bankAccountConfirm", "帳號確認", { required: true, inputMode: "numeric", maxLength: 24, placeholder: "再輸入一次帳號" })}
        {text("accountHolder", "戶名", { required: true, maxLength: 120, placeholder: "存摺上的戶名", wide: true })}
        <label className="flex items-start gap-2 text-sm text-gray-700 sm:col-span-2">
          <input
            type="checkbox"
            className="mt-0.5 h-4 w-4"
            checked={fields.bankChecked}
            onChange={(e) => {
              set("bankChecked", e.target.checked);
              touch("bankChecked");
            }}
          />
          <span>
            我已核對存摺／帳戶資料（銀行、帳號、戶名無誤）<span className="text-red-500"> ＊</span>
            <span className="block text-xs text-gray-400">
              新廠商的收款帳戶依內控會送老闆／平台管理員覆核；覆核完成前放款單可存草稿、不能送審匯款。資料先填齊，覆核過就能直接匯。
            </span>
            {issueOf("bankChecked") && (
              <span role="alert" className="block text-xs text-red-600">
                {issueOf("bankChecked")}
              </span>
            )}
          </span>
        </label>
      </GuidedSection>

      {error && (
        <p role="alert" className="text-sm text-red-600">
          {error}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <PrimaryButton type="button" onClick={() => void submit()} disabled={busy || scanning || !check.complete || !!existing}>
          {busy ? "建立中…" : "建立並選用"}
        </PrimaryButton>
        {!check.complete && <span className="text-xs text-gray-500">填完上方缺項後即可儲存；草稿會自動暫存，關閉再開還在。</span>}
      </div>
    </div>
  );
}

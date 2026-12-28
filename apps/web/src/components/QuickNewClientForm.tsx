"use client";

import { apiErrorMessage } from "@/lib/api-client";
import { SearchableSelect } from "@/components/SearchableSelect";
import { useEffect, useMemo, useRef, useState } from "react";
import { Button, PrimaryButton, inputCls } from "@/components/admin-ui";
import { matchClientByText } from "@/components/ClientCombo";
import { GuidedField, GuidedProgress, GuidedSection, GuidedTextInput } from "@/components/GuidedQuickCreate";
import { ManageOptionsButton } from "@/components/ManageOptions";
import { optionChoices, useOptionList } from "@/lib/option-lists-api";
import {
  EMPTY_QUICK_NEW_CLIENT_FIELDS,
  QUICK_NEW_CLIENT_DRAFT_KEY,
  checkQuickNewClient,
  clientDraftFromStore,
  clientDraftToStore,
  draftHasContent,
  quickNewClientBodyFromFields,
  type QuickNewClientFields,
} from "@/lib/quick-create-validation";
import { clientsWithTaxId } from "@/lib/roster-suggestions";
import {
  INVOICE_TYPE_LABELS,
  PAYMENT_METHOD_LABELS,
  type Client,
  type ClientCategory,
  type ClientInput,
  type InvoiceType,
  type PaymentMethod,
} from "@/lib/projects-ext-api";

export type { QuickNewClientFields } from "@/lib/quick-create-validation";
export const EMPTY_QUICK_NEW_CLIENT: QuickNewClientFields = EMPTY_QUICK_NEW_CLIENT_FIELDS;

/**
 * 表單欄位 → POST /clients 的 body：必填未齊（見 lib/quick-create-validation.ts）回 null，不能建。
 */
export function quickNewClientBody(fields: QuickNewClientFields): ClientInput | null {
  return quickNewClientBodyFromFields(fields);
}

/**
 * 要建的名稱名冊裡已經有了（全名，或唯一的簡稱，比對規則同客戶名稱搜尋格）→ 回那一筆，呼叫端直接選用、不重複建檔。
 */
export function quickNewClientExisting(clients: readonly Client[], name: string): Client | null {
  return matchClientByText(clients, name);
}

/**
 * 「＋ 新增客戶」引導式就地建檔表單（新建專案與既有專案申請單共用）：
 * 必填依請款／開發票需要定（lib/quick-create-validation.ts），分區填寫、完成度＋缺項清單、
 * 填完才能「建立並選用」；草稿暫存 localStorage，關閉再開還在。
 * 名冊已有同名客戶時不重建、直接選用它。建立失敗的錯誤由 onCreate 丟出、顯示在表單下方。
 */
export function QuickNewClientForm({
  clients,
  initialName = "",
  onCreate,
  onPicked,
  onCancel,
  className = "",
}: {
  clients: readonly Client[];
  /** 預填的名稱（例如客戶名稱格打了名冊沒有的字）。 */
  initialName?: string;
  /** 真正建檔（POST /clients）；成功回傳新客戶。 */
  onCreate: (body: ClientInput) => Promise<Client>;
  /** 建好（或名冊已有同名而直接選用）之後要選上的客戶。 */
  onPicked: (client: Client, created: boolean) => void;
  onCancel?: () => void;
  className?: string;
}) {
  const [fields, setFields] = useState<QuickNewClientFields>({ ...EMPTY_QUICK_NEW_CLIENT, name: initialName });
  const [touched, setTouched] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pendingDraft, setPendingDraft] = useState<QuickNewClientFields | null>(null);
  const [draftRestored, setDraftRestored] = useState(false);
  const draftReadyRef = useRef(false);
  const categories = useOptionList("client_category");

  const check = useMemo(() => checkQuickNewClient(fields), [fields]);
  const issueOf = (field: string) =>
    touched.has(field) ? (check.issues.find((i) => i.field === field)?.message ?? null) : null;
  const body = quickNewClientBody(fields);
  const sameTaxId = clientsWithTaxId(clients, fields.taxId);
  const existing = fields.name.trim() ? quickNewClientExisting(clients, fields.name) : null;

  useEffect(() => {
    let draft: QuickNewClientFields | null = null;
    try {
      draft = clientDraftFromStore(window.localStorage.getItem(QUICK_NEW_CLIENT_DRAFT_KEY));
    } catch {
      /* localStorage 不可用就當沒有草稿 */
    }
    if (draft && draftHasContent(draft)) {
      const compatible =
        !initialName.trim() ||
        !draft.name.trim() ||
        draft.name.trim().toLowerCase() === initialName.trim().toLowerCase();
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

  useEffect(() => {
    if (!draftReadyRef.current) return;
    try {
      if (draftHasContent(fields)) window.localStorage.setItem(QUICK_NEW_CLIENT_DRAFT_KEY, clientDraftToStore(fields));
      else window.localStorage.removeItem(QUICK_NEW_CLIENT_DRAFT_KEY);
    } catch {
      /* 忽略 */
    }
  }, [fields]);

  const set = <K extends keyof QuickNewClientFields>(k: K, v: QuickNewClientFields[K]) =>
    setFields((f) => ({ ...f, [k]: v }));
  const touch = (field: string) => setTouched((s) => new Set(s).add(field));

  function clearDraft() {
    try {
      window.localStorage.removeItem(QUICK_NEW_CLIENT_DRAFT_KEY);
    } catch {
      /* 忽略 */
    }
    setPendingDraft(null);
    setDraftRestored(false);
    draftReadyRef.current = true;
    setFields({ ...EMPTY_QUICK_NEW_CLIENT, name: initialName });
    setTouched(new Set());
  }

  async function submit() {
    if (!body || busy) return;
    if (existing) {
      onPicked(existing, false);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const client = await onCreate(body);
      try {
        window.localStorage.removeItem(QUICK_NEW_CLIENT_DRAFT_KEY);
      } catch {
        /* 忽略 */
      }
      onPicked(client, true);
    } catch (err) {
      setError(apiErrorMessage(err, "新增客戶失敗"));
    } finally {
      setBusy(false);
    }
  }

  const text = (
    field: keyof QuickNewClientFields & string,
    label: string,
    opts: { required?: boolean; placeholder?: string; maxLength?: number; inputMode?: "numeric" | "tel" | "email"; hint?: string; wide?: boolean } = {},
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
        invalid={!!issueOf(field)}
      />
    </GuidedField>
  );

  return (
    <div className={`space-y-3 rounded-lg border border-dashed border-slate-300 p-3 ${className}`} data-testid="quick-new-client">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm font-semibold text-gray-800">新增客戶（填完必填才能儲存，建好自動選中）</p>
        {onCancel && (
          <Button type="button" variant="secondary" size="sm" disabled={busy} onClick={onCancel}>
            取消
          </Button>
        )}
      </div>
      {pendingDraft && (
        <div className="rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-800" role="status">
          有一份未完成的新增客戶草稿（{pendingDraft.name || "未填名稱"}）。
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
          已還原上次未填完的草稿。
          <button type="button" className="ml-1 underline" onClick={clearDraft}>
            清除草稿重填
          </button>
        </p>
      )}
      {existing && (
        <p className="rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-800" role="alert">
          名冊已有同名客戶「{existing.name}」，不用重複建檔。
          <button type="button" className="ml-2 font-medium underline" onClick={() => onPicked(existing, false)}>
            直接選用這家
          </button>
        </p>
      )}

      <GuidedProgress check={check} saveLabel="建立並選用" />

      <GuidedSection title="1. 基本資料">
        {text("name", "公司名稱", { required: true, maxLength: 200, wide: true })}
        {text("shortName", "簡稱", { required: true, maxLength: 40, placeholder: "下拉搜尋顯示用", hint: "之後在下拉打簡稱就找得到這家。" })}
        <GuidedField label="分類" required error={issueOf("category")}>
          <SearchableSelect
            ariaLabel="新客戶分類"
            options={optionChoices(categories.items, fields.category).map((choice) => ({ id: choice.code, label: choice.label, searchText: choice.label }))}
            value={fields.category}
            onChange={(id) => {
              set("category", id as ClientCategory | "");
              touch("category");
            }}
            placeholder="輸入分類搜尋"
            emptyLabel="請選擇分類"
          />
          <ManageOptionsButton listKey="client_category" label="管理分類" className="mt-1.5" />
        </GuidedField>
        {text("region", "區域（選填）", { maxLength: 40 })}
        {text("code", "編號（選填）", { maxLength: 40 })}
      </GuidedSection>

      <GuidedSection title="2. 發票資料">
        <GuidedField label="發票聯式" required error={issueOf("invoiceType")}>
          <select
            aria-label="發票聯式"
            className={inputCls}
            value={fields.invoiceType}
            onChange={(e) => {
              set("invoiceType", e.target.value as InvoiceType | "");
              touch("invoiceType");
            }}
          >
            <option value="">請選擇</option>
            {(Object.keys(INVOICE_TYPE_LABELS) as InvoiceType[]).map((v) => (
              <option key={v} value={v}>
                {INVOICE_TYPE_LABELS[v]}
              </option>
            ))}
          </select>
        </GuidedField>
        {text("taxId", "統編", {
          required: fields.invoiceType === "triplicate",
          placeholder: "8 碼",
          inputMode: "numeric",
          maxLength: 8,
          hint: fields.invoiceType === "duplicate" ? "二聯式可免填，填了會驗檢查碼。" : "三聯式發票必填。",
        })}
        {text("invoiceAddress", "發票地址", { required: true, maxLength: 300, wide: true, hint: "開立／寄送發票用。" })}
      </GuidedSection>
      {sameTaxId.length > 0 && (
        <p className="text-xs text-amber-700">
          名冊已有相同統編的客戶，點名稱直接選用：
          {sameTaxId.map((c) => (
            <button key={c.id} type="button" className="mr-2 underline" onClick={() => onPicked(c, false)}>
              {c.name}
            </button>
          ))}
        </p>
      )}

      <GuidedSection title="3. 聯絡窗口">
        {text("contactName", "承辦窗口", { required: true, maxLength: 300 })}
        <div />
        {text("phone", "電話", { maxLength: 200, inputMode: "tel", hint: "電話或手機至少填一支。" })}
        {text("contactPhone", "手機", { maxLength: 200, inputMode: "tel" })}
        {text("email", "E-mail", { required: true, maxLength: 500, inputMode: "email", hint: "寄發票／請款用。", wide: true })}
      </GuidedSection>

      <GuidedSection title="4. 收款條件">
        <GuidedField label="收款方式" required error={issueOf("paymentMethod")}>
          <select
            aria-label="收款方式"
            className={inputCls}
            value={fields.paymentMethod}
            onChange={(e) => {
              set("paymentMethod", e.target.value as PaymentMethod | "");
              touch("paymentMethod");
            }}
          >
            <option value="">請選擇</option>
            {(Object.keys(PAYMENT_METHOD_LABELS) as PaymentMethod[]).map((v) => (
              <option key={v} value={v}>
                {PAYMENT_METHOD_LABELS[v]}
              </option>
            ))}
          </select>
        </GuidedField>
        <div />
        {text("closingDay", "結帳日", { required: true, placeholder: "例：每月 5 日" })}
        {text("paymentDay", "付款日", { required: true, placeholder: "例：次月 10 日" })}
      </GuidedSection>

      {error && (
        <p role="alert" className="text-sm text-red-600">
          {error}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <PrimaryButton type="button" onClick={() => void submit()} disabled={busy || !check.complete || !!existing}>
          {busy ? "建立中…" : "建立並選用"}
        </PrimaryButton>
        {!check.complete && <span className="text-xs text-gray-500">填完上方缺項後即可儲存；草稿會自動暫存，關閉再開還在。</span>}
      </div>
    </div>
  );
}

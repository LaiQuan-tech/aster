/**
 * 引導式快速新增（廠商／客戶）的必填規則與驗證（純函式，有單元測試）。
 * 元件：components/QuickNewVendorForm.tsx、components/QuickNewClientForm.tsx。
 *
 * 設計（業主 2026-12-27：「想一下新增廠商資料的流程，要讓大家把必填的都填完」）：
 * 快速新增不是只填名稱放行——建完會計要能直接匯款（廠商）／直接請款開發票（客戶），
 * 不用事後追補。所以必填集依「下一步作業實際需要的欄位」定：
 *
 * 廠商必填：公司名稱、簡稱（下拉搜尋辨識）、名冊類別、類別、統編（供應商；技師／送審單位
 *   可能是個人，無統編可免填、填了要驗格式與檢查碼）、承辦窗口、電話或手機（至少一支）、
 *   E-mail（匯款通知／對帳）、付款方式、收款帳戶四欄（銀行、銀行代碼 3 碼、帳號、戶名）
 *   ＋帳號再輸入一次確認＋勾選已核對存摺資料（防匯錯帳戶）。
 *   選填：細目、編號、職稱、傳真、公司地址、網址、備註。
 *   注意：新建廠商的收款帳戶依既有內控要送老闆／平台管理員覆核，覆核前放款單只能存草稿
 *   （後端 bankVerified 規則），表單會明示——資料齊全、只差覆核，不用再追補欄位。
 *
 * 客戶必填：公司名稱、簡稱、分類、發票聯式、統編（三聯式必填；二聯式可免、填了要驗）、
 *   發票地址、承辦窗口、電話或手機（至少一支）、E-mail（寄發票／請款）、收款方式、結帳日、付款日。
 *   選填：區域、編號、傳真、備註。
 */

import type { VendorInput, VendorRosterKind } from "./company-api";
import type { ClientCategory, ClientInput, InvoiceType, PaymentMethod } from "./projects-ext-api";

/** 台灣統一編號檢查碼（財政部 2021-04 起新規則；與 API services/tax-id.ts 同一算法）。 */
export function isValidTaiwanTaxId(id: string): boolean {
  if (!/^\d{8}$/.test(id)) return false;
  const weights = [1, 2, 1, 2, 1, 2, 4, 1];
  let sum = 0;
  for (let i = 0; i < 8; i++) {
    const p = Number(id[i]) * weights[i]!;
    sum += Math.floor(p / 10) + (p % 10);
  }
  if (sum % 5 === 0) return true;
  return id[6] === "7" && (sum + 1) % 5 === 0;
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
/** 電話／手機：至少 7 碼數字（允許 -、空白、括號、分機字樣；名冊原格常多支號碼，這裡只擋明顯亂填）。 */
function phoneOk(v: string): boolean {
  return v.replace(/\D/g, "").length >= 7;
}

export interface FieldIssue {
  /** 欄位 key（表單欄位名）。 */
  field: string;
  /** 缺項清單顯示的欄位名稱。 */
  label: string;
  /** 問題說明（沒填＝「尚未填寫」；格式錯＝具體原因）。 */
  message: string;
}

export interface GuidedFormCheck {
  /** 全部必填都填好且格式正確 → 可以儲存。 */
  complete: boolean;
  /** 缺項／錯誤清單（一眼看見缺什麼）。 */
  issues: FieldIssue[];
  /** 完成度 0–100（必填欄位填好且正確的比例）。 */
  percent: number;
}

function check(fields: Array<{ field: string; label: string; issue: string | null }>): GuidedFormCheck {
  const issues = fields
    .filter((f) => f.issue !== null)
    .map((f) => ({ field: f.field, label: f.label, message: f.issue! }));
  const done = fields.length - issues.length;
  return {
    complete: issues.length === 0,
    issues,
    percent: fields.length === 0 ? 100 : Math.round((done / fields.length) * 100),
  };
}

const required = (v: string) => (v.trim() ? null : "尚未填寫");

/* ------------------------------------------------------------------ 廠商 -- */

export interface QuickNewVendorFields {
  name: string;
  shortName: string;
  rosterKind: VendorRosterKind;
  category: string;
  subCategory: string;
  code: string;
  taxId: string;
  contactName: string;
  title: string;
  phone: string;
  mobile: string;
  email: string;
  address: string;
  paymentTerms: string;
  bankName: string;
  bankCode: string;
  bankAccount: string;
  bankAccountConfirm: string;
  accountHolder: string;
  /** 已核對存摺／帳戶資料（勾選才算完成）。 */
  bankChecked: boolean;
  /** 名片辨識存下的影像路徑（有就一併送出）。 */
  cardStoragePath: string;
}

export const EMPTY_QUICK_NEW_VENDOR: QuickNewVendorFields = {
  name: "", shortName: "", rosterKind: "supplier", category: "", subCategory: "", code: "",
  taxId: "", contactName: "", title: "", phone: "", mobile: "", email: "", address: "",
  paymentTerms: "", bankName: "", bankCode: "", bankAccount: "", bankAccountConfirm: "",
  accountHolder: "", bankChecked: false, cardStoragePath: "",
};

/** 帳號比對正規化：去空白與連字號。 */
export const normalizeBankAccount = (v: string) => v.replace(/[\s\-－]/g, "");

export function checkQuickNewVendor(f: QuickNewVendorFields): GuidedFormCheck {
  const taxId = f.taxId.trim();
  const taxIdIssue =
    f.rosterKind === "supplier" && !taxId
      ? "尚未填寫（供應商必填；技師／送審單位可免）"
      : taxId && !/^\d{8}$/.test(taxId)
        ? "統編須為 8 碼數字"
        : taxId && !isValidTaiwanTaxId(taxId)
          ? "統編檢查碼不符，請核對"
          : null;
  const account = normalizeBankAccount(f.bankAccount);
  return check([
    { field: "name", label: "公司名稱", issue: required(f.name) },
    { field: "shortName", label: "簡稱", issue: required(f.shortName) },
    { field: "category", label: "類別", issue: required(f.category) },
    { field: "taxId", label: "統編", issue: taxIdIssue },
    { field: "contactName", label: "承辦窗口", issue: required(f.contactName) },
    {
      field: "phone",
      label: "電話／手機",
      issue:
        !f.phone.trim() && !f.mobile.trim()
          ? "電話或手機至少填一支"
          : (f.phone.trim() && !phoneOk(f.phone)) || (f.mobile.trim() && !phoneOk(f.mobile))
            ? "號碼看起來不完整"
            : null,
    },
    {
      field: "email",
      label: "E-mail",
      issue: !f.email.trim() ? "尚未填寫（匯款通知／對帳用）" : EMAIL_RE.test(f.email.trim()) ? null : "E-mail 格式不正確",
    },
    { field: "paymentTerms", label: "付款方式", issue: required(f.paymentTerms) },
    { field: "bankName", label: "銀行", issue: required(f.bankName) },
    {
      field: "bankCode",
      label: "銀行代碼",
      issue: !f.bankCode.trim() ? "尚未填寫" : /^\d{3}$/.test(f.bankCode.trim()) ? null : "銀行代碼須為 3 碼數字（例：017）",
    },
    {
      field: "bankAccount",
      label: "帳號",
      issue: !account ? "尚未填寫" : /^\d{6,20}$/.test(account) ? null : "帳號須為 6–20 碼數字",
    },
    {
      field: "bankAccountConfirm",
      label: "帳號確認",
      issue: !f.bankAccountConfirm.trim()
        ? "請再輸入一次帳號確認"
        : normalizeBankAccount(f.bankAccountConfirm) !== account
          ? "兩次輸入的帳號不一致"
          : null,
    },
    { field: "accountHolder", label: "戶名", issue: required(f.accountHolder) },
    { field: "bankChecked", label: "核對存摺資料", issue: f.bankChecked ? null : "請核對存摺／帳戶資料後勾選" },
  ]);
}

/** 表單 → POST /vendors body；必填未齊回 null（不能建）。 */
export function quickNewVendorBody(f: QuickNewVendorFields): VendorInput | null {
  if (!checkQuickNewVendor(f).complete) return null;
  const t = (v: string) => v.trim() || null;
  return {
    name: f.name.trim(),
    shortName: t(f.shortName),
    rosterKind: f.rosterKind,
    category: t(f.category),
    subCategory: t(f.subCategory),
    code: t(f.code),
    taxId: t(f.taxId),
    contactName: t(f.contactName),
    title: t(f.title),
    phone: t(f.phone),
    mobile: t(f.mobile),
    email: t(f.email),
    address: t(f.address),
    paymentTerms: t(f.paymentTerms),
    bankName: t(f.bankName),
    bankCode: t(f.bankCode),
    bankAccount: normalizeBankAccount(f.bankAccount),
    accountHolder: t(f.accountHolder),
    ...(f.cardStoragePath ? { cardStoragePath: f.cardStoragePath, source: "card_ocr" as const } : {}),
  };
}

/* ------------------------------------------------------------------ 客戶 -- */

export interface QuickNewClientFields {
  name: string;
  shortName: string;
  category: ClientCategory | "";
  region: string;
  code: string;
  taxId: string;
  invoiceType: InvoiceType | "";
  invoiceAddress: string;
  contactName: string;
  phone: string;
  contactPhone: string;
  email: string;
  paymentMethod: PaymentMethod | "";
  closingDay: string;
  paymentDay: string;
}

export const EMPTY_QUICK_NEW_CLIENT_FIELDS: QuickNewClientFields = {
  name: "", shortName: "", category: "", region: "", code: "", taxId: "", invoiceType: "",
  invoiceAddress: "", contactName: "", phone: "", contactPhone: "", email: "",
  paymentMethod: "", closingDay: "", paymentDay: "",
};

export function checkQuickNewClient(f: QuickNewClientFields): GuidedFormCheck {
  const taxId = f.taxId.trim();
  const taxIdIssue =
    f.invoiceType === "triplicate" && !taxId
      ? "三聯式發票必填統編"
      : taxId && !/^\d{8}$/.test(taxId)
        ? "統編須為 8 碼數字"
        : taxId && !isValidTaiwanTaxId(taxId)
          ? "統編檢查碼不符，請核對"
          : null;
  return check([
    { field: "name", label: "公司名稱", issue: required(f.name) },
    { field: "shortName", label: "簡稱", issue: required(f.shortName) },
    { field: "category", label: "分類", issue: f.category ? null : "尚未選擇" },
    { field: "invoiceType", label: "發票聯式", issue: f.invoiceType ? null : "尚未選擇" },
    { field: "taxId", label: "統編", issue: taxIdIssue },
    { field: "invoiceAddress", label: "發票地址", issue: required(f.invoiceAddress) },
    { field: "contactName", label: "承辦窗口", issue: required(f.contactName) },
    {
      field: "phone",
      label: "電話／手機",
      issue:
        !f.phone.trim() && !f.contactPhone.trim()
          ? "電話或手機至少填一支"
          : (f.phone.trim() && !phoneOk(f.phone)) || (f.contactPhone.trim() && !phoneOk(f.contactPhone))
            ? "號碼看起來不完整"
            : null,
    },
    {
      field: "email",
      label: "E-mail",
      issue: !f.email.trim() ? "尚未填寫（寄發票／請款用）" : EMAIL_RE.test(f.email.trim()) ? null : "E-mail 格式不正確",
    },
    { field: "paymentMethod", label: "收款方式", issue: f.paymentMethod ? null : "尚未選擇" },
    { field: "closingDay", label: "結帳日", issue: required(f.closingDay) },
    { field: "paymentDay", label: "付款日", issue: required(f.paymentDay) },
  ]);
}

/** 表單 → POST /clients body；必填未齊回 null（不能建）。 */
export function quickNewClientBodyFromFields(f: QuickNewClientFields): ClientInput | null {
  if (!checkQuickNewClient(f).complete) return null;
  const t = (v: string) => v.trim() || null;
  return {
    name: f.name.trim(),
    shortName: t(f.shortName),
    category: f.category || null,
    region: t(f.region),
    code: t(f.code),
    taxId: t(f.taxId),
    invoiceType: f.invoiceType || null,
    invoiceAddress: t(f.invoiceAddress),
    contactName: t(f.contactName),
    phone: t(f.phone),
    contactPhone: t(f.contactPhone),
    email: t(f.email),
    paymentMethod: f.paymentMethod || null,
    closingDay: t(f.closingDay),
    paymentDay: t(f.paymentDay),
  };
}

/* ------------------------------------------------------------------ 草稿 -- */

/**
 * 草稿暫存（localStorage）：關閉表單再開還在。
 * 廠商草稿**不存收款帳號**（bankAccount／bankAccountConfirm／bankChecked）——
 * 帳號明文放瀏覽器儲存不安全，關閉後重填帳號、其餘欄位都在（表單會明示）。
 */
export const QUICK_NEW_VENDOR_DRAFT_KEY = "aster:quick-new-vendor-draft:v1";
export const QUICK_NEW_CLIENT_DRAFT_KEY = "aster:quick-new-client-draft:v1";

export function vendorDraftToStore(f: QuickNewVendorFields): string {
  return JSON.stringify({ ...f, bankAccount: "", bankAccountConfirm: "", bankChecked: false });
}

export function vendorDraftFromStore(raw: string | null): QuickNewVendorFields | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<QuickNewVendorFields>;
    if (!parsed || typeof parsed !== "object") return null;
    return { ...EMPTY_QUICK_NEW_VENDOR, ...parsed, bankAccount: "", bankAccountConfirm: "", bankChecked: false };
  } catch {
    return null;
  }
}

export function clientDraftToStore(f: QuickNewClientFields): string {
  return JSON.stringify(f);
}

export function clientDraftFromStore(raw: string | null): QuickNewClientFields | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<QuickNewClientFields>;
    if (!parsed || typeof parsed !== "object") return null;
    return { ...EMPTY_QUICK_NEW_CLIENT_FIELDS, ...parsed };
  } catch {
    return null;
  }
}

/** 草稿是否有內容（決定要不要顯示「已還原草稿／清除草稿」）。 */
export function draftHasContent(fields: object): boolean {
  return Object.values(fields).some((v) => typeof v === "string" && v.trim() !== "" && v !== "supplier");
}

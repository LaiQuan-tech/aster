/**
 * 專案表單「少輸入」的帶入規則（純函式；新增頁、申請單、合約卡與專案設定共用）。
 * 共同原則：只有「空白」或「仍等於上一次自動帶入的值」才跟著換，人改過的一律不動。
 * 只用相對路徑／型別 import：vitest 沒設 `@/` 別名。
 */
import type { InvoiceType, PaymentMethod } from "./projects-ext-api";
import type { DocType, OurRole } from "./projects-api";

/** 空白或等於舊的自動值 → 換成新的自動值；否則保留人填的。 */
function follow<T extends string>(current: T, oldAuto: T, nextAuto: T): T {
  return current.trim() === "" || current === oldAuto ? nextAuto : current;
}

/* ------------------------------------------------------- 換客戶的請款慣例 --- */

export interface ClientTerms {
  invoiceType: InvoiceType | "";
  paymentMethod: PaymentMethod | "";
  closingDay: string;
  paymentDay: string;
}

type ClientTermsSource = {
  invoiceType?: InvoiceType | null;
  paymentMethod?: PaymentMethod | null;
  closingDay?: string | null;
  paymentDay?: string | null;
};

export function clientTermsOf(source: ClientTermsSource | null | undefined): ClientTerms {
  return {
    invoiceType: source?.invoiceType ?? "",
    paymentMethod: source?.paymentMethod ?? "",
    closingDay: source?.closingDay ?? "",
    paymentDay: source?.paymentDay ?? "",
  };
}

/**
 * 編輯專案換客戶：發票聯式、付款方式、結帳日、付款日空白或仍等於舊客戶的預設 → 換成新客戶的。
 * `next`＝新客戶的預設；換回專案原本的客戶時請傳專案已存的值，才不會留下假的「已修改」。
 */
export function termsForNewClient(current: ClientTerms, previous: ClientTerms, next: ClientTerms): ClientTerms {
  return {
    invoiceType: follow(current.invoiceType, previous.invoiceType, next.invoiceType),
    paymentMethod: follow(current.paymentMethod, previous.paymentMethod, next.paymentMethod),
    closingDay: follow(current.closingDay, previous.closingDay, next.closingDay),
    paymentDay: follow(current.paymentDay, previous.paymentDay, next.paymentDay),
  };
}

/* ------------------------------------------------- 設計內容金額 vs 銷售金額 --- */

function amountOf(value: string | number | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  const raw = String(value).replace(/,/g, "").trim();
  if (raw === "") return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

/** 設計內容各列金額合計與銷售金額（未稅）不同時的提示；兩邊有一邊沒填就不提示。只提醒、不擋存檔。 */
export function scopeAmountHint(amounts: ReadonlyArray<string | number | null | undefined>, salesAmount: string | number | null | undefined): string | null {
  const filled = amounts.map(amountOf).filter((n): n is number => n !== null);
  const sales = amountOf(salesAmount);
  if (filled.length === 0 || sales === null) return null;
  const total = Math.round(filled.reduce((sum, n) => sum + n, 0) * 100) / 100;
  const diff = Math.round((total - sales) * 100) / 100;
  if (diff === 0) return null;
  return `設計內容金額合計 ${total.toLocaleString()}，比銷售金額（未稅）${sales.toLocaleString()} ${diff > 0 ? "多" : "少"} ${Math.abs(diff).toLocaleString()}，請確認（不影響儲存）。`;
}

/* ------------------------------------------------------- 部門、歸屬年度 --- */

/** 選了負責人：部門空白或仍是前一位負責人的部門 → 帶新負責人的部門；新負責人沒有部門就不動。 */
export function deptForLead(currentDeptId: string, previousLeadDeptId: string | null | undefined, nextLeadDeptId: string | null | undefined): string {
  return nextLeadDeptId ? follow(currentDeptId, previousLeadDeptId ?? "", nextLeadDeptId) : currentDeptId;
}

/** 改開案日：歸屬年度空白或仍是原開案日的年度 → 跟著換；清掉開案日時不動。 */
export function fiscalYearForOpenedOn(currentYear: string, previousOpenedOn: string, nextOpenedOn: string): string {
  return nextOpenedOn ? follow(currentYear, previousOpenedOn.slice(0, 4), nextOpenedOn.slice(0, 4)) : currentYear;
}

/* --------------------------------------------------------- 新增合約文件 --- */

const DOC_TITLES: Record<DocType, string> = { contract: "合約書", quotation: "報價單", change_order: "追加減帳" };

export interface ContractAutoFields {
  title: string;
  counterparty: string;
}

/**
 * 新增文件的預設名稱與對方。名稱依類型；對方只有我方承攬／雙重身分時才是客戶——
 * 「我方定作」是發包給別人，對方不是客戶，不帶。
 */
export function contractDefaults(docType: DocType, ourRole: OurRole, clientName: string | null | undefined): ContractAutoFields {
  return { title: DOC_TITLES[docType], counterparty: ourRole === "client" ? "" : (clientName ?? "") };
}

/**
 * 新增文件「簽訂日」旁的說明。簽訂日一律不預設：三種文件（報價單、合約、追加減帳）只要是我方承攬都會進銷售金額。
 * 文字照後端 summarizeContracts（apps/api/src/services/project-money.ts）的實際規則——簽訂日只決定「哪張報價單最新」與
 * 「算不算已簽約」；合約與追加減帳的金額存檔就會計入，不看簽訂日。
 */
export function signedOnHint(docType: DocType, ourRole: OurRole): string {
  if (ourRole === "client") return "簽訂後再填，填了才算已簽約。我方定作（發包出去）的文件不計入銷售金額。";
  if (docType === "quotation") return "還沒簽請留空。沒有合約書時，銷售金額採用簽訂日最新的報價單；若所有報價單都沒填簽訂日，則採用最新建立的一張。";
  if (docType === "contract") return "簽訂後再填，填了才算已簽約。金額存檔後就會計入銷售金額，不看簽訂日（已有主合約時只算主合約）。";
  return "簽訂後再填。追加減帳的金額存檔後就會計入銷售金額，不看簽訂日。";
}

/** 換類型／我方角色：名稱、對方還是自動帶的才跟著換。 */
export function followContractDefaults(current: ContractAutoFields, previous: ContractAutoFields, next: ContractAutoFields): ContractAutoFields {
  return { title: follow(current.title, previous.title, next.title), counterparty: follow(current.counterparty, previous.counterparty, next.counterparty) };
}

/* ------------------------------------------------------------- 其他支出 --- */

export const OTHER_EXPENSES_NOTE = "其他支出有算進本案支出與利潤，沒有算進集團總覽與獎金毛利。";

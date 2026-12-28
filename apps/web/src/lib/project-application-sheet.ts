/**
 * 專案明細頁上半部「專案申請單」表格版面的純資料層（2026-10-27 業主：明細頁要跟公司 Word
 * 申請單一模一樣）。版面定義（哪一列、哪一格、跨幾欄、哪些是藍底標題格）、草稿 ↔ 專案欄位
 * 的對應、只送變更欄位的 diff、付款階段／發包單位的列展開都在這裡，畫面元件
 * （app/admin/projects/[id]/_sections/ApplicationSheet.tsx）只負責把格子畫出來。
 *
 * ⚠️ vitest 沒設 `@/` 別名：這支只能用相對路徑、且只 import 型別或不依賴 `@/` 的模組。
 */
import { isOurContract, type Contract } from "./projects-api";
import type {
  BillingExt,
  DesignScopeItem,
  InvoiceType,
  PaymentMethod,
  ProjectDetail,
  ProjectEngineers,
  ProjectMoney,
  Subcontract,
  UpdateProjectExtBody,
} from "./projects-ext-api";
import type { ShareEdit } from "./project-billing-shares";
import { PROJECT_NO_MAX } from "./project-no";
import { PROJECT_NAME_REQUIRED_MESSAGE } from "./project-application-copy";

/* ============================================================ 版面 == */

/**
 * Word 表格的欄寬（twips，gridCol 去掉最左側 43 的縮排欄）。畫面用 CSS grid 依比例重現，
 * 每一格的跨欄數（gridSpan）都對得回這 16 欄。
 */
export const APPLICATION_SHEET_COLUMNS: readonly number[] = [
  1402, 710, 893, 241, 1275, 185, 666, 251, 720, 446, 284, 1035, 425, 524, 1733, 43,
];
export const APPLICATION_SHEET_COLUMN_COUNT = APPLICATION_SHEET_COLUMNS.length;

/** 可編輯／帶值的格子；畫面元件依 key 決定畫輸入框或唯讀文字。 */
export type SheetField =
  | "siteAddress"
  | "siteAreaM2"
  | "designScope"
  | "clientName"
  | "clientPhone"
  | "invoiceAddress"
  | "orderDocument"
  | "clientContact"
  | "clientFax"
  | "clientTaxId"
  | "invoiceType"
  | "remarks"
  | "amountUntaxed"
  | "taxAmount"
  | "amountTotal"
  | "closingDay"
  | "paymentDay"
  | "paymentMethod";

export interface SheetCell {
  /** 跨幾欄（Word gridSpan）。 */
  span: number;
  /** 固定標題文字（照 Word 原字，含全形冒號與空白）。 */
  label?: string;
  field?: SheetField;
  /** Word 的淺藍底（shd DAEEF3）。 */
  shade?: boolean;
  /** 往下合併幾列（Word vMerge）；省略＝1。 */
  rowSpan?: number;
  /** 被上方合併格佔住的位置：不畫，只用來讓每列的欄數加總維持 16。 */
  covered?: boolean;
  /** 整列標題（「專 案 明 細」）。 */
  title?: boolean;
}

/** Word 表格上半部（專案明細～付款方式），一列一個陣列，順序與跨欄照原檔。 */
export const APPLICATION_SHEET_TOP_ROWS: readonly (readonly SheetCell[])[] = [
  [{ span: 16, label: "專 案 明 細", shade: true, title: true }],
  [{ span: 2, label: "設計地點：" }, { span: 14, field: "siteAddress" }],
  [{ span: 2, label: "設計面積：" }, { span: 14, field: "siteAreaM2" }],
  [{ span: 2, label: "設計內容：" }, { span: 14, field: "designScope" }],
  [
    { span: 2, label: "客戶名稱:", shade: true },
    { span: 6, field: "clientName" },
    { span: 1, label: "電話:", shade: true },
    { span: 5, field: "clientPhone" },
    { span: 2, label: "備  註:", shade: true },
  ],
  [
    { span: 2, label: "發票地址:", shade: true },
    { span: 6, field: "invoiceAddress" },
    { span: 1, label: "訂單:", shade: true },
    { span: 5, field: "orderDocument" },
    { span: 2, field: "remarks", rowSpan: 3 },
  ],
  [
    { span: 2, label: "採購承辦:", shade: true },
    { span: 6, field: "clientContact" },
    { span: 1, label: "傳真:", shade: true },
    { span: 5, field: "clientFax" },
    { span: 2, covered: true },
  ],
  [
    { span: 2, label: "統一編號:", shade: true },
    { span: 6, field: "clientTaxId" },
    { span: 1, label: "發票:", shade: true },
    { span: 5, field: "invoiceType" },
    { span: 2, covered: true },
  ],
  [
    { span: 2, label: "銷售金額:", shade: true },
    { span: 1, label: "未稅:", shade: true },
    { span: 3, field: "amountUntaxed" },
    { span: 2, label: "營業稅:", shade: true },
    { span: 3, field: "taxAmount" },
    { span: 2, label: "銷售總額:", shade: true },
    { span: 3, field: "amountTotal" },
  ],
  [
    { span: 2, label: "付款方式：", shade: true },
    { span: 1, label: "結帳日", shade: true },
    { span: 3, field: "closingDay" },
    { span: 2, label: "付款", shade: true },
    { span: 3, field: "paymentDay" },
    { span: 2, label: "付款方式：", shade: true },
    { span: 3, field: "paymentMethod" },
  ],
];

/**
 * 付款階段每一列的跨欄：階段｜金額｜%｜發票號碼｜發票日期｜入帳日期｜備註（2026-11-09 業主：金額為主要輸入、
 * 金額與 % 對調，入帳日期右邊加備註＝期別 note）。欄名只在付款階段上方的小表頭印一次，
 * 各列只放值（不再每列夾「發票號碼:」標籤格——16 欄格線裡單欄太窄，標籤會溢出蓋住金額）。
 * 公會代墊列：說明「審迄還款」吃掉發票號碼＋發票日期兩格。
 */
export const APPLICATION_STAGE_SPANS = [2, 2, 1, 3, 3, 2, 3] as const;
export const APPLICATION_STAGE_HEADERS = ["階段", "金額", "%", "發票號碼", "發票日期", "入帳日期", "備註"] as const;

/**
 * 看得到每期款獎金分潤的人（2026-11-11，access.billingShares）：付款階段改成 9 欄
 * 階段｜金額｜%｜發票號碼｜發票日期｜入帳日期｜獎金分潤｜備註｜發獎金日。
 * Word 的 16 欄格線切不出 9 個夠寬的格子（最右一欄只有 43 twips），所以這時付款階段改畫在自己的小格線裡，
 * 欄寬比例如下（fr）；看不到的人維持上面 7 欄、與 Word 原版相同。
 */
export const APPLICATION_STAGE_BONUS_HEADERS = ["階段", "金額", "%", "發票號碼", "發票日期", "入帳日期", "獎金分潤", "備註", "發獎金日"] as const;

/**
 * 付款階段各欄標題的說明（游標移到標題上顯示；2026-12-03 業主要求）。
 * 新增專案表單與專案申請單共用，措辭一致。
 */
export const STAGE_HEADER_HINTS: Readonly<Record<string, string>> = {
  期別: "第幾期。存檔後依畫面順序自動編號；技師公會代墊固定排在最後一期。",
  名稱: "這一期的名稱，例如「簽約款」「建照核准」「驗收款」「保留款」。",
  階段: "這一期的名稱，例如「簽約款」「建照核准」「驗收款」。按住左側 ⠿ 可上下拖移調整順序。",
  "%": "這一期占銷售金額（未稅）的比例。填 % 系統自動算金額；最後一期會自動吸收四捨五入的尾差，合計一定等於合約金額。",
  預估金額: "系統依「銷售金額（未稅）× %」算出的金額，最後一期含尾差調整。有填「指定金額」時以指定金額為準。",
  指定金額: "不照 % 算、直接寫死的金額（例如業主要求這期付固定金額）。填了就以這個金額為準。",
  指定理由: "有填 %、又填了不同的指定金額時，要說明為什麼（例：業主要求本期多付）。只填金額、沒填 % 可以不填，系統自動記「依金額直接指定」。",
  預計日: "預計請款的日期，只供排程參考，不影響金額。",
  備註: "自由填寫，不影響金額。",
  金額: "這一期應收金額（未稅）。直接填金額時，% 會自動換算；最後一期自動吸收尾差。",
  發票號碼: "填了＝登記這一期已開發票。開票後該期金額凍結，要改請按「修正」。",
  發票日期: "開立發票的日期。",
  入帳日期: "款項實際入帳的日期。填了＝登記已入帳，該期金額凍結、不能再改或移除。",
  獎金分潤: "這一期的本期獎金，以及分給哪些人、各多少。",
  發獎金日: "發獎金日落在哪一季，這一期的獎金就自動列入該季的季獎金批次發放。",
};
export const APPLICATION_STAGE_BONUS_WEIGHTS = [1.9, 1.15, 0.8, 1.1, 1.2, 1.2, 1.3, 1.25, 1.2] as const;

/**
 * 發包區（2026-11-09 業主改版）：每家發包單位一列、由上到下排；表頭一列「#｜發包單位｜聯絡資料｜項目｜發包金額｜請款依據｜（移除）」，
 * 發包小計／其他支出／利潤／毛利率放在列表下方一列。「移除」欄只在可編輯的螢幕版出現（列印不印）。
 */
export const APPLICATION_SUBCONTRACT_HEADERS = ["#", "發包單位", "聯絡資料", "項目", "發包金額", "請款依據"] as const;
export const APPLICATION_SUMMARY_LABELS = ["發包小計", "其他支出", "利潤", "毛利率"] as const;
/** 發包列至少畫幾列（沒有下包時也留空白列可填／列印手寫，同舊版 Word 一組三欄）。 */
export const MIN_SUBCONTRACT_ROWS = 3;
/** Word 付款階段固定 7 期＋第 8 列技師公會代墊（kind=guild_advance；名稱可空白）；期數不足 7 期時補空白列維持版面。 */
export const MIN_INSTALLMENT_ROWS = 7;

/* ======================================================== 分區列印 == */

/**
 * 列印申請單的分區勾選（B6）。新版面是一張固定格線的表，不能整塊抽掉（會在格線裡留下黑洞），
 * 所以取消勾選＝那一區的「內容格」列印時留白、標題與框線照印（像一張空白申請單）；螢幕上淡化。
 * 「合約與印花稅」是表格下方另外一張表，取消勾選就整張不印（與舊版相同）。
 */
export type PrintBlockKey = "customer" | "sales" | "payment" | "engineers" | "subcontract" | "contracts";

export const PRINT_BLOCKS: { key: PrintBlockKey; label: string }[] = [
  { key: "customer", label: "客戶資料" },
  { key: "sales", label: "銷售金額" },
  { key: "payment", label: "付款階段" },
  { key: "engineers", label: "協力技師" },
  { key: "subcontract", label: "發包單位" },
  { key: "contracts", label: "合約與印花稅" },
];

/** 上半部每個內容格屬於哪一個列印區塊；付款階段各列屬 payment、發包單位區塊屬 subcontract。 */
export const SHEET_FIELD_PRINT_BLOCK: Record<SheetField, PrintBlockKey> = {
  siteAddress: "customer",
  siteAreaM2: "customer",
  designScope: "customer",
  clientName: "customer",
  clientPhone: "customer",
  invoiceAddress: "customer",
  orderDocument: "customer",
  clientContact: "customer",
  clientFax: "customer",
  clientTaxId: "customer",
  invoiceType: "customer",
  remarks: "engineers",
  amountUntaxed: "sales",
  taxAmount: "sales",
  amountTotal: "sales",
  closingDay: "payment",
  paymentDay: "payment",
  paymentMethod: "payment",
};

/* ============================================================ 草稿 == */

export interface EngineerDraft {
  vendorId: string | null;
  name: string | null;
}

/** 申請單表格裡可直接編輯的欄位（全部以字串保存，輸入中途不轉型）。 */
export interface ApplicationSheetDraft {
  /** 工程名稱（＝專案名稱）。必填。 */
  name: string;
  /** 合約編號（≠ 抬頭的專案序號 code）：自由輸入、選填、≤100 字；空白＝清空（存 null）。 */
  projectNo: string;
  /** 抬頭「民國　年　月　日」＝開案日期，'YYYY-MM-DD' 或 ""。 */
  openedOn: string;
  /** 抬頭左上角的承接公司。"" ＝沿用租戶預設公司（專案上 company_id 為 null）。 */
  companyId: string;
  /** 客戶名稱。"" ＝未指定。 */
  clientId: string;
  siteAddress: string;
  siteAreaM2: string;
  designScope: DesignScopeItem[];
  invoiceType: InvoiceType | "";
  paymentMethod: PaymentMethod | "";
  closingDay: string;
  paymentDay: string;
  /** 其他支出（只有 finance 看得到、改得了）。 */
  otherExpenses: string;
  /** 備註欄的協力技師（依租戶設定的科別）。 */
  engineers: Record<string, EngineerDraft>;
  /** 付款階段「技師公會代墊」列的「審迄還款」（自由文字，≤200 字；2026-10-28）。 */
  guildRepaymentNote: string;
  /*
   * ↓ 以下是「整張表直接編輯」（2026-10-29 業主：為什麼表格不能直接編輯？）新增的部分。
   * 這些格子的資料不在專案上（客戶名冊、合約、請款期程、副委託），所以草稿只存「使用者改過的格子」
   * （疊加層），是否真的有變由 project-application-sheet-save.ts 跟最新資料比對；
   * 重新載入時疊加層原樣保留（rebaseApplicationSheetDraft 的通用規則：跟舊基準＝空物件不同就保留）。
   */
  /** 客戶名冊欄位（電話、發票地址、採購承辦、傳真、統編），只套用在草稿目前選的客戶上；換客戶時清空。 */
  clientEdits: Partial<Record<ClientSheetField, string>>;
  /** 訂單格新勾選的文件類型（本案還沒有該類文件時，儲存時建立）；"" ＝沒勾新的。 */
  orderDocType: "" | "contract" | "quotation";
  /**
   * 訂單已有文件、改勾另一種（合約書⇄報價單）時的理由（2026-12-03）：儲存時先建新文件、再作廢舊的，
   * 作廢要理由（同下方「合約與報價單」卡）。
   */
  orderSwitchReason?: string;
  /** 銷售金額「未稅」格的輸入；null ＝沒動過（顯示系統現值）。 */
  amountUntaxed: string | null;
  /** 付款階段各列改過的格子；key 見 stageRowKey()。 */
  stageEdits: Record<string, StageEdit>;
  /** 使用者按「＋ 新增一期」多開的空白一般期款列數（接在既有／補版面的列之後、技師公會代墊之前；2026-11-18 期數不限）。 */
  stageExtraRows: number;
  /** 標記要移除的既有期別 id（儲存時整批 PUT 不帶這些＝後端軟刪；已請款／開票／入帳／有分潤的不可標記）。 */
  stageRemovedIds: string[];
  /**
   * 付款階段一般期別拖曳後的順序（stageRowKey 清單；2026-12-03）。省略＝照期別編號。
   * 清單裡沒有的列（例如之後才「＋ 新增一期」的）排在最後；技師公會代墊不參與排序、固定最後一列。
   */
  stageOrder?: string[];
  /** 發包各列改過的格子；key 見 applicationSubcontractRows()。 */
  subEdits: Record<string, SubEdit>;
  /** 使用者按「＋ 新增一列發包」多開的列數。 */
  subExtraRows: number;
  /** 標記要移除的既有副委託 id（儲存時整批 PUT 不帶這些＝後端軟刪，需填理由；已有付款紀錄的後端不准移除）。 */
  subRemovedIds: string[];
  /** 移除發包的理由（後端 deleteReason）。 */
  subDeleteReason: string;
  /** 每期款獎金分潤的修改（2026-11-11；key 同 stageEdits）。只有 access.editBillingShares 的人會有內容。 */
  shareEdits: Record<string, ShareEdit>;
  /** 2026-11-19 專案獎金上限比例（%，字串保存）；undefined＝沒動過（沿用已存的）。 */
  billingCapPct?: string;
}

/** 申請單上屬於客戶名冊的格子（「採購承辦」＝聯絡人姓名＋電話兩個欄位）。 */
export type ClientSheetField = "phone" | "invoiceAddress" | "contactName" | "contactPhone" | "fax" | "taxId";
export const CLIENT_SHEET_FIELDS: readonly ClientSheetField[] = ["phone", "invoiceAddress", "contactName", "contactPhone", "fax", "taxId"];
export const CLIENT_SHEET_FIELD_LABELS: Record<ClientSheetField, string> = {
  phone: "電話",
  invoiceAddress: "發票地址",
  contactName: "採購承辦姓名",
  contactPhone: "採購承辦電話",
  fax: "傳真",
  taxId: "統一編號",
};

/** 付款階段一列可直接改的格子（全部字串，輸入中途不轉型）。 */
export interface StageEdit {
  milestone?: string;
  percentage?: string;
  amount?: string;
  /** 改了金額（＝人工指定）時的理由；後端要求必填，沿用既有理由時可不填。 */
  overrideReason?: string;
  receivedOn?: string;
  invoiceNo?: string;
  /** 發票日期（YYYY-MM-DD）；沒填＝登記開票當天（後端預設）。 */
  invoicedOn?: string;
  /** 備註（期別 note）。 */
  note?: string;
  /** 預計日（期別 planned_on，YYYY-MM-DD；2026-12-10 編輯頁補上）。 */
  plannedOn?: string;
}

/** 發包單位一欄可直接改的格子。 */
export interface SubEdit {
  vendorName?: string;
  contact?: string;
  item?: string;
  amount?: string;
  billingBasis?: string;
}

/** 審迄還款的長度上限（與 API zod、DB CHECK projects_guild_repayment_note_len_chk 相同）。 */
export const GUILD_REPAYMENT_NOTE_MAX = 200;

/**
 * 技師欄位＝租戶設定的科別；專案上已經有值、但設定裡沒有的科別（改過設定、或 backfill 前的舊 key）
 * 接在後面保留，免得一開畫面就把既有資料弄丟。
 */
export function engineerDraftOf(
  engineers: ProjectEngineers | null | undefined,
  disciplines: readonly string[],
): Record<string, EngineerDraft> {
  const keys = [...disciplines];
  for (const key of Object.keys(engineers ?? {})) if (!keys.includes(key)) keys.push(key);
  const out: Record<string, EngineerDraft> = {};
  for (const key of keys) {
    const assignment = engineers?.[key];
    out[key] = { vendorId: assignment?.vendorId ?? null, name: assignment?.name ?? null };
  }
  return out;
}

export function applicationSheetDraftOf(project: ProjectDetail, disciplines: readonly string[]): ApplicationSheetDraft {
  return {
    name: project.name ?? "",
    projectNo: project.projectNo ?? "",
    openedOn: project.openedOn ?? "",
    companyId: project.companyId ?? "",
    clientId: project.clientId ?? "",
    siteAddress: project.siteAddress ?? "",
    siteAreaM2: project.siteAreaM2 != null ? String(project.siteAreaM2) : "",
    designScope: (project.designScope ?? []).map((row) => ({ ...row })),
    invoiceType: project.invoiceType ?? "",
    paymentMethod: project.paymentMethod ?? "",
    closingDay: project.closingDay ?? "",
    paymentDay: project.paymentDay ?? "",
    otherExpenses: project.otherExpenses != null ? String(project.otherExpenses) : "",
    engineers: engineerDraftOf(project.engineers, disciplines),
    guildRepaymentNote: project.guildRepaymentNote ?? "",
    clientEdits: {},
    orderDocType: "",
    amountUntaxed: null,
    stageEdits: {},
    stageExtraRows: 0,
    stageRemovedIds: [],
    subEdits: {},
    subExtraRows: 0,
    subRemovedIds: [],
    subDeleteReason: "",
    shareEdits: {},
  };
}

/* ============================================================ 驗證 == */

function parseOptionalNumber(value: string): number | null | "invalid" {
  const trimmed = value.trim().replace(/,/g, "");
  if (trimmed === "") return null;
  const n = Number(trimmed);
  return Number.isFinite(n) && n >= 0 ? n : "invalid";
}

/**
 * 存檔前的檢查錯誤：message 給清單／按鈕旁顯示，field 對應申請單上的格子（標紅用）。
 * field：name｜siteAreaM2｜otherExpenses｜orderDocType｜amountUntaxed｜taxId｜guildRepaymentNote｜designScope:<列>｜
 * stage:<列key>:<percentage|amount|receivedOn|invoiceNo|invoicedOn|overrideReason>｜sub:<欄key>:amount。
 */
export interface SheetError {
  field: string;
  message: string;
}

/** 存檔前的檢查，回人看得懂的訊息；空陣列＝可以存。 */
export function applicationSheetErrors(draft: ApplicationSheetDraft, opts: { canFinance: boolean }): SheetError[] {
  const errors: SheetError[] = [];
  if (!draft.name.trim()) errors.push({ field: "name", message: PROJECT_NAME_REQUIRED_MESSAGE });
  if ([...(draft.projectNo ?? "").trim()].length > PROJECT_NO_MAX) errors.push({ field: "projectNo", message: `合約編號最多 ${PROJECT_NO_MAX} 字。` });
  if (parseOptionalNumber(draft.siteAreaM2) === "invalid") errors.push({ field: "siteAreaM2", message: "設計面積必須是 0 以上的數字。" });
  if (opts.canFinance && parseOptionalNumber(draft.otherExpenses) === "invalid") errors.push({ field: "otherExpenses", message: "其他支出必須是 0 以上的數字。" });
  draft.designScope.forEach((row, idx) => {
    if (!row.discipline.trim() && ((row.item ?? "").trim() || row.amount != null)) {
      errors.push({ field: `designScope:${idx}`, message: "設計內容每一列都要填科別（只填項目或金額的列存不進去）。" });
    }
  });
  if (draft.guildRepaymentNote.trim().length > GUILD_REPAYMENT_NOTE_MAX) {
    errors.push({ field: "guildRepaymentNote", message: `審迄還款最多 ${GUILD_REPAYMENT_NOTE_MAX} 字。` });
  }
  draft.designScope.forEach((row, idx) => {
    if (row.amount != null && (!Number.isFinite(row.amount) || row.amount < 0)) {
      errors.push({ field: `designScope:${idx}`, message: "設計內容的金額必須是 0 以上的數字。" });
    }
  });
  return errors;
}

/* ============================================================ diff == */

function textOrNull(value: string | null | undefined): string | null {
  const trimmed = (value ?? "").trim();
  return trimmed === "" ? null : trimmed;
}

function normalizeScope(rows: readonly DesignScopeItem[]): DesignScopeItem[] {
  return rows
    .filter((row) => row.discipline.trim())
    .map((row) => ({ discipline: row.discipline.trim(), item: textOrNull(row.item), amount: row.amount ?? null }));
}

function normalizeEngineer(value: { vendorId?: string | null; name?: string | null } | null | undefined): EngineerDraft | null {
  if (!value) return null;
  const vendorId = value.vendorId ?? null;
  const name = textOrNull(value.name);
  return vendorId || name ? { vendorId, name } : null;
}

/**
 * 草稿跟專案現值比，**只回有變的欄位**（PATCH /projects/:id）。沒改的欄位一律不送——
 * 不會因為存申請單就把別人剛改的值蓋回去，也不會碰到沒權限的欄位。
 *
 * - 看不到錢（canFinance=false）的人整份唯讀，回空物件（後端 PATCH 需要 canManage）。
 * - 其他支出、設計內容金額屬 finance；設計內容整份有變才整份送。
 * - 協力技師：有變才整份送＝設定裡的科別＋專案上已停用科別的現值；使用者清除的已停用科別送 null。
 */
export function applicationSheetPatch(
  project: ProjectDetail,
  draft: ApplicationSheetDraft,
  opts: { disciplines: readonly string[]; canFinance: boolean },
): UpdateProjectExtBody {
  if (!opts.canFinance) return {};
  const patch: UpdateProjectExtBody = {};

  const name = draft.name.trim();
  if (name && name !== project.name) patch.name = name;

  // 合約編號：去頭尾空白、空白＝null；舊版 API 沒回 projectNo（undefined）視同 null。超過上限不送（errors 會擋）。
  const projectNo = textOrNull(draft.projectNo);
  if (projectNo !== textOrNull(project.projectNo) && [...(projectNo ?? "")].length <= PROJECT_NO_MAX) patch.projectNo = projectNo;

  const openedOn = draft.openedOn || null;
  if (openedOn !== (project.openedOn ?? null)) patch.openedOn = openedOn;

  const companyId = draft.companyId || null;
  if (companyId !== (project.companyId ?? null)) patch.companyId = companyId;

  const clientId = draft.clientId || null;
  if (clientId !== (project.clientId ?? null)) patch.clientId = clientId;

  const siteAddress = textOrNull(draft.siteAddress);
  if (siteAddress !== (project.siteAddress ?? null)) patch.siteAddress = siteAddress;

  const area = parseOptionalNumber(draft.siteAreaM2);
  if (area !== "invalid" && area !== (project.siteAreaM2 ?? null)) patch.siteAreaM2 = area;

  const scope = normalizeScope(draft.designScope);
  if (JSON.stringify(scope) !== JSON.stringify(normalizeScope(project.designScope ?? []))) patch.designScope = scope;

  const invoiceType = draft.invoiceType || null;
  if (invoiceType !== (project.invoiceType ?? null)) patch.invoiceType = invoiceType;

  const paymentMethod = draft.paymentMethod || null;
  if (paymentMethod !== (project.paymentMethod ?? null)) patch.paymentMethod = paymentMethod;

  const closingDay = textOrNull(draft.closingDay);
  if (closingDay !== (project.closingDay ?? null)) patch.closingDay = closingDay;

  const paymentDay = textOrNull(draft.paymentDay);
  if (paymentDay !== (project.paymentDay ?? null)) patch.paymentDay = paymentDay;

  const other = parseOptionalNumber(draft.otherExpenses);
  // 後端把 null 存成 0（serializeProject 也回 0），所以 null 與 0 視為同值。
  if (other !== "invalid" && (other ?? 0) !== (project.otherExpenses ?? 0)) patch.otherExpenses = other;

  const guildRepaymentNote = textOrNull(draft.guildRepaymentNote);
  if (guildRepaymentNote !== textOrNull(project.guildRepaymentNote)) patch.guildRepaymentNote = guildRepaymentNote;

  const engineersChanged =
    opts.disciplines.some(
      (d) => JSON.stringify(normalizeEngineer(draft.engineers[d])) !== JSON.stringify(normalizeEngineer(project.engineers?.[d])),
    ) ||
    // 已停用科別：使用者按了「清除」（草稿清空、專案上仍有值）也算有變。
    Object.keys(project.engineers ?? {}).some(
      (k) => !opts.disciplines.includes(k) && normalizeEngineer(project.engineers?.[k]) !== null && normalizeEngineer(draft.engineers[k]) === null,
    );
  if (engineersChanged) {
    const engineers: ProjectEngineers = {};
    for (const d of opts.disciplines) engineers[d] = normalizeEngineer(draft.engineers[d]);
    // 專案上已停用科別的技師原樣帶回（清除過的送 null），不會因為存別的科別就被洗掉。
    for (const [k, v] of Object.entries(project.engineers ?? {})) {
      if (!opts.disciplines.includes(k) && normalizeEngineer(v) !== null) engineers[k] = normalizeEngineer(draft.engineers[k]);
    }
    patch.engineers = engineers;
  }

  return patch;
}

/**
 * 重新載入專案後（下方其他卡片存檔會整頁重抓），把使用者在申請單上還沒存的修改疊回新資料上：
 * 每個欄位若草稿跟「舊的載入值」一樣（沒動過）就換成新載入值，動過的保留使用者的輸入。
 * 不會因為存了別張卡片就默默清掉申請單草稿。
 */
export function rebaseApplicationSheetDraft(
  oldBase: ApplicationSheetDraft,
  newBase: ApplicationSheetDraft,
  draft: ApplicationSheetDraft,
): ApplicationSheetDraft {
  const out = { ...newBase } as Record<keyof ApplicationSheetDraft, unknown>;
  for (const key of Object.keys(newBase) as Array<keyof ApplicationSheetDraft>) {
    if (key === "engineers") continue;
    if (JSON.stringify(draft[key]) !== JSON.stringify(oldBase[key])) out[key] = draft[key];
  }
  // 協力技師逐科合併：動過的科別保留草稿，其餘用新值。
  const engineers: Record<string, EngineerDraft> = { ...newBase.engineers };
  for (const [k, v] of Object.entries(draft.engineers)) {
    if (JSON.stringify(v) !== JSON.stringify(oldBase.engineers[k])) engineers[k] = v;
  }
  out.engineers = engineers;
  return out as unknown as ApplicationSheetDraft;
}

/** 未儲存的變更數（存檔鈕旁提示用）。 */
export function applicationSheetDirtyCount(
  project: ProjectDetail,
  draft: ApplicationSheetDraft,
  opts: { disciplines: readonly string[]; canFinance: boolean },
): number {
  return Object.keys(applicationSheetPatch(project, draft, opts)).length;
}

/* ====================================================== 帶入的資料 == */

/** Word 寫法的民國日期 'yyy.m.d'（例：110.8.10）。空值回 ""。 */
export function rocDots(iso: string | null | undefined): string {
  if (!iso) return "";
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso);
  if (!m) return iso;
  return `${Number(m[1]) - 1911}.${Number(m[2])}.${Number(m[3])}`;
}

/** 抬頭「民國　年　月　日」的三段；空值回 null。 */
export function rocDateParts(iso: string | null | undefined): { year: number; month: number; day: number } | null {
  if (!iso) return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso);
  if (!m) return null;
  return { year: Number(m[1]) - 1911, month: Number(m[2]), day: Number(m[3]) };
}

function isNewerDoc(a: Contract, b: Contract): boolean {
  if (a.signedOn !== b.signedOn) {
    if (a.signedOn === null) return false;
    if (b.signedOn === null) return true;
    return a.signedOn > b.signedOn;
  }
  return a.createdAt > b.createdAt;
}

/**
 * 「訂單」格：跟後端 summarizeContracts() 同一套邏輯——我方承攬、優先看合約（簽訂日新的優先，
 * 沒簽訂日的排後面），沒有合約才退用最新報價單。
 */
export function latestOrderDocument(list: readonly Contract[]): Contract | null {
  let latestContract: Contract | null = null;
  let latestQuotation: Contract | null = null;
  for (const c of list) {
    if (!isOurContract(c.ourRole)) continue;
    if (c.docType === "quotation") {
      if (!latestQuotation || isNewerDoc(c, latestQuotation)) latestQuotation = c;
    } else if (c.docType === "contract") {
      if (!latestContract || isNewerDoc(c, latestContract)) latestContract = c;
    }
  }
  return latestContract ?? latestQuotation;
}

/**
 * 合約卡新增報價單、沒填簽訂日或簽訂日早於現有最新報價單時的提示（2026-12-11 驗收）：「最新報價單」以簽訂日優先（同後端 summarizeContracts newer()），
 * 沒填簽訂日的報價單排在有簽訂日的後面。本案沒有合約書、又已經有一張有簽訂日的報價單時，這張新的不會變成最新——
 * 銷售金額（未稅）與付款階段分母（有追加減時）仍以那張為準。選擇提示而不強制必填：還沒簽的報價單沒有簽訂日是常態，
 * 擋下反而逼人亂填日期；提示講清楚後果、要以這張為準的人自己補日期。不需要提示＝null。
 */
export function quotationNotLatestHint(contracts: readonly Contract[], docType: string, signedOn: string): string | null {
  if (docType !== "quotation") return null;
  const ours = contracts.filter((c) => isOurContract(c.ourRole));
  if (ours.some((c) => c.docType === "contract")) return null;
  let latest: Contract | null = null;
  for (const c of ours) if (c.docType === "quotation" && (!latest || isNewerDoc(c, latest))) latest = c;
  if (!latest || !latest.signedOn) return null;
  const date = signedOn.trim();
  // 填了簽訂日、且不早於現有最新報價單（同日時新建的較晚建立＝最新）→ 這張會成為最新，不提示。
  if (date !== "" && date >= latest.signedOn) return null;
  const amount = latest.amount != null ? latest.amount.toLocaleString("zh-TW") : "（未填金額）";
  const why = date === "" ? "沒填簽訂日的報價單" : `簽訂日 ${date} 早於現有最新報價單，這張`;
  return `${why}不會被當成最新報價單（「最新」以簽訂日為準），銷售金額仍以「${latest.title ?? "報價單"}」${amount}（簽訂日 ${latest.signedOn}）計；要以這張為準，請把簽訂日填成 ${latest.signedOn} 或之後。`;
}

/** 「訂單:」格的勾選框：Word 原檔是「■合約書 110.7.20」。 */
export function orderDocumentCells(doc: Pick<Contract, "docType" | "signedOn"> | null): Array<{ label: string; checked: boolean; date: string }> {
  return [
    { label: "合約書", checked: doc?.docType === "contract", date: doc?.docType === "contract" ? rocDots(doc.signedOn) : "" },
    { label: "報價單", checked: doc?.docType === "quotation", date: doc?.docType === "quotation" ? rocDots(doc.signedOn) : "" },
  ];
}

export interface ApplicationStageRow {
  /** 列首的編號（1 起算，技師公會代墊接在最後一期之後）；拖曳排序後是畫面上的位置。 */
  no: number;
  /**
   * 草稿 key（stageEdits／shareEdits／stageOrder 用）。建列時依「排序前」的列號定下，拖曳後不變，
   * 所以空白列的修改不會因為換位置而跑到別列。省略時由 stageRowKey 依 id／列號推算。
   */
  key?: string;
  kind: "installment" | "guild_advance";
  /** 期別名稱（milestone）；空白列為 ""。 */
  milestone: string;
  percentage: number | null;
  amount: number | null;
  receivedOn: string | null;
  invoiceNo: string | null;
  invoicedOn: string | null;
  /** 系統裡真的有這一期（false＝補版面的空白列）。 */
  exists: boolean;
  /** 期別 id（空白列 null）。 */
  id: string | null;
  /** 已請款（金額凍結，表格裡不能改金額）。 */
  billed: boolean;
  /** 人工覆寫的理由（改金額時沿用）。 */
  overrideReason: string | null;
  /** 備註（期別 note；空白列 ""）。 */
  note: string;
}

/** 付款階段每一列在草稿 stageEdits 裡的 key：既有期別用 id，空白列用列號（公會代墊固定一列）。 */
export function stageRowKey(row: Pick<ApplicationStageRow, "id" | "kind" | "no"> & { key?: string }): string {
  if (row.key) return row.key;
  if (row.id) return row.id;
  return row.kind === "guild_advance" ? "new-guild" : `new-installment-${row.no}`;
}

/**
 * 付款階段：一般期別依期別編號排序，不足 7 期補空白列（Word 固定 1～7），
 * 最後一列固定是技師公會代墊。專案明細頁不截斷：超過 7 期全部列出。
 */
export function applicationStageRows(billings: readonly BillingExt[], extraRows = 0): ApplicationStageRow[] {
  const installments = billings.filter((b) => b.kind === "installment").sort((a, b) => a.installmentNo - b.installmentNo);
  const guild = billings.find((b) => b.kind === "guild_advance") ?? null;
  const rows: ApplicationStageRow[] = [];
  // 「＋ 新增一期」多開的空白列接在後面（期數不限，2026-11-18）；技師公會代墊仍固定最後一列。
  const count = Math.max(MIN_INSTALLMENT_ROWS, installments.length) + Math.max(0, Math.floor(extraRows));
  for (let i = 0; i < count; i++) {
    const b = installments[i];
    rows.push({
      no: i + 1,
      kind: "installment",
      milestone: b?.milestone ?? "",
      percentage: b?.percentage ?? null,
      amount: b ? b.effectiveAmount : null,
      receivedOn: b?.receivedOn ?? null,
      invoiceNo: b?.invoiceNo ?? null,
      invoicedOn: b?.invoicedOn ?? null,
      exists: !!b,
      id: b?.id ?? null,
      billed: !!b?.billedOn,
      overrideReason: b?.overrideReason ?? null,
      note: b?.note ?? "",
    });
  }
  for (const r of rows) r.key = stageRowKey({ id: r.id, kind: r.kind, no: r.no });
  rows.push({
    no: count + 1,
    kind: "guild_advance",
    // 不回填「技師公會代墊」：那是新建專案的預設模板（project-application-form DEFAULT_STAGES），
    // 已存的名稱被使用者清空就該保持空白（2026-11-09 業主回報清空後重新整理又跑回來）。
    milestone: guild?.milestone ?? "",
    percentage: guild?.percentage ?? null,
    amount: guild ? guild.effectiveAmount : null,
    receivedOn: guild?.receivedOn ?? null,
    invoiceNo: guild?.invoiceNo ?? null,
    invoicedOn: guild?.invoicedOn ?? null,
    exists: !!guild,
    id: guild?.id ?? null,
    billed: !!guild?.billedOn,
    overrideReason: guild?.overrideReason ?? null,
    note: guild?.note ?? "",
  });
  const g = rows[rows.length - 1];
  g.key = stageRowKey({ id: g.id, kind: g.kind, no: g.no });
  return rows;
}

/**
 * 依草稿的 stageOrder 重排一般期別（技師公會代墊固定最後），並把 no 改成畫面上的位置。
 * key 不變（建列時已定）。清單裡沒有的列維持原相對順序、接在最後。
 */
export function orderStageRows(rows: readonly ApplicationStageRow[], order: readonly string[] | undefined): ApplicationStageRow[] {
  const installments = rows.filter((r) => r.kind === "installment");
  const guild = rows.filter((r) => r.kind !== "installment");
  if (!order || order.length === 0) return rows.slice();
  const rank = new Map(order.map((k, i) => [k, i]));
  const sorted = installments
    .map((r, i) => ({ r, i, k: rank.get(stageRowKey(r)) ?? Number.POSITIVE_INFINITY }))
    .sort((a, b) => (a.k === b.k ? a.i - b.i : a.k - b.k))
    .map(({ r }, i) => ({ ...r, no: i + 1 }));
  return [...sorted, ...guild.map((g) => ({ ...g, no: sorted.length + 1 }))];
}

/** 排序前的列號：空白列從 key（new-installment-N）取，既有列沒有原列號的意義、回 no。 */
function originalStageNo(row: ApplicationStageRow): number {
  const m = /^new-installment-(\d+)$/.exec(stageRowKey(row));
  return m ? Number(m[1]) : row.no;
}

/** 把 from 這一列移到 to 的位置（畫面上一般期別的索引，0 起算），回新的 stageOrder。 */
export function moveStageRow(rows: readonly ApplicationStageRow[], fromKey: string, toKey: string): string[] {
  const keys = rows.filter((r) => r.kind === "installment").map(stageRowKey);
  const from = keys.indexOf(fromKey);
  const to = keys.indexOf(toKey);
  if (from < 0 || to < 0 || from === to) return keys;
  const [moved] = keys.splice(from, 1);
  keys.splice(to, 0, moved);
  return keys;
}

/**
 * 付款階段這一列為什麼不能移除（null＝可以）。已請款／已開發票／已入帳的期別帳已經出去，後端 PUT 也會 409；
 * 已有每期獎金分潤或發獎金日（看得到分潤時才知道）要先清除（DB 觸發器 0093 擋刪）。技師公會代墊固定一列，不提供移除。
 */
export function stageRemoveBlockReason(
  row: Pick<ApplicationStageRow, "kind" | "billed" | "invoiceNo" | "invoicedOn" | "receivedOn">,
  opts: { hasShares?: boolean } = {},
): string | null {
  if (row.kind === "guild_advance") return "技師公會代墊固定一列，不能移除。";
  if (row.receivedOn) return "已入帳的期別不能移除（要先撤銷入帳）。";
  if (row.billed) return "已請款的期別不能移除（要先撤銷請款）。";
  if (row.invoiceNo || row.invoicedOn) return "已開發票的期別不能移除（要先撤銷開票）。";
  if (opts.hasShares) return "此期已有獎金分潤／發獎金日，請先清除再移除。";
  return null;
}

/** 這一列是不是「＋ 新增一期」多開的空白列（沒有 id、列號超過既有／補版面的列數）。 */
export function isExtraStageRow(rows: readonly ApplicationStageRow[], row: ApplicationStageRow, extraRows: number): boolean {
  if (row.id || row.kind !== "installment" || extraRows <= 0) return false;
  const installmentCount = rows.filter((r) => r.kind === "installment").length;
  // 拖曳排序後 no 是畫面位置，判斷「是不是新增列」要看建列時的列號。
  return originalStageNo(row) > installmentCount - extraRows;
}

/**
 * 移除一列「＋ 新增一期」多開的空白列：後面的新增列往前遞補（草稿 key 依列號，stageEdits／shareEdits 一起平移），
 * stageExtraRows 減一。不是新增列就原樣回傳。
 */
export function removeStageExtraRow(draft: ApplicationSheetDraft, rows: readonly ApplicationStageRow[], row: ApplicationStageRow): ApplicationSheetDraft {
  if (!isExtraStageRow(rows, row, draft.stageExtraRows)) return draft;
  const lastNo = rows.filter((r) => r.kind === "installment").length;
  const removedNo = originalStageNo(row);
  const keyOf = (no: number) => `new-installment-${no}`;
  const shift = <T,>(src: Record<string, T> | undefined): Record<string, T> => {
    const out: Record<string, T> = { ...(src ?? {}) };
    for (let no = removedNo; no < lastNo; no++) {
      const next = out[keyOf(no + 1)];
      if (next === undefined) delete out[keyOf(no)];
      else out[keyOf(no)] = next;
    }
    delete out[keyOf(lastNo)];
    return out;
  };
  // 排序清單同步：拿掉這一列，後面的新增列 key 往前遞補（同 stageEdits）。
  const renameKey = (k: string): string | null => {
    const m = /^new-installment-(\d+)$/.exec(k);
    if (!m) return k;
    const n = Number(m[1]);
    if (n === removedNo) return null;
    return n > removedNo && n <= lastNo ? keyOf(n - 1) : k;
  };
  const stageOrder = draft.stageOrder?.map(renameKey).filter((k): k is string => k !== null);
  return {
    ...draft,
    stageExtraRows: draft.stageExtraRows - 1,
    stageEdits: shift(draft.stageEdits),
    shareEdits: shift(draft.shareEdits),
    ...(stageOrder ? { stageOrder } : {}),
  };
}

/** 切換既有期別的「標記移除」（存檔時才真的移除；可復原）。 */
export function toggleStageRemoved(draft: ApplicationSheetDraft, billingId: string): ApplicationSheetDraft {
  const ids = draft.stageRemovedIds ?? [];
  return {
    ...draft,
    stageRemovedIds: ids.includes(billingId) ? ids.filter((id) => id !== billingId) : [...ids, billingId],
  };
}

export interface SubcontractSlot {
  /** 草稿 subEdits 的 key：既有副委託用 id，空列用 `new-<列序號（從 0 起，含既有列）>`。 */
  key: string;
  sub: Subcontract | null;
}

/**
 * 發包列：既有副委託依原順序（＝API 回傳順序，同舊版欄序）一筆一列，後面接空列可直接填成新的一筆。
 * 列數＝max(既有筆數, MIN_SUBCONTRACT_ROWS)＋使用者多開的列；另外確保草稿裡已填的新列都畫得出來。
 */
export function applicationSubcontractRows(
  subcontracts: readonly Subcontract[],
  extraRows = 0,
  edits: Record<string, SubEdit> = {},
): SubcontractSlot[] {
  let maxNewIndex = -1;
  for (const key of Object.keys(edits)) {
    const m = /^new-(\d+)$/.exec(key);
    if (m) maxNewIndex = Math.max(maxNewIndex, Number(m[1]));
  }
  const count = Math.max(Math.max(MIN_SUBCONTRACT_ROWS, subcontracts.length) + Math.max(0, extraRows), maxNewIndex + 1);
  const rows: SubcontractSlot[] = [];
  for (let i = 0; i < count; i++) {
    const sub = subcontracts[i] ?? null;
    rows.push({ key: sub ? (sub.id ?? `saved-${i}`) : `new-${i}`, sub });
  }
  return rows;
}

/**
 * 移除一列還沒存的新發包列（`new-<index>`）：丟掉那列的草稿，後面的新列往上補位（key 序號減一），
 * 多開的列數減一（不低於 0），畫面上就是「那一列不見了」而不是留一個空洞。純函式。
 */
export function removeNewSubcontractRow(draft: ApplicationSheetDraft, index: number): ApplicationSheetDraft {
  const subEdits: Record<string, SubEdit> = {};
  for (const [key, edit] of Object.entries(draft.subEdits)) {
    const m = /^new-(\d+)$/.exec(key);
    if (!m) {
      subEdits[key] = edit;
      continue;
    }
    const i = Number(m[1]);
    if (i === index) continue;
    subEdits[i > index ? `new-${i - 1}` : key] = edit;
  }
  return { ...draft, subEdits, subExtraRows: Math.max(0, draft.subExtraRows - 1) };
}

/** 這筆副委託有已付款的期款（後端不准移除：409 paid）。 */
export function subcontractHasPaid(sub: Subcontract | null): boolean {
  return !!sub && ((sub.payments ?? []).some((p) => !!p.paidOn) || (sub.summary?.paidTotal ?? 0) > 0);
}

/** 銷售金額：營業稅＝未稅 × 稅率四捨五入到元（同後端 computeMoney 的 round0），總額＝未稅＋稅。 */
export function salesAmounts(untaxed: number | null, vatRate: number): { taxAmount: number | null; amountTotal: number | null } {
  if (untaxed === null || !Number.isFinite(untaxed)) return { taxAmount: null, amountTotal: null };
  const taxAmount = Math.round(untaxed * vatRate);
  return { taxAmount, amountTotal: untaxed + taxAmount };
}

/** 設計內容的唯讀文字（科別－項目 金額，以「、」串起）。 */
export function designScopeText(rows: readonly DesignScopeItem[]): string {
  return normalizeScope(rows)
    .map((row) => `${row.discipline}${row.item ? `－${row.item}` : ""}${row.amount != null ? ` ${row.amount.toLocaleString()}` : ""}`)
    .join("、");
}

/**
 * 收款彙總一行字（金額卡移除後補在請款期程卡標題列）：「已收 X／未收 Y（收款 Z%）」，口徑同後端 computeMoney（未稅）。
 * 沒有 money（沒有 finance 權限或還沒載入）回 null；未收／進度算不出來（沒有合約金額）顯示「—」。純函式。
 */
export function receiptSummaryText(money: Pick<ProjectMoney, "receivedTotal" | "unreceived" | "receiptProgressPct" | "advanceReceivedTotal"> | null | undefined): string | null {
  if (!money) return null;
  const fmt = (n: number | null) => (n == null ? "—" : Math.round(n).toLocaleString("zh-TW"));
  const pct = money.receiptProgressPct == null ? "—" : `${money.receiptProgressPct}%`;
  return `已收 ${fmt(money.receivedTotal)}／未收 ${fmt(money.unreceived)}（收款 ${pct}）${money.advanceReceivedTotal ? `，公會代墊另收 ${fmt(money.advanceReceivedTotal)}` : ""}`;
}

/**
 * 下方「分期請款期程」每一期名稱旁的標籤：文字一律來自期別名稱（跟申請單付款階段同步），
 * 類型（公會代墊）只用顏色區分；名稱空白就不顯示，不再印固定的「技師公會代墊」字樣（2026-11-09 業主回報）。
 */
export function billingRowTag(b: { kind?: BillingExt["kind"] | null; milestone?: string | null }): { text: string; tone: "guild" | "plain" } | null {
  const text = (b.milestone ?? "").trim();
  if (!text) return null;
  return { text, tone: b.kind === "guild_advance" ? "guild" : "plain" };
}

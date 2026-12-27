/**
 * 「表單參數」（tenants.features.formParameters）的畫面邏輯（純函式；2026-12-27）。
 *
 * 畫面顯示的必須是後端實際採用的值（apps/api/src/services/profile-fields.ts loadFormParameters）：
 *   送審      沒設定＝不需要（員工改了直接生效）。
 *   可改區塊  沒設定＝全部可改；唯一例外：不需要送審時，匯款帳號要明確勾選才可由員工自己改。
 *   附件上限  沒設定＝3 MB。
 * 存檔只寫使用者改過的鍵，沒設定過、也沒碰的鍵維持「沒設定」。
 */

/**
 * 員工可自行修改的資料區塊；只列真的有作用的（API 的 SECTION_COLUMNS 有欄位的那幾個，apps/api 的 profile-fields.test.ts 會檢查一致）。
 * 學歷、證照、工作經歷由員工直接新增，不看這個設定，所以不列；已存的值存檔時原樣保留。
 */
export const EDITABLE_SECTION_OPTIONS = [
  { value: "basic", label: "基本資料" },
  { value: "contact", label: "通訊資料" },
  { value: "bank", label: "匯款帳號" },
] as const;

/** 與 profile-fields.ts 的 DEFAULT_ATTACHMENT_BYTES（3 MB）一致。 */
export const DEFAULT_ATTACHMENT_LIMIT_KB = 3072;

export interface FormParametersValue {
  myDataRequiresApproval?: boolean;
  editableFields?: string[];
  attachmentLimitKb?: number;
}

/** features.formParameters → 物件；不是物件當作沒設定。 */
export function formParametersOf(features: Record<string, unknown> | null | undefined): FormParametersValue {
  const raw = features?.formParameters;
  return raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as FormParametersValue) : {};
}

/** 不需要送審時，員工改基本／通訊資料一律直接生效，不看這份清單（後端 PUT /employees/:id/profile）。 */
const ALWAYS_EDITABLE_WITHOUT_REVIEW = ["basic", "contact"];

/** 這個區塊的開關目前有沒有作用；沒作用時畫面顯示實際結果並停用按鈕。 */
export function sectionLocked(section: string, requiresApproval: boolean): boolean {
  return !requiresApproval && ALWAYS_EDITABLE_WITHOUT_REVIEW.includes(section);
}

/** 員工實際上能不能自己改這個區塊。 */
export function sectionEditable(section: string, requiresApproval: boolean, editableFields: readonly string[] | undefined): boolean {
  if (sectionLocked(section, requiresApproval)) return true;
  if (editableFields) return editableFields.some((f) => f.trim() === section);
  return requiresApproval || section !== "bank";
}

/** 切換一個區塊；還沒設定過時，以目前實際生效的清單為起點。清單裡畫面沒有的鍵原樣保留。 */
export function toggleSection(
  section: string,
  requiresApproval: boolean,
  editableFields: readonly string[] | undefined,
  allSections: readonly string[],
): string[] {
  const current = editableFields ?? allSections.filter((s) => sectionEditable(s, requiresApproval, undefined));
  return sectionEditable(section, requiresApproval, editableFields) ? current.filter((s) => s.trim() !== section) : [...current, section];
}

/**
 * 切換「需要送審」要寫入的修改。關掉送審時一律先收回「匯款帳號」：送審期間列在清單裡只代表「可送審修改」，
 * 不送審時同一個鍵卻代表員工可直接改薪轉帳號，所以要由人資看著畫面再親自點亮。
 */
export function reviewToggleEdits(on: boolean, editableFields: readonly string[] | undefined): { myDataRequiresApproval: boolean; editableFields?: string[] } {
  if (on || !editableFields?.some((f) => f.trim() === "bank")) return { myDataRequiresApproval: on };
  return { myDataRequiresApproval: on, editableFields: editableFields.filter((f) => f.trim() !== "bank") };
}

/** 只把改過的鍵疊到目前存的值上；附件上限不合法 → 丟出說明。 */
export function mergeFormParameters(
  stored: FormParametersValue,
  edits: { myDataRequiresApproval?: boolean; editableFields?: string[]; attachmentLimitKb?: string },
): FormParametersValue {
  const next: FormParametersValue = { ...stored };
  if (edits.myDataRequiresApproval !== undefined) next.myDataRequiresApproval = edits.myDataRequiresApproval;
  if (edits.editableFields !== undefined) next.editableFields = edits.editableFields;
  if (edits.attachmentLimitKb !== undefined) {
    if (edits.attachmentLimitKb.trim() === "") delete next.attachmentLimitKb;
    else {
      const n = Number(edits.attachmentLimitKb);
      if (!Number.isInteger(n) || n < 1 || n > 50_000) throw new Error("附件上限要填 1～50000 的整數（KB）");
      next.attachmentLimitKb = n;
    }
  }
  return next;
}

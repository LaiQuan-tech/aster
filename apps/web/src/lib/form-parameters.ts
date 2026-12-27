/**
 * 「模組設定 → 表單參數」的純函式：員工可自行修改的資料區塊。
 *
 * 畫面只列真的有作用的區塊（API 的 SECTION_COLUMNS 有欄位的那幾個；apps/api 的 profile-fields.test.ts 會檢查一致）。
 * 學歷、證照、工作經歷由員工直接新增，不看這個設定，所以不列；已存的值（含沒列出來的）存檔時原樣保留。
 */
export const EDITABLE_SECTION_OPTIONS = [
  { value: "basic", label: "基本資料" },
  { value: "contact", label: "通訊資料" },
  { value: "bank", label: "匯款帳號" },
] as const;

export type EditableSection = (typeof EDITABLE_SECTION_OPTIONS)[number]["value"];

/** 使用者這次在畫面上點過的區塊；沒點過的不列。 */
export type SectionOverrides = Partial<Record<EditableSection, boolean>>;

export interface FormParameters {
  myDataRequiresApproval?: boolean;
  editableFields?: string[];
  attachmentLimitKb?: number;
}

/**
 * 這個區塊現在算不算開放。沒存過設定時與 API 相同：基本、通訊可改；匯款帳號只有「修改需送審」時才可改
 * （不送審的直接寫入一律要明確勾選）。
 */
export function sectionEnabled(
  section: EditableSection,
  stored: readonly string[] | undefined,
  overrides: SectionOverrides,
  requiresApproval: boolean,
): boolean {
  const own = overrides[section];
  if (own !== undefined) return own;
  if (stored) return stored.includes(section);
  return section === "bank" ? requiresApproval : true;
}

/** 要存的 formParameters：以剛讀回的現值為底，只改使用者動過的；沒動過區塊就不碰 editableFields（沒存過的仍維持沒存過）。 */
export function mergeFormParameters(
  stored: FormParameters,
  next: { myDataRequiresApproval: boolean; attachmentLimitKb: number; overrides: SectionOverrides },
): FormParameters {
  const { myDataRequiresApproval, attachmentLimitKb, overrides } = next;
  const merged: FormParameters = { ...stored, myDataRequiresApproval, attachmentLimitKb };
  if (Object.keys(overrides).length === 0) return merged;
  const visible = EDITABLE_SECTION_OPTIONS.map((o) => o.value).filter((v) =>
    sectionEnabled(v, stored.editableFields, overrides, myDataRequiresApproval),
  );
  const hidden = (stored.editableFields ?? ["education", "certification", "workHistory"]).filter(
    (key) => !EDITABLE_SECTION_OPTIONS.some((o) => o.value === key),
  );
  return { ...merged, editableFields: [...visible, ...hidden] };
}

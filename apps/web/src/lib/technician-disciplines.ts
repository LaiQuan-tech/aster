/** 協力技師科別（project_settings.disciplines）的編輯規則；上限與字數同後端 projectSettingsSchema。 */
export const TECHNICIAN_DISCIPLINE_MAX = 50;
export const TECHNICIAN_DISCIPLINE_LABEL_MAX = 40;

/** 存檔前整理：去頭尾空白。空白列、重名、超長、超過上限或一科都沒有 → 回錯誤訊息。 */
export function normalizeTechnicianDisciplines(rows: readonly string[]): { value: string[] } | { error: string } {
  const value = rows.map((r) => r.trim());
  if (value.length === 0) return { error: "至少要有一個科別" };
  if (value.some((r) => !r)) return { error: "科別名稱不能空白" };
  if (value.some((r) => r.length > TECHNICIAN_DISCIPLINE_LABEL_MAX)) return { error: `科別名稱最多 ${TECHNICIAN_DISCIPLINE_LABEL_MAX} 字` };
  if (new Set(value).size !== value.length) return { error: "科別名稱重複" };
  if (value.length > TECHNICIAN_DISCIPLINE_MAX) return { error: `最多 ${TECHNICIAN_DISCIPLINE_MAX} 個科別` };
  return { value };
}

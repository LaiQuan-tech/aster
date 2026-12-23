/** 員工端「我的資料」表單的純函式（2026-12-24）。 */
import type { SaveProfileBody } from "@/lib/ess-api";

export interface ProfileField {
  key: keyof SaveProfileBody;
  label: string;
  type?: "date";
  /** 只顯示、不送出（例如 LINE ID 只能由綁定流程寫入）。 */
  readOnly?: boolean;
}

/** 表單值 → PUT 內容：空白＝清空（null）；唯讀欄位不帶。 */
export function profileSaveBody(fields: ProfileField[], values: Record<string, string>): SaveProfileBody {
  const body: Record<string, string | null> = {};
  for (const f of fields) if (!f.readOnly) body[f.key] = (values[f.key] ?? "").trim() || null;
  return body as SaveProfileBody;
}

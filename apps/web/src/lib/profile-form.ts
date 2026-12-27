/** 員工端「我的資料」表單的純函式（2026-12-24）。 */
import type { SaveProfileBody } from "@/lib/ess-api";

export interface ProfileField {
  key: keyof SaveProfileBody;
  label: string;
  type?: "date";
  /** 只顯示、不送出（例如 LINE ID 只能由綁定流程寫入）。 */
  readOnly?: boolean;
  /** 手機鍵盤與驗證（2026-12-27 ESS 手機填寫優化）。 */
  kind?: "tel" | "email" | "address" | "id";
  options?: string[];
  required?: boolean;
  hint?: string;
  autoComplete?: string;
}

/** 台灣身分證字號檢查碼（格式不符回 false；非身分證格式不擋）。 */
export function isValidTaiwanId(value: string): boolean {
  const v = value.trim().toUpperCase();
  if (!/^[A-Z][12]\d{8}$/.test(v)) return false;
  const letters = "ABCDEFGHJKLMNPQRSTUVXYWZIO";
  const n = letters.indexOf(v[0]!) + 10;
  const digits = [Math.floor(n / 10), n % 10, ...v.slice(1).split("").map(Number)];
  const weights = [1, 9, 8, 7, 6, 5, 4, 3, 2, 1, 1];
  return digits.reduce((sum, d, i) => sum + d * weights[i]!, 0) % 10 === 0;
}

export const TAIWAN_COUNTIES = [
  "臺北市", "新北市", "桃園市", "臺中市", "臺南市", "高雄市", "基隆市", "新竹市", "嘉義市",
  "新竹縣", "苗栗縣", "彰化縣", "南投縣", "雲林縣", "嘉義縣", "屏東縣", "宜蘭縣", "花蓮縣",
  "臺東縣", "澎湖縣", "金門縣", "連江縣",
];

/** 表單值 → PUT 內容：空白＝清空（null）；唯讀欄位不帶。 */
export function profileSaveBody(fields: ProfileField[], values: Record<string, string>): SaveProfileBody {
  const body: Record<string, string | null> = {};
  for (const f of fields) if (!f.readOnly) body[f.key] = (values[f.key] ?? "").trim() || null;
  return body as SaveProfileBody;
}

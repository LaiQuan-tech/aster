/**
 * 後台員工管理頁「My Data 維護」的欄位（2026-12-27 從頁面搬來，純函式可測）。
 *   • 姓、名不在這裡：以員工資料的正式姓名為準。資料庫既有值保留，畫面不顯示、存檔不送。
 *   • LINE User ID 由員工在前台綁定寫入，後台只顯示、存檔不送。
 *   • 第 2、3 組證件與入境時間只有外籍或已有值時才顯示；沒顯示的欄位存檔時照原值送，不會被清掉。
 */
import type { EmployeeProfile, SaveProfileBody } from "./admin-api";
import { genderFromIdNumber } from "./employee-autofill";

export type MyDataKey = Exclude<
  keyof SaveProfileBody,
  "firstName" | "lastName" | "lineUserId" | "note" | "bankCode" | "bankName" | "bankAccount" | "accountHolder"
>;
export type MyDataGroup = "basic" | "contact";
export type MyDataValues = Record<MyDataKey, string>;

export const MYDATA_FIELDS: ReadonlyArray<{
  key: MyDataKey;
  column: keyof EmployeeProfile;
  label: string;
  type?: "date";
  group: MyDataGroup;
  /** 只有外籍才用得到；同組任一欄有值就整組顯示。 */
  foreignSet?: "id2" | "id3" | "entry";
}> = [
  { key: "englishName", column: "english_name", label: "英文姓名", group: "basic" },
  { key: "nationality", column: "nationality", label: "國籍", group: "basic" },
  { key: "gender", column: "gender", label: "性別", group: "basic" },
  { key: "idType", column: "id_type", label: "證件類型1", group: "basic" },
  { key: "idNumber", column: "id_number", label: "證件號碼1", group: "basic" },
  { key: "idExpiry", column: "id_expiry", label: "證件到期1", type: "date", group: "basic" },
  { key: "idType2", column: "id_type2", label: "證件類型2", group: "basic", foreignSet: "id2" },
  { key: "idNumber2", column: "id_number2", label: "證件號碼2", group: "basic", foreignSet: "id2" },
  { key: "idExpiry2", column: "id_expiry2", label: "證件到期2", type: "date", group: "basic", foreignSet: "id2" },
  { key: "idType3", column: "id_type3", label: "證件類型3", group: "basic", foreignSet: "id3" },
  { key: "idNumber3", column: "id_number3", label: "證件號碼3", group: "basic", foreignSet: "id3" },
  { key: "idExpiry3", column: "id_expiry3", label: "證件到期3", type: "date", group: "basic", foreignSet: "id3" },
  { key: "entryDate", column: "entry_date", label: "入境時間", type: "date", group: "basic", foreignSet: "entry" },
  { key: "birthday", column: "birthday", label: "生日", type: "date", group: "basic" },
  { key: "maritalStatus", column: "marital_status", label: "婚姻狀態", group: "basic" },
  { key: "phone", column: "phone", label: "手機", group: "contact" },
  { key: "phoneMobile2", column: "phone_mobile2", label: "手機2", group: "contact" },
  { key: "phoneLandline", column: "phone_landline", label: "市話", group: "contact" },
  { key: "registeredAddress", column: "registered_address", label: "戶籍地址", group: "contact" },
  { key: "address", column: "address", label: "聯絡地址", group: "contact" },
  { key: "companyEmail", column: "company_email", label: "公司信箱", group: "contact" },
  { key: "personalEmail", column: "personal_email", label: "私人信箱", group: "contact" },
  { key: "emergencyContact", column: "emergency_contact", label: "緊急聯絡人", group: "contact" },
  { key: "emergencyRelationship", column: "emergency_relationship", label: "關係", group: "contact" },
  { key: "emergencyPhone", column: "emergency_phone", label: "緊急聯絡電話", group: "contact" },
];

export function mydataValuesFrom(profile: EmployeeProfile | null | undefined): MyDataValues {
  const values = {} as MyDataValues;
  for (const f of MYDATA_FIELDS) values[f.key] = (profile?.[f.column] as string | null | undefined) ?? "";
  return values;
}

/** PUT /employees/:id/profile 的 body：所有欄位都送（含沒顯示的，值不變）；空白＝null。 */
export function mydataSaveBody(values: MyDataValues): SaveProfileBody {
  const body: SaveProfileBody = {};
  for (const f of MYDATA_FIELDS) body[f.key] = values[f.key].trim() || null;
  return body;
}

/** 本國國籍的寫法（同 API fixed-allowances 的判斷）；填了別的＝外籍，沒填＝不算外籍。 */
const LOCAL_NATIONALITY_RE = /中華民國|臺灣|台灣|taiwan|^roc$|r\.o\.c|^tw$/i;

export function isForeignNationality(nationality: string): boolean {
  const n = nationality.trim();
  return n !== "" && !LOCAL_NATIONALITY_RE.test(n);
}

/** 這個分頁要顯示的欄位。`loaded`＝讀進來的值：原本有值的欄位編輯到一半清空時不會消失。 */
export function visibleMydataFields(group: MyDataGroup, values: MyDataValues, loaded: MyDataValues) {
  const foreign = isForeignNationality(values.nationality);
  const used = new Set(
    MYDATA_FIELDS.filter((f) => f.foreignSet && (values[f.key].trim() !== "" || loaded[f.key].trim() !== "")).map((f) => f.foreignSet),
  );
  return MYDATA_FIELDS.filter((f) => f.group === group && (!f.foreignSet || foreign || used.has(f.foreignSet)));
}

/** 改一個欄位；改證件號碼1 時，性別空白（或還是上一個證號帶出來的、且原本沒存過）就自動帶。 */
export function withMydataChange(values: MyDataValues, loaded: MyDataValues, key: MyDataKey, value: string): MyDataValues {
  const next = { ...values, [key]: value };
  if (key !== "idNumber" || loaded.gender.trim() !== "") return next;
  const wasAuto = values.gender !== "" && values.gender === genderFromIdNumber(values.idNumber);
  if (values.gender.trim() === "" || wasAuto) next.gender = genderFromIdNumber(value) ?? "";
  return next;
}

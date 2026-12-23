/**
 * 法規更新監測——來源清單（2026-12-24）。
 *
 * 只收官方網站；抓取端（fetch.ts）只准連這裡列出的網域。要加法規：加一筆即可，畫面與排程會自己帶出來。
 * 中央健康保險署網站會擋自動存取（403），不繞過，健保費率／投保金額分級表改看行政院公報。
 */
export type LawSourceGroup = "moj" | "bli" | "mol" | "laws_mol" | "dot" | "gazette"

export type LawSourceParser =
  /** 全國法規資料庫「所有條文」頁：法規名稱要相符、條文數不得少於 minArticles（防抓到半頁或錯頁）。 */
  | { kind: "law"; lawName: string; minArticles: number }
  /** 勞動部勞動法令查詢系統「所有條文」頁（行政規則，以點計）。 */
  | { kind: "mol_rule"; ruleName: string; minPoints: number }
  /** 財政部賦稅署公告的站內搜尋結果：每一筆標題都要符合 include（不符＝搜尋沒生效）。 */
  | { kind: "dot_list"; include: RegExp }
  /** 勞保局下載頁：附件標題至少要有一個符合 titlePattern。 */
  | { kind: "attachments"; titlePattern: RegExp }
  /** 勞動部歷年最低工資頁。 */
  | { kind: "minimum_wage" }
  /** 行政院公報「最新一期」開放資料（XML）：當期沒有相關公告是正常的。 */
  | { kind: "gazette_feed"; include: RegExp[] }
  /** 行政院公報標題查詢：只留 include 相符的公告。 */
  | { kind: "gazette"; include: RegExp[] }

export interface LawSource {
  key: string
  name: string
  group: LawSourceGroup
  url: string
  /** 為什麼要看這個來源。 */
  purpose: string
  /** 這裡有變動時，系統哪些地方可能要跟著核對。 */
  impacts: string[]
  /** 給人看的比對方式。 */
  method: string
  parser: LawSourceParser
  /** 省略＝旺季（10 月～隔年 1 月）每天、其餘每週；daily＝全年每天；weekly＝全年每週。 */
  cadence?: "daily" | "weekly"
  /** 每年都會出新表的來源：標題第一個括號是民國年度。12/20 起找不到次年度的表＝「待確認」（health.ts awaitedYear）。 */
  yearly?: RegExp
  timeoutMs: number
}

export const LAW_WATCH_HOSTS: ReadonlySet<string> = new Set([
  "law.moj.gov.tw",
  "www.bli.gov.tw",
  "www.mol.gov.tw",
  "laws.mol.gov.tw",
  "www.dot.gov.tw",
  "gazette.nat.gov.tw",
])

const LAW_METHOD = "比對修正日期、各條文內容、附件清單與施行狀態（忽略整編截止日等頁面雜訊）"
const FILES_METHOD = "比對下載附件清單與標題，出現新的表、換檔或適用日期改變即視為變動（忽略下載次數）"
const GAZETTE_METHOD = "每週以標題關鍵字查歷史公報，補每天檢查可能漏掉的期別；出現新的公告即視為變動"

function law(pcode: string, name: string, minArticles: number, purpose: string, impacts: string[]): LawSource {
  return {
    key: `moj_${pcode}`,
    name,
    group: "moj",
    url: `https://law.moj.gov.tw/LawClass/LawAll.aspx?pcode=${pcode}`,
    purpose,
    impacts,
    method: LAW_METHOD,
    parser: { kind: "law", lawName: name, minArticles },
    timeoutMs: 15_000,
  }
}

function gazetteUrl(terms: string[], logic: "AND" | "OR"): string {
  const parts = [0, 1, 2].map((i) => `keywords=${encodeURIComponent(terms[i] ?? "")}&fields=title${i < 2 ? `&logics=${logic}` : ""}`)
  return `https://gazette.nat.gov.tw/egFront/advancedSearchResult.do?action=doQuery&${parts.join("&")}`
}

const GAZETTE_TABLES = [
  /全民健康保險投保金額分級表/,
  /(?:就業保險|勞工保險|勞工職業災害保險)投保薪資分級表/,
  /勞工退休金月提繳(?:工資)?分級表/,
  /^(?:勞動部|行政院).*「最低工資(?:法)?」/,
  /勞工請假規則/,
]
const GAZETTE_NHI_RATE = [/全民健康保險.*費率/]
/** 只在每天的「最新一期」看的項目。 */
const GAZETTE_DAILY_ONLY = [
  /職業災害保險.*費率/,
  /(?:勞工保險|勞保).*(?:普通事故|保險費率)/,
  /就業保險.*費率/,
  /平均眷口數/,
  /薪資所得扣繳(?:稅額表|辦法)|各類所得扣繳率標準|綜合所得稅免稅額/,
  /^總統(?!.*預告).*(?:勞動基準法|勞工保險條例|就業保險法|全民健康保險法|勞工退休金條例|性別平等工作法|最低工資法|職業災害保險及保護法|所得稅法|紀念日及節日實施條例)/,
]

/** 公報查詢網站很慢（實測一次 29～50 秒以上），所以關鍵字合併成兩個查詢，一批只查一個（run.ts GROUP_LIMITS）、每週補查一次；
 * 平常靠「最新一期」開放資料每天看，查詢用來補漏掉的期別。 */
const GAZETTE_TIMEOUT_MS = 46_000

export const LAW_SOURCES: readonly LawSource[] = [
  law("N0030001", "勞動基準法", 80, "工時、加班費、特休、例假日的母法", ["加班費計算", "特休天數", "工時與例休假規則"]),
  law("N0030002", "勞動基準法施行細則", 40, "工資、工時與休假的細部規定", ["加班費計算", "特休結算", "國定假日出勤"]),
  law("N0030006", "勞工請假規則", 9, "婚喪病事假天數與給薪", ["假別天數", "請假扣薪", "全勤獎金"]),
  law("N0030014", "性別平等工作法", 30, "生理假、產假、陪產檢及陪產假、育嬰留停、家庭照顧假", ["假別天數", "請假扣薪"]),
  law("N0030015", "性別平等工作法施行細則", 10, "性別平等相關假別的計算方式", ["假別天數", "假別計算方式"]),
  law("N0030018", "育嬰留職停薪實施辦法", 6, "育嬰留停的申請單位與期間", ["育嬰留職停薪"]),
  law("N0050001", "勞工保險條例", 60, "勞保費率與負擔比例", ["勞保費扣款", "雇主負擔"]),
  law("N0050002", "勞工保險條例施行細則", 80, "投保薪資申報、保險費計算與部分月份計費的細部規定", ["勞保費扣款", "勞保投保級距"]),
  law("N0050031", "勞工職業災害保險及保護法", 80, "職災保險費率、投保薪資上限與雇主負擔", ["職災保險費（雇主負擔）", "職災投保級距", "公傷病假"]),
  law("N0050021", "就業保險法", 30, "就保費率、投保薪資與負擔比例", ["就保費扣款", "雇主負擔"]),
  law("L0060001", "全民健康保險法", 70, "健保費計算、眷屬人數與負擔比例", ["健保費扣款", "雇主負擔"]),
  law("L0060002", "全民健康保險法施行細則", 55, "投保金額申報、眷屬與保險費計算的細部規定", ["健保費扣款", "健保投保級距"]),
  law("L0060027", "全民健康保險扣取及繳納補充保險費辦法", 8, "獎金等項目的補充保費扣取門檻", ["二代健保補充保費"]),
  law("N0030028", "最低工資法", 15, "最低工資的審議、公告與生效方式", ["最低工資檢查"]),
  law("N0030020", "勞工退休金條例", 40, "雇主提繳率與自願提繳", ["勞退提繳"]),
  law("G0340013", "薪資所得扣繳辦法", 6, "薪資所得稅的扣繳方式", ["薪資所得稅扣繳"]),
  law("G0340028", "各類所得扣繳率標準", 10, "薪資、獎金與非居住者的扣繳率", ["薪資所得稅扣繳", "獎金扣繳"]),
  law("D0020095", "紀念日及節日實施條例", 5, "國定假日的日期與放假方式", ["行事曆國定假日", "國定假日出勤加給"]),
  law("S0110022", "天然災害停止上班及上課作業辦法", 15, "颱風等天災停止上班的發布方式", ["特殊假日（颱風假）"]),
  {
    key: "mol_disaster_attendance",
    name: "天然災害發生事業單位勞工出勤管理及工資給付要點（勞動部）",
    group: "laws_mol",
    url: "https://laws.mol.gov.tw/FLAW/FLAWDAT0202.aspx?id=FL049533",
    purpose: "天災停班時的出勤、通勤協助與工資給付",
    impacts: ["特殊假日（颱風假）給薪", "颱風天出勤加給"],
    method: "比對修正日期與各點內容（這個網站每月更新一次，可能比公告晚）",
    parser: { kind: "mol_rule", ruleName: "天然災害發生事業單位勞工出勤管理及工資給付要點", minPoints: 8 },
    timeoutMs: 20_000,
  },
  {
    key: "dot_withholding_table",
    name: "薪資所得扣繳稅額表（財政部賦稅署）",
    group: "dot",
    // 「重要措施及公告」混有兩百多筆其他公告（每頁 10 筆），用站內標題搜尋，新表一定在第一頁。
    // 另一個「重要公告」舊頁（06afbfc0…）2024-12 之後就沒有再更新，不要改回去。
    url: `https://www.dot.gov.tw/multiplehtml/ch_313?title=${encodeURIComponent("扣繳稅額表")}`,
    purpose: "每年度的薪資所得扣繳稅額表（通常 12 月上旬公布次年度）",
    impacts: ["薪資所得稅扣繳", "獎金扣繳起扣點"],
    method: "以標題「扣繳稅額表」搜尋賦稅署「重要措施及公告」，出現新的公告即視為變動；12 月 20 日後還沒有次年度的表會標「待確認」",
    parser: { kind: "dot_list", include: /扣繳稅額表/ },
    yearly: /^(\d+)年度薪資所得扣繳稅額表/,
    timeoutMs: 20_000,
  },
  {
    key: "bli_labor_brackets",
    name: "勞工保險投保薪資分級表（勞保局）",
    group: "bli",
    url: "https://www.bli.gov.tw/0005475.html",
    purpose: "勞保投保級距，通常每年 1/1 隨最低工資調整",
    impacts: ["勞保投保級距", "勞保費扣款"],
    method: FILES_METHOD,
    parser: { kind: "attachments", titlePattern: /勞工保險投保薪資分級表/ },
    timeoutMs: 20_000,
  },
  {
    key: "bli_labor_premiums",
    name: "勞保、就保保險費分擔金額表（勞保局）",
    group: "bli",
    url: "https://www.bli.gov.tw/0011588.html",
    purpose: "勞保與就保費率、勞雇分擔金額",
    impacts: ["勞保費扣款", "就保費扣款", "雇主負擔"],
    method: FILES_METHOD,
    parser: { kind: "attachments", titlePattern: /保險費分擔金額表/ },
    timeoutMs: 20_000,
  },
  {
    key: "bli_pension_brackets",
    name: "勞工退休金月提繳分級表（勞保局）",
    group: "bli",
    url: "https://www.bli.gov.tw/0101077.html",
    purpose: "勞退提繳級距",
    impacts: ["勞退提繳級距", "勞退提繳"],
    method: FILES_METHOD,
    parser: { kind: "attachments", titlePattern: /勞工退休金月提繳(?:工資)?分級表/ },
    timeoutMs: 20_000,
  },
  {
    key: "mol_minimum_wage",
    name: "歷年最低工資（勞動部）",
    group: "mol",
    url: "https://www.mol.gov.tw/1607/28162/28166/28180/99861/28184/29016/post",
    purpose: "每月與每小時最低工資",
    impacts: ["最低工資檢查", "投保級距下限", "補充保費門檻"],
    method: "比對「發布日、實施日、月薪與時薪」的公告文字，出現新的一筆或金額改變即視為變動",
    parser: { kind: "minimum_wage" },
    timeoutMs: 20_000,
  },
  {
    key: "gazette_latest",
    name: "行政院公報：最新一期",
    group: "gazette",
    url: "https://gazette.nat.gov.tw/egFront/OpenData/downloadXML.jsp",
    purpose: "每天看當期公報有沒有健保費率、平均眷口數、投保金額與投保薪資分級表、勞保與職災費率、最低工資、勞工請假規則、薪資扣繳與相關法律修正的公告或草案（健保署網站會擋自動存取，改看這裡）",
    impacts: ["健保費扣款", "勞保、就保與職災保險費", "健保、勞保與就保投保級距", "最低工資檢查", "假別天數", "薪資所得稅扣繳"],
    method: "全年每天讀官方開放資料，標題符合關鍵字即視為變動（含草案預告）",
    parser: { kind: "gazette_feed", include: [...GAZETTE_TABLES, ...GAZETTE_NHI_RATE, ...GAZETTE_DAILY_ONLY] },
    timeoutMs: 15_000,
    cadence: "daily",
  },
  {
    key: "gazette_tables",
    name: "行政院公報查詢：分級表、最低工資、勞工請假規則",
    group: "gazette",
    url: gazetteUrl(["分級表", "最低工資", "勞工請假規則"], "OR"),
    purpose: "健保投保金額分級表、就保／勞保投保薪資分級表、最低工資與請假規則的正式公告及草案預告（健保署網站會擋自動存取，改看這裡）",
    impacts: ["健保投保級距", "勞保與就保投保級距", "最低工資檢查", "假別天數"],
    method: GAZETTE_METHOD,
    parser: { kind: "gazette", include: GAZETTE_TABLES },
    timeoutMs: GAZETTE_TIMEOUT_MS,
    cadence: "weekly",
  },
  {
    key: "gazette_nhi_rate",
    name: "行政院公報查詢：全民健康保險費率",
    group: "gazette",
    url: gazetteUrl(["全民健康保險", "費率"], "AND"),
    purpose: "健保費率的正式公告（健保署網站會擋自動存取，改看這裡）",
    impacts: ["健保費扣款", "二代健保補充保費", "雇主負擔"],
    method: GAZETTE_METHOD,
    parser: { kind: "gazette", include: GAZETTE_NHI_RATE },
    timeoutMs: GAZETTE_TIMEOUT_MS,
    cadence: "weekly",
  },
]

export const LAW_SOURCE_BY_KEY: ReadonlyMap<string, LawSource> = new Map(LAW_SOURCES.map((s) => [s.key, s]))

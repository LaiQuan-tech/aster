/**
 * 員工資料「少輸入」的自動帶入（2026-12-27）：建議工號、身分證 → 性別、銀行代碼 → 銀行名稱、戶名、狀態與離職日提示。
 * 純函式（不碰 DOM／API）；全部只是預填或提示，畫面上都可以改。
 */
import { todayTaipei } from "./employee-status";

/**
 * 建議的下一個工號：取最多人用的「前綴＋數字」格式，最大號＋1、位數照舊（A022 → A023、099 → 100）。
 * 沒有可參考的工號＝""（不猜格式）。離職的人也要算，工號不重複使用。
 */
export function suggestEmpNo(empNos: ReadonlyArray<string | null | undefined>): string {
  const groups = new Map<string, { count: number; max: number; width: number }>();
  for (const raw of empNos) {
    const m = /^(.*?)(\d+)$/.exec((raw ?? "").trim());
    if (!m) continue;
    const prefix = m[1] ?? "";
    const digits = m[2] ?? "";
    const n = Number(digits);
    if (!Number.isSafeInteger(n)) continue;
    const g = groups.get(prefix);
    if (!g) groups.set(prefix, { count: 1, max: n, width: digits.length });
    else {
      g.count += 1;
      if (n > g.max) {
        g.max = n;
        g.width = digits.length;
      }
    }
  }
  let best: { prefix: string; count: number; max: number; width: number } | null = null;
  for (const [prefix, g] of groups) {
    if (!best || g.count > best.count || (g.count === best.count && g.max > best.max)) best = { prefix, ...g };
  }
  return best ? `${best.prefix}${String(best.max + 1).padStart(best.width, "0")}` : "";
}

/** 英文字母對應的兩位數＝索引＋10（內政部編碼順序）。 */
const ID_LETTERS = "ABCDEFGHJKLMNPQRSTUVXYWZIO";
const letterCode = (ch: string) => ID_LETTERS.indexOf(ch) + 10;

/** 身分證／居留證檢查碼（10 碼、已轉大寫）。舊式居留證第 2 碼的英文取對應數字的個位數。 */
function idChecksumOk(id: string): boolean {
  const first = letterCode(id[0] as string);
  const second = id[1] as string;
  const digits = [/\d/.test(second) ? Number(second) : letterCode(second) % 10, ...[...id.slice(2)].map(Number)];
  const sum = digits.reduce((acc, d, i) => acc + d * (i < 8 ? 8 - i : 1), Math.floor(first / 10) + (first % 10) * 9);
  return sum % 10 === 0;
}

/**
 * 證號 → 性別。本國身分證與新式居留證：英文 1 碼＋9 碼數字，第 2 碼 1／8＝男、2／9＝女；
 * 舊式居留證：英文 2 碼＋8 碼數字，第 2 碼 A／C＝男、B／D＝女。其他（護照、格式不對、檢查碼不符＝可能打錯）＝null，不猜。
 */
export function genderFromIdNumber(idNumber: string | null | undefined): "男" | "女" | null {
  const id = (idNumber ?? "").trim().toUpperCase();
  if (!/^[A-Z](\d{9}|[A-D]\d{8})$/.test(id) || !idChecksumOk(id)) return null;
  const second = id[1] as string;
  if ("18AC".includes(second)) return "男";
  if ("29BD".includes(second)) return "女";
  return null;
}

/** 金融機構代碼（3 碼）→ 名稱；沒列到的照常手動填。 */
export const BANKS: ReadonlyArray<readonly [code: string, name: string]> = [
  ["004", "臺灣銀行"],
  ["005", "臺灣土地銀行"],
  ["006", "合作金庫商業銀行"],
  ["007", "第一商業銀行"],
  ["008", "華南商業銀行"],
  ["009", "彰化商業銀行"],
  ["011", "上海商業儲蓄銀行"],
  ["012", "台北富邦商業銀行"],
  ["013", "國泰世華商業銀行"],
  ["016", "高雄銀行"],
  ["017", "兆豐國際商業銀行"],
  ["048", "王道商業銀行"],
  ["050", "臺灣中小企業銀行"],
  ["052", "渣打國際商業銀行"],
  ["053", "台中商業銀行"],
  ["054", "京城商業銀行"],
  ["081", "滙豐（台灣）商業銀行"],
  ["101", "瑞興商業銀行"],
  ["102", "華泰商業銀行"],
  ["103", "臺灣新光商業銀行"],
  ["108", "陽信商業銀行"],
  ["118", "板信商業銀行"],
  ["147", "三信商業銀行"],
  ["700", "中華郵政"],
  ["803", "聯邦商業銀行"],
  ["805", "遠東國際商業銀行"],
  ["806", "元大商業銀行"],
  ["807", "永豐商業銀行"],
  ["808", "玉山商業銀行"],
  ["809", "凱基商業銀行"],
  ["810", "星展（台灣）商業銀行"],
  ["812", "台新國際商業銀行"],
  ["816", "安泰商業銀行"],
  ["822", "中國信託商業銀行"],
  ["823", "將來商業銀行"],
  ["824", "連線商業銀行"],
  ["826", "樂天國際商業銀行"],
];

/** 3 碼總行代碼，或 7 碼（總行＋分行）取前 3 碼；查不到＝null。 */
export function bankNameOf(code: string): string | null {
  const c = code.trim();
  if (!/^(\d{3}|\d{7})$/.test(c)) return null;
  return BANKS.find(([k]) => k === c.slice(0, 3))?.[1] ?? null;
}

/** 常見簡稱；沒列的用正式名稱去掉「商業銀行」等字尾比對。 */
const BANK_ALIASES: Readonly<Record<string, readonly string[]>> = {
  "004": ["台灣銀行", "台銀"],
  "005": ["土地銀行", "土銀"],
  "006": ["合庫"],
  "007": ["一銀"],
  "008": ["華銀"],
  "009": ["彰銀"],
  "012": ["富邦", "北富銀"],
  "013": ["國泰"],
  "050": ["台灣企銀", "台企銀"],
  "103": ["新光"],
  "700": ["郵局"],
  "805": ["遠銀"],
  "822": ["中信"],
  "824": ["LINEBANK"],
};

/** 行名比對用：全形轉半形、去空白與「股份有限公司」，臺＝台、滙＝匯，不分大小寫。 */
function normBank(name: string): string {
  return name.normalize("NFKC").replace(/\s+/g, "").replace(/股份有限公司/g, "").replace(/臺/g, "台").replace(/滙/g, "匯").toUpperCase();
}

/** 一家銀行可認得的寫法（正規化後）：正式名稱、去字尾的簡稱、常見別名。 */
function bankKeys(code: string, name: string): string[] {
  const full = normBank(name);
  const core = full.replace(/\(.*?\)/g, "").replace(/(國際商業|商業儲蓄|商業)?銀行$/, "");
  return [full, ...(code === "004" ? [] : [core]), ...(BANK_ALIASES[code] ?? [])];
}

/** 行名就是這個代碼的銀行（只有銀行名、沒有分行等其他字）；臺／台、簡稱視為相同。 */
function isBankName(code: string, name: string): boolean {
  const bank = BANKS.find(([k]) => k === code.trim().slice(0, 3));
  if (!bank || bankNameOf(code) === null) return false;
  const n = normBank(name);
  return bankKeys(bank[0], bank[1]).some((k) => n === k || n === `${k}銀行` || n === `${k}商業銀行`);
}

/** 從行名認出是哪一家（可含分行名）：最先出現的，同位置取較長的寫法；認不出＝null。 */
function bankCodeOfName(name: string): string | null {
  const n = normBank(name);
  let best: { code: string; at: number; len: number } | null = null;
  for (const [code, full] of BANKS) {
    for (const key of bankKeys(code, full)) {
      const at = n.indexOf(key);
      if (at < 0) continue;
      if (!best || at < best.at || (at === best.at && key.length > best.len)) best = { code, at, len: key.length };
    }
  }
  return best?.code ?? null;
}

/** 銀行代碼與行名對不起來時的提醒（只提示，不擋存檔）；代碼不認得、行名空白或相符＝null。 */
export function bankMismatchNote(code: string, name: string): string | null {
  const expected = bankNameOf(code);
  if (expected === null || name.trim() === "" || bankCodeOfName(name) === code.trim().slice(0, 3)) return null;
  return `代碼 ${code.trim()} 是「${expected}」，跟填的銀行名稱不同，請確認。`;
}

export interface BankFields {
  bankCode: string;
  bankName: string;
  bankAccount: string;
  accountHolder: string;
}

/**
 * 改「銀行代碼」或「帳號」後的整組欄位：
 *   • 銀行名稱空白、或就是上一個代碼那家銀行（臺／台、簡稱視為相同）→ 換成新代碼的名稱；另外打的（例如含分行）不動。
 *   • 戶名空白 → 帶員工姓名；自己填的不動。
 *   • 代碼與帳號都清空 → 自動帶的名稱與戶名（＝員工姓名且原本沒填）一起清掉，不留半套資料。
 */
export function withBankAutofill(
  current: BankFields,
  change: Partial<Pick<BankFields, "bankCode" | "bankAccount">>,
  employeeName: string,
  savedHolder: string,
): BankFields {
  const next: BankFields = { ...current, ...change };
  const wasAuto = isBankName(current.bankCode, current.bankName);
  if (change.bankCode !== undefined && change.bankCode.trim() !== current.bankCode.trim() && (current.bankName.trim() === "" || wasAuto)) {
    next.bankName = bankNameOf(change.bankCode) ?? "";
  }
  const name = employeeName.trim();
  const empty = next.bankCode.trim() === "" && next.bankAccount.trim() === "";
  if (!empty && next.accountHolder.trim() === "") next.accountHolder = name;
  if (empty && savedHolder.trim() === "" && next.accountHolder === name) next.accountHolder = "";
  return next;
}

/** 「狀態」與「離職日」互相矛盾時的提醒；沒有矛盾＝null。只提示，不改任何判定。 */
export function statusDateNote(form: { status: string; terminatedAt: string }, today: string = todayTaipei()): string | null {
  const end = form.terminatedAt.slice(0, 10);
  if (form.status === "active") {
    if (!end) return null;
    return end < today
      ? `離職日 ${end} 已過，但狀態還是「在職」：名單會當作已離職，帳號權限卻還在。確定離職請把狀態改成「停用」，仍在職請清空離職日。`
      : `已填離職日 ${end}，狀態仍是「在職」：到期後系統不會自動停用帳號，請記得把狀態改成「停用」。`;
  }
  return end ? null : "狀態是「停用」但沒有離職日：勞健保與勞退按離職日計日數，請補上離職日。";
}

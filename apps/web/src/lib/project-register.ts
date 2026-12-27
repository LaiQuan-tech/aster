/**
 * 「所有專案」列表 ＝ 公司「專案申請單總表」Excel 的欄位（業主 2026-10-27：欄頭一字不差、順序相同）。
 *
 * 固定欄 A:P（項次…備註），科別發包欄（空調、消防、汙水…依租戶設定）從 Q 欄起接在後面。
 * 資料來自 GET /projects?view=register（金額依權限遮罩：moneyVisible=false 的列顯示「—」）。
 * 純函式，畫面與測試共用。
 */

export interface ProjectRegisterCells {
  projectId: string
  dateRoc: string | null
  contractStatus: "未簽約" | "已簽約"
  engineerSignature: string
  leadName: string | null
  moneyVisible: boolean
  amountUntaxed: number | null
  taxAmount: number | null
  amountTotal: number | null
  receivedTotal: number | null
  unreceived: number | null
  invoicedTotal: number | null
  subcontractTotal: number | null
  subcontractByDiscipline: Record<string, number>
  note: string
}

/**
 * 原 Excel 第 4 列 A:P 的欄頭，一字不差；2026-11-18 業主要「再多一個合約編號」：接在「專案單號」後面（C 欄），
 * 之後各欄往右移一欄（後端 Excel 同步）。
 */
export const REGISTER_FIXED_HEADERS = [
  "項次", "專案單號", "合約編號", "日期", "客戶", "工程名稱", "金額", "稅金", "含稅",
  "已收帳款", "應收帳款", "已開發票", "合約", "簽證", "發包", "業務", "備註",
] as const

/** 原 Excel 的欄寬（字元寬，A:P）；科別欄原檔一律 13。畫面換算成 px 用。 */
export const REGISTER_FIXED_WIDTHS = [5.18, 13, 13, 11.18, 15.82, 25.45, 13.82, 13.18, 14.45, 12.82, 13.45, 12.82, 6.91, 11.45, 10.82, 8.63, 19] as const
export const REGISTER_DISCIPLINE_WIDTH = 13

/** 原檔預設隱藏的欄（0 起算；合約編號插入後）：已收帳款、應收帳款、已開發票、合約、簽證、發包。 */
export const REGISTER_HIDDEN_COLUMNS: readonly number[] = [9, 10, 11, 12, 13, 14]

/** 凍結窗格：原檔 F5 → 凍結項次、專案單號、（新增的）合約編號、日期、客戶、工程名稱與表頭。 */
export const REGISTER_FROZEN_COLUMNS = 6

export type RegisterAlign = "center" | "left" | "right"

export interface RegisterColumn {
  header: string
  width: number
  align: RegisterAlign
  /** true＝金額類，無權限時顯示「—」。 */
  money: boolean
  /** true＝原檔預設隱藏（I:N），畫面要按「顯示隱藏欄」才出現。 */
  hidden: boolean
  /** 在 registerRowCells 回傳陣列裡的位置（隱藏欄濾掉後仍對得到儲存格）。 */
  index: number
}

export function registerColumns(disciplines: string[]): RegisterColumn[] {
  const fixed: RegisterColumn[] = REGISTER_FIXED_HEADERS.map((header, i) => ({
    header,
    width: REGISTER_FIXED_WIDTHS[i],
    // 原檔除了備註（靠左）其餘置中；畫面上金額改靠右比較好對位數。
    align: header === "備註" ? "left" : i >= 6 && i <= 11 || header === "發包" ? "right" : "center",
    money: (i >= 6 && i <= 11) || header === "發包" || header === "備註",
    hidden: REGISTER_HIDDEN_COLUMNS.includes(i),
    index: i,
  }))
  const disc: RegisterColumn[] = disciplines.map((header, i) => ({
    header,
    width: REGISTER_DISCIPLINE_WIDTH,
    align: "right",
    money: true,
    hidden: false,
    index: REGISTER_FIXED_HEADERS.length + i,
  }))
  return [...fixed, ...disc]
}

/**
 * 畫面上一律不畫的欄（0 起算）：A 項次（業主 2026-11-18：列表移除項次）。
 * 只影響畫面；「下載 Excel」由後端產生，仍與原檔一模一樣保留項次。
 */
export const REGISTER_SCREEN_OMITTED_COLUMNS: readonly number[] = [0]

/**
 * 畫面上要畫的欄：預設比照原檔藏起 I:N；`showHidden` 時全部顯示。
 * 項次與科別發包欄（電機、空調、消防、汙水、未分類…）一律不畫（業主 2026-11-18）；
 * 只影響畫面，「下載 Excel」由後端產生，仍保留這些欄。
 */
export function visibleRegisterColumns(disciplines: string[], showHidden: boolean): RegisterColumn[] {
  return registerColumns(disciplines).filter(
    (c) =>
      !REGISTER_SCREEN_OMITTED_COLUMNS.includes(c.index) &&
      c.index < REGISTER_FIXED_HEADERS.length &&
      (showHidden || !c.hidden),
  )
}

/** 畫面上凍結（sticky left）的欄數：原檔凍結 A:E 裡實際畫在畫面上的那幾欄（項次移除後＝專案單號…工程名稱）。 */
export function frozenRegisterColumnCount(columns: readonly RegisterColumn[]): number {
  return columns.filter((c) => c.index < REGISTER_FROZEN_COLUMNS).length
}

/** 「顯示隱藏欄」的記憶（每位使用者自己的瀏覽器）。 */
export const SHOW_HIDDEN_STORAGE_KEY = "aster.projects.register.showHidden"

/**
 * Excel 字元寬 → px。原檔字型是 12pt 標楷體（比預設 Calibri 11 寬），畫面是 13px 字＋左右各 6px 留白，
 * 取每單位 7px＋8px，讓「項次」「合約」「業務」這些原檔剛好塞得下的窄欄在畫面上也不折行；
 * 2026-10-27 業主要一目瞭然：由 8px＋10px 縮成這樣，1440px 桌機預設欄（隱藏 I:N）不用左右捲動。
 */
export function excelWidthToPx(width: number): number {
  return Math.round(width * 7 + 8)
}

/**
 * 容器比欄寬加總寬時，多出來的寬度怎麼分（權重）：工程名稱、備註、客戶是文字欄，
 * 變寬直接少折行，分最多；金額欄分一點（數字靠右、等寬，不怕寬）；其餘欄只分一點點，
 * 免得超寬螢幕上備註一欄被拉到誇張。index 對照 REGISTER_FIXED_HEADERS。
 */
function registerGrowWeight(column: RegisterColumn): number {
  if (column.index === 5) return 4 // 工程名稱
  if (column.index === 16) return 3 // 備註
  if (column.index === 4) return 2 // 客戶
  return column.money ? 0.5 : 0.25
}

/**
 * 畫面上每一欄的實際 px 寬：以 excelWidthToPx 為最小寬，容器更寬時把多餘寬度
 * 依權重分給各欄，讓表格填滿容器、右側不留空白；容器較窄（或還沒量到，傳 0）
 * 就維持最小寬，由外框橫向捲動。
 *
 * 為什麼要自己分、不能只給 table `width: 100%`：table-fixed 下表格比欄寬加總寬時，
 * 瀏覽器會自行按比例攤多餘寬度，凍結欄的實際寬度就跟 col 寬不一致，
 * sticky 的 left 位移（依欄寬累加）會錯位、凍結欄之間出現縫或重疊。
 * 這裡回傳的寬度加總恆等於 max(欄寬加總, 容器寬)，col 寬、table 寬、凍結位移
 * 三者同源，瀏覽器沒有多餘寬度可攤，凍結對齊不會破。
 */
export function registerColumnWidthsPx(columns: readonly RegisterColumn[], containerWidthPx: number): number[] {
  const base = columns.map((c) => excelWidthToPx(c.width))
  const baseTotal = base.reduce((sum, w) => sum + w, 0)
  // 向下取整：寧可差不到 1px，也不要表格比容器寬 1px 而冒出橫向捲軸。
  const target = Math.floor(containerWidthPx)
  if (!Number.isFinite(target) || target <= baseTotal) return base
  const extra = target - baseTotal
  const weights = columns.map(registerGrowWeight)
  const weightTotal = weights.reduce((sum, w) => sum + w, 0)
  const widths = base.map((w, i) => w + Math.floor((extra * weights[i]) / weightTotal))
  // 取整剩下的幾 px 全給權重最大的欄（工程名稱），加總才會剛好等於容器寬。
  const remainder = target - widths.reduce((sum, w) => sum + w, 0)
  if (remainder > 0 && widths.length > 0) {
    widths[weights.indexOf(Math.max(...weights))] += remainder
  }
  return widths
}

/** 凍結欄的 sticky left 位移：前面各欄實際寬的累加（寬度用 registerColumnWidthsPx 的結果）。 */
export function registerFrozenLeftPx(widthsPx: readonly number[], frozenCount: number): number[] {
  return widthsPx.slice(0, frozenCount).reduce<number[]>((acc, _w, i) => {
    acc.push(i === 0 ? 0 : acc[i - 1] + widthsPx[i - 1])
    return acc
  }, [])
}

/**
 * 原檔金額格式 `_-* #,##0_-;\-* #,##0_-;_-* "-"??_-;_-@_-`：千分位、負數前置減號、0 顯示「-」。
 * null（沒有金額）顯示空白，跟 Excel 空儲存格一樣。
 */
export function formatRegisterMoney(value: number | null | undefined): string {
  if (value == null) return ""
  const rounded = Math.round(value)
  if (rounded === 0) return "-"
  return rounded < 0 ? `-${Math.abs(rounded).toLocaleString("en-US")}` : rounded.toLocaleString("en-US")
}

export interface RegisterInput {
  seq: number
  code: string | null
  /** 合約編號（自由輸入，≠ code 專案序號）；舊版 API 沒回＝缺席。 */
  projectNo?: string | null
  clientName: string | null
  name: string
  register: ProjectRegisterCells | null | undefined
}

export const MASKED = "—"

/** 一列的所有儲存格文字（順序同 registerColumns）。 */
export function registerRowCells(item: RegisterInput, disciplines: string[]): string[] {
  const r = item.register
  const visible = r?.moneyVisible === true
  const money = (v: number | null | undefined) => (visible ? formatRegisterMoney(v) : r ? MASKED : "")
  return [
    String(item.seq),
    item.code ?? "",
    item.projectNo ?? "",
    r?.dateRoc ?? "",
    item.clientName ?? "",
    item.name,
    money(r?.amountUntaxed),
    money(r?.taxAmount),
    money(r?.amountTotal),
    money(r?.receivedTotal),
    money(r?.unreceived),
    money(r?.invoicedTotal),
    r?.contractStatus ?? "",
    r?.engineerSignature ?? "",
    money(r?.subcontractTotal),
    r?.leadName ?? "",
    visible ? (r?.note ?? "") : "",
    ...disciplines.map((d) => (visible ? formatRegisterMoney(r?.subcontractByDiscipline[d]) : r ? MASKED : "")),
  ]
}

/** 有沒有選取中的文字：在格子裡拖曳選字放開時會觸發 click，這時不該當成「點整列」而導頁。 */
export function isTextSelected(selection: Pick<Selection, "isCollapsed" | "toString"> | null | undefined): boolean {
  return !!selection && !selection.isCollapsed && selection.toString().trim() !== ""
}

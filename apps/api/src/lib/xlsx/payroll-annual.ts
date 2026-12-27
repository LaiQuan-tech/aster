import type ExcelJS from "exceljs"
import type { AnnualPersonTotal, AnnualReport } from "../../services/payroll-payments.js"
import { applyHeaderStyle, toRocYear, workbookToBuffer } from "./index.js"

/**
 * xlsx「全年薪資給付」（報稅用，2026-12-27）：第一張每人一列加總、第二張逐筆明細；
 * 有定案薪資單沒記發薪紀錄時加第三張「未記發薪」，避免拿著少算的合計去報稅。純函式，不連 DB。
 */
const MONEY_FMT = "#,##0.##"
const KIND_LABEL = { salary: "薪資", festival: "三節獎金", overtime: "加班另計" } as const
const METHOD_LABEL = { transfer: "匯款", cash: "現金" } as const

const MONEY_COLS: Array<[string, keyof AnnualPersonTotal]> = [
  ["薪資－匯款", "salaryTransfer"],
  ["薪資－現金", "salaryCash"],
  ["薪資實付小計", "salaryPaid"],
  ["三節獎金（現金）", "festivalCash"],
  ["加班另計（現金）", "overtimeCash"],
  ["全年給付合計", "totalPaid"],
  ["薪資單應發合計", "gross"],
  ["所得稅代扣", "incomeTax"],
  ["勞保自付", "laborInsurance"],
  ["健保自付", "healthInsurance"],
  ["勞退自提", "pensionVoluntary"],
]

function sheet(wb: ExcelJS.Workbook, name: string, title: string, note: string, headers: string[], widths: number[]) {
  const ws = wb.addWorksheet(name, { views: [{ state: "frozen", ySplit: 3 }] })
  ws.getCell("A1").value = title
  ws.getCell("A1").font = { bold: true, size: 16 }
  ws.mergeCells(1, 1, 1, headers.length)
  ws.getCell("A2").value = note
  ws.getCell("A2").alignment = { wrapText: true, vertical: "top" }
  ws.mergeCells(2, 1, 2, headers.length)
  ws.getRow(2).height = 32
  headers.forEach((h, i) => { ws.getRow(3).getCell(i + 1).value = h })
  applyHeaderStyle(ws.getRow(3))
  widths.forEach((w, i) => { ws.getColumn(i + 1).width = w })
  return ws
}
function money(cell: ExcelJS.Cell, v: number): void {
  cell.value = v
  cell.numFmt = MONEY_FMT
  cell.alignment = { horizontal: "right" }
}

export async function buildAnnualPayrollWorkbook(report: AnnualReport): Promise<ExcelJS.Workbook> {
  // exceljs 動態載入：見 lib/xlsx/attendance-sheet.ts 檔頭同樣的冷啟動考量。
  const { default: ExcelJSRuntime } = await import("exceljs")
  const wb = new ExcelJSRuntime.Workbook()
  wb.creator = "aster-hr"
  const title = `${report.year} 年（民國 ${toRocYear(report.year)} 年）薪資給付`

  const total = sheet(
    wb, "每人加總", `${title}－每人加總`,
    "以實際給付日歸年。薪資單應發與各項代扣列在第一次給付那一年。在薪資單以外發放的專案獎金未計入。" +
      (report.missing.length > 0 ? `另有 ${report.missing.length} 張已定案薪資單還沒記發薪，見「未記發薪」頁，本表未計入。` : ""),
    ["工號", "姓名", ...MONEY_COLS.map(([h]) => h)],
    [10, 14, ...MONEY_COLS.map(() => 15)],
  )
  let r = 4
  for (const p of report.people) {
    const row = total.getRow(r++)
    row.getCell(1).value = p.empNo ?? ""
    row.getCell(2).value = p.name
    MONEY_COLS.forEach(([, key], i) => money(row.getCell(i + 3), p[key] as number))
  }
  const sumRow = total.getRow(r)
  sumRow.getCell(1).value = `合計（${report.people.length} 人）`
  total.mergeCells(r, 1, r, 2)
  MONEY_COLS.forEach(([, key], i) =>
    money(sumRow.getCell(i + 3), report.people.reduce((s, p) => s + Math.round((p[key] as number) * 100), 0) / 100))
  sumRow.eachCell({ includeEmpty: true }, (cell) => {
    cell.font = { bold: true }
    cell.border = { top: { style: "thin" }, bottom: { style: "double" } }
  })

  const detail = sheet(wb, "逐筆明細", `${title}－逐筆明細`, "依員工、給付日排序。", ["工號", "姓名", "給付日", "項目", "說明", "方式", "金額"], [10, 14, 12, 12, 22, 8, 14])
  report.lines.forEach((l, i) => {
    const row = detail.getRow(4 + i)
    ;[l.empNo ?? "", l.name, l.paidOn, KIND_LABEL[l.kind], l.label, METHOD_LABEL[l.method]].forEach((v, c) => { row.getCell(c + 1).value = v })
    money(row.getCell(7), l.amount)
  })

  if (report.missing.length > 0) {
    const ws = sheet(wb, "未記發薪", `${title}－已定案但還沒記發薪`, "補記發薪日期與方式後再匯出，合計才完整。", ["工號", "姓名", "薪資月份", "未記金額"], [10, 14, 12, 14])
    report.missing.forEach((m, i) => {
      const row = ws.getRow(4 + i)
      ;[m.empNo ?? "", m.name, m.period].forEach((v, c) => { row.getCell(c + 1).value = v })
      money(row.getCell(4), m.remaining)
    })
  }
  return wb
}

export async function annualPayrollWorkbookBuffer(report: AnnualReport): Promise<Buffer> {
  return workbookToBuffer(await buildAnnualPayrollWorkbook(report))
}

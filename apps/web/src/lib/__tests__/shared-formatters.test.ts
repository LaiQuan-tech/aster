import { describe, expect, it } from "vitest";
import { formatMoney, formatMoney3 } from "@/lib/money";
import { fmtLocaleDateTime, pad2 } from "@/lib/ess-format";

/**
 * P3-4 合併重複工具函式的回歸測試：每個合併都把「合併前的舊實作」原封抄在這裡，
 * 用一批代表性輸入逐一比對新舊輸出，確保逐字相同。
 */

/* ── 舊實作（照抄合併前的程式碼） ───────────────────────────────── */

// disbursements/*（7 份）、projects/[id]/_sections/shared.tsx、projects/[id]/application/page.tsx
function oldFmtMoney(n: number | null | undefined): string {
  return n == null ? "—" : formatMoney(n, { maximumFractionDigits: 3 });
}
// ProjectApplicationForm.tsx、ess/projects/[id]/page.tsx、ess/my-bonus/page.tsx
function oldMoney(n: number | null): string {
  return n == null ? "—" : formatMoney(n, { maximumFractionDigits: 3 });
}
// components/DisbursementForm.tsx
function oldDisbursementFormFmtMoney(n: number): string {
  return formatMoney(n, { maximumFractionDigits: 3 });
}

// backups、SheetSnapshots、SheetReviewBar、module-settings、leave-settlement、payslip-bits(fmtSentAt)
function oldFmtDateTime(iso: string | null | undefined): string {
  if (!iso) return "—";
  return new Date(iso).toLocaleString("zh-TW", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}
// notifications/page.tsx（沒有空值判斷；呼叫端傳的是 NOT NULL 的 created_at）
function oldNotificationsFmt(iso: string): string {
  return new Date(iso).toLocaleString("zh-TW", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

// ess-format.ts、pending-fix-punch.ts、vehicle-view.ts、app/ess/page.tsx
function oldPad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

/* ── 代表性輸入 ─────────────────────────────────────────────────── */

const MONEY_INPUTS: unknown[] = [
  0, -0, 1, -1, 0.5, -0.5, 2.5, -2.5, 0.0004, 0.0005, -0.0004, 0.1 + 0.2,
  12.3456, -1234.5678, 1234567.891234, 999999.9995, 1e21, -1e15,
  Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY,
  null, undefined,
  "", " ", "0", "1234.5678", "-1234.5678", "1,234,567.8912", "NT$ 300", "abc", "１２３",
];

const ISO_INPUTS: string[] = [
  "2026-12-16T00:00:00Z",
  "2026-12-15T16:00:00Z", // 台北午夜
  "2026-12-16T04:00:00Z", // 台北中午 12 點
  "2026-12-16T03:59:00Z",
  "2026-12-16T04:01:00Z",
  "2026-12-16T12:00:00+08:00",
  "2026-12-16T00:00:00+08:00",
  "2026-12-16T00:30:00+08:00",
  "2026-12-16T12:30:00+08:00",
  "2026-12-16T23:59:59.999+08:00",
  "2026-12-31T23:59:00+08:00", // 跨年
  "2027-01-01T00:00:00+08:00",
  "2024-02-29T09:05:00+08:00", // 閏日
  "2026-03-08T01:02:03.456Z",
  "2026-12-16",
  "not-a-date",
];

/* ── 測試 ───────────────────────────────────────────────────────── */

describe("formatMoney3 與合併前 13 份 fmtMoney／money 逐字相同", () => {
  it.each(MONEY_INPUTS.map((v) => [String(v), v]))("輸入 %s", (_label, v) => {
    const next = formatMoney3(v as number | string | null | undefined);
    expect(next).toBe(oldFmtMoney(v as number | null | undefined));
    expect(next).toBe(oldMoney(v as number | null));
    expect(next).toBe(oldDisbursementFormFmtMoney(v as number));
  });

  it("抽樣確認實際輸出", () => {
    expect(formatMoney3(-1234.5678)).toBe("-1,234.568");
    expect(formatMoney3(0)).toBe("0");
    expect(formatMoney3(null)).toBe("—");
  });
});

describe("fmtLocaleDateTime 與合併前 7 份「YYYY/MM/DD 上午hh:mm」逐字相同", () => {
  it.each(ISO_INPUTS.map((v) => [v]))("輸入 %s", (iso) => {
    const next = fmtLocaleDateTime(iso);
    expect(next).toBe(oldFmtDateTime(iso));
    expect(next).toBe(oldNotificationsFmt(iso));
  });

  it("空值：null／undefined／空字串 → —（與有空值判斷的 6 份相同）", () => {
    for (const v of [null, undefined, ""]) {
      expect(fmtLocaleDateTime(v)).toBe(oldFmtDateTime(v));
      expect(fmtLocaleDateTime(v)).toBe("—");
    }
  });

  it("是 12 小時制（上午／下午），不是 24 小時制", () => {
    expect(fmtLocaleDateTime("2026-12-16T13:05:00Z")).toMatch(/[上下]午/);
  });
});

describe("pad2 與合併前 4 份逐字相同", () => {
  const inputs = [...Array.from({ length: 121 }, (_, i) => i), -1, -5, -10, 0.5, 7.5, 9.99, 10.5, 1e3];
  it.each(inputs.map((n) => [n]))("輸入 %s", (n) => {
    expect(pad2(n)).toBe(oldPad2(n));
  });
});

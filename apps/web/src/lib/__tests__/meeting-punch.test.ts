import { describe, expect, it } from "vitest";
import { hasSheetRecord, partitionPunchRows, partitionSheetDays } from "../attendance-day-filter";
import type { SheetDayView } from "../attendance-sheets-api";
import type { FixPunchContext, LeaveRequest } from "../ess-api";
import { contentLines } from "../approval-view";
import { fixPunchTimeRule, outInFuture, outLaterThanDefault } from "../fix-punch-form";
import type { Session } from "@supabase/auth-js";
import { googleLoginEnabled, googleRedirectTo, googleReturnError, isGoogleSession, isNotEmployee, shouldRejectAccount, GOOGLE_FAILED, GOOGLE_NOT_EMPLOYEE } from "../google-login";
import { profileSaveBody } from "../profile-form";
import { failureSummary, isReminderTime, maxMonthlyPushes, parseInReminder, punchSettingsFrom, reminderTimesText } from "../punch-settings";
import { buildCreateBody, fixPunchTimingLines } from "../request-forms";
import { sheetDayRuleNotes } from "../sheet-day-notes";

/** 12/10 會議的打卡／通知功能（2026-12-24）。全部假資料。 */
const day = (extra: Partial<SheetDayView> = {}): SheetDayView => ({
  date: "2026-10-12", weekday: 1, dayType: "workday", firstIn: null, lastOut: null, workedMinutes: 0, lateMinutes: 0, earlyLeaveMinutes: 0,
  outingMinutes: 0, leaveMinutes: 0, leaveSummary: null, wfh: false,
  overtime: { computed: 0, override: null, overrideReason: null, effective: 0, tier1: 0, tier2: 0, tier3: 0 },
  content: null, outingNote: null, projectId: null, projectName: null, note: null, anomalyAck: null, anomalies: [], ...extra,
});

describe("補卡表單規則", () => {
  const context: FixPunchContext = { date: "2026-10-12", today: "2026-10-12", inTimeSource: "backfill", outDefault: "18:30", outDefaultSource: "shift" };
  it("以後端規則為準；查不到時今天＝送出時間、其他日子自己填", () => {
    const base = { date: "2026-10-12", today: "2026-10-12" };
    expect(fixPunchTimeRule({ ...base, type: "in", context }).mode).toBe("backfill");
    expect(fixPunchTimeRule({ ...base, type: "in", context: null }).mode).toBe("submission");
    expect(fixPunchTimeRule({ ...base, date: "2026-10-11", type: "in", context }).mode).toBe("backfill");
    expect(fixPunchTimeRule({ ...base, type: "out", context })).toEqual({ mode: "out", defaultTime: "18:30" });
    expect(fixPunchTimeRule({ ...base, date: "2026-10-11", type: "out", context }).defaultTime).toBe("");
  });
  it("下班晚於預設才提示加班單", () => {
    expect(outLaterThanDefault("18:31", "18:30")).toBe(true);
    expect(outLaterThanDefault("18:30", "18:30")).toBe(false);
    expect(outLaterThanDefault("20:00", "")).toBe(false);
  });
  it("下班補卡不可填未來時間", () => {
    const now = { today: "2026-10-12", now: "17:30" };
    expect(outInFuture({ date: "2026-10-12", time: "17:31", ...now })).toBe(true);
    expect(outInFuture({ date: "2026-10-12", time: "17:30", ...now })).toBe(false);
    expect(outInFuture({ date: "2026-10-13", time: "09:00", ...now })).toBe(true);
    expect(outInFuture({ date: "2026-10-11", time: "23:00", ...now })).toBe(false);
  });
  it("遲到理由只在上班補卡帶出", () => {
    const form = { date: "2026-10-12", time: "10:30", reason: "忘記", lateReason: " 塞車 " };
    expect(buildCreateBody("fix_punch", { ...form, type: "in" })).toMatchObject({ lateReason: "塞車" });
    expect(buildCreateBody("fix_punch", { ...form, type: "out" })).not.toHaveProperty("lateReason");
  });
});

describe("簽核畫面：送出時間與填寫時間", () => {
  const row = (seg: Record<string, unknown>) =>
    ({ kind: "fix_punch", created_at: "2026-10-13T06:00:00.000Z", start_at: "2026-10-12T01:05:00.000Z", end_at: "2026-10-12T01:05:00.000Z", segments: [{ date: "2026-10-12", startTime: "09:05", endTime: "09:05", type: "in", ...seg }] }) as unknown as LeaveRequest;
  it("事後補卡、送出時間認定、舊單", () => {
    const back = fixPunchTimingLines(row({ timeSource: "backfill", lateMinutes: 5, lateReason: "塞車" }), "Asia/Taipei");
    expect(back[0]).toMatch(/^送出時間：.*14:00/);
    expect(back[1]).toContain("09:05（事後補卡，員工填寫）");
    expect(back[2]).toBe("遲到 5 分，原因：塞車");
    expect(fixPunchTimingLines(row({ timeSource: "submission" }))[1]).toContain("＝送出時間");
    expect(fixPunchTimingLines(row({}))).toHaveLength(2);
    expect(fixPunchTimingLines({ ...row({}), kind: "leave" })).toEqual([]);
    expect(contentLines(row({ timeSource: "backfill" }) as never).join("\n")).toContain("事後補卡");
  });
});

describe("時薪／兼職只列有紀錄的日子", () => {
  const punched = day({ date: "2026-10-13", firstIn: "2026-10-13T01:00:00Z", lastOut: "2026-10-13T10:00:00Z", workedMinutes: 480 });
  const hidden = (sparse: boolean, showAll = false) => partitionSheetDays([day(), punched], showAll, undefined, sparse).entries.map((e) => e.hidden);
  it("月表：正常打卡日顯示、空白日隱藏；月薪維持原樣；顯示全月都出來", () => {
    expect(hidden(true)).toEqual([true, false]);
    expect(hidden(false)).toEqual([true, true]);
    expect(hidden(true, true)).toEqual([false, false]);
    expect(hasSheetRecord(day({ wfh: true }))).toBe(true);
  });
  it("打卡紀錄頁：沒打卡又沒核准單的日子隱藏", () => {
    const rows = [
      { date: "2026-10-12", status: "none" as const, durationMin: null },
      { date: "2026-10-13", status: "complete" as const, durationMin: 540 },
      { date: "2026-10-14", status: "none" as const, durationMin: null },
      { date: "2026-10-15", status: "missing_out" as const, durationMin: null },
    ];
    const p = partitionPunchRows(rows, false, "2026-10-20", undefined, new Set(["2026-10-14"]), true);
    expect(p.entries.map((e) => e.hidden)).toEqual([true, false, false, false]);
  });
});

it("月表當天說明", () => {
  expect(sheetDayRuleNotes(day())).toEqual([]);
  expect(sheetDayRuleNotes(day({ offDayBreakMinutes: 30, overtime: { ...day().overtime, unapprovedExcluded: 120 } }))).toEqual(["未核准 120 分鐘，未計入", "已扣休息 30 分"]);
});

it("打卡提醒設定", () => {
  expect(punchSettingsFrom(null)).toMatchObject({ noticeEnabled: true, remindersEnabled: true, remindByLine: true, startTime: "09:00", intervalMinutes: "5", count: "3", outTime: "18:00" });
  expect(punchSettingsFrom({ punchReminders: { enabled: false } }).remindersEnabled).toBe(false);
  expect(punchSettingsFrom({ punchReminders: { enabled: true } }).remindersEnabled).toBe(true);
  expect(punchSettingsFrom({ punchReminders: { enabled: true, channels: [] } })).toMatchObject({ remindByEmail: false, remindByLine: false });
  expect(punchSettingsFrom({ punchReminders: { channels: ["line"] } })).toMatchObject({ remindByEmail: false, remindByLine: true });
  // 舊格式時間清單：開著的照原時間換算；沒開過又是舊預設 → 新預設；有新欄位就看新欄位。
  const legacy = { inTimes: ["11:00", "10:05"] };
  expect(punchSettingsFrom({ punchReminders: { ...legacy, enabled: true } })).toMatchObject({ startTime: "10:05", intervalMinutes: "55", count: "2" });
  expect(punchSettingsFrom({ punchReminders: legacy })).toMatchObject({ startTime: "09:00", intervalMinutes: "5", count: "3" });
  expect(punchSettingsFrom({ punchReminders: { ...legacy, enabled: true, startTime: "08:30", intervalMinutes: 10, count: 2 } })).toMatchObject({ startTime: "08:30", intervalMinutes: "10", count: "2" });
  expect(parseInReminder({ startTime: "09:00", intervalMinutes: "5", count: "3" })).toEqual({ startTime: "09:00", intervalMinutes: 5, count: 3 });
  for (const bad of [{ startTime: "9:00" }, { intervalMinutes: "4" }, { count: "0" }, { count: "" }]) {
    expect(typeof parseInReminder({ startTime: "09:00", intervalMinutes: "5", count: "3", ...bad })).toBe("string");
  }
  expect(reminderTimesText({ startTime: "09:00", intervalMinutes: "5", count: "3" })).toBe("09:00、09:05、09:10");
  expect([isReminderTime("20:00"), isReminderTime("9:5")]).toEqual([true, false]);
  expect(maxMonthlyPushes(28, 3)).toBe(2464);
  expect(failureSummary({ quota_exceeded: 2, error: 1 })).toBe("本月額度已用完 2 次、其他錯誤 1 次");
});

it("我的資料：唯讀欄位不送出，空白＝清空", () => {
  const fields = [{ key: "phone" as const, label: "電話" }, { key: "lineUserId" as const, label: "LINE", readOnly: true }, { key: "address" as const, label: "地址" }];
  expect(profileSaveBody(fields, { phone: " 0900 ", lineUserId: "Ufake", address: " " })).toEqual({ phone: "0900", address: null });
});

describe("Google 登入", () => {
  const session = (amr: string[] | null, provider = "email") =>
    ({ access_token: `h.${Buffer.from(JSON.stringify(amr ? { amr: amr.map((method) => ({ method })) } : {})).toString("base64url")}.s`, user: { id: "u", app_metadata: { provider } } }) as unknown as Session;
  it("辨認 Google 登入：看這次的登入方式，不是帳號綁過什麼", () => {
    expect(isGoogleSession(session(["oauth"]))).toBe(true);
    expect(isGoogleSession(session(["password"], "google"))).toBe(false);
    expect(isGoogleSession(session(null, "google"))).toBe(true);
    expect(isGoogleSession({ access_token: "bad", user: { app_metadata: {} } } as unknown as Session)).toBe(false);
  });
  it("登出誰：沒有租戶一律登出；沒員工列只登出 Google；網路錯誤都不登出", () => {
    const google = session(["oauth"]);
    const password = session(["password"]);
    expect(shouldRejectAccount({ status: 403, code: "no_tenant" }, password)).toBe(true);
    expect(shouldRejectAccount({ status: 404 }, google)).toBe(true);
    expect(shouldRejectAccount({ status: 404 }, password)).toBe(false);
    expect(shouldRejectAccount({ status: 503 }, google)).toBe(false);
    expect(shouldRejectAccount(new Error("offline"), google)).toBe(false);
  });
  it("預設關", () => {
    expect(googleLoginEnabled(undefined)).toBe(false);
    expect(googleLoginEnabled("true")).toBe(true);
  });
  it("回跳網址與錯誤判讀", () => {
    expect(googleRedirectTo("https://hr.example.test", "/ess/approvals?id=1")).toBe("https://hr.example.test/login?google=1&next=%2Fess%2Fapprovals%3Fid%3D1");
    expect(googleReturnError("?google=1", "")).toBeNull();
    expect(googleReturnError("?google=1", "#error=access_denied")).toBe(GOOGLE_FAILED);
    expect(googleReturnError("?google=1&error=access_denied&error_code=signup_disabled", "")).toBe(GOOGLE_NOT_EMPLOYEE);
    expect(isNotEmployee({ status: 403 })).toBe(true);
    expect(isNotEmployee({ status: 500 })).toBe(false);
  });
});

import { describe, it, expect } from "vitest";
import type { LeaveSegment, NotificationItem } from "../ess-api";
import { TYPE_LABEL, isUnread, notificationLink, summarizeSegment, summarizeSegments, typeLabel } from "../ess-notifications";

function notif(type: string, payload: Record<string, unknown> | null): Pick<NotificationItem, "type" | "payload"> {
  return { type, payload };
}

function seg(date: string, startTime = "09:00", endTime = "18:00", hours = 8, type?: LeaveSegment["type"]): LeaveSegment {
  return type ? { date, startTime, endTime, hours, type } : { date, startTime, endTime, hours };
}

describe("isUnread（三態）", () => {
  it("payload.read === true → 已讀", () => {
    expect(isUnread({ payload: { read: true } })).toBe(false);
  });

  it("payload.read === false → 未讀", () => {
    expect(isUnread({ payload: { read: false, foo: 1 } })).toBe(true);
  });

  it("payload null／沒有 read 欄位 → 未讀", () => {
    expect(isUnread({ payload: null })).toBe(true);
    expect(isUnread({ payload: {} })).toBe(true);
    expect(isUnread({ payload: { read: "true" } })).toBe(true);
  });
});

describe("notificationLink — 遲到說明（2026-10-11）", () => {
  it("bonus_run：送審（給老闆）→ 簽核頁；核准／退回（給 HR）→ 後台批次頁；Pill「獎金批次」", () => {
    expect(notificationLink(notif("bonus_run", { bonusRunId: "r1", event: "submitted" }))).toBe("/ess/approvals");
    expect(notificationLink(notif("bonus_run", { bonusRunId: "r1", event: "returned" }))).toBe("/admin/bonus-runs/r1");
    expect(notificationLink(notif("bonus_run", { event: "approved" }))).toBe("/admin/bonus-sheet");
    expect(notificationLink(notif("bonus_run", { bonusRunId: "r1", event: "returned", audience: "boss" }))).toBe("/ess/approvals");
    expect(typeLabel("bonus_run")).toBe("獎金批次");
  });

  it("late_report → /ess/approvals；Pill 文字「遲到說明」", () => {
    expect(notificationLink(notif("late_report", { lateReportId: "x", workDate: "2026-10-12", lateMinutes: 30 }))).toBe("/ess/approvals");
    expect(typeLabel("late_report")).toBe("遲到說明");
  });
});

describe("notificationLink", () => {
  it("approval submitted／advanced → /ess/approvals?id=<requestId>（2026-11-09 起帶 id，簽核頁捲到並醒目該筆）", () => {
    expect(notificationLink(notif("approval", { requestId: "r1", event: "submitted", currentStep: 1 }))).toBe(
      "/ess/approvals?id=r1",
    );
    expect(notificationLink(notif("approval", { requestId: "r1", event: "advanced", currentStep: 2 }))).toBe(
      "/ess/approvals?id=r1",
    );
  });

  it("approval approved／rejected → /ess/requests?id=<requestId>", () => {
    expect(notificationLink(notif("approval", { requestId: "abc-123", event: "approved" }))).toBe(
      "/ess/requests?id=abc-123",
    );
    expect(notificationLink(notif("approval", { requestId: "abc-123", event: "rejected" }))).toBe(
      "/ess/requests?id=abc-123",
    );
  });

  it("approval approved 缺 requestId → 退回 /ess/requests；未知 event → null", () => {
    expect(notificationLink(notif("approval", { event: "approved" }))).toBe("/ess/requests");
    expect(notificationLink(notif("approval", { requestId: "r1", event: "cancelled" }))).toBeNull();
    expect(notificationLink(notif("approval", { requestId: "r1" }))).toBeNull();
  });

  it("missing_punch → /ess/requests?kind=fix_punch&date=<date>", () => {
    expect(notificationLink(notif("missing_punch", { date: "2026-09-16", issue: "no_in" }))).toBe(
      "/ess/requests?kind=fix_punch&date=2026-09-16",
    );
    expect(notificationLink(notif("missing_punch", { issue: "no_in" }))).toBe("/ess/requests?kind=fix_punch");
  });

  it("attendance_sheet → /ess/attendance-sheet/<sheetId>；缺 sheetId → null", () => {
    expect(notificationLink(notif("attendance_sheet", { sheetId: "s-9", period: "2026-08" }))).toBe(
      "/ess/attendance-sheet/s-9",
    );
    expect(notificationLink(notif("attendance_sheet", { period: "2026-08" }))).toBeNull();
  });

  it("anomaly → /ess/punches?from=&to=", () => {
    expect(
      notificationLink(notif("anomaly", { anomalyType: "late", from: "2026-09-01", to: "2026-09-15", detail: "x" })),
    ).toBe("/ess/punches?from=2026-09-01&to=2026-09-15");
    expect(notificationLink(notif("anomaly", { anomalyType: "late" }))).toBe("/ess/punches");
  });

  it("announcement → /ess/announcements（不看 payload 內容；2026-10-12 前回 null，點了只展開內文）", () => {
    expect(notificationLink(notif("announcement", { id: "a1" }))).toBe("/ess/announcements");
    // demo 種子的 payload 形狀（沒有公告 id）
    expect(notificationLink(notif("announcement", { demo: true, channels: ["email"] }))).toBe("/ess/announcements");
    expect(notificationLink(notif("announcement", { read: true }))).toBe("/ess/announcements");
    expect(typeLabel("announcement")).toBe("公告");
  });

  it("缺 payload／未知 type → null", () => {
    expect(notificationLink(notif("approval", null))).toBeNull();
    expect(notificationLink(notif("missing_punch", null))).toBeNull();
    expect(notificationLink(notif("announcement", null))).toBeNull();
    expect(notificationLink(notif("report", { period: "2026-08" }))).toBeNull();
  });

  it("id 會做 URL 編碼", () => {
    expect(notificationLink(notif("approval", { requestId: "a b/c", event: "approved" }))).toBe(
      "/ess/requests?id=a%20b%2Fc",
    );
    expect(notificationLink(notif("attendance_sheet", { sheetId: "x/y" }))).toBe("/ess/attendance-sheet/x%2Fy");
  });
});

describe("TYPE_LABEL／typeLabel", () => {
  it("已知類型有中文；其他退化成「通知」", () => {
    expect(TYPE_LABEL.approval).toBe("簽核");
    expect(TYPE_LABEL.missing_punch).toBe("忘打卡");
    expect(TYPE_LABEL.attendance_sheet).toBe("出勤月表");
    expect(TYPE_LABEL.anomaly).toBe("出勤待確認");
    expect(TYPE_LABEL.announcement).toBe("公告");
    expect(typeLabel("report")).toBe("通知");
    expect(typeLabel(undefined)).toBe("通知");
    expect(typeLabel("")).toBe("通知");
  });
});

describe("summarizeSegments", () => {
  it("0 段 → 空字串", () => {
    expect(summarizeSegments([])).toBe("");
    expect(summarizeSegments(null)).toBe("");
    expect(summarizeSegments(undefined)).toBe("");
  });

  it("≤3 段逐行（換行分隔），每行 MM/DD HH:mm–HH:mm · N 天 N 時（請假時數寫成天＋時）", () => {
    const text = summarizeSegments([seg("2026-09-18"), seg("2026-09-19", "09:00", "13:00", 4), seg("2026-09-21", "14:00", "15:30", 1.5)]);
    expect(text.split("\n")).toEqual(["09/18 09:00–18:00 · 1 天", "09/19 09:00–13:00 · 4 時", "09/21 14:00–15:30 · 1 時 30 分"]);
  });

  it(">3 段且時段相同、≥8 小時 → 「09/18–09/25 全天 ×6 · 6 天」（×6 是段數，6 天是請假時數）", () => {
    const segs = ["2026-09-18", "2026-09-21", "2026-09-22", "2026-09-23", "2026-09-24", "2026-09-25"].map((d) => seg(d));
    expect(summarizeSegments(segs)).toBe("09/18–09/25 全天 ×6 · 6 天");
  });

  it(">3 段時段相同但不足 8 小時 → 顯示時段；中間某天只請部分時段 → 逐段一行（不壓成首尾，會藏住那天）；日期會排序", () => {
    const half = ["2026-09-18", "2026-09-19", "2026-09-20", "2026-09-21"].map((d) => seg(d, "09:00", "13:00", 4));
    expect(summarizeSegments(half)).toBe("09/18–09/21 09:00–13:00 ×4 · 2 天");

    // 2026-10-12 起多日可自選每天的時段：中間的 09/20 只請下午，壓成「09/18 09:00 – 09/21 13:00 ×4」會看起來那天整天請
    const mixed = [
      seg("2026-09-21", "09:00", "13:00", 4),
      seg("2026-09-18"),
      seg("2026-09-19"),
      seg("2026-09-20", "14:00", "18:00", 4),
    ];
    expect(summarizeSegments(mixed).split("\n")).toEqual([
      "09/18 09:00–18:00 · 1 天",
      "09/19 09:00–18:00 · 1 天",
      "09/20 14:00–18:00 · 4 時",
      "09/21 09:00–13:00 · 4 時",
      "共 3 天",
    ]);
  });

  it(">3 段「全天」的判斷維持原本的 8 小時門檻：同時段每段 8 小時 → 全天；7.5 小時 → 顯示時段（時數仍寫天＋時）", () => {
    const eight = ["2026-09-18", "2026-09-19", "2026-09-20", "2026-09-21"].map((d) => seg(d, "09:00", "18:00", 8));
    expect(summarizeSegments(eight)).toBe("09/18–09/21 全天 ×4 · 4 天");
    const sevenHalf = ["2026-09-18", "2026-09-19", "2026-09-20", "2026-09-21"].map((d) => seg(d, "09:00", "17:30", 7.5));
    expect(summarizeSegments(sevenHalf)).toBe("09/18–09/21 09:00–17:30 ×4 · 3 天 6 時");
  });

  it("多日請假首日從中途開始、末日請到中途（>3 段）→ 「10/13 14:00 – 10/17 12:00 ×5 · 3 天 7 時」，簽核者看得出首尾不是整天", () => {
    const segs = [
      seg("2026-10-13", "14:00", "18:00", 4),
      seg("2026-10-14"),
      seg("2026-10-15"),
      seg("2026-10-16"),
      seg("2026-10-17", "09:00", "12:00", 3),
    ];
    expect(summarizeSegments(segs)).toBe("10/13 14:00 – 10/17 12:00 ×5 · 3 天 7 時");
    // 只有首日（或只有末日）是部分天也一樣
    expect(summarizeSegments([...segs.slice(0, 4), seg("2026-10-17")])).toBe("10/13 14:00 – 10/17 18:00 ×5 · 4 天 4 時");
  });

  it("≤3 段（多日部分天）逐日一行，時段與時數都看得到", () => {
    const text = summarizeSegments([
      seg("2026-10-13", "14:00", "18:00", 4),
      seg("2026-10-14"),
      seg("2026-10-15", "09:00", "12:00", 3),
    ]);
    expect(text.split("\n")).toEqual(["10/13 14:00–18:00 · 4 時", "10/14 09:00–18:00 · 1 天", "10/15 09:00–12:00 · 3 時"]);
  });

  it("補卡段（type in/out）顯示補哪一種卡", () => {
    expect(summarizeSegment(seg("2026-09-18", "09:02", "09:02", 0, "in"))).toBe("09/18 09:02 · 補上班卡");
    expect(summarizeSegment(seg("2026-09-18", "18:10", "18:10", 0, "out"))).toBe("09/18 18:10 · 補下班卡");
    // 時數 0 不顯示「· 0 天」
    expect(summarizeSegment(seg("2026-09-18", "09:00", "09:00", 0))).toBe("09/18 09:00–09:00");
  });

  it("休息／外出對的補卡段也認得（2026-09-23 正式站曾顯示「09/17 15:00 · undefined」）；未知值退回「補卡（原值）」", () => {
    expect(summarizeSegment(seg("2026-09-17", "15:00", "15:00", 0, "outing_out"))).toBe("09/17 15:00 · 補外出結束卡");
    expect(summarizeSegment(seg("2026-09-17", "16:00", "16:00", 0, "outing_in"))).toBe("09/17 16:00 · 補外出開始卡");
    expect(summarizeSegment(seg("2026-09-17", "12:00", "12:00", 0, "break_in"))).toBe("09/17 12:00 · 補休息開始卡");
    expect(summarizeSegment(seg("2026-09-17", "13:00", "13:00", 0, "break_out"))).toBe("09/17 13:00 · 補休息結束卡");
    const unknown = { ...seg("2026-09-17", "15:00", "15:00", 0), type: "weird" } as unknown as LeaveSegment;
    expect(summarizeSegment(unknown)).toBe("09/17 15:00 · 補卡（weird）");
    expect(summarizeSegment(unknown)).not.toContain("undefined");
    expect(summarizeSegments([seg("2026-09-17", "15:00", "15:00", 0, "outing_out"), seg("2026-09-17", "16:00", "16:00", 0, "outing_in")])).toBe(
      "09/17 15:00 · 補外出結束卡\n09/17 16:00 · 補外出開始卡",
    );
  });
});

describe("notificationLink — 公務車（2026-11-05）", () => {
  it("取消通知 → 員工端公務車頁；車況異常 → 後台用車紀錄；到期提醒 → 車輛頁（逾時未還 → 用車紀錄）", () => {
    expect(notificationLink(notif("vehicle_booking_cancelled", { vehicleId: "v1", bookingId: "b1" }))).toBe("/ess/vehicles");
    expect(notificationLink(notif("vehicle_condition", { vehicleId: "v1", tripId: "t1" }))).toBe("/admin/vehicles/trips/t1");
    expect(notificationLink(notif("vehicle_condition", { vehicleId: "v1" }))).toBe("/admin/vehicles/trips");
    expect(notificationLink(notif("vehicle_reminder", { vehicleId: "v1", kind: "insurance" }))).toBe("/admin/vehicles/v1");
    expect(notificationLink(notif("vehicle_reminder", { vehicleId: "v1", kind: "overdue_return", tripId: "t9" }))).toBe("/admin/vehicles/trips/t9");
    expect(notificationLink(notif("vehicle_reminder", {}))).toBe("/admin/vehicles");
    expect(TYPE_LABEL.vehicle_reminder).toBe("公務車提醒");
    expect(TYPE_LABEL.vehicle_condition).toBe("車況待確認");
    expect(TYPE_LABEL.vehicle_booking_cancelled).toBe("用車取消");
  });
});

describe("工作日誌通知類型（2026-12-07）", () => {
  it("worklog_reminder／worklog_interview 有中文標籤與連結", () => {
    expect(typeLabel("worklog_reminder")).toBe("工作日誌提醒");
    expect(typeLabel("worklog_interview")).toBe("工作日誌面談");
    expect(TYPE_LABEL.worklog_reminder).toBe("工作日誌提醒");
    expect(notificationLink({ type: "worklog_reminder", payload: {} } as unknown as NotificationItem)).toBe("/ess/worklog");
    expect(notificationLink({ type: "worklog_interview", payload: {} } as unknown as NotificationItem)).toBe("/admin/punch-records?view=worklog");
  });
});

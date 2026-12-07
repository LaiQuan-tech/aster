/**
 * 工作日誌（2026-12-07）前端純函式：提示 kind → 按鈕、首頁提醒卡顯示條件、日誌清單、表單轉換、缺寫統計。假資料。
 */
import { describe, expect, it } from "vitest";
import {
  buildDailyRows,
  cleanPlan,
  formToLogBody,
  isDailyPrompt,
  isLogBodyEmpty,
  isWorklogUnavailable,
  worklogSaveErrorText,
  itemProjectLabel,
  logFlags,
  logToForm,
  missingStats,
  mondayOf,
  OTHER_PROJECT_VALUE,
  promptActionLabel,
  promptActions,
  worklogCardLines,
  worklogPromptOf,
  worklogPromptsOf,
  advancePromptQueue,
  initialPromptQueue,
  planHref,
  type WorkLog,
  type WorklogPrompt,
  type WorklogStatus,
} from "../worklog";

const prompt = (over: Partial<WorklogPrompt>): WorklogPrompt => ({ kind: "daily_today", dates: ["2026-12-07"], weekStart: null, mustChoose: false, ...over });

describe("promptActions（提示 kind → 按鈕）", () => {
  it("一般提示：現在填寫／稍後", () => {
    for (const kind of ["daily_today", "daily_overdue", "weekly_monday"] as const) {
      const actions = promptActions(prompt({ kind, mustChoose: false }));
      expect(actions).toEqual(["fill_now", "later"]);
      expect(actions.map(promptActionLabel)).toEqual(["現在填寫", "稍後"]);
    }
  });
  it("mustChoose（最後機會）：現在填寫／明早至主管辦公室填寫，沒有稍後", () => {
    for (const kind of ["daily_last_chance", "weekly_last_chance"] as const) {
      const actions = promptActions(prompt({ kind, mustChoose: true, weekStart: "2026-12-07" }));
      expect(actions).toEqual(["fill_now", "office"]);
      expect(actions).not.toContain("later");
      expect(actions.map(promptActionLabel)).toEqual(["現在填寫", "明早至主管辦公室填寫"]);
    }
  });
  it("isDailyPrompt：daily_* 在彈窗內寫，weekly_* 導到計畫頁", () => {
    expect(isDailyPrompt({ kind: "daily_overdue" })).toBe(true);
    expect(isDailyPrompt({ kind: "weekly_monday" })).toBe(false);
  });
});

describe("worklogPromptOf（打卡回應容錯）", () => {
  it("舊 API 沒欄位／null／kind 不認得 → null", () => {
    expect(worklogPromptOf({})).toBeNull();
    expect(worklogPromptOf({ worklogPrompt: null })).toBeNull();
    expect(worklogPromptOf({ worklogPrompt: { kind: "nope", dates: [] } })).toBeNull();
    expect(worklogPromptOf(null)).toBeNull();
  });
  it("每日提示沒有日期 → null；日期排序、過濾不合法值；mustChoose 只認 true", () => {
    expect(worklogPromptOf({ worklogPrompt: { kind: "daily_overdue", dates: [] } })).toBeNull();
    expect(
      worklogPromptOf({ worklogPrompt: { kind: "daily_last_chance", dates: ["2026-12-05", "bad", "2026-12-04"], weekStart: null, mustChoose: "yes" } }),
    ).toEqual({ kind: "daily_last_chance", dates: ["2026-12-04", "2026-12-05"], weekStart: null, mustChoose: false });
    expect(worklogPromptOf({ worklogPrompt: { kind: "weekly_last_chance", dates: [], weekStart: "2026-12-07", mustChoose: true } })).toEqual({
      kind: "weekly_last_chance",
      dates: [],
      weekStart: "2026-12-07",
      mustChoose: true,
    });
  });
});

const status = (over: Partial<WorklogStatus>): WorklogStatus => ({
  enabled: true,
  missingDates: [],
  consecutiveMissing: 0,
  weekStart: "2026-12-07",
  weeklyPlanRequired: false,
  weeklyPlanSubmitted: false,
  weeklyState: "not_due",
  pendingInterviews: 0,
  ...over,
});

describe("worklogCardLines（首頁提醒卡顯示條件）", () => {
  it("沒資料（404／失敗）或 enabled=false → 不顯示", () => {
    expect(worklogCardLines(null)).toEqual([]);
    expect(worklogCardLines(undefined)).toEqual([]);
    expect(worklogCardLines(status({ enabled: false, missingDates: ["2026-12-05"], weeklyPlanRequired: true, weeklyState: "overdue" }))).toEqual([]);
  });
  it("沒有缺漏 → 不顯示", () => {
    expect(worklogCardLines(status({}))).toEqual([]);
    expect(worklogCardLines(status({ weeklyPlanRequired: true, weeklyPlanSubmitted: true, weeklyState: "done" }))).toEqual([]);
    // 週一下班前（not_due）還不算未交
    expect(worklogCardLines(status({ weeklyPlanRequired: true, weeklyState: "not_due" }))).toEqual([]);
  });
  it("缺寫日 →「N 天工作日誌未寫」；計畫該交未交 →「本週工作計畫未交」", () => {
    expect(worklogCardLines(status({ missingDates: ["2026-12-05", "2026-12-04"] }))).toEqual(["2 天工作日誌未寫"]);
    for (const weeklyState of ["monday", "last_chance", "overdue"] as const) {
      expect(worklogCardLines(status({ weeklyPlanRequired: true, weeklyState }))).toEqual(["本週工作計畫未交"]);
    }
    expect(worklogCardLines(status({ missingDates: ["2026-12-05"], weeklyPlanRequired: true, weeklyState: "overdue" }))).toEqual([
      "1 天工作日誌未寫",
      "本週工作計畫未交",
    ]);
    // 本週不用交（沒上班打卡）就不提
    expect(worklogCardLines(status({ weeklyPlanRequired: false, weeklyState: "overdue" }))).toEqual([]);
  });
});

const log = (over: Partial<WorkLog>): WorkLog => ({
  work_date: "2026-12-04",
  content: "",
  items: [],
  filled_late: false,
  filled_in_meeting: false,
  submitted_at: null,
  updated_at: null,
  ...over,
});

describe("buildDailyRows／logFlags", () => {
  it("只列 requiredDates（＋已有日誌的日子），新到舊；已寫／未寫", () => {
    const rows = buildDailyRows([log({ work_date: "2026-12-04", content: "做完了", filled_late: true })], ["2026-12-03", "2026-12-04", "2026-12-07"]);
    expect(rows.map((r) => [r.date, r.state])).toEqual([
      ["2026-12-07", "missing"],
      ["2026-12-04", "done"],
      ["2026-12-03", "missing"],
    ]);
    expect(logFlags(rows[1]?.log)).toEqual(["逾期補填"]);
    expect(logFlags(log({ filled_late: true, filled_in_meeting: true }))).toEqual(["面談時填寫", "逾期補填"]);
    expect(logFlags(null)).toEqual([]);
  });
  it("不需要寫的日子（不在 requiredDates、也沒日誌）不列", () => {
    expect(buildDailyRows([], [])).toEqual([]);
  });
});

describe("日誌表單 ↔ API body", () => {
  const projects = [{ id: "p1", code: "A-01", name: "示範專案" }];
  it("空列丟掉；沒選專案但有內容 → 其他／非專案；選專案帶代號名稱", () => {
    const body = formToLogBody(
      {
        content: "  總述  ",
        rows: [
          { project: "", note: "" },
          { project: "p1", note: "畫圖 " },
          { project: "", note: "開會" },
          { project: OTHER_PROJECT_VALUE, note: "" },
        ],
      },
      projects,
    );
    expect(body).toEqual({
      content: "總述",
      items: [
        { project_id: "p1", project_code: "A-01", project_name: "示範專案", note: "畫圖" },
        { project_id: null, project_code: null, project_name: null, note: "開會" },
      ],
    });
    expect(isLogBodyEmpty(body)).toBe(false);
    expect(isLogBodyEmpty(formToLogBody({ content: " ", rows: [{ project: "", note: "" }] }, projects))).toBe(true);
  });
  it("已離開的專案沿用原本的代號名稱；logToForm 還原列", () => {
    const prev = [{ project_id: "old", project_code: "Z-9", project_name: "舊案", note: "x" }];
    expect(formToLogBody({ content: "", rows: [{ project: "old", note: "x" }] }, projects, prev).items[0]).toMatchObject({ project_code: "Z-9", project_name: "舊案" });
    expect(logToForm(log({ items: [...prev, { project_id: null, project_code: null, project_name: null, note: "y" }] })).rows).toEqual([
      { project: "old", note: "x" },
      { project: OTHER_PROJECT_VALUE, note: "y" },
    ]);
    expect(itemProjectLabel({ project_id: null, project_code: null, project_name: null })).toBe("其他／非專案");
    expect(itemProjectLabel(prev[0]!)).toBe("Z-9 舊案");
  });
});

describe("mondayOf／cleanPlan", () => {
  it("週一回自己、週日回前一週週一", () => {
    expect(mondayOf("2026-12-07")).toBe("2026-12-07");
    expect(mondayOf("2026-12-10")).toBe("2026-12-07");
    expect(mondayOf("2026-12-13")).toBe("2026-12-07");
  });
  it("清掉空白工作事項與待辦、到期日格式不對 → null", () => {
    expect(
      cleanPlan(
        [{ project_id: "p1", code: "A", name: "案", tasks: [{ text: " 做 ", done: true }, { text: " ", done: false }] }],
        [{ text: "買", done: false, due: "bad" }, { text: "", done: false }],
      ),
    ).toEqual({
      project_items: [{ project_id: "p1", code: "A", name: "案", tasks: [{ text: "做", done: true }] }],
      todos: [{ text: "買", done: false, due: null }],
    });
  });
});

describe("missingStats（後台缺寫統計）", () => {
  it("只算應寫日、缺寫多的在前", () => {
    const base = { employee_code: null, dept_name: null };
    const stats = missingStats([
      { ...base, employee_id: "a", employee_name: "甲", required: true, log: log({ content: "ok" }) },
      { ...base, employee_id: "b", employee_name: "乙", required: true, log: null },
      { ...base, employee_id: "b", employee_name: "乙", required: true, log: log({}) },
      { ...base, employee_id: "b", employee_name: "乙", required: false, log: null },
    ]);
    expect(stats.map((s) => [s.employee_id, s.required, s.missing])).toEqual([
      ["b", 2, 2],
      ["a", 1, 0],
    ]);
  });
});

describe("isWorklogUnavailable／worklogSaveErrorText（錯誤碼）", () => {
  const err = (status: number, code?: string) => Object.assign(new Error(`[${status}] ${code ?? ""}`), { status, code });
  it("404、403 module_disabled、503 worklog_not_migrated → 尚未開放（安靜處理）；其他不算", () => {
    expect(isWorklogUnavailable(err(404))).toBe(true);
    expect(isWorklogUnavailable(err(403, "module_disabled"))).toBe(true);
    expect(isWorklogUnavailable(err(503, "worklog_not_migrated"))).toBe(true);
    expect(isWorklogUnavailable(err(403, "forbidden"))).toBe(false);
    expect(isWorklogUnavailable(err(503, "service_unavailable"))).toBe(false);
    expect(isWorklogUnavailable(err(500))).toBe(false);
    expect(isWorklogUnavailable(null)).toBe(false);
  });
  it("新錯誤碼轉中文；不認得 → fallback", () => {
    expect(worklogSaveErrorText("invalid_project", "x")).toContain("專案");
    expect(worklogSaveErrorText("invalid_range", "x")).toContain("區間");
    expect(worklogSaveErrorText("interview_closed", "x")).toContain("已結案");
    expect(worklogSaveErrorText("own_interview", "x")).toContain("自己");
    expect(worklogSaveErrorText("module_disabled", "x")).toBe("工作日誌功能尚未開放");
    expect(worklogSaveErrorText("worklog_not_migrated", "x")).toBe("工作日誌功能尚未開放");
    expect(worklogSaveErrorText("what", "fallback")).toBe("fallback");
    expect(worklogSaveErrorText(undefined, "fallback")).toBe("fallback");
  });
});

describe("worklogPromptsOf（多個提示依序顯示）", () => {
  const last = { kind: "daily_last_chance", dates: ["2026-12-03"], weekStart: null, mustChoose: true };
  const weekly = { kind: "weekly_monday", dates: [], weekStart: "2026-12-07", mustChoose: false };
  it("有 worklogPrompts → 照陣列順序（最後機會在前）、丟掉不合法與重複的", () => {
    expect(worklogPromptsOf({ worklogPrompt: last, worklogPrompts: [last, { kind: "x" }, weekly, last] }).map((p) => p.kind)).toEqual([
      "daily_last_chance",
      "weekly_monday",
    ]);
  });
  it("沒有陣列（舊 API）→ 退回 worklogPrompt；都沒有 → 空", () => {
    expect(worklogPromptsOf({ worklogPrompt: weekly }).map((p) => p.kind)).toEqual(["weekly_monday"]);
    expect(worklogPromptsOf({})).toEqual([]);
    expect(worklogPromptsOf({ worklogPrompt: null, worklogPrompts: [] })).toEqual([]);
    expect(worklogPromptsOf(null)).toEqual([]);
  });
  it("新錯誤碼 invalid_dates／invalid_week", () => {
    expect(worklogSaveErrorText("invalid_dates", "x")).toBe("選的日期不需要或已填寫日誌");
    expect(worklogSaveErrorText("invalid_week", "x")).toBe("只能為本週或上週申請");
  });
});

describe("advancePromptQueue（週計畫「現在填寫」排到最後才導頁）", () => {
  const weeklyLast: WorklogPrompt = { kind: "weekly_last_chance", dates: [], weekStart: "2026-12-07", mustChoose: true };
  const dailyLast: WorklogPrompt = { kind: "daily_last_chance", dates: ["2026-12-07"], weekStart: null, mustChoose: true };
  const dailyToday: WorklogPrompt = { kind: "daily_today", dates: ["2026-12-08"], weekStart: null, mustChoose: false };

  it("週計畫選「現在填寫」但後面還有提示 → 不導頁、先顯示下一個；處理完最後一個才導到週計畫頁", () => {
    let r = advancePromptQueue(initialPromptQueue([weeklyLast, dailyToday]), { goPlan: true });
    expect(r.navigate).toBeNull();
    expect(r.state.queue).toEqual([dailyToday]);
    r = advancePromptQueue(r.state); // 稍後／送出
    expect(r.navigate).toBe("/ess/worklog?tab=plan&week=2026-12-07");
    expect(r.state).toEqual({ queue: [], planWeek: null });
  });

  it("週二：週計畫最後機會選「現在填寫」，daily_last_chance（mustChoose）必須先處理完才導頁", () => {
    let r = advancePromptQueue(initialPromptQueue([dailyLast, weeklyLast]));
    expect(r.navigate).toBeNull();
    expect(r.state.queue[0]?.kind).toBe("weekly_last_chance");
    // 順序反過來（週計畫先）也一樣：先留在首頁處理 daily_last_chance
    r = advancePromptQueue(initialPromptQueue([weeklyLast, dailyLast]), { goPlan: true });
    expect(r.navigate).toBeNull();
    expect(r.state.queue).toEqual([dailyLast]);
    expect(r.state.queue[0]?.mustChoose).toBe(true);
    r = advancePromptQueue(r.state);
    expect(r.navigate).toBe(planHref("2026-12-07"));
  });

  it("只有週計畫一個 → 馬上導頁；沒選現在填寫 → 不導頁", () => {
    expect(advancePromptQueue(initialPromptQueue([weeklyLast]), { goPlan: true }).navigate).toBe("/ess/worklog?tab=plan&week=2026-12-07");
    expect(advancePromptQueue(initialPromptQueue([weeklyLast, dailyToday])).state.planWeek).toBeNull();
    expect(advancePromptQueue(initialPromptQueue([dailyToday])).navigate).toBeNull();
    expect(advancePromptQueue(initialPromptQueue([])).navigate).toBeNull();
    expect(planHref(null)).toBe("/ess/worklog?tab=plan");
  });
});

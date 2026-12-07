"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { BottomSheet, Button, InlineError, Select, useToast } from "@/components/ess-ui";
import { apiErrorMessage, type ApiError } from "@/lib/api-client";
import { fmtDateWithWeekday } from "@/lib/ess-format";
import { getMyWorklogProjects, postWorklogOfficeVisit, saveMyWorklog } from "@/lib/ess-api";
import {
  emptyLogForm,
  formToLogBody,
  isDailyPrompt,
  isLogBodyEmpty,
  promptActionLabel,
  promptActions,
  promptMessage,
  promptTitle,
  worklogSaveErrorText,
  type LogFormValue,
  type WorkLogItem,
  type WorklogProject,
  type WorklogPrompt,
} from "@/lib/worklog";
import { WorkLogEditor } from "./WorkLogEditor";

/**
 * 打卡成功後的工作日誌／每週計畫提示（2026-12-07）。照 LateReasonSheet 的 BottomSheet 寫法。
 *
 * 按鈕由 `promptActions` 決定：
 *   - 一般：「現在填寫」／「稍後」。
 *   - mustChoose（最後機會）：「現在填寫」／「明早至主管辦公室填寫」——沒有「稍後」，× 與背景點擊也不關
 *     （送出失敗後才放行關閉，免得網路壞掉時把人困在對話框裡）。選後者呼叫 POST /my/worklog/office-visit。
 * 「現在填寫」：每日日誌在彈窗內直接寫（多列專案＋內容、總述），每週計畫導到 /ess/worklog?tab=plan。
 *
 * 打卡本身早已成功；這裡任何失敗只顯示在對話框內，不影響打卡結果的顯示。
 */

export interface WorklogPromptApi {
  save: (date: string, body: { content: string; items: WorkLogItem[] }) => Promise<unknown>;
  officeVisit: (prompt: WorklogPrompt) => Promise<unknown>;
}

const DEFAULT_API: WorklogPromptApi = {
  save: (date, body) => saveMyWorklog(date, body),
  officeVisit: (p) =>
    isDailyPrompt(p)
      ? postWorklogOfficeVisit({ kind: "daily", dates: p.dates })
      : postWorklogOfficeVisit({ kind: "weekly", weekStart: p.weekStart ?? "" }),
};

/** 對話框本體（不含 BottomSheet 外框；渲染測試直接畫這個）。 */
export function WorklogPromptPanel({
  prompt,
  projects,
  api = DEFAULT_API,
  onClose,
  onGoPlan,
  onNotify,
  onFailedChange,
}: {
  prompt: WorklogPrompt;
  projects: readonly WorklogProject[];
  api?: WorklogPromptApi;
  /** 關閉對話框（稍後／完成後）。 */
  onClose: () => void;
  /** 每週計畫的「現在填寫」：導到 /ess/worklog?tab=plan。 */
  onGoPlan: () => void;
  onNotify: (message: string) => void;
  /** 送出失敗與否（mustChoose 時決定能不能用 × 關掉）。 */
  onFailedChange?: (failed: boolean) => void;
}) {
  const daily = isDailyPrompt(prompt);
  const [mode, setMode] = useState<"choose" | "fill">("choose");
  const [remaining, setRemaining] = useState<string[]>(prompt.dates);
  const [date, setDate] = useState<string>(prompt.dates[0] ?? "");
  const [form, setForm] = useState<LogFormValue>(emptyLogForm);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const fail = (msg: string) => {
    setError(msg);
    onFailedChange?.(true);
  };

  const onAction = async (action: ReturnType<typeof promptActions>[number]) => {
    setError(null);
    if (action === "later") return onClose();
    if (action === "fill_now") {
      if (daily) setMode("fill");
      else onGoPlan();
      return;
    }
    setBusy(true);
    try {
      await api.officeVisit(prompt);
      onNotify("已記錄：明早請至主管辦公室填寫，主管會收到通知");
      onClose();
    } catch (err) {
      fail(worklogSaveErrorText((err as ApiError)?.code, apiErrorMessage(err, "送出失敗，請稍後再試")));
    } finally {
      setBusy(false);
    }
  };

  const onSave = async () => {
    const body = formToLogBody(form, projects);
    if (isLogBodyEmpty(body)) return fail("請至少寫一項工作內容");
    setBusy(true);
    setError(null);
    try {
      await api.save(date, body);
      const left = remaining.filter((d) => d !== date);
      if (left.length === 0) {
        onNotify("工作日誌已送出");
        onClose();
        return;
      }
      onNotify(`${fmtDateWithWeekday(date)} 的日誌已送出`);
      setRemaining(left);
      setDate(left[0] ?? "");
      setForm(emptyLogForm());
    } catch (err) {
      fail(worklogSaveErrorText((err as ApiError)?.code, apiErrorMessage(err, "送出失敗，請稍後再試")));
    } finally {
      setBusy(false);
    }
  };

  if (mode === "fill") {
    return (
      <form
        className="space-y-3"
        onSubmit={(event) => {
          event.preventDefault();
          void onSave();
        }}
      >
        {remaining.length > 1 ? (
          <div>
            <label htmlFor="worklog-date" className="mb-1.5 block text-[13px] font-medium text-gray-600">
              日期
            </label>
            <Select id="worklog-date" value={date} disabled={busy} onChange={(e) => setDate(e.target.value)}>
              {remaining.map((d) => (
                <option key={d} value={d}>
                  {fmtDateWithWeekday(d)}
                </option>
              ))}
            </Select>
          </div>
        ) : (
          <p className="text-base font-medium text-gray-800">{fmtDateWithWeekday(date)}</p>
        )}
        <WorkLogEditor value={form} onChange={setForm} projects={projects} idPrefix="wl-sheet" disabled={busy} />
        {error && <InlineError>{error}</InlineError>}
        <div className="flex flex-col gap-2 pt-1">
          <Button type="submit" size="lg" block loading={busy} disabled={busy}>
            送出日誌
          </Button>
          <Button type="button" variant="secondary" size="lg" block disabled={busy} onClick={() => setMode("choose")}>
            返回
          </Button>
        </div>
      </form>
    );
  }

  return (
    <div className="space-y-3">
      <p className="text-base leading-relaxed text-gray-800">{promptMessage(prompt)}</p>
      {error && <InlineError>{error}</InlineError>}
      <div className="flex flex-col gap-2 pt-1">
        {promptActions(prompt).map((action) => (
          <Button
            key={action}
            type="button"
            size="lg"
            block
            variant={action === "fill_now" ? "primary" : "secondary"}
            loading={busy && action === "office"}
            disabled={busy}
            onClick={() => void onAction(action)}
          >
            {promptActionLabel(action)}
          </Button>
        ))}
      </div>
    </div>
  );
}

export function WorklogPromptSheet({ prompt, onClose }: { prompt: WorklogPrompt | null; onClose: () => void }) {
  const router = useRouter();
  const toast = useToast();
  const [projects, setProjects] = useState<WorklogProject[]>([]);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (!prompt || !isDailyPrompt(prompt)) return;
    let active = true;
    setFailed(false);
    void getMyWorklogProjects()
      .then((res) => {
        if (active) setProjects(Array.isArray(res?.projects) ? res.projects : []);
      })
      .catch(() => {
        // 拿不到專案清單：只剩「其他／非專案」，照樣能寫。
        if (active) setProjects([]);
      });
    return () => {
      active = false;
    };
  }, [prompt]);

  const closable = !prompt?.mustChoose || failed;
  return (
    <BottomSheet open={prompt !== null} onClose={closable ? onClose : () => undefined} title={prompt ? promptTitle(prompt) : undefined}>
      {prompt && (
        <WorklogPromptPanel
          // 換一個提示就重置對話框狀態
          key={`${prompt.kind}:${prompt.dates.join(",")}:${prompt.weekStart ?? ""}`}
          prompt={prompt}
          projects={projects}
          onClose={onClose}
          onGoPlan={() => {
            onClose();
            const week = prompt.weekStart ? `&week=${prompt.weekStart}` : "";
            router.push(`/ess/worklog?tab=plan${week}`);
          }}
          onNotify={(msg) => toast.show(msg, "success")}
          onFailedChange={setFailed}
        />
      )}
    </BottomSheet>
  );
}

"use client";

/**
 * 打卡宣導彈窗與未打卡提醒的設定（2026-12-24）。
 * 存在 tenants.features.punchNotice／punchReminders（後端逐鍵合併，只送這兩個鍵不影響其他設定）。
 * 上班提醒＝第一次時間＋間隔＋次數；LINE 狀態（官方帳號、已綁定人數、額度）來自 GET /punch-reminders/line-status（2026-12-27）。
 * 宣導文字留空＝用系統預設文字；改了文字就是新的一版，按過「不再提示」的人會再看到一次。
 */
import { apiErrorMessage } from "@/lib/api-client";
import { useEffect, useState } from "react";
import { Card, ErrorText, PrimaryButton, inputCls, labelCls } from "@/components/admin-ui";
import { getBranding, getEmployees, getLineReminderStatus, saveTenantSettings, type Employee, type LineReminderStatus } from "@/lib/admin-api";
import {
  WORKDAYS_PER_MONTH,
  failureSummary,
  isReminderTime,
  maxMonthlyPushes,
  parseInReminder,
  punchSettingsFrom,
  reminderTimesText,
  type PunchSettingsForm,
} from "@/lib/punch-settings";
import { PunchNoticeAcks } from "./PunchNoticeAcks";

/** LINE 狀態與「誰會收到、每月最多幾則」。 */
export function LineReminderPanel({ status, form }: { status: LineReminderStatus; form: PunchSettingsForm }) {
  const parsed = parseInReminder(form);
  const receivers = status.boundCount - status.optedOutCount;
  const max = typeof parsed === "string" ? null : maxMonthlyPushes(receivers, parsed.count);
  const { quota } = status;
  const failed = failureSummary(status.failures);
  const account = status.accountId ? `（${status.accountId}）` : "";
  return (
    <div className="space-y-2 rounded-lg border border-gray-200 bg-gray-50 p-3 text-sm text-gray-700">
      <p className="font-medium">
        {status.account === "none"
          ? "LINE：尚未接官方帳號，勾了也不會發"
          : status.account === "files"
            ? `LINE：已接，沿用收檔的官方帳號${account}`
            : `LINE：已接官方帳號${account}`}
      </p>
      {status.account === "files" && (
        <p className="text-xs text-gray-500">
          不需要再設定金鑰。提醒和收檔共用同一個帳號與每月則數，收檔功能不受影響。
          {!status.active && "打開未打卡提醒、勾 LINE 並儲存後，員工才能綁定。"}
        </p>
      )}
      <p>
        已綁定 {status.boundCount} 人，未綁定 {status.unbound.length} 人
        {status.optedOutCount > 0 && `；已綁定的有 ${status.optedOutCount} 人自己關掉 LINE 通知`}
      </p>
      {status.unbound.length > 0 && (
        <details>
          <summary className="cursor-pointer">未綁定名單</summary>
          <p className="mt-1 text-gray-600">{status.unbound.map((e) => e.name).join("、")}</p>
        </details>
      )}
      {quota && (
        <p>
          本月 LINE 已用 {quota.used.toLocaleString()} 則{quota.limit === null ? "（沒有上限）" : `，額度 ${quota.limit.toLocaleString()} 則`}
        </p>
      )}
      {max !== null && (
        <p>
          每月最多約 {max.toLocaleString()} 則（{receivers} 人 × 上班 {form.count} 次＋下班 1 次 × {WORKDAYS_PER_MONTH} 個上班日；有準時打卡就不會用到）
        </p>
      )}
      {max !== null && quota && quota.limit !== null && max > quota.limit - quota.used && (
        <p className="text-amber-700">最多則數超過本月剩餘額度，用完後當月就不會再發 LINE。</p>
      )}
      {failed && <p className="text-amber-700">最近 7 天沒送成：{failed}</p>}
    </div>
  );
}

export function PunchReminderSettings() {
  const [form, setForm] = useState<PunchSettingsForm | null>(null);
  const [employees, setEmployees] = useState<Employee[]>([]);
  const [line, setLine] = useState<LineReminderStatus | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    getBranding()
      .then((res) => active && setForm(punchSettingsFrom(res.features)))
      .catch((err) => active && setError(apiErrorMessage(err, "載入失敗")));
    getEmployees()
      .then((res) => active && setEmployees((res.employees ?? []).filter((e) => e.status === "active")))
      .catch(() => undefined);
    getLineReminderStatus()
      .then((res) => active && setLine(res))
      .catch(() => undefined); // 狀態只是輔助說明，查不到不擋設定
    return () => {
      active = false;
    };
  }, []);

  const patch = (value: Partial<PunchSettingsForm>) => {
    setMessage(null);
    setForm((prev) => (prev ? { ...prev, ...value } : prev));
  };

  async function save() {
    if (!form) return;
    setError(null);
    setMessage(null);
    const inReminder = parseInReminder(form);
    if (typeof inReminder === "string") return setError(inReminder);
    if (!isReminderTime(form.outTime)) return setError("下班提醒時間請填一個 HH:MM");
    setSaving(true);
    try {
      const res = await saveTenantSettings({
        features: {
          punchNotice: { enabled: form.noticeEnabled, title: form.noticeTitle.trim(), body: form.noticeBody.trim() },
          punchReminders: {
            enabled: form.remindersEnabled,
            ...inReminder,
            outTime: form.outTime.trim(),
            excludeEmpIds: form.excludeEmpIds,
            channels: [...(form.remindByEmail ? ["email"] : []), ...(form.remindByLine ? ["line"] : [])],
          },
        },
      });
      setForm(punchSettingsFrom(res.features));
      setMessage("已儲存");
      getLineReminderStatus()
        .then(setLine)
        .catch(() => undefined);
    } catch (err) {
      setError(apiErrorMessage(err, "儲存失敗"));
    } finally {
      setSaving(false);
    }
  }

  return (
    <Card>
      <h2 className="text-base font-semibold text-gray-900">打卡宣導與未打卡提醒</h2>
      {!form ? (
        error ? <ErrorText>{error}</ErrorText> : <p className="mt-2 text-sm text-gray-500">載入中…</p>
      ) : (
        <div className="mt-3 space-y-4">
          <label className="flex items-center gap-2 text-sm text-gray-700">
            <input type="checkbox" checked={form.noticeEnabled} onChange={(e) => patch({ noticeEnabled: e.target.checked })} />
            打卡成功後顯示宣導視窗（忘打卡認定原則、加班需申請）
          </label>
          <div>
            <label className={labelCls} htmlFor="punch-notice-title">
              宣導標題
            </label>
            <input
              id="punch-notice-title"
              className={inputCls}
              maxLength={100}
              placeholder="留空＝系統預設標題"
              value={form.noticeTitle}
              onChange={(e) => patch({ noticeTitle: e.target.value })}
            />
          </div>
          <div>
            <label className={labelCls} htmlFor="punch-notice-body">
              宣導內容
            </label>
            <textarea
              id="punch-notice-body"
              className={inputCls}
              rows={5}
              maxLength={3000}
              placeholder="留空＝系統預設文字"
              value={form.noticeBody}
              onChange={(e) => patch({ noticeBody: e.target.value })}
            />
            <p className="mt-1 text-xs text-gray-500">改了標題或內容，所有人（含按過「不再提示」的）會再看到一次。</p>
          </div>
          <PunchNoticeAcks />

          <label className="flex items-center gap-2 border-t border-gray-100 pt-4 text-sm text-gray-700">
            <input type="checkbox" checked={form.remindersEnabled} onChange={(e) =>
                // 打開時，有官方帳號可用就先幫忙勾 LINE（看得到、可以取消）。
                patch({ remindersEnabled: e.target.checked, ...(e.target.checked && line && line.account !== "none" ? { remindByLine: true } : {}) })
              } />
            未打卡提醒
          </label>
          <p className="text-xs text-gray-500">
            會收到的人：上班日到了時間還沒打卡的在職員工，打了卡就停。請假（含半天）、出差、公出、在家上班、假日、颱風假、已送補卡單、兼職沒排班的人不會收到。
            預設開啟，下班 18:00 提醒；不想收到的人（例如老闆）請在下方「不提醒的員工」勾選。LINE 還沒接好時只發站內通知。
          </p>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-sm text-gray-700">
            <span>站內通知一天一則，另外每次也發：</span>
            <label className="flex items-center gap-2">
              <input type="checkbox" checked={form.remindByEmail} onChange={(e) => patch({ remindByEmail: e.target.checked })} />
              Email
            </label>
            <label className="flex items-center gap-2">
              <input type="checkbox" checked={form.remindByLine} onChange={(e) => patch({ remindByLine: e.target.checked })} />
              LINE（只有綁定過的人收得到）
            </label>
          </div>
          {line && <LineReminderPanel status={line} form={form} />}
          <div className="grid gap-3 sm:grid-cols-4">
            <div>
              <label className={labelCls} htmlFor="punch-remind-start">
                上班提醒第一次
              </label>
              <input id="punch-remind-start" type="time" className={inputCls} value={form.startTime} onChange={(e) => patch({ startTime: e.target.value })} />
            </div>
            <div>
              <label className={labelCls} htmlFor="punch-remind-interval">
                每隔幾分鐘
              </label>
              <input
                id="punch-remind-interval"
                type="number"
                min={5}
                max={60}
                step={5}
                className={inputCls}
                value={form.intervalMinutes}
                onChange={(e) => patch({ intervalMinutes: e.target.value })}
              />
            </div>
            <div>
              <label className={labelCls} htmlFor="punch-remind-count">
                共幾次
              </label>
              <input id="punch-remind-count" type="number" min={1} max={6} className={inputCls} value={form.count} onChange={(e) => patch({ count: e.target.value })} />
            </div>
            <div>
              <label className={labelCls} htmlFor="punch-remind-out">
                下班未打卡提醒時間
              </label>
              <input id="punch-remind-out" type="time" className={inputCls} value={form.outTime} onChange={(e) => patch({ outTime: e.target.value })} />
            </div>
          </div>
          {reminderTimesText(form) && (
            <p className="text-xs text-gray-500">上班提醒時間：{reminderTimesText(form)}。班別較晚上班的人，從他的上班時間開始，間隔與次數相同。</p>
          )}
          {employees.length > 0 && (
            <details>
              <summary className="cursor-pointer text-sm text-gray-700">不提醒的員工（{form.excludeEmpIds.length} 人）</summary>
              <div className="mt-2 grid max-h-56 gap-1 overflow-y-auto sm:grid-cols-3">
                {employees.map((e) => (
                  <label key={e.id} className="flex items-center gap-2 text-sm text-gray-700">
                    <input
                      type="checkbox"
                      checked={form.excludeEmpIds.includes(e.id)}
                      onChange={(ev) =>
                        patch({
                          excludeEmpIds: ev.target.checked ? [...form.excludeEmpIds, e.id] : form.excludeEmpIds.filter((id) => id !== e.id),
                        })
                      }
                    />
                    {e.name}
                  </label>
                ))}
              </div>
            </details>
          )}
          {error && <ErrorText>{error}</ErrorText>}
          {message && (
            <p className="text-sm text-green-700" role="status">
              {message}
            </p>
          )}
          <PrimaryButton onClick={() => void save()} disabled={saving}>
            {saving ? "儲存中…" : "儲存"}
          </PrimaryButton>
        </div>
      )}
    </Card>
  );
}

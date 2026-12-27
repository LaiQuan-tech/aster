"use client";

/**
 * 打卡宣導彈窗與未打卡提醒的設定（2026-12-24）。
 * 存在 tenants.features.punchNotice／punchReminders（後端逐鍵合併，只送這兩個鍵不影響其他設定）。
 * 宣導文字留空＝用系統預設文字；改了文字就是新的一版，按過「不再提示」的人會再看到一次。
 */
import { useEffect, useState } from "react";
import { Card, ErrorText, PrimaryButton, inputCls, labelCls } from "@/components/admin-ui";
import { getBranding, getEmployees, saveTenantSettings, type Employee } from "@/lib/admin-api";
import { parseReminderTimes, punchSettingsFrom, type PunchSettingsForm } from "@/lib/punch-settings";
import { PunchNoticeAcks } from "./PunchNoticeAcks";

export function PunchReminderSettings() {
  const [form, setForm] = useState<PunchSettingsForm | null>(null);
  const [employees, setEmployees] = useState<Employee[]>([]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    getBranding()
      .then((res) => active && setForm(punchSettingsFrom(res.features)))
      .catch((err) => active && setError(err instanceof Error ? err.message : "載入失敗"));
    getEmployees()
      .then((res) => active && setEmployees((res.employees ?? []).filter((e) => e.status === "active")))
      .catch(() => undefined);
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
    const inTimes = parseReminderTimes(form.inTimes);
    if (!inTimes) return setError("上班提醒時間請填 HH:MM，多個用逗號分開（最多 4 個）");
    const outTimes = parseReminderTimes(form.outTime);
    if (!outTimes || outTimes.length !== 1) return setError("下班提醒時間請填一個 HH:MM");
    setSaving(true);
    try {
      const res = await saveTenantSettings({
        features: {
          punchNotice: { enabled: form.noticeEnabled, title: form.noticeTitle.trim(), body: form.noticeBody.trim() },
          punchReminders: {
            enabled: form.remindersEnabled,
            inTimes,
            outTime: outTimes[0],
            excludeEmpIds: form.excludeEmpIds,
            channels: [...(form.remindByEmail ? ["email"] : []), ...(form.remindByLine ? ["line"] : [])],
          },
        },
      });
      setForm(punchSettingsFrom(res.features));
      setMessage("已儲存");
    } catch (err) {
      setError(err instanceof Error ? err.message : "儲存失敗");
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
            <input type="checkbox" checked={form.remindersEnabled} onChange={(e) => patch({ remindersEnabled: e.target.checked })} />
            未打卡提醒（上班日、沒請假／出差的人；兼職沒排班的不提醒）
          </label>
          <p className="text-xs text-gray-500">預設關閉。勾選並儲存後才會開始發給員工；要先排除的人請在下方「不提醒的員工」勾好再打開。</p>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-sm text-gray-700">
            <span>站內通知一定會發，另外也發：</span>
            <label className="flex items-center gap-2">
              <input type="checkbox" checked={form.remindByEmail} onChange={(e) => patch({ remindByEmail: e.target.checked })} />
              Email
            </label>
            <label className="flex items-center gap-2">
              <input type="checkbox" checked={form.remindByLine} onChange={(e) => patch({ remindByLine: e.target.checked })} />
              LINE（只有綁定過的人收得到）
            </label>
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <div>
              <label className={labelCls} htmlFor="punch-remind-in">
                上班未打卡提醒時間
              </label>
              <input id="punch-remind-in" className={inputCls} value={form.inTimes} onChange={(e) => patch({ inTimes: e.target.value })} />
              <p className="mt-1 text-xs text-gray-500">HH:MM，多個用逗號分開，最多 4 個</p>
            </div>
            <div>
              <label className={labelCls} htmlFor="punch-remind-out">
                下班未打卡提醒時間
              </label>
              <input id="punch-remind-out" className={inputCls} value={form.outTime} onChange={(e) => patch({ outTime: e.target.value })} />
            </div>
          </div>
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

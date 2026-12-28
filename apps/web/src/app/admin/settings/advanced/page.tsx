"use client";

/**
 * 管理 → 站台設定 → 進階功能：
 *   1. 預設隱藏的後台模組（lib/admin-nav.ts 的 ADMIN_MODULES）在這裡勾回。存在
 *      tenants.features.adminModules（key → boolean），勾選即存：先樂觀更新，再 PUT
 *      /api/tenant/settings（永遠送完整 map，後端對 adminModules 是整鍵覆蓋不是深合併），
 *      成功後 invalidateBranding() 讓 AdminShell 的分頁列同頁反映；失敗回滾＋錯誤 toast。
 *   2. 帳號安全：tenants.features.accounts.allowWeakInitialPassword（允許 HR 配發簡單密碼：建帳號時
 *      API 改用 password_hash、後台「設定密碼」時直接寫 auth.users，都略過 Supabase 外洩密碼名單檢查）。
 *      同一套勾選即存／回滾／toast；讀法在 lib/auth-api.ts 的 accountsFeatureOf。
 *   3. 會計可用範圍（W4，2026-09-23）：會計（employees.role='accountant'）在後台看得到哪些分區／
 *      分頁。存 tenants.features.roles.accountant（{sections, tabs}），**整鍵覆蓋**，所以存檔時
 *      一律送完整的 sections＋tabs。沒設定時用 lib/admin-nav.ts 的 ACCOUNTANT_DEFAULT_NAV。
 *      ⚠️ 這只管「看不看得見」，真正的權限在 API（requireFinance／requireHrAdmin）——把分頁勾回來
 *      不會讓會計拿到薪資資料，只會讓他點進去看到 403。
 *   4. 重新開放已結算月份的人（發薪鎖定，2026-10-11）：存 tenants.features.payroll.periodUnlockEmpIds，
 *      本租戶在職員工的勾選清單，勾選即存；**只有老闆（或 platform_admin）能改**，其他人唯讀。這張卡自己
 *      載入員工與目前登入者，見 _components/PeriodUnlockCard.tsx。
 *   5. 新專案起始值：各角色分潤趴數（2026-10-27，原專案列表頁的共用卡搬來這裡）：project_settings.default_share_pct_by_role，
 *      建案時預填進專案申請單；每個專案的實際趴數在該案申請單各自設定。只有老闆能改，見 _components/RoleShareStartCard.tsx。
 * 四張卡共用同一次 getBrandingCached() 載入（模組層快取＋in-flight 去重）。頁首標題／說明由 AdminShell 依路由表提供，
 * 這裡不包 header／main。
 */

import { apiErrorMessage } from "@/lib/api-client";
import { useEffect, useState } from "react";
import Link from "next/link";
import { Card, InlineError, Pill, Skeleton, useToast } from "@/components/admin-ui";
import { saveTenantSettings, type AccountsFeatureSettings } from "@/lib/admin-api";
import { accountsFeatureOf } from "@/lib/auth-api";
import { isScheduledNoticeEnabled, isWorklogNotificationsEnabled, type ScheduledNoticeKey } from "@hr/rules";
import { getBrandingCached, invalidateBranding } from "@/lib/ess-state";
import { PeriodUnlockCard } from "./_components/PeriodUnlockCard";
import { RoleShareStartCard } from "./_components/RoleShareStartCard";
import { TechnicianDisciplinesCard } from "./_components/TechnicianDisciplinesCard";
import {
  ACCOUNTANT_DEFAULT_NAV,
  ADMIN_MODULES,
  ADMIN_SECTIONS,
  adminModulesOf,
  isModuleEnabled,
  configurableTabsForRole,
  nextRoleTabs,
  toggleRoleSection,
  roleNavOf,
  type AdminModuleKey,
  type AdminModulesConfig,
  type AdminSectionKey,
  type RoleNavConfig,
} from "@/lib/admin-nav";

/** 分區 key → 側欄顯示名稱（列在每個模組旁的 Pill）。 */
const SECTION_LABEL: Partial<Record<AdminSectionKey, string>> = Object.fromEntries(
  ADMIN_SECTIONS.map((section) => [section.key, section.label]),
);

function errMsg(err: unknown, fallback: string): string {
  return apiErrorMessage(err, fallback);
}

const SCHEDULED_NOTICES: ReadonlyArray<{ key: ScheduledNoticeKey; label: string; desc: string }> = [
  {
    key: "dailyDigest",
    label: "每日待辦摘要",
    desc: "勾了之後，每天早上 8:30 發站內通知給 HR、會計、總務與老闆，列出待審、快到期與逾期的筆數；當天沒有要處理的事就不發。沒勾＝不發。",
  },
  {
    key: "projectTaskReminders",
    label: "專案任務到期提醒",
    desc: "勾了之後，每天早上 8:40 發站內通知給任務負責人：3 天內到期、已逾期，或等客戶回覆超過 3 天。沒勾＝不發。",
  },
];

/** 會計範圍卡：home 永遠可見，不列出來讓人勾（勾掉也沒用，sectionsForRole 會補回去）。 */
const ROLE_NAV_SECTIONS = ADMIN_SECTIONS.filter((section) => section.key !== "home");

export default function AdvancedFeaturesPage() {
  const toast = useToast();
  /** null＝尚未載入（載入中或載入失敗）；載入失敗時不開放勾選，免得用不完整的 map 覆蓋。 */
  const [modules, setModules] = useState<AdminModulesConfig | null>(null);
  /** 帳號安全設定；同 modules，null＝尚未載入。 */
  const [accounts, setAccounts] = useState<AccountsFeatureSettings | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [savingKey, setSavingKey] = useState<AdminModuleKey | null>(null);
  const [savingAccounts, setSavingAccounts] = useState(false);
  /** 工作日誌主動通知；null＝尚未載入。 */
  const [worklogNotify, setWorklogNotify] = useState<boolean | null>(null);
  const [savingWorklog, setSavingWorklog] = useState(false);
  /** 會主動通知同仁的排程；null＝尚未載入。沒設定＝關閉。 */
  const [notices, setNotices] = useState<Record<ScheduledNoticeKey, boolean> | null>(null);
  const [savingNotice, setSavingNotice] = useState<ScheduledNoticeKey | null>(null);
  /** 會計可用範圍；null＝尚未載入。 */
  const [roleNav, setRoleNav] = useState<RoleNavConfig | null>(null);
  const [savingRoleNav, setSavingRoleNav] = useState(false);

  useEffect(() => {
    let active = true;
    getBrandingCached()
      .then((res) => {
        if (!active) return;
        setModules(adminModulesOf(res.features));
        setAccounts(accountsFeatureOf(res.features));
        setWorklogNotify(isWorklogNotificationsEnabled(res.features));
        setNotices({
          dailyDigest: isScheduledNoticeEnabled(res.features, "dailyDigest"),
          projectTaskReminders: isScheduledNoticeEnabled(res.features, "projectTaskReminders"),
        });
        // roleNavOf 以「會計」的身分問一次，拿到的就是租戶目前生效的會計範圍
        // （沒設定時＝ACCOUNTANT_DEFAULT_NAV）。
        setRoleNav(roleNavOf("accountant", res.features) ?? ACCOUNTANT_DEFAULT_NAV);
      })
      .catch((err) => {
        if (active) setLoadError(errMsg(err, "載入失敗"));
      });
    return () => {
      active = false;
    };
  }, []);

  async function toggle(key: AdminModuleKey, enabled: boolean) {
    if (!modules || savingKey) return;
    const prev = modules;
    const next: AdminModulesConfig = { ...prev, [key]: enabled };
    setModules(next); // optimistic
    setSavingKey(key);
    try {
      await saveTenantSettings({ features: { adminModules: next } });
      invalidateBranding();
      toast.show("已更新", "success");
    } catch (err) {
      setModules(prev); // 回滾
      toast.show(errMsg(err, "儲存失敗"), "error");
    } finally {
      setSavingKey(null);
    }
  }

  /** 帳號安全：後端對 accounts 是整鍵覆蓋，所以送完整物件（展開既有值再改這一個鍵）。 */
  async function toggleWeakInitialPassword(enabled: boolean) {
    if (!accounts || savingAccounts) return;
    const prev = accounts;
    const next: AccountsFeatureSettings = { ...prev, allowWeakInitialPassword: enabled };
    setAccounts(next); // optimistic
    setSavingAccounts(true);
    try {
      await saveTenantSettings({ features: { accounts: next } });
      invalidateBranding();
      toast.show("已更新", "success");
    } catch (err) {
      setAccounts(prev); // 回滾
      toast.show(errMsg(err, "儲存失敗"), "error");
    } finally {
      setSavingAccounts(false);
    }
  }

  async function toggleWorklogNotify(enabled: boolean) {
    if (worklogNotify === null || savingWorklog) return;
    const prev = worklogNotify;
    setWorklogNotify(enabled); // optimistic
    setSavingWorklog(true);
    try {
      await saveTenantSettings({ features: { worklog: { notificationsEnabled: enabled } } });
      invalidateBranding();
      toast.show(enabled ? "已開啟工作日誌通知" : "已暫停工作日誌通知", "success");
    } catch (err) {
      setWorklogNotify(prev); // 回滾
      toast.show(errMsg(err, "儲存失敗"), "error");
    } finally {
      setSavingWorklog(false);
    }
  }

  async function toggleNotice(key: ScheduledNoticeKey, enabled: boolean) {
    if (!notices || savingNotice) return;
    const prev = notices;
    setNotices({ ...prev, [key]: enabled }); // optimistic
    setSavingNotice(key);
    try {
      await saveTenantSettings({ features: { scheduledNotices: { [key]: enabled } } });
      invalidateBranding();
      toast.show(enabled ? "已開啟，明天早上開始通知" : "已關閉", "success");
    } catch (err) {
      setNotices(prev); // 回滾
      toast.show(errMsg(err, "儲存失敗"), "error");
    } finally {
      setSavingNotice(null);
    }
  }

  /** 會計範圍：整鍵覆蓋，所以每次都送完整的 {sections, tabs}。 */
  async function saveRoleNav(next: RoleNavConfig) {
    if (!roleNav || savingRoleNav) return;
    const prev = roleNav;
    setRoleNav(next); // optimistic
    setSavingRoleNav(true);
    try {
      await saveTenantSettings({ features: { roles: { accountant: next } } });
      invalidateBranding();
      toast.show("已更新", "success");
    } catch (err) {
      setRoleNav(prev); // 回滾
      toast.show(errMsg(err, "儲存失敗"), "error");
    } finally {
      setSavingRoleNav(false);
    }
  }

  /** 勾／取消單一分頁。該區原本沒有 tabs 鍵（＝全部）時，先展開成完整清單再減。 */
  function toggleRoleTab(section: AdminSectionKey, tabKey: string, enabled: boolean) {
    if (!roleNav) return;
    // 只算可勾選的分頁（HR 限定的分頁，例如集團總覽，勾了也無效，不放進清單）；見 admin-nav.ts 的 nextRoleTabs。
    const next = nextRoleTabs(section, roleNav.tabs[section], tabKey, enabled);
    void saveRoleNav({ sections: roleNav.sections, tabs: { ...roleNav.tabs, [section]: next } });
  }

  const loading = modules === null && !loadError;
  const disabled = modules === null || savingKey !== null;
  const accountsDisabled = accounts === null || savingAccounts;

  return (
    <>
      <Card>
        {loadError && <InlineError className="mt-3">載入設定失敗：{loadError}（請重新整理後再試）</InlineError>}

        {loading ? (
          <Skeleton lines={7} className="mt-4" />
        ) : (
          <ul className="mt-2 divide-y divide-gray-100">
            {ADMIN_MODULES.map((m) => {
              const id = `advanced-module-${m.key}`;
              // 預設開的模組（工作日誌）沒設定＝勾著；見 isModuleEnabled。
              const checked = isModuleEnabled(modules, m.key);
              return (
                <li key={m.key} className="flex items-start gap-3 py-3">
                  <input
                    id={id}
                    type="checkbox"
                    checked={checked}
                    disabled={disabled}
                    onChange={(e) => void toggle(m.key, e.target.checked)}
                    className="mt-1 h-4 w-4 shrink-0 rounded border-gray-300 accent-[var(--brand)] disabled:opacity-60"
                  />
                  <label htmlFor={id} className="min-w-0 flex-1 cursor-pointer">
                    <span className="flex flex-wrap items-center gap-2">
                      <span className="font-medium text-gray-800">{m.label}</span>
                      <Pill tone="gray">{SECTION_LABEL[m.section] ?? m.section}</Pill>
                      {savingKey === m.key && <span className="text-xs text-gray-400">儲存中…</span>}
                    </span>
                    <span className="mt-0.5 block text-sm text-gray-500">{m.desc}</span>
                  </label>
                  <Link href={m.href} className="shrink-0 py-0.5 text-sm font-medium hover:underline" style={{ color: "var(--brand)" }}>
                    開啟
                  </Link>
                </li>
              );
            })}
          </ul>
        )}
      </Card>

      <Card title="工作日誌通知">
        {loading ? (
          <Skeleton lines={2} />
        ) : (
          <div className="flex items-start gap-3 py-1">
            <input
              id="advanced-worklog-notifications"
              type="checkbox"
              checked={worklogNotify === true}
              disabled={worklogNotify === null || savingWorklog}
              onChange={(e) => void toggleWorklogNotify(e.target.checked)}
              className="mt-1 h-4 w-4 shrink-0 rounded border-gray-300 accent-[var(--brand)] disabled:opacity-60"
            />
            <label htmlFor="advanced-worklog-notifications" className="min-w-0 flex-1 cursor-pointer">
              <span className="flex flex-wrap items-center gap-2">
                <span className="font-medium text-gray-800">開啟工作日誌通知</span>
                {savingWorklog && <span className="text-xs text-gray-400">儲存中…</span>}
              </span>
              <span className="mt-0.5 block text-sm text-gray-500">
                沒勾＝暫停：打卡後不跳出填寫提醒、首頁不顯示未寫天數、不發每週計畫提醒、不自動建立面談紀錄，也不通知主管與老闆。
                同仁仍可自行填寫日誌與每週計畫。
                <span className="block">重新開啟時會往回看 14 天，暫停期間沒寫的日子也會算進去，可能立刻產生面談紀錄與通知。</span>
              </span>
            </label>
          </div>
        )}
      </Card>

      <Card title="每日自動通知">
        {loading ? (
          <Skeleton lines={2} />
        ) : (
          <ul className="space-y-3">
            {SCHEDULED_NOTICES.map((n) => (
              <li key={n.key} className="flex items-start gap-3 py-1">
                <input
                  id={`advanced-notice-${n.key}`}
                  type="checkbox"
                  checked={notices?.[n.key] === true}
                  disabled={notices === null || savingNotice !== null}
                  onChange={(e) => void toggleNotice(n.key, e.target.checked)}
                  className="mt-1 h-4 w-4 shrink-0 rounded border-gray-300 accent-[var(--brand)] disabled:opacity-60"
                />
                <label htmlFor={`advanced-notice-${n.key}`} className="min-w-0 flex-1 cursor-pointer">
                  <span className="flex flex-wrap items-center gap-2">
                    <span className="font-medium text-gray-800">{n.label}</span>
                    {savingNotice === n.key && <span className="text-xs text-gray-400">儲存中…</span>}
                  </span>
                  <span className="mt-0.5 block text-sm text-gray-500">{n.desc}</span>
                </label>
              </li>
            ))}
          </ul>
        )}
      </Card>

      <Card title="帳號安全">
        {loading ? (
          <Skeleton lines={2} />
        ) : (
          <div className="flex items-start gap-3 py-1">
            <input
              id="advanced-accounts-allow-weak-initial-password"
              type="checkbox"
              checked={accounts?.allowWeakInitialPassword === true}
              disabled={accountsDisabled}
              onChange={(e) => void toggleWeakInitialPassword(e.target.checked)}
              className="mt-1 h-4 w-4 shrink-0 rounded border-gray-300 accent-[var(--brand)] disabled:opacity-60"
            />
            <label htmlFor="advanced-accounts-allow-weak-initial-password" className="min-w-0 flex-1 cursor-pointer">
              <span className="flex flex-wrap items-center gap-2">
                <span className="font-medium text-gray-800">允許 HR 配發簡單初始密碼</span>
                {savingAccounts && <span className="text-xs text-gray-400">儲存中…</span>}
              </span>
              <span className="mt-0.5 block text-sm text-gray-500">
                開啟後，HR 在「新增員工帳號」與員工列表的「設定密碼」可以用像 password123 這種常見密碼（略過外洩密碼名單檢查）。
                同仁下次登入仍會被要求自設新密碼，自設的密碼一樣會做檢查。
              </span>
            </label>
          </div>
        )}
      </Card>

      <Card title="會計可用範圍">
        <p className="-mt-1 mb-3 text-sm text-gray-500">
          會計（員工角色設為「會計」的同仁）在後台看得到哪些分區與分頁。預設是
          審核中心、會計區（財務總覽、請款、放款；不含款項往來）、專案區的「專案」、人資區的「員工」和「出勤統計表」、總務區的「名冊」；管理區只剩個人頁「AI 連接」。
          有子分頁的項目逐頁勾選（例如只勾「員工」不會開放部門與組織圖）。
          <span className="block text-xs text-gray-400">
            這裡只管看不看得見；薪資、獎金與租戶設定的資料在 API 端就擋住了，勾回來也只會看到「無權限」。
            月結發薪、特殊假別、法規、未核准加班等 HR 限定的頁面不在清單內；獎金分潤勾了也只會看到空白頁，內容只有 HR／管理者看得到。
          </span>
        </p>
        {loading || !roleNav ? (
          <Skeleton lines={6} />
        ) : (
          <ul className="divide-y divide-gray-100">
            {ROLE_NAV_SECTIONS.map((section) => {
              const on = roleNav.sections.includes(section.key);
              // 排除 HR 限定的分頁（hrOnly，例如月結發薪）：會計怎麼勾都開不了，不列出來。
              const tabs = configurableTabsForRole(section.key);
              const allowed = roleNav.tabs[section.key] ?? tabs.map((t) => t.key);
              const id = `role-nav-section-${section.key}`;
              return (
                <li key={section.key} className="py-3">
                  <div className="flex items-start gap-3">
                    <input
                      id={id}
                      type="checkbox"
                      checked={on}
                      disabled={savingRoleNav}
                      onChange={(e) => void saveRoleNav(toggleRoleSection(roleNav, section.key, e.target.checked))}
                      className="mt-1 h-4 w-4 shrink-0 rounded border-gray-300 accent-[var(--brand)] disabled:opacity-60"
                    />
                    <label htmlFor={id} className="min-w-0 flex-1 cursor-pointer">
                      <span className="font-medium text-gray-800">{section.label}</span>
                      <span className="mt-0.5 block text-sm text-gray-500">{section.desc}</span>
                      {section.key === "hr" && (
                        <span className="mt-0.5 block text-xs text-amber-700">員工頁含身分證號與匯款帳號，確定需要再開放。</span>
                      )}
                      {on && !tabs.some((t) => allowed.includes(t.key) || (t.parentKey !== undefined && allowed.includes(t.parentKey))) && (
                        <span className="mt-0.5 block text-sm font-medium text-amber-700">請勾選要開放的頁</span>
                      )}
                    </label>
                  </div>
                  {on && tabs.length > 0 && (
                    <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 pl-7">
                      {tabs.map((tab) => {
                        const tabId = `role-nav-tab-${section.key}-${tab.key}`;
                        // 存的是父項 key＝整個群組都開；逐頁勾選存葉 key（nextRoleTabs 會展開父項）。
                        const checked = allowed.includes(tab.key) || (tab.parentKey !== undefined && allowed.includes(tab.parentKey));
                        return (
                          <label key={tab.key} htmlFor={tabId} className="flex cursor-pointer items-center gap-1.5 text-sm text-gray-600">
                            <input
                              id={tabId}
                              type="checkbox"
                              checked={checked}
                              disabled={savingRoleNav}
                              onChange={(e) => toggleRoleTab(section.key, tab.key, e.target.checked)}
                              className="h-3.5 w-3.5 rounded border-gray-300 accent-[var(--brand)] disabled:opacity-60"
                            />
                            {tab.parentLabel && tab.parentLabel !== tab.label ? `${tab.parentLabel}／${tab.label}` : tab.label}
                          </label>
                        );
                      })}
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
        {savingRoleNav && <p className="mt-2 text-xs text-gray-400">儲存中…</p>}
      </Card>

      <PeriodUnlockCard />

      <RoleShareStartCard />
      <TechnicianDisciplinesCard />
    </>
  );
}

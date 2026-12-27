"use client";

import { Fragment, useMemo, useEffect, useRef, useState, type InputHTMLAttributes } from "react";
import { StickyTableScroll } from "@/components/StickyTableScroll";
import type { ApiError } from "@/lib/api-client";
import { MoneyInput } from "@/components/MoneyInput";
import { Card, PrimaryButton, ErrorText, Empty, Segmented, inputCls, labelCls } from "@/components/admin-ui";
import {
  getBranding,
  getLeaveTypes,
  getRuleConfig,
  saveRuleConfig,
  saveTenantSettings,
  withoutStatutoryRules,
  type LeaveType,
  type RuleConfig,
  type RuleConfigResponse,
  type OvertimeRoundingMode,
} from "@/lib/admin-api";
import {
  asExtConfig,
  getRuleConfigVersionsFull,
  isDefaultRuleVersion,
  ruleVersionInForce,
  ruleVersionLabel,
  scheduledVersions,
  effectiveDateForMonth,
  type AnnualLeaveBasis,
  type OvertimeBasis,
  type OvertimeBeyondCap,
  type FixedHolidayPay,
  type RegularLeavePay,
  type RuleConfigVersionFull,
} from "@/lib/rule-config-api";
import {
  annualAdvancedError,
  applyAnnualLeaveForm,
  applyOvertimeForm,
  applyPensionForm,
  DEFAULT_ANNUAL_TIERS,
  fixedHolidayUsesLegalFloor,
  BAD_NUMBER,
  fieldLabel,
  hasEdits,
  changesByOthers,
  divisorChangeWarning,
  editedKeys,
  fieldValueText,
  tierTableProblem,
  hydrateAnnualLeaveForm,
  hydrateOvertimeForm,
  hydratePensionForm,
  loadCard,
  pensionAdvancedError,
  refreshCard,
  type AnnualLeaveForm,
  type AnnualTierRow,
  type FormCard,
  type OvertimeParamsForm,
  type PensionForm,
  type TierFormRow,
} from "@/lib/rule-config-form";
import {
  DEFAULT_ATTACHMENT_LIMIT_KB,
  EDITABLE_SECTION_OPTIONS,
  formParametersOf,
  mergeFormParameters,
  reviewToggleEdits,
  sectionEditable,
  sectionLocked,
  toggleSection,
  type FormParametersValue,
} from "@/lib/form-parameters";
import { CollapsibleCard } from "@/components/CollapsibleCard";
import { AdvancedSection } from "./_components/AdvancedSection";
import { PunchReminderSettings } from "./_components/PunchReminderSettings";
import { RuleConfigDiff } from "@/components/RuleConfigDiff";
import { StatutoryInsuranceCard } from "./StatutoryInsuranceCard";
import { fmtLocaleDateTime as fmtDateTime } from "@/lib/ess-format";

/**
 * 頁內分頁（2026-09 後台簡化）：八張卡拆成五個面板，一次只畫一個；所有 state／handler 仍在同一個
 * 元件裡（切換面板不會丟掉未存的表單內容）。三筆假行事曆的清單卡已移除，逐日假日請至「行事曆」分頁；
 * 「員工端功能開放」另立 /admin/module-settings/ess-tabs。頁面標題與說明由 AdminShell 依路由表渲染。
 */
type Panel = "attendance" | "insurance" | "versions" | "form" | "advanced";

const PANEL_OPTIONS: { value: Panel; label: string }[] = [
  { value: "attendance", label: "差勤參數" },
  { value: "insurance", label: "勞健保" },
  { value: "versions", label: "規則版本" },
  { value: "form", label: "表單參數" },
  { value: "advanced", label: "進階" },
];

/** 版本比對下拉的選項文字：v0 不寫生效日（它沒有），其餘寫「v3（生效 2026-10-01）」。 */
function ruleVersionOptionLabel(v: RuleConfigVersionFull): string {
  return isDefaultRuleVersion(v) ? ruleVersionLabel(v) : `${ruleVersionLabel(v)}（生效 ${v.effectiveFrom ?? "—"}）`;
}

function TierEditor({
  title,
  hint,
  tiers,
  warning,
  onChange,
}: {
  title: string;
  hint: string;
  tiers: TierFormRow[];
  warning?: string | null;
  onChange: (index: number, field: "uptoHours" | "multiplier", value: string) => void;
}) {
  return (
    <div>
      <p className="mb-2 text-sm font-medium text-gray-700">{title}</p>
      <StickyTableScroll className="rounded-lg border border-gray-100">
        <table className="w-full text-left text-sm">
          <thead>
            <tr className="border-b border-gray-100 text-xs text-gray-500">
              <th className="py-1.5 pl-3">段別</th>
              <th className="py-1.5">上限（小時）</th>
              <th className="py-1.5 pr-3">倍率</th>
            </tr>
          </thead>
          <tbody>
            {tiers.map((row, i) => (
              <tr key={i} className="border-t border-gray-50">
                <td className="py-1.5 pl-3 text-xs text-gray-500">第 {i + 1} 段</td>
                <td className="py-1.5">
                  <NumberInput
                    min={0}
                    step="any"
                    placeholder="無上限"
                    aria-label={`${title} 第 ${i + 1} 段上限`}
                    value={row.uptoHours}
                    onChange={(e) => onChange(i, "uptoHours", e.target.value)}
                    className="w-24 rounded-md border border-gray-300 px-2 py-1 text-sm"
                  />
                </td>
                <td className="py-1.5 pr-3">
                  <NumberInput
                    min={0}
                    step="any"
                    aria-label={`${title} 第 ${i + 1} 段倍率`}
                    value={row.multiplier}
                    onChange={(e) => onChange(i, "multiplier", e.target.value)}
                    className="w-24 rounded-md border border-gray-300 px-2 py-1 text-sm"
                  />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </StickyTableScroll>
      {warning && <p className="mt-1 text-xs text-amber-700">目前存的倍率表有問題：{warning}</p>}
      <p className="mt-1 text-xs text-gray-400">{hint}。最後一段的上限留空＝沒有上限；整列留空＝沒有這一段</p>
    </div>
  );
}

/** 數字框：打了瀏覽器認不得的內容時回報 BAD_NUMBER，不當成留空（畫面上的字不動）。 */
function NumberInput({ value, onChange, ...rest }: Omit<InputHTMLAttributes<HTMLInputElement>, "type" | "value" | "onChange"> & { value: string; onChange: (e: { target: { value: string } }) => void }) {
  const read = (e: { target: EventTarget & { value?: string; validity?: ValidityState } }) =>
    onChange({ target: { value: e.target.validity?.badInput ? BAD_NUMBER : (e.target.value ?? "") } });
  // 空白框直接打錯字時 value 前後都是空字串，React 不會發 onChange，要靠 onInput。
  return <input {...rest} type="number" value={value === BAD_NUMBER ? "" : value} onChange={read} onInput={read} />;
}

/* --------------------------------------------- 規則版本採用月份（C4） --- */
/** 後端以整個月選版，所以只選月份：本月／下個月／指定月份（'YYYY-MM'）。 */
type EffectiveChoice = { mode: "now" | "nextMonth" | "custom"; month: string };
type RuleSlot = "ot" | "annual" | "pension" | "json";
const DEFAULT_EFFECTIVE: EffectiveChoice = { mode: "nextMonth", month: "" };

/** 今天所屬月份 'YYYY-MM'；時區與後端選版一致（台北）。 */
function thisMonth(): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Taipei", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date()).slice(0, 7);
}

function addMonths(month: string, n: number): string {
  const [y, m] = month.split("-").map(Number);
  const total = y! * 12 + (m! - 1) + n;
  return `${Math.floor(total / 12)}-${String((total % 12) + 1).padStart(2, "0")}`;
}

/** 選的時間 → 月份；還沒選＝空字串。`now`＝本月。 */
function monthOf({ mode, month }: EffectiveChoice, now: string): string {
  return mode === "custom" ? month : mode === "now" ? now : addMonths(now, 1);
}

function EffectiveMonthFields({ now, value, onChange, groupName }: { now: string; value: EffectiveChoice; onChange: (next: EffectiveChoice) => void; groupName: string }) {
  const months = Array.from({ length: 24 }, (_, i) => addMonths(now, i));
  if (value.month && !months.includes(value.month)) months.push(value.month);
  const options = [
    ["now", `本月（${now}）整個月都會採用`],
    ["nextMonth", `下個月（${addMonths(now, 1)}）起採用`],
    ["custom", "指定月份起採用"],
  ] as const;
  return (
    <div>
      <label className={labelCls}>從哪個月開始採用</label>
      <div className="flex flex-wrap items-center gap-4">
        {options.map(([mode, text]) => (
          <label key={mode} className="flex items-center gap-1.5 text-sm text-gray-700">
            <input type="radio" name={groupName} checked={value.mode === mode} onChange={() => onChange({ ...value, mode })} />
            {text}
          </label>
        ))}
        {value.mode === "custom" && (
          <select
            aria-label="採用月份"
            value={value.month}
            onChange={(e) => onChange({ ...value, month: e.target.value })}
            className="rounded-md border border-gray-300 px-2 py-1.5 text-sm"
          >
            <option value="">請選擇月份</option>
            {months.map((m) => (
              <option key={m} value={m}>{m}</option>
            ))}
          </select>
        )}
      </div>
    </div>
  );
}

type SubmittedForms = { ot?: OvertimeParamsForm; pension?: PensionForm; annual?: AnnualLeaveForm };

export default function ModuleSettingsPage() {
  const [panel, setPanel] = useState<Panel>("attendance");
  const [ruleConfig, setRuleConfig] = useState<RuleConfigResponse | null>(null);
  // 每張規則卡記「目前填的」與「載入時的」，存檔只寫兩者不同的欄位（見 lib/rule-config-form）。
  const [ot, setOt] = useState<FormCard<OvertimeParamsForm> | null>(null);
  const [pension, setPension] = useState<FormCard<PensionForm> | null>(null);
  const [annual, setAnnual] = useState<FormCard<AnnualLeaveForm> | null>(null);
  const otForm = ot?.form ?? null;
  const pensionForm = pension?.form ?? null;
  const annualForm = annual?.form ?? null;
  /** 表單目前載入的是哪一個已排定的版本；null＝目前生效的內容。 */
  const [viewing, setViewing] = useState<RuleConfigVersionFull | null>(null);
  // 表單參數：stored＝目前存的值（null＝還沒載入）、formEdits＝這次改過的欄位。
  const [storedFormParams, setStoredFormParams] = useState<FormParametersValue | null>(null);
  const [formParamsError, setFormParamsError] = useState<string | null>(null);
  const [formEdits, setFormEdits] = useState<{ myDataRequiresApproval?: boolean; editableFields?: string[]; attachmentLimitKb?: string }>({});
  const [draft, setDraft] = useState("");
  /** 上次由系統帶入的 JSON；draft 與它相同＝使用者沒改過，存完其他卡片可以跟著更新。 */
  const [draftLoaded, setDraftLoaded] = useState("");
  /** JSON 編輯框裡是哪一版的內容。 */
  const [draftVersion, setDraftVersion] = useState<{ version: number; effectiveFrom: string | null } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [ruleVersions, setRuleVersions] = useState<RuleConfigVersionFull[] | null>(null);
  const [ruleVersionsError, setRuleVersionsError] = useState<string | null>(null);
  // M9 版本比對：選兩版看差異；null = 還沒選（預設挑最新兩版）。
  const [diffBase, setDiffBase] = useState<number | null>(null);
  const [diffTarget, setDiffTarget] = useState<number | null>(null);
  const [viewVersion, setViewVersion] = useState<number | null>(null);
  /** 每張卡選的採用月份。 */
  const [effective, setEffective] = useState<Record<RuleSlot, EffectiveChoice>>({ ot: DEFAULT_EFFECTIVE, annual: DEFAULT_EFFECTIVE, pension: DEFAULT_EFFECTIVE, json: DEFAULT_EFFECTIVE });
  /** 全頁共用的儲存鎖：ref 擋同一輪連點，state 給按鈕停用。 */
  const savingRef = useRef(false);
  const [saving, setSaving] = useState(false);
  /** 別人剛存過、或版本清單沒讀到：要重新載入才能存。 */
  const [needReload, setNeedReload] = useState(false);
  /** 畫面上「本月」是哪個月；放著跨月時，儲存前先更新給人看過。 */
  const [shownMonth, setShownMonth] = useState(thisMonth);
  /** 存檔成功但讀不回最新內容：畫面是舊的，先鎖住，重新載入後再改。 */
  const [stale, setStale] = useState(false);
  const locked = saving || stale;
  const pendingSubmitted = useRef<SubmittedForms>({});
  /** 重新載入時發現別人也改了同一欄。 */
  const [conflicts, setConflicts] = useState<string[]>([]);
  /** 表單內容對應的版本清單，以及自己存過的版號：用來分辨哪些是別人改的。 */
  const knownVersions = useRef<RuleConfigVersionFull[] | null>(null);
  const ownVersions = useRef(new Set<number>());
  const [leaveTypes, setLeaveTypes] = useState<LeaveType[] | null>(null);

  /** 版本比對的兩個版本；任一個找不到（清單重載過）就不畫比對表。 */
  const diffPair = useMemo(() => {
    if (!ruleVersions || diffBase == null || diffTarget == null) return null;
    const base = ruleVersions.find((v) => v.version === diffBase);
    const target = ruleVersions.find((v) => v.version === diffTarget);
    return base && target ? { base, target } : null;
  }, [ruleVersions, diffBase, diffTarget]);

  const requiresApproval = formEdits.myDataRequiresApproval ?? storedFormParams?.myDataRequiresApproval ?? false;
  const editableFields = formEdits.editableFields ?? storedFormParams?.editableFields;
  const scheduled = ruleVersions ? scheduledVersions(ruleVersions, `${shownMonth}-01`) : [];

  useEffect(() => {
    fetchRules()
      .then(({ versions, current }) => {
        knownVersions.current = versions;
        setRuleConfig(current);
        loadDraft(current.config, current);
        loadForms(current.config);
      })
      .catch((err) => setError(err instanceof Error ? err.message : "載入模組設定失敗"));
    // 特休卡的「對應假別」下拉；拿不到就退回純文字輸入（見該卡）。
    getLeaveTypes()
      .then((res) => setLeaveTypes(res.leaveTypes))
      .catch(() => setLeaveTypes([]));
    getBranding()
      .then((res) => setStoredFormParams(formParametersOf(res.features)))
      .catch((err) => setFormParamsError(err instanceof Error ? err.message : "載入表單參數失敗"));
  }, []);

  /**
   * 版本歷史非關鍵路徑：拿不到就顯示錯誤字樣，不擋頁面其餘內容。
   * M9 之後用 `?full=1`（每版附內容）才比對得出兩版差在哪；比對的預設選擇跟著
   * 更新成「最新兩版」，但使用者已經自己選過就不動他的選擇。
   * rows 已由 getRuleConfigVersionsFull 排成新版在前、v0（系統預設）在最後，所以只有 v1 時
   * 預設就是 v0 ↔ v1；沒有 v0 的舊回應也照樣運作（只有一版就顯示「至少要有兩個版本」）。
   */
  async function reloadRuleVersions(): Promise<RuleConfigVersionFull[] | null> {
    try {
      const rows = await getRuleConfigVersionsFull();
      setRuleVersions(rows);
      setDiffTarget((prev) => (prev != null && rows.some((r) => r.version === prev) ? prev : (rows[0]?.version ?? null)));
      setDiffBase((prev) => (prev != null && rows.some((r) => r.version === prev) ? prev : (rows[1]?.version ?? null)));
      setRuleVersionsError(null);
      setNeedReload(false);
      return rows;
    } catch (err) {
      setRuleVersions(null);
      setNeedReload(true);
      setRuleVersionsError(err instanceof Error ? err.message : "版本歷史載入失敗");
      return null;
    }
  }

  /** 先讀版本清單、再讀目前規則：中間有人存檔時，畫面內容只會比版號新，存檔時會被 409 擋下，不會漏掉。 */
  async function fetchRules(): Promise<{ versions: RuleConfigVersionFull[] | null; current: RuleConfigResponse }> {
    const versions = await reloadRuleVersions();
    return { versions, current: await getRuleConfig() };
  }

  function loadForms(config: RuleConfig) {
    setOt(loadCard(hydrateOvertimeForm(config)));
    setPension(loadCard(hydratePensionForm(config)));
    setAnnual(loadCard(hydrateAnnualLeaveForm(config)));
  }

  /** 把整頁表單換成另一版的內容（null＝目前生效）；沒存的修改會丟掉，先問。 */
  function viewVersionForms(v: RuleConfigVersionFull | null) {
    const config = v ? v.config : ruleConfig?.config;
    if (!config) return;
    const dirty = [ot, pension, annual].some((c) => c && hasEdits(c));
    if (dirty && !window.confirm("畫面上有還沒儲存的修改，換成另一版的內容會不見。要繼續嗎？")) return;
    setError(null);
    setMessage(null);
    loadForms(config);
    setConflicts([]);
    setViewing(v);
    // 改已排定的版本，採用月份跟著帶成那一版的；回到目前生效的內容就回預設。
    const choice: EffectiveChoice = v?.effectiveFrom ? { mode: "custom", month: v.effectiveFrom.slice(0, 7) } : DEFAULT_EFFECTIVE;
    setEffective((prev) => ({ ...prev, ot: choice, annual: choice, pension: choice }));
  }

  /** 用最新內容更新三張卡，還沒存的修改保留；回傳別人也改過的同一欄。 */
  function refreshCards(config: RuleConfig, versions: RuleConfigVersionFull[] | null, submitted: SubmittedForms) {
    const before = knownVersions.current;
    const found: string[] = [];
    function refresh<F extends object>(card: FormCard<F> | null, hydrate: (c: RuleConfig) => F, sent: F | undefined): FormCard<F> {
      if (!card) return loadCard(hydrate(config));
      const others = before && versions ? changesByOthers(before, versions, ownVersions.current, hydrate) : [];
      const edited = sent ? [] : editedKeys(card);
      for (const { key, value, month } of others) {
        if (!edited.includes(key) || JSON.stringify(value) === JSON.stringify(card.form[key])) continue;
        const text = (v: unknown) => (key === "typeCode" && leaveTypes?.find((t) => t.code === v)?.name) || fieldValueText(key as string, v);
        found.push(`「${fieldLabel(key as string, value)}」你填 ${text(card.form[key])}，對方改成 ${text(value)}（${month} 起）`);
      }
      return refreshCard(card, hydrate(config), sent, others.map((o) => o.key));
    }
    setOt(refresh(ot, hydrateOvertimeForm, submitted.ot));
    setPension(refresh(pension, hydratePensionForm, submitted.pension));
    setAnnual(refresh(annual, hydrateAnnualLeaveForm, submitted.annual));
    setConflicts(found);
    if (versions) knownVersions.current = versions;
  }

  /** 重新載入最新內容，還沒存的修改保留（同一份表格別人也改過時，存檔會擋下）。 */
  async function reloadKeepingEdits() {
    if (savingRef.current) return;
    lockSaving(true);
    setError(null);
    setMessage(null);
    try {
      const { versions, current } = await fetchRules();
      if (!versions) throw new Error("版本清單讀取失敗，請稍後再按一次「重新載入」");
      const now = thisMonth();
      const next = viewing && (scheduledVersions(versions, `${now}-01`).find((v) => v.effectiveFrom?.slice(0, 7) === viewing.effectiveFrom?.slice(0, 7)) ?? null);
      setShownMonth(now);
      setRuleConfig(current);
      setViewing(next);
      refreshCards(next?.config ?? current.config, versions, pendingSubmitted.current);
      pendingSubmitted.current = {};
      setStale(false);
      if (draft === draftLoaded) loadDraft(current.config, current);
      setMessage("已重新載入，還沒儲存的修改都保留著");
    } catch (err) {
      setNeedReload(true);
      setError(err instanceof Error ? err.message : "重新載入失敗");
    } finally {
      lockSaving(false);
    }
  }

  function lockSaving(on: boolean) {
    savingRef.current = on;
    setSaving(on);
  }

  /**
   * 存檔後：表單換回「現在實際生效」的內容，剛送出的修改不再算「改過」——下個月才生效的修改不會在下一次存檔時跟著立即生效。
   * 不會弄丟剛存的修改：之後存檔都以要生效那個月的版本為底。其他卡片還沒存的修改保留。
   */
  async function reloadAfterSave(slot: RuleSlot, saved: { version: number; effectiveFrom: string }, submitted: SubmittedForms) {
    ownVersions.current.add(saved.version);
    setViewing(null);
    // 剛存的卡、以及跟著已排定版本帶過月份的卡回到預設；還有未存修改的卡維持原本選的月份。
    const cards = { ot, annual, pension };
    setEffective((prev) => {
      const next = { ...prev, [slot]: DEFAULT_EFFECTIVE };
      if (viewing) for (const k of ["ot", "annual", "pension"] as const) if (!cards[k] || !hasEdits(cards[k])) next[k] = DEFAULT_EFFECTIVE;
      return next;
    });
    let versions: RuleConfigVersionFull[] | null;
    let current: RuleConfigResponse;
    try {
      ({ versions, current } = await fetchRules());
    } catch {
      // 讀不到實際生效的內容：畫面先鎖住，其他卡片還沒存的修改留著，重新載入成功後接著改。
      pendingSubmitted.current = submitted;
      setStale(true);
      setNeedReload(true);
      setError(`第 ${saved.version} 版已經儲存成功，但重新載入失敗，畫面先鎖住。其他還沒儲存的修改都保留著，請按「重新載入」再繼續`);
      return;
    }
    setRuleConfig(current);
    setMessage(savedMessage(versions, current, saved));
    refreshCards(current.config, versions, submitted);
  }

  /** 以重新讀回來的「實際採用版本」說明結果，不用送出的日期推測。 */
  function savedMessage(versions: RuleConfigVersionFull[] | null, current: RuleConfigResponse, saved: { version: number; effectiveFrom: string }): string {
    const month = saved.effectiveFrom.slice(0, 7);
    const isNow = month === thisMonth();
    const adopted = isNow ? (current.isDefault ? 0 : current.version) : versions && ruleVersionInForce(versions, `${month}-01`)?.version;
    if (adopted == null) return `已儲存第 ${saved.version} 版（${month} 起），但讀不到版本清單，還沒確認是否採用。請按「重新載入」`;
    if (adopted !== saved.version) return `已儲存第 ${saved.version} 版，但 ${month} 實際採用的是第 ${adopted} 版，請到「規則版本」確認`;
    const later = versions && scheduledVersions(versions, saved.effectiveFrom);
    return (
      (isNow ? `已儲存第 ${saved.version} 版，本月（${month}）整個月都會採用` : `已儲存第 ${saved.version} 版，${month} 起採用；在那之前照目前的版本，畫面顯示的也是目前生效的內容`) +
      (later && later.length > 0
        ? `。注意：${later.map((v) => `第 ${v.version} 版已排定 ${v.effectiveFrom!.slice(0, 7)} 起採用`).join("、")}，${later.length > 1 ? "這些版本都" : "那一版"}不含這次的修改，需要的話請再以${later.length > 1 ? "各" : "該"}月份存一次`
        : "")
    );
  }

  /**
   * 四個規則儲存鈕共用。後端只收完整的一份規則：以「要採用那個月實際採用的版本」為底，由 `build` 產生新的一份（null＝不存）。
   * 底稿取自畫面載入的版本清單，並帶上當時的最大版號；期間有人存過，後端回 409，不會蓋掉別人的修改。
   */
  async function saveRules(slot: RuleSlot, build: (base: RuleConfigVersionFull & { config: RuleConfig }) => RuleConfig | null, submitted: SubmittedForms, failText: string) {
    if (savingRef.current) return;
    lockSaving(true);
    setError(null);
    setMessage(null);
    try {
      if (!ruleVersions || needReload) throw new Error("沒有儲存：畫面不是最新內容，請先按「重新載入」。你填的內容會保留");
      const now = thisMonth();
      if (now !== shownMonth) {
        setShownMonth(now);
        throw new Error(`沒有儲存：現在已經是 ${now}，採用月份的選項已更新，請確認後再按一次儲存`);
      }
      const month = monthOf(effective[slot], now);
      if (!month) throw new Error("請選擇從哪個月開始採用");
      if (month < now) throw new Error(`沒有儲存：${month} 已經過了，只能選本月（${now}）或之後的月份`);
      const base = ruleVersionInForce(ruleVersions, `${month}-01`);
      if (!base?.config) throw new Error("讀不到目前的規則，沒有儲存。請重新整理後再試");
      const next = build({ ...base, config: base.config });
      if (!next) return;
      const { date, after } = effectiveDateForMonth(ruleVersions, month);
      if (after && !window.confirm(`${month} 已有第 ${after.version} 版（生效日 ${after.effectiveFrom}）。要存成同一天，讓 ${month} 整個月改用這次的新版嗎？`)) {
        setError(`沒有儲存：${month} 仍採用第 ${after.version} 版。要改用新版，請再按一次儲存並按「確定」`);
        return;
      }
      const res = await saveRuleConfig(next, { effectiveFrom: date, baseVersion: Math.max(0, ...ruleVersions.map((v) => v.version)) });
      // JSON 編輯框沒被改過才跟著更新；改到一半的內容不動。
      if (slot === "json" || draft === draftLoaded) loadDraft(next, res);
      await reloadAfterSave(slot, res, submitted);
    } catch (err) {
      const code = (err as ApiError).code;
      if (code === "rule_config_changed" || code === "version_conflict") {
        setNeedReload(true);
        setError("沒有儲存：剛才有人改過，請重新載入。你填的內容會保留");
      } else {
        setError(err instanceof SyntaxError ? "內容不是正確的 JSON 格式，沒有儲存" : err instanceof Error ? err.message : failText);
      }
    } finally {
      lockSaving(false);
    }
  }

  /** 原始 JSON 是整份取代：要取代的那一版不是編輯框裡這一版時先問。 */
  async function onSave() {
    await saveRules(
      "json",
      (base) => {
        const parsed = JSON.parse(draft) as RuleConfig;
        const ok =
          !draftVersion ||
          base.version === draftVersion.version ||
          window.confirm(`要採用的那個月目前是第 ${base.version} 版，編輯框裡是從第 ${draftVersion.version} 版改的。存檔會整份取代，第 ${base.version} 版另外改過的內容會不見。要繼續嗎？`);
        return ok ? parsed : null;
      },
      {},
      "儲存失敗",
    );
  }

  function loadDraft(config: RuleConfig, from: { version: number; effectiveFrom: string | null }) {
    const text = JSON.stringify(withoutStatutoryRules(config), null, 2);
    setDraft(text);
    setDraftLoaded(text);
    setDraftVersion({ version: from.version, effectiveFrom: from.effectiveFrom });
  }

  /** 三張規則卡：套上改過的欄位；沒有差別就不存新版。 */
  async function saveRuleCard(slot: RuleSlot, apply: (base: RuleConfig) => RuleConfig, submitted: SubmittedForms, failText: string) {
    await saveRules(
      slot,
      ({ config }) => {
        const next = apply(config);
        if (JSON.stringify(next) !== JSON.stringify(config)) {
          const warning = divisorChangeWarning(config, next);
          return !warning || window.confirm(warning) ? next : null;
        }
        setMessage("沒有要儲存的修改");
        return null;
      },
      submitted,
      failText,
    );
  }

  function patchOt(partial: Partial<OvertimeParamsForm>) {
    setOt((prev) => prev && { ...prev, form: { ...prev.form, ...partial } });
  }

  function setTierField(which: "weekdayTiers" | "restDayTiers", index: number, field: "uptoHours" | "multiplier", value: string) {
    if (!otForm) return;
    patchOt({ [which]: otForm[which].map((t, i) => (i === index ? { ...t, [field]: value } : t)) });
  }

  function setAlertHour(index: number, value: string) {
    if (!otForm) return;
    patchOt({ monthlyAlertHours: otForm.monthlyAlertHours.map((v, i) => (i === index ? value : v)) });
  }

  async function onSaveOvertimeParams() {
    if (!ot) return;
    await saveRuleCard("ot", (base) => applyOvertimeForm(base, ot), { ot: ot.form }, "儲存加班與計薪參數失敗");
  }

  function patchPension(partial: Partial<PensionForm>) {
    setPension((prev) => prev && { ...prev, form: { ...prev.form, ...partial } });
  }

  async function onSavePensionRate() {
    if (!pension) return;
    await saveRuleCard("pension", (base) => applyPensionForm(base, pension), { pension: pension.form }, "儲存勞退與伙食費參數失敗");
  }

  function patchAnnual(partial: Partial<AnnualLeaveForm>) {
    setAnnual((prev) => prev && { ...prev, form: { ...prev.form, ...partial } });
  }

  function setAnnualTier(index: number, field: keyof AnnualTierRow, value: string) {
    if (!annualForm) return;
    patchAnnual({ tiers: annualForm.tiers.map((t, i) => (i === index ? { ...t, [field]: value } : t)) });
  }

  async function onSaveAnnualLeave() {
    if (!annual) return;
    if (!leaveTypes?.some((type) => type.code === annual.form.typeCode)) {
      setMessage(null);
      setError("請從清單選擇有效的特休假別");
      return;
    }
    await saveRuleCard("annual", (base) => applyAnnualLeaveForm(base, annual), { annual: annual.form }, "儲存特休設定失敗");
  }

  function toggleEditableField(field: string) {
    setFormEdits((prev) => ({ ...prev, editableFields: toggleSection(field, requiresApproval, editableFields, EDITABLE_SECTION_OPTIONS.map((f) => f.value)) }));
  }

  async function onSaveFormParameters() {
    setError(null);
    setMessage(null);
    try {
      // 後端對 formParameters 是整鍵取代：先讀最新的值，再疊上這次改過的欄位；沒設定過、也沒碰的欄位維持「沒設定」。
      // 只送自己的鍵：不要把整包 features 送回去，否則舊的老闆、解鎖名單會被當成有人在改。
      const latest = formParametersOf((await getBranding()).features);
      const formParameters = mergeFormParameters(latest, formEdits);
      const saved = await saveTenantSettings({ features: { formParameters } });
      setStoredFormParams(saved.features ? formParametersOf(saved.features) : formParameters);
      setFormEdits({});
      setMessage("表單參數已儲存，立即生效");
    } catch (err) {
      setError(err instanceof Error ? err.message : "儲存表單參數失敗");
    }
  }

  const annualProblem =
    annual && editedKeys(annual).some((k) => k !== "basis" && k !== "typeCode") ? annualAdvancedError(annual.form) : null;
  const pensionProblem = pension && editedKeys(pension).some((k) => k !== "selfContribBase") ? pensionAdvancedError(pension.form) : null;
  const scheduledNote = scheduled.length > 0 && (
    <div className="mb-4 space-y-2 rounded-md bg-amber-50 px-3 py-2 text-sm text-amber-800">
      <p>
        {viewing
          ? `下面顯示的是第 ${viewing.version} 版（${viewing.effectiveFrom?.slice(0, 7)} 起採用）的內容，還沒生效。`
          : `已排定${scheduled.map((v) => `第 ${v.version} 版 ${v.effectiveFrom?.slice(0, 7)} 起採用`).join("、")}；下面顯示的是目前生效的內容。`}
      </p>
      <p className="flex flex-wrap gap-3">
        {scheduled
          .filter((v) => v.version !== viewing?.version)
          .map((v) => (
            <button key={v.version} type="button" className="underline" disabled={locked} onClick={() => viewVersionForms(v)}>
              載入第 {v.version} 版的內容來改
            </button>
          ))}
        {viewing && (
          <button type="button" className="underline" disabled={locked} onClick={() => viewVersionForms(null)}>
            回到目前生效的內容
          </button>
        )}
      </p>
    </div>
  );

  return (
    <>
      <Segmented<Panel>
        aria-label="規則參數分頁"
        options={PANEL_OPTIONS}
        value={panel}
        onChange={setPanel}
        className="w-full md:w-auto"
      />

      {message && <p className="text-sm text-green-600">{message}</p>}
      {error && <ErrorText>{error}</ErrorText>}
      {needReload && (
        <button type="button" className="self-start text-sm underline" disabled={saving} onClick={() => void reloadKeepingEdits()}>
          重新載入（保留還沒儲存的修改）
        </button>
      )}

      {conflicts.length > 0 && (
        <div className="rounded-md bg-amber-50 px-3 py-2 text-sm text-amber-800">
          <p>這些欄位別人也改過，畫面保留你填的值，存檔後會以你的為準（倍率表、年資表、警示門檻、晚餐扣除方式不同時會擋下）：</p>
          <ul className="list-disc pl-5">
            {conflicts.map((text) => (
              <li key={text}>{text}</li>
            ))}
          </ul>
        </div>
      )}

      {panel === "attendance" && (
        <>
          <PunchReminderSettings />
          {scheduledNote}
          <Card>
            <div className="mb-4">
              <h2 className="text-base font-semibold text-gray-900">加班與計薪參數</h2>
              <p className="mt-1 text-sm text-gray-500">
                對應客戶「出勤統計表」Excel 的加班取整、用餐扣除、分段倍率與計薪規則（來源：亞斯特 115-06 出勤表案例）。
              </p>
            </div>

            {ruleConfig && ot && otForm ? (
              <fieldset disabled={locked} className="min-w-0 space-y-6">
                <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
                  <div>
                    <label className={labelCls}>取整單位（分）</label>
                    <NumberInput
                      min={1}
                      className={inputCls}
                      value={otForm.unitMinutes}
                      onChange={(e) => patchOt({ unitMinutes: e.target.value })}
                    />
                    <p className="mt-1 text-xs text-gray-400">Excel：30 分為單位無條件捨去</p>
                  </div>
                  <div>
                    <label className={labelCls}>取整模式</label>
                    <select
                      className={inputCls}
                      value={otForm.mode}
                      onChange={(e) => patchOt({ mode: e.target.value as OvertimeRoundingMode })}
                    >
                      <option value="floor">無條件捨去 floor</option>
                      <option value="nearest">四捨五入 nearest</option>
                      <option value="ceil">無條件進位 ceil</option>
                    </select>
                  </div>
                  <div>
                    <label className={labelCls}>最低計入（分）</label>
                    <NumberInput
                      min={0}
                      className={inputCls}
                      value={otForm.minimumMinutes}
                      onChange={(e) => patchOt({ minimumMinutes: e.target.value })}
                    />
                    <p className="mt-1 text-xs text-gray-400">Excel：未滿 30 分不計加班</p>
                  </div>
                </div>

                <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
                  <label className="flex items-center gap-2 rounded-md border border-gray-200 px-3 py-2 text-sm text-gray-700">
                    <input
                      type="checkbox"
                      checked={otForm.mealBreakEnabled}
                      onChange={(e) => patchOt({ mealBreakEnabled: e.target.checked })}
                    />
                    啟用晚餐扣除
                  </label>
                  <div className="sm:col-span-3">
                    <label className={labelCls}>晚餐扣除方式</label>
                    <select
                      disabled={!otForm.mealBreakEnabled}
                      className={`${inputCls} disabled:bg-gray-50 disabled:text-gray-400`}
                      value={otForm.mealMode}
                      onChange={(e) => {
                        const mode = e.target.value === "opt_in" ? "opt_in" : "auto";
                        // 換模式時把門檻／扣除分鐘換成該模式的建議值（仍可再改）。
                        patchOt(
                          mode === "opt_in"
                            ? { mealMode: mode, mealAfterMinutes: "0", mealDeductMinutes: "60" }
                            : { mealMode: mode, mealAfterMinutes: "180", mealDeductMinutes: "30" },
                        );
                      }}
                    >
                      <option value="opt_in">有用公司晚餐才扣（員工下班打卡勾選，HR 可在月表改）</option>
                      <option value="auto">自動扣（延長工時超過門檻就扣）</option>
                    </select>
                    <p className="mt-1 text-xs text-gray-400">
                      「有勾才扣」：當天有延長工時時，員工下班打卡會看到「今天有用公司晚餐」（預設不勾）；月表的「晚餐」可再修正，修正後重算當天加班。
                    </p>
                  </div>
                  <div>
                    <label className={labelCls}>延長工時超過幾分鐘扣（門檻分）</label>
                    <NumberInput
                      min={0}
                      disabled={!otForm.mealBreakEnabled}
                      className={`${inputCls} disabled:bg-gray-50 disabled:text-gray-400`}
                      value={otForm.mealAfterMinutes}
                      onChange={(e) => patchOt({ mealAfterMinutes: e.target.value })}
                    />
                  </div>
                  <div>
                    <label className={labelCls}>扣除分鐘</label>
                    <NumberInput
                      min={0}
                      disabled={!otForm.mealBreakEnabled}
                      className={`${inputCls} disabled:bg-gray-50 disabled:text-gray-400`}
                      value={otForm.mealDeductMinutes}
                      onChange={(e) => patchOt({ mealDeductMinutes: e.target.value })}
                    />
                    <p className="mt-1 text-xs text-gray-400">
                      {otForm.mealMode === "opt_in" ? "有勾晚餐的日子扣這麼多分鐘（建議 60）" : "Excel：延長工時超過 3 小時（180 分）扣 30 分晚餐"}
                    </p>
                  </div>
                </div>

                <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                  <div>
                    <label className={labelCls}>單日加班上限（分）</label>
                    <NumberInput
                      min={0}
                      className={inputCls}
                      value={otForm.dailyCapMinutes}
                      onChange={(e) => patchOt({ dailyCapMinutes: e.target.value })}
                    />
                    <p className="mt-1 text-xs text-gray-400">
                      留空＝240 分（4 小時）；引擎只回傳不裁切，供結算頁判異常
                    </p>
                  </div>
                  <div>
                    <label className={labelCls}>月加班警示門檻（小時，由小到大）</label>
                    <div className="flex gap-2">
                      {otForm.monthlyAlertHours.map((hours, i) => (
                        <NumberInput
                          key={i}
                          min={0}
                          className={inputCls}
                          value={hours}
                          onChange={(e) => setAlertHour(i, e.target.value)}
                        />
                      ))}
                    </div>
                    <p className="mt-1 text-xs text-gray-400">預設 36 / 40 / 46 小時（46＝法定單月上限）；月表「月累計加班警示」與月加班提醒異常都用這組。全部留空＝不提醒</p>
                    {otForm.monthlyAlertHours.every((v) => v.trim() === "") && <p className="mt-1 text-xs text-amber-700">目前全部留空：不會有月加班提醒</p>}
                  </div>
                </div>

                {/* M1／W9（2026-09-23 需求補齊）：加班起算基準、月上限、超額處理 */}
                <div className="grid grid-cols-1 gap-4 rounded-md border border-gray-200 p-3 sm:grid-cols-3">
                  <div>
                    <label className={labelCls}>加班起算</label>
                    <select
                      className={inputCls}
                      value={otForm.basis}
                      onChange={(e) => patchOt({ basis: e.target.value as OvertimeBasis })}
                    >
                      <option value="regularHours">法定 8 小時</option>
                      <option value="shift">班表淨工時</option>
                    </select>
                    <p className="mt-1 text-xs text-gray-400">
                      客戶 Excel 的語意是「超過班表淨工時即加班」；14:00–22:00 這類班別選「法定 8 小時」每天會少算 1 小時
                    </p>
                  </div>
                  <div>
                    <label className={labelCls}>月加班上限（小時）</label>
                    <NumberInput
                      min={0}
                      step="any"
                      className={inputCls}
                      value={otForm.monthlyCapHours}
                      onChange={(e) => patchOt({ monthlyCapHours: e.target.value })}
                    />
                    <p className="mt-1 text-xs text-gray-400">留空＝40（法定上限 46）；送加班單超過即標記，月表核准時處理超額</p>
                  </div>
                  <div>
                    <label className={labelCls}>超過上限</label>
                    <select
                      className={inputCls}
                      value={otForm.beyondCap}
                      onChange={(e) => patchOt({ beyondCap: e.target.value as OvertimeBeyondCap })}
                    >
                      <option value="settle_separately">另行給付（不進薪資單）</option>
                      <option value="warn">僅警示（薪資照算）</option>
                      <option value="pay_in_month">當月併發（照付進當月、上限只警示不擋核准）</option>
                    </select>
                    <p className="mt-1 text-xs text-gray-400">
                      「另行給付」＝超額時數歸入加班另行給付帳（現金／補休），出勤月表與薪資單維持合規版
                    </p>
                  </div>
                </div>

                {/* 2026-10-17 驗收修正：例假／國定假日加發計法 */}
                <div className="grid grid-cols-1 gap-4 rounded-md border border-gray-200 p-3 sm:grid-cols-2">
                  <div>
                    <label className={labelCls}>例假出勤加發</label>
                    <select
                      className={inputCls}
                      value={otForm.regularLeavePay}
                      onChange={(e) => patchOt({ regularLeavePay: e.target.value as RegularLeavePay })}
                    >
                      <option value="max_rest_day">法定與休息日算法取高者（預設）</option>
                      <option value="statutory">只算法定（加發一日）</option>
                    </select>
                    <p className="mt-1 text-xs text-gray-400">
                      法定＝加發 8 小時 ×1（超過 8 小時依例假分段）；取高者＝再拿休息日倍率算同樣時數，哪個多給哪個。兩者都要補假一日
                    </p>
                  </div>
                  <div>
                    <label className={labelCls}>國定假日出勤加發</label>
                    <select
                      className={inputCls}
                      value={otForm.fixedHolidayPay}
                      onChange={(e) => patchOt({ fixedHolidayPay: e.target.value as FixedHolidayPay })}
                    >
                      <option value="statutory">做 1 給 8（預設）</option>
                      <option value="max_weekday">做 1 給 8 與平日加班倍率取高者</option>
                    </select>
                    <p className="mt-1 text-xs text-gray-400">取高者＝整段工時以平日加班倍率計算，比做 1 給 8 多就給多的（特休出勤同國定假日）</p>
                  </div>
                </div>

                <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
                  <TierEditor
                    title="加班分段倍率 · 平日延長工時"
                    hint="Excel：前 2 小時 ×1.334、2–8 小時 ×1.666667、8 小時以上 ×2.666667"
                    tiers={otForm.weekdayTiers}
                    warning={tierTableProblem(ot.loaded.weekdayTiers, "平日加班倍率") && tierTableProblem(otForm.weekdayTiers, "平日加班倍率")}
                    onChange={(i, f, v) => setTierField("weekdayTiers", i, f, v)}
                  />
                  <TierEditor
                    title="加班分段倍率 · 休息日出勤"
                    hint="一例一休的「休」（預設週六）。例假（預設週日）出勤另依法定：做 1 給 8＋需補假一日"
                    tiers={otForm.restDayTiers}
                    warning={tierTableProblem(ot.loaded.restDayTiers, "休息日加班倍率") && tierTableProblem(otForm.restDayTiers, "休息日加班倍率")}
                    onChange={(i, f, v) => setTierField("restDayTiers", i, f, v)}
                  />
                </div>

                <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                  <div>
                    <label className={labelCls}>國定假日做 1 給 8（小時）</label>
                    <NumberInput
                      min={0}
                      className={inputCls}
                      value={otForm.fixedHolidayMinChargeHours}
                      onChange={(e) => patchOt({ fixedHolidayMinChargeHours: e.target.value })}
                    />
                    <p className="mt-1 text-xs text-gray-400">
                      {fixedHolidayUsesLegalFloor(ruleConfig.config)
                        ? "國定假日出勤不足 8 小時以 8 小時計。這是法定下限，填小於 8 不會生效"
                        : "國定假日出勤不足這個時數，仍以這個時數計；留空＝沒有保底"}
                    </p>
                  </div>
                  <div>
                    <label className={labelCls}>時薪除數</label>
                    <NumberInput
                      min={1}
                      className={inputCls}
                      value={otForm.hourlyWageDivisor}
                      onChange={(e) => patchOt({ hourlyWageDivisor: e.target.value })}
                    />
                    <p className="mt-1 text-xs text-gray-400">時薪 = 本薪 ÷ 這個數字；留空＝240</p>
                  </div>
                </div>

                <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                  <label className="flex items-center gap-2 rounded-md border border-gray-200 px-3 py-2 text-sm text-gray-700">
                    <input
                      type="checkbox"
                      checked={otForm.lateEarlyEnabled}
                      onChange={(e) => patchOt({ lateEarlyEnabled: e.target.checked })}
                    />
                    遲到早退扣款
                  </label>
                  <label className="flex items-center gap-2 rounded-md border border-gray-200 px-3 py-2 text-sm text-gray-700">
                    <input
                      type="checkbox"
                      checked={otForm.requireApprovedSheet}
                      onChange={(e) => patchOt({ requireApprovedSheet: e.target.checked })}
                    />
                    結算薪資前須出勤表已核准
                  </label>
                  <label className="flex items-center gap-2 rounded-md border border-gray-200 px-3 py-2 text-sm text-gray-700">
                    <input
                      type="checkbox"
                      checked={otForm.requireAnomalyAck}
                      onChange={(e) => patchOt({ requireAnomalyAck: e.target.checked })}
                    />
                    結算薪資前須異常已確認
                  </label>
                  <label className="flex items-center gap-2 rounded-md border border-gray-200 px-3 py-2 text-sm text-gray-700 sm:col-span-3">
                    <input
                      type="checkbox"
                      checked={otForm.requirePreApproval}
                      onChange={(e) => patchOt({ requirePreApproval: e.target.checked })}
                    />
                    加班須事前核准（未核准的假日／延長工時出勤列為異常）
                  </label>
                  <label className="flex items-start gap-2 rounded-md border border-gray-200 px-3 py-2 text-sm text-gray-700 sm:col-span-3">
                    <input
                      type="checkbox"
                      className="mt-0.5"
                      checked={otForm.excludeUnapproved}
                      onChange={(e) => patchOt({ excludeUnapproved: e.target.checked })}
                    />
                    <span>
                      未核准的加班不計入薪資（月表顯示「未核准 X 分鐘，未計入」，打卡紀錄不會刪除）
                      <span className="mt-1 block text-xs text-red-600">
                        勞動法風險：依勞動事件法第 38 條，出勤紀錄內的時間推定為經雇主同意執行職務；員工實際有工作卻不給加班費，可能違反勞基法第 24
                        條並受罰。開啟前請先諮詢勞資顧問。
                      </span>
                    </span>
                  </label>
                  <div className="rounded-md border border-gray-200 px-3 py-2 text-sm text-gray-700 sm:col-span-3">
                    <label className="flex items-start gap-2">
                      <input
                        type="checkbox"
                        className="mt-0.5"
                        checked={otForm.offDayBreakEnabled}
                        onChange={(e) => patchOt({ offDayBreakEnabled: e.target.checked })}
                      />
                      <span>
                        休息日／例假／國定假日出勤，連續工作滿 4 小時後扣休息（每次最多 30 分鐘）
                        <span className="mt-1 block text-xs text-gray-500">
                          只從超過 4 小時的部分扣：做 4 小時整算 4 小時、做 4 小時半也算 4 小時、做 5 小時算 4.5 小時、做 8 小時算 7.5 小時、做 9 小時算 8
                          小時。中間有 30 分鐘以上的休息（休息卡、分次打卡、已扣的午休或晚餐）就重新計時，例如 08:00–12:00、13:00–17:00
                          算足 8 小時；休息不到 30 分鐘只補扣到 30 分鐘。國定假日「做 1 給 8」與例假的保底不受影響，生效日之前的日子不變。
                        </span>
                      </span>
                    </label>
                    {otForm.offDayBreakEnabled && (
                      <label className="mt-2 flex items-center gap-2 text-xs text-gray-600">
                        生效日
                        <input
                          type="date"
                          className="rounded border border-gray-300 px-2 py-1 text-sm"
                          value={otForm.offDayBreakFrom}
                          onChange={(e) => patchOt({ offDayBreakFrom: e.target.value })}
                        />
                      </label>
                    )}
                  </div>
                  <label className="flex items-center gap-2 rounded-md border border-gray-200 px-3 py-2 text-sm text-gray-700 sm:col-span-3">
                    <input
                      type="checkbox"
                      checked={otForm.includeAttendanceBonus}
                      onChange={(e) => patchOt({ includeAttendanceBonus: e.target.checked })}
                    />
                    全勤獎金計入加班費基數
                    <span className="text-xs text-gray-500">（月薪制：當月實際發放的全勤獎金淨額併入加班／夜間加給時薪基數）</span>
                  </label>
                </div>

                <div className="rounded-md border border-gray-200 p-3">
                  <p className="text-sm font-medium text-gray-800">Excel 計算口徑（出勤統計表）</p>
                  <p className="mt-1 text-xs text-gray-500">
                    對齊公司出勤統計表 Excel 的工時算法；套用範圍內的員工，出勤統計表也改用 Excel 版型。全部不勾＝現行算法。改完要重算月表（已核准／鎖定的不會變）。
                  </p>
                  <label className="mt-2 flex items-center gap-2 text-sm text-gray-700">
                    套用範圍
                    <select
                      className="rounded border border-gray-300 px-2 py-1 text-sm"
                      value={otForm.excelCalcAppliesTo}
                      onChange={(e) => patchOt({ excelCalcAppliesTo: e.target.value === "all" ? "all" : "hourly" })}
                    >
                      <option value="hourly">只有時薪制員工</option>
                      <option value="all">全部員工（月薪制套用前請先確認）</option>
                    </select>
                  </label>
                  <div className="mt-2 grid grid-cols-1 gap-2">
                    <label className="flex items-start gap-2 text-sm text-gray-700">
                      <input
                        type="checkbox"
                        className="mt-0.5"
                        checked={otForm.hourlyDailyRoundingEnabled}
                        onChange={(e) => patchOt({ hourlyDailyRoundingEnabled: e.target.checked })}
                      />
                      <span>
                        本俸逐日取整
                        <span className="block text-xs text-gray-500">
                          每天正常工時＝（當天工時－加班）以{" "}
                          {ruleConfig ? (asExtConfig(ruleConfig.config).payroll.hourlyDailyRounding?.unitMinutes ?? 30) : 30} 分無條件捨去，每天最多{" "}
                          {ruleConfig?.config.payroll.dailyRegularHours ?? 8} 小時；本俸＝合計 × 時薪。不勾＝照分鐘計。
                        </span>
                      </span>
                    </label>
                    <label className="flex items-start gap-2 text-sm text-gray-700">
                      <input
                        type="checkbox"
                        className="mt-0.5"
                        checked={otForm.hourlyLunchFullSpanOnly}
                        onChange={(e) => patchOt({ hourlyLunchFullSpanOnly: e.target.checked })}
                      />
                      <span>
                        午休跨過整段才扣
                        <span className="block text-xs text-gray-500">
                          整段跨過午休（例 12:00–13:00）才扣 60 分；中午 12:07 下班、12:30 才到都不扣。不勾＝扣在班時間與午休重疊的分鐘。
                        </span>
                      </span>
                    </label>
                    <label className="flex items-start gap-2 text-sm text-gray-700">
                      <input
                        type="checkbox"
                        className="mt-0.5"
                        checked={otForm.hourlyIgnoreFlexStartCutoff}
                        onChange={(e) => patchOt({ hourlyIgnoreFlexStartCutoff: e.target.checked })}
                      />
                      <span>
                        彈性上班 08:00 前的打卡照實計入
                        <span className="block text-xs text-gray-500">
                          從實際上班卡開始算工時（午休照扣，遲到判斷不變）。不勾＝08:00 前不算工時。
                        </span>
                      </span>
                    </label>
                  </div>
                </div>

                <div className="rounded-md border border-gray-200 p-3">
                  <p className="text-sm font-medium text-gray-800">出勤統計表「給付日期」</p>
                  <p className="mt-1 text-xs text-gray-500">
                    表尾給付日期＝薪資月份的次月幾日（例：11 月薪資、填 5 → 115.12.5）。留空＝不顯示。只影響出勤統計表顯示，不影響計薪。
                  </p>
                  <div className="mt-2 flex flex-wrap gap-4 text-sm text-gray-700">
                    <label className="flex items-center gap-2">
                      時薪制：次月
                      <input
                        className="w-16 rounded border border-gray-300 px-2 py-1 text-sm tabular-nums"
                        inputMode="numeric"
                        value={otForm.payDayHourly}
                        onChange={(e) => patchOt({ payDayHourly: e.target.value.replace(/\D/g, "").slice(0, 2) })}
                      />
                      日
                    </label>
                    <label className="flex items-center gap-2">
                      月薪制：次月
                      <input
                        className="w-16 rounded border border-gray-300 px-2 py-1 text-sm tabular-nums"
                        inputMode="numeric"
                        value={otForm.payDayMonthly}
                        onChange={(e) => patchOt({ payDayMonthly: e.target.value.replace(/\D/g, "").slice(0, 2) })}
                      />
                      日
                    </label>
                  </div>
                </div>

                <EffectiveMonthFields now={shownMonth} value={effective.ot} onChange={(next) => setEffective((prev) => ({ ...prev, ot: next }))} groupName="ot-effective-mode" />

                <div>
                  <PrimaryButton onClick={onSaveOvertimeParams} disabled={locked}>儲存加班與計薪參數</PrimaryButton>
                </div>
              </fieldset>
            ) : (
              <Empty>載入中…</Empty>
            )}
          </Card>

          <Card>
            <div className="mb-4">
              <h2 className="text-base font-semibold text-gray-900">特休（週年制）</h2>
              <p className="mt-1 text-sm text-gray-500">
                特休餘額桶要以「到職日週年」還是「曆年」計算，以及年資對應天數。週年制時排程會在每位員工的到職週年日自動發放
                當期天數；曆年制則只保留 HR 手動維護。
              </p>
            </div>

            {annualForm ? (
              <fieldset disabled={locked} className="min-w-0 space-y-6">
                <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                  <div>
                    <label className={labelCls}>制度</label>
                    <select
                      className={inputCls}
                      value={annualForm.basis}
                      onChange={(e) => patchAnnual({ basis: e.target.value as AnnualLeaveBasis })}
                    >
                      <option value="anniversary">到職日週年制（自動發放）</option>
                      <option value="calendar">曆年制（不自動發放）</option>
                    </select>
                    <p className="mt-1 text-xs text-gray-400">勞基法 §38 以到職日起算；曆年制需另與員工約定</p>
                  </div>
                  <div>
                    <label className={labelCls}>對應假別</label>
                    <select
                      className={inputCls}
                      value={leaveTypes?.some((t) => t.code === annualForm.typeCode) ? annualForm.typeCode : ""}
                      onChange={(e) => patchAnnual({ typeCode: e.target.value })}
                      disabled={!leaveTypes?.length}
                    >
                      <option value="">{leaveTypes?.length ? "請選擇假別" : "請先新增假別"}</option>
                      {leaveTypes?.map((t) => (
                        <option key={t.id} value={t.code}>{t.name}</option>
                      ))}
                    </select>
                    {leaveTypes && annualForm.typeCode && !leaveTypes.some((t) => t.code === annualForm.typeCode) && (
                      <p className="mt-1 text-xs text-amber-700">原設定的假別已不存在，請重新選擇有效假別。</p>
                    )}
                    <p className="mt-1 text-xs text-gray-400">發放時會計入所選假別的餘額</p>
                  </div>
                </div>

                <AdvancedSection
                  summary={`年資對照表 ${annualForm.tiers.length} 列、逐年加給上限 ${annualForm.maxDays || "—"} 日（一般不用改）`}
                  error={annualProblem}
                >
                <div>
                  <p className="mb-2 text-sm font-medium text-gray-700">年資對照表（以「日」設定）</p>
                  <StickyTableScroll className="rounded-lg border border-gray-100">
                    <table className="w-full text-left text-sm">
                      <thead>
                        <tr className="border-b border-gray-100 text-xs text-gray-500">
                          <th className="py-1.5 pl-3">年資滿（月）</th>
                          <th className="py-1.5">給假（日）</th>
                          <th className="py-1.5 pr-3" />
                        </tr>
                      </thead>
                      <tbody>
                        {annualForm.tiers.map((row, i) => (
                          <tr key={i} className="border-t border-gray-50">
                            <td className="py-1.5 pl-3">
                              <NumberInput
                                min={0}
                                className="w-24 rounded-md border border-gray-300 px-2 py-1 text-sm"
                                value={row.minMonths}
                                onChange={(e) => setAnnualTier(i, "minMonths", e.target.value)}
                              />
                            </td>
                            <td className="py-1.5">
                              <NumberInput
                                min={0}
                                step="any"
                                className="w-24 rounded-md border border-gray-300 px-2 py-1 text-sm"
                                value={row.days}
                                onChange={(e) => setAnnualTier(i, "days", e.target.value)}
                              />
                            </td>
                            <td className="py-1.5 pr-3 text-right">
                              <button
                                type="button"
                                onClick={() => patchAnnual({ tiers: annualForm.tiers.filter((_, idx) => idx !== i) })}
                                className="text-xs text-red-600 hover:underline"
                              >
                                刪除
                              </button>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </StickyTableScroll>
                  <div className="mt-2 flex flex-wrap items-center gap-3">
                    <button
                      type="button"
                      onClick={() => patchAnnual({ tiers: [...annualForm.tiers, { minMonths: "", days: "" }] })}
                      className="rounded-md border border-gray-300 px-3 py-1.5 text-sm text-gray-700"
                    >
                      新增一列
                    </button>
                    <button
                      type="button"
                      onClick={() => patchAnnual({ tiers: DEFAULT_ANNUAL_TIERS })}
                      className="text-xs text-gray-500 hover:underline"
                    >
                      還原勞基法 §38 預設（6 個月 3 日、1 年 7 日、2 年 10 日、3 年 14 日、5 年 15 日、10 年 16 日）
                    </button>
                  </div>
                  <p className="mt-1 text-xs text-gray-400">
                    發放時會 × 每日正常工時換算成小時寫進餘額（特休餘額以小時儲存），畫面上再除回天數顯示
                  </p>
                </div>

                <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
                  <div>
                    <label className={labelCls}>滿幾個月後逐年遞增</label>
                    <NumberInput
                      min={0}
                      className={inputCls}
                      value={annualForm.afterMonths}
                      onChange={(e) => patchAnnual({ afterMonths: e.target.value })}
                    />
                    <p className="mt-1 text-xs text-gray-400">預設 120（滿 10 年）</p>
                  </div>
                  <div>
                    <label className={labelCls}>每滿一年加給（日）</label>
                    <NumberInput
                      min={0}
                      step="any"
                      className={inputCls}
                      value={annualForm.perYearDays}
                      onChange={(e) => patchAnnual({ perYearDays: e.target.value })}
                    />
                  </div>
                  <div>
                    <label className={labelCls}>加給上限（日）</label>
                    <NumberInput
                      min={0}
                      step="any"
                      className={inputCls}
                      value={annualForm.maxDays}
                      onChange={(e) => patchAnnual({ maxDays: e.target.value })}
                    />
                    <p className="mt-1 text-xs text-gray-400">勞基法上限 30 日</p>
                  </div>
                </div>
                </AdvancedSection>

                <EffectiveMonthFields now={shownMonth} value={effective.annual} onChange={(next) => setEffective((prev) => ({ ...prev, annual: next }))} groupName="annual-effective-mode" />

                <div>
                  <PrimaryButton onClick={onSaveAnnualLeave} disabled={locked}>儲存特休設定</PrimaryButton>
                </div>
              </fieldset>
            ) : (
              <Empty>載入中…</Empty>
            )}
          </Card>
        </>
      )}

      {panel === "insurance" && <StatutoryInsuranceCard />}
      {panel === "insurance" && scheduledNote}

      {panel === "insurance" && (
        <Card>
          <div className="mb-4">
            <h2 className="text-base font-semibold text-gray-900">勞退與伙食費參數</h2>
            <p className="mt-1 text-sm text-gray-500">
              每月執行薪資時計算雇主勞退提撥 ＝ 勞退月提繳工資 × 提撥率，四捨五入到元；勞工自提用同一個提繳工資。
              提繳工資在員工薪資資料填寫，留空＝本薪＋計入投保的固定津貼依上方勞退分級表向上取級距。
              雇主提撥是公司成本，不從員工實發扣除，列在薪資單「公司負擔」與工資清冊的人事成本。法定不得低於 6%；留白＝6%。
            </p>
          </div>
          {pensionForm ? (
            <fieldset disabled={locked} className="min-w-0 space-y-4">
              <div className="max-w-xs">
                <label className={labelCls}>勞工自提基數</label>
                <select
                  className={inputCls}
                  value={pensionForm.selfContribBase}
                  onChange={(e) => patchPension({ selfContribBase: e.target.value as "pension_wage" | "labor_insured" })}
                  data-testid="pension-self-contrib-base"
                >
                  <option value="pension_wage">勞退月提繳工資（預設，與雇主提撥同基數）</option>
                  <option value="labor_insured">勞保投保薪資</option>
                </select>
              </div>
              <AdvancedSection
                summary={`雇主提撥率 ${pensionForm.employerRatePct || "6"}%、伙食費每月免稅 ${Number(pensionForm.mealTaxFree || 3000).toLocaleString("zh-TW")} 元（一般不用改）`}
                error={pensionProblem}
              >
              <div className="max-w-xs">
                <label className={labelCls}>雇主提撥率（%，6–100）</label>
                <NumberInput
                  min={6}
                  max={100}
                  step="any"
                  placeholder="6"
                  className={inputCls}
                  value={pensionForm.employerRatePct}
                  onChange={(e) => patchPension({ employerRatePct: e.target.value })}
                  data-testid="employer-pension-rate"
                />
              </div>
              <div className="max-w-xs">
                <label className={labelCls}>伙食費每月免稅額（元）</label>
                <MoneyInput
                  placeholder="3000"
                  className={inputCls}
                  value={pensionForm.mealTaxFree}
                  onValueChange={(v) => patchPension({ mealTaxFree: v })}
                  data-testid="meal-tax-free"
                />
                <p className="mt-1 text-xs text-gray-400">
                  固定津貼課稅方式選「伙食費」者，每人每月合計在此金額內免稅、超過部分應稅。留白＝3,000（營利事業所得稅查核準則第 88 條，112 年起）。
                </p>
              </div>
              </AdvancedSection>
              <EffectiveMonthFields now={shownMonth} value={effective.pension} onChange={(next) => setEffective((prev) => ({ ...prev, pension: next }))} groupName="pension-effective-mode" />
              <div>
                <PrimaryButton onClick={onSavePensionRate} disabled={locked}>儲存勞退與伙食費參數</PrimaryButton>
              </div>
            </fieldset>
          ) : (
            <Empty>載入中…</Empty>
          )}
        </Card>
      )}

      {panel === "advanced" && (
        <CollapsibleCard
          title="原始 JSON"
          hint="完整的規則內容，給工程人員調整用。其他分頁存檔後，這裡的內容會跟著更新（你已經改到一半時不會動）。"
        >
          {ruleConfig ? (
            <fieldset disabled={locked} className="min-w-0">
              <p className="mb-2 text-xs text-gray-500">
                目前生效：第 {ruleConfig.version} 版{ruleConfig.isDefault ? "（預設值）" : ""}
                {draftVersion ? `；編輯框裡是第 ${draftVersion.version} 版${draftVersion.effectiveFrom ? `（${draftVersion.effectiveFrom.slice(0, 7)} 起採用）` : ""}的內容` : ""}
              </p>
              <textarea
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                className="h-96 w-full rounded-md border border-gray-300 p-3 font-mono text-xs focus:outline-none focus:ring-2 focus:ring-[var(--brand)]"
              />
              <div className="mt-4">
                <EffectiveMonthFields now={shownMonth} value={effective.json} onChange={(next) => setEffective((prev) => ({ ...prev, json: next }))} groupName="json-effective-mode" />
              </div>
              <div className="mt-4">
                <PrimaryButton onClick={onSave} disabled={locked}>儲存規則</PrimaryButton>
              </div>
            </fieldset>
          ) : (
            <Empty>載入中…</Empty>
          )}
        </CollapsibleCard>
      )}

      {panel === "versions" && (
        <>
          <Card>
            <div className="mb-4">
              <h2 className="text-base font-semibold text-gray-900">規則版本歷史</h2>
              <p className="mt-1 text-sm text-gray-500">
                每次儲存規則都會建立一個新版本；「目前生效」比對的是目前載入的版本號，與後端選版的結果一致；選版以月為單位，生效日所在的月份整個月都採用那一版。
                點「檢視內容」可以看到那一版當時存的完整規則。v0（系統預設）是還沒存過任何版本時套用的內建規則，
                同樣可以檢視、也可以拿來比對（只有 v1 時就跟 v0 比）。
              </p>
            </div>
            {ruleVersions ? (
              ruleVersions.length > 0 ? (
                <StickyTableScroll>
                  <table className="w-full text-left text-sm">
                    <thead>
                      <tr className="border-b border-gray-200 text-xs text-gray-500">
                        <th className="py-2 pr-4">版本</th>
                        <th className="py-2 pr-4">生效日</th>
                        <th className="py-2 pr-4">建立時間</th>
                        <th className="py-2 pr-4">目前生效</th>
                        <th className="py-2">內容</th>
                      </tr>
                    </thead>
                    <tbody>
                      {ruleVersions.map((v) => (
                        <Fragment key={v.version}>
                          <tr className="border-b border-gray-50">
                            <td className="py-2 pr-4 font-medium text-gray-800">{ruleVersionLabel(v)}</td>
                            <td className="py-2 pr-4 text-gray-600">{v.effectiveFrom ?? "—"}</td>
                            <td className="py-2 pr-4 text-gray-600">{fmtDateTime(v.createdAt)}</td>
                            <td className="py-2 pr-4">
                              {(isDefaultRuleVersion(v) ? ruleConfig?.isDefault === true : ruleConfig?.version === v.version && !ruleConfig.isDefault) ? (
                                <span className="rounded-full bg-green-50 px-2 py-1 text-xs text-green-700">目前生效</span>
                              ) : (
                                <span className="text-xs text-gray-300">—</span>
                              )}
                            </td>
                            <td className="py-2">
                              <button
                                type="button"
                                onClick={() => setViewVersion(viewVersion === v.version ? null : v.version)}
                                className="text-sm hover:underline"
                                style={{ color: "var(--brand)" }}
                              >
                                {viewVersion === v.version ? "收合" : "檢視內容"}
                              </button>
                              {!v.configValid && (
                                <span className="ml-2 text-xs text-amber-600" title="這一版的內容已不合目前的規則格式，僅供查閱">
                                  舊格式
                                </span>
                              )}
                            </td>
                          </tr>
                          {viewVersion === v.version && (
                            <tr className="border-b border-gray-100 bg-gray-50/60">
                              <td colSpan={5} className="px-3 py-3">
                                <pre className="max-h-96 overflow-auto rounded-md border border-gray-200 bg-white p-3 font-mono text-xs text-gray-700">
                                  {JSON.stringify(v.config, null, 2)}
                                </pre>
                              </td>
                            </tr>
                          )}
                        </Fragment>
                      ))}
                    </tbody>
                  </table>
                </StickyTableScroll>
              ) : (
                <Empty>尚無版本紀錄</Empty>
              )
            ) : ruleVersionsError ? (
              <ErrorText>{ruleVersionsError}</ErrorText>
            ) : (
              <Empty>載入中…</Empty>
            )}
          </Card>

          <Card>
            <div className="mb-4">
              <h2 className="text-base font-semibold text-gray-900">版本比對</h2>
              <p className="mt-1 text-sm text-gray-500">選兩個版本，列出實際有差異的設定項（不是整包 JSON 並排）。</p>
            </div>
            {ruleVersions && ruleVersions.length >= 2 ? (
              <div className="space-y-4">
                <div className="flex flex-wrap items-end gap-3">
                  <div>
                    <label className={labelCls}>基準版本</label>
                    <select
                      className={inputCls}
                      value={diffBase ?? ""}
                      onChange={(e) => setDiffBase(e.target.value === "" ? null : Number(e.target.value))}
                    >
                      {ruleVersions.map((v) => (
                        <option key={v.version} value={v.version}>
                          {ruleVersionOptionLabel(v)}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className={labelCls}>比較版本</label>
                    <select
                      className={inputCls}
                      value={diffTarget ?? ""}
                      onChange={(e) => setDiffTarget(e.target.value === "" ? null : Number(e.target.value))}
                    >
                      {ruleVersions.map((v) => (
                        <option key={v.version} value={v.version}>
                          {ruleVersionOptionLabel(v)}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>
                {diffPair ? (
                  <RuleConfigDiff base={diffPair.base} target={diffPair.target} />
                ) : (
                  <p className="text-sm text-gray-500">請選兩個版本。</p>
                )}
              </div>
            ) : (
              <Empty>至少要有兩個版本才能比對。</Empty>
            )}
          </Card>
        </>
      )}

      {panel === "form" && (
        <Card>
          <h2 className="mb-4 text-base font-semibold text-gray-900">表單參數設定</h2>
          {formParamsError && <ErrorText>{formParamsError}</ErrorText>}
          {!storedFormParams && !formParamsError && <Empty>載入中…</Empty>}
          {storedFormParams && (
          <>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
            <label className="flex items-center gap-2 rounded-md border border-gray-200 px-3 py-2 text-sm text-gray-700">
              <input
                type="checkbox"
                checked={requiresApproval}
                onChange={(event) => setFormEdits((prev) => ({ ...prev, ...reviewToggleEdits(event.target.checked, editableFields) }))}
              />
              員工修改個人資料需送審
            </label>
            <div className="sm:col-span-2">
              <label className={labelCls}>員工可自行修改的資料</label>
              <div className="flex flex-wrap gap-2">
                {EDITABLE_SECTION_OPTIONS.map((field) => {
                  const on = sectionEditable(field.value, requiresApproval, editableFields);
                  return (
                    <button
                      key={field.value}
                      type="button"
                      aria-pressed={on}
                      disabled={sectionLocked(field.value, requiresApproval)}
                      onClick={() => toggleEditableField(field.value)}
                      className={`rounded-full px-3 py-1.5 text-sm font-medium disabled:cursor-not-allowed disabled:opacity-60 ${
                        on ? "text-white" : "bg-gray-100 text-gray-600 hover:bg-gray-200"
                      }`}
                      style={on ? { backgroundColor: "var(--brand)" } : undefined}
                    >
                      {field.label}
                    </button>
                  );
                })}
              </div>
              <p className="mt-2 text-xs text-gray-500">
                {requiresApproval
                  ? "有亮的區塊，員工送出後要人資核准才會更新；沒亮的不能改。"
                  : "不需要送審時，員工改基本資料和通訊資料會直接更新；匯款帳號要點亮，員工才能自己改。"}
              </p>
            </div>
            <div>
              <label className={labelCls}>附件上限 KB</label>
              <NumberInput
                className={inputCls}
                value={formEdits.attachmentLimitKb ?? String(storedFormParams.attachmentLimitKb ?? DEFAULT_ATTACHMENT_LIMIT_KB)}
                onChange={(event) => setFormEdits((prev) => ({ ...prev, attachmentLimitKb: event.target.value }))}
              />
              <p className="mt-1 text-xs text-gray-400">
                假單附件的大小上限；預設 {DEFAULT_ATTACHMENT_LIMIT_KB} KB（3 MB）。
              </p>
            </div>
          </div>
          <div className="mt-4">
            <PrimaryButton onClick={onSaveFormParameters}>儲存表單參數</PrimaryButton>
            <p className="mt-2 text-xs text-gray-500">存檔後立即生效。</p>
          </div>
          </>
          )}
        </Card>
      )}
    </>
  );
}

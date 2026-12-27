"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import type { ApiError } from "@/lib/api-client";
import { getLeaveTypes, getRuleConfig, saveRuleConfig, withoutStatutoryRules, type LeaveType, type RuleConfig, type RuleConfigResponse } from "@/lib/admin-api";
import { effectiveDateForMonth, getRuleConfigVersionsFull, ruleVersionInForce, scheduledVersions, type RuleConfigVersionFull } from "@/lib/rule-config-api";
import {
  annualAdvancedError,
  applyAnnualLeaveForm,
  applyOvertimeForm,
  applyPensionForm,
  changesByOthers,
  divisorChangeWarning,
  editedKeys,
  fieldLabel,
  fieldValueText,
  hasEdits,
  hydrateAnnualLeaveForm,
  hydrateOvertimeForm,
  hydratePensionForm,
  loadCard,
  pensionAdvancedError,
  refreshCard,
  type AnnualLeaveForm,
  type FormCard,
  type OvertimeParamsForm,
  type PensionForm,
} from "@/lib/rule-config-form";
import type { RuleCard } from "@/lib/rule-overview";
import { DEFAULT_EFFECTIVE, monthOf, thisMonth, type EffectiveChoice, type RuleSlot } from "./fields";

type SubmittedForms = { ot?: OvertimeParamsForm; pension?: PensionForm; annual?: AnnualLeaveForm };

/**
 * 規則參數頁的全部載入／存檔邏輯（2026-12-27 從 page.tsx 抽出，行為不變）：版本衝突、需重新載入、存檔成功但讀不回來時鎖住、
 * 跨月檢查、時薪除數警告、已排定版本提示、只寫改過的欄位。畫面元件只呼叫這裡回傳的函式。
 */
export function useRuleSettings() {
  const [ruleConfig, setRuleConfig] = useState<RuleConfigResponse | null>(null);
  // 每張規則卡記「目前填的」與「載入時的」，存檔只寫兩者不同的欄位（見 lib/rule-config-form）。
  const [ot, setOt] = useState<FormCard<OvertimeParamsForm> | null>(null);
  const [pension, setPension] = useState<FormCard<PensionForm> | null>(null);
  const [annual, setAnnual] = useState<FormCard<AnnualLeaveForm> | null>(null);
  /** 表單目前載入的是哪一個已排定的版本；null＝目前生效的內容。 */
  const [viewing, setViewing] = useState<RuleConfigVersionFull | null>(null);
  const [draft, setDraft] = useState("");
  /** 上次由系統帶入的 JSON；draft 與它相同＝使用者沒改過，存完其他卡片可以跟著更新。 */
  const [draftLoaded, setDraftLoaded] = useState("");
  /** JSON 編輯框裡是哪一版的內容。 */
  const [draftVersion, setDraftVersion] = useState<{ version: number; effectiveFrom: string | null } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [ruleVersions, setRuleVersions] = useState<RuleConfigVersionFull[] | null>(null);
  const [ruleVersionsError, setRuleVersionsError] = useState<string | null>(null);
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
  /** 假別主檔，連停用的一起（總覽要比對法定假別有沒有被停用）；undefined＝載入中、null＝讀取失敗。 */
  const [allLeaveTypes, setAllLeaveTypes] = useState<LeaveType[] | null | undefined>(undefined);
  /** 特休可以選的假別：只有使用中的。 */
  const leaveTypes = useMemo(() => allLeaveTypes?.filter((t) => !t.disabledAt) ?? null, [allLeaveTypes]);

  const scheduled = ruleVersions ? scheduledVersions(ruleVersions, `${shownMonth}-01`) : [];

  /** 第一次載入（或載入失敗後重試）。錯誤獨立存：切分頁、清訊息都不會清掉，直到真的載入成功。 */
  function loadAll() {
    setLoadError(null);
    fetchRules()
      .then(({ versions, current }) => {
        knownVersions.current = versions;
        setRuleConfig(current);
        loadDraft(current.config, current);
        loadForms(current.config);
      })
      .catch((err) => setLoadError(err instanceof Error ? err.message : "載入規則參數失敗"));
    getLeaveTypes(true)
      .then((res) => setAllLeaveTypes(res.leaveTypes))
      .catch(() => setAllLeaveTypes(null));
  }
  // eslint-disable-next-line react-hooks/exhaustive-deps -- 只在進頁面時載入一次
  useEffect(loadAll, []);

  /**
   * 版本歷史非關鍵路徑：拿不到就顯示錯誤字樣，不擋頁面其餘內容。
   * `?full=1` 每版附內容，存檔底稿與版本比對都要用；已排成新版在前、v0（系統預設）在最後。
   */
  async function reloadRuleVersions(): Promise<RuleConfigVersionFull[] | null> {
    try {
      const rows = await getRuleConfigVersionsFull();
      setRuleVersions(rows);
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
    const allCards = { ot, annual, pension };
    setEffective((prev) => {
      const next = { ...prev, [slot]: DEFAULT_EFFECTIVE };
      if (viewing) for (const k of ["ot", "annual", "pension"] as const) if (!allCards[k] || !hasEdits(allCards[k])) next[k] = DEFAULT_EFFECTIVE;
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
    if (adopted !== saved.version) return `已儲存第 ${saved.version} 版，但 ${month} 實際採用的是第 ${adopted} 版，請到「其他」分頁的「規則版本」確認`;
    const later = versions && scheduledVersions(versions, saved.effectiveFrom);
    return (
      (isNow ? `已儲存第 ${saved.version} 版，本月（${month}）整個月都會採用` : `已儲存第 ${saved.version} 版，${month} 起採用；在那之前照目前的版本，畫面顯示的也是目前生效的內容`) +
      (later && later.length > 0
        ? `。注意：${later.map((v) => `第 ${v.version} 版已排定 ${v.effectiveFrom!.slice(0, 7)} 起採用`).join("、")}，${later.length > 1 ? "這些版本都" : "那一版"}不含這次的修改，需要的話請再以${later.length > 1 ? "各" : "該"}月份存一次`
        : "")
    );
  }

  /**
   * 所有規則儲存共用；回傳有沒有真的存成功（存成功但讀不回最新內容也算成功，畫面會鎖住）。後端只收完整的一份規則：以「要採用那個月實際採用的版本」為底，由 `build` 產生新的一份（null＝不存）。
   * 底稿取自畫面載入的版本清單，並帶上當時的最大版號；期間有人存過，後端回 409，不會蓋掉別人的修改。
   */
  async function saveRules(slot: RuleSlot, build: (base: RuleConfigVersionFull & { config: RuleConfig }) => RuleConfig | null, submitted: SubmittedForms, failText: string): Promise<boolean> {
    if (savingRef.current) return false;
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
      if (!next) return false;
      const { date, after } = effectiveDateForMonth(ruleVersions, month);
      if (after && !window.confirm(`${month} 已有第 ${after.version} 版（生效日 ${after.effectiveFrom}）。要存成同一天，讓 ${month} 整個月改用這次的新版嗎？`)) {
        setError(`沒有儲存：${month} 仍採用第 ${after.version} 版。要改用新版，請再按一次儲存並按「確定」`);
        return false;
      }
      const res = await saveRuleConfig(next, { effectiveFrom: date, baseVersion: Math.max(0, ...ruleVersions.map((v) => v.version)) });
      // JSON 編輯框沒被改過才跟著更新；改到一半的內容不動。
      if (slot === "json" || draft === draftLoaded) loadDraft(next, res);
      await reloadAfterSave(slot, res, submitted);
      return true;
    } catch (err) {
      const code = (err as ApiError).code;
      if (code === "rule_config_changed" || code === "version_conflict") {
        setNeedReload(true);
        setError("沒有儲存：剛才有人改過，請重新載入。你填的內容會保留");
      } else {
        setError(err instanceof SyntaxError ? "內容不是正確的 JSON 格式，沒有儲存" : err instanceof Error ? err.message : failText);
      }
      return false;
    } finally {
      lockSaving(false);
    }
  }

  /** 原始 JSON 是整份取代：要取代的那一版不是編輯框裡這一版時先問。 */
  async function saveJson() {
    return saveRules(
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
    return saveRules(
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

  function patchPension(partial: Partial<PensionForm>) {
    setPension((prev) => prev && { ...prev, form: { ...prev.form, ...partial } });
  }

  function patchAnnual(partial: Partial<AnnualLeaveForm>) {
    setAnnual((prev) => prev && { ...prev, form: { ...prev.form, ...partial } });
  }

  /** 儲存一張卡裡改過的欄位（修改視窗一次只會改到其中一項）。 */
  async function saveCard(slot: RuleCard, editingAnnualType: boolean): Promise<boolean> {
    if (slot === "ot") return ot ? saveRuleCard("ot", (base) => applyOvertimeForm(base, ot), { ot: ot.form }, "儲存失敗") : false;
    if (slot === "pension") return pension ? saveRuleCard("pension", (base) => applyPensionForm(base, pension), { pension: pension.form }, "儲存失敗") : false;
    if (!annual) return false;
    if (!leaveTypes) {
      setMessage(null);
      setError("沒有儲存：假別清單沒有讀到，無法確認特休對應的假別。請重新整理頁面再試");
      return false;
    }
    if (!leaveTypes.some((type) => type.code === annual.form.typeCode)) {
      setMessage(null);
      setError(editingAnnualType ? "請從清單選擇有效的特休假別" : "沒有儲存：特休對應的假別已經不存在。請先改「特休對應的假別」那一列，再改這一項");
      return false;
    }
    return saveRuleCard("annual", (base) => applyAnnualLeaveForm(base, annual), { annual: annual.form }, "儲存失敗");
  }

  const cards = { ot, annual, pension };
  const isDirty = (slot: RuleCard) => !!cards[slot] && hasEdits(cards[slot]);

  /** 放棄這張卡還沒存的修改：換回目前顯示的那一版內容，採用月份也回到預設。 */
  function discardCard(slot: RuleCard) {
    const config = viewing?.config ?? ruleConfig?.config;
    if (!config) return;
    if (slot === "ot") setOt(loadCard(hydrateOvertimeForm(config)));
    else if (slot === "pension") setPension(loadCard(hydratePensionForm(config)));
    else setAnnual(loadCard(hydrateAnnualLeaveForm(config)));
    setConflicts([]);
    const month = viewing?.effectiveFrom?.slice(0, 7);
    setEffective((prev) => ({ ...prev, [slot]: month ? { mode: "custom", month } : DEFAULT_EFFECTIVE }));
  }

  function clearFeedback() {
    setError(null);
    setMessage(null);
  }

  const annualProblem =
    annual && editedKeys(annual).some((k) => k !== "basis" && k !== "typeCode") ? annualAdvancedError(annual.form) : null;
  const pensionProblem = pension && editedKeys(pension).some((k) => k !== "selfContribBase") ? pensionAdvancedError(pension.form) : null;

  return {
    ruleConfig,
    /** 畫面上看的是哪一版的內容：已排定的那一版，或目前生效的。 */
    shownConfig: viewing?.config ?? ruleConfig?.config ?? null,
    viewing,
    scheduled,
    viewVersionForms,
    ot,
    pension,
    annual,
    patchOt,
    patchPension,
    patchAnnual,
    annualProblem,
    pensionProblem,
    isDirty,
    discardCard,
    saveCard,
    effective,
    setEffective: (slot: RuleSlot, next: EffectiveChoice) => setEffective((prev) => ({ ...prev, [slot]: next })),
    shownMonth,
    allLeaveTypes,
    leaveTypes,
    ruleVersions,
    ruleVersionsError,
    draft,
    setDraft,
    draftVersion,
    saveJson,
    saving,
    locked,
    needReload,
    reloadKeepingEdits,
    conflicts,
    error,
    message,
    clearFeedback,
    loadError,
    loadAll,
  };
}

export type RuleSettings = ReturnType<typeof useRuleSettings>;

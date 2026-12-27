"use client";

/**
 * 員工資料頁的「薪資與勞健保」區（2026-11-09 自月結發薪搬來；2026-12-27 由獨立分頁併入員工資料，儲存鈕共用頁面底部那顆）：原 /admin/payroll「員工薪資保險資料」卡整張搬過來——
 * 計薪方式、本薪／日薪／時薪、勞健保投保級距、勞退自提率與月提繳工資、固定津貼、健保眷屬、所得稅扶養親屬。
 * 只給 HR／平台管理員（員工內頁的 canManage）；API 端守門不變。
 */
import { Fragment, useCallback, useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from "react";
import { MoneyInput } from "@/components/MoneyInput";
import { BottomSheet, Button, Card, ConfirmDialog, ErrorText } from "@/components/admin-ui";
import {
  getSalaryStructure,
  putSalaryStructure,
  getTaxDependents,
  addTaxDependent,
  deleteTaxDependent,
  type TaxDependent,
} from "@/lib/admin-api";
import { buildTaxDependentBody, dependentErrorMessage } from "@/lib/payroll-dependents";
import { pensionWageHintText, pensionWageInputCheck, type FixedAllowanceSummary } from "@/lib/fixed-allowances-api";
import { FixedAllowancesCard } from "../../payroll/_components/FixedAllowancesCard";
import { salaryFormChanges, todayDateKey, type SalaryFormValues } from "@/lib/salary-history";
import { SalaryHistorySection } from "./SalaryHistorySection";
import { SalaryRaiseSection } from "./SalaryRaiseSection";
import { NhiDependentsCard, type NhiCardControl } from "./NhiDependentsCard";
import { nhiPerPerson } from "@/lib/nhi-dependents-count";
import { dangerLinkCls, Disclosure, formBoxCls, LinkButton, ListRow } from "./payroll-ui";
import { taxDependentsHeadline } from "@/lib/payroll-panel-text";
import { apiErrorMessage } from "@/lib/api-client";
import { salaryFormError, wageFieldsChanged, type WageFormValues } from "@/lib/salary-completeness";
import {
  advancedFilledCount,
  buildSalaryPutBody,
  premiumOverrideError,
  insuredBasisNote,
  isSalaryNotSet,
  residualHourlyWageNote,
  residualHoursNote,
  salaryFieldLayout,
  salaryFormFromStructure,
  type SalaryField,
  type SalaryFormState,
} from "@/lib/salary-form";
import { hasValue } from "@/lib/visible-columns";

const inputCls =
  "w-full rounded-md border border-gray-300 bg-white px-3 py-2 text-sm focus:border-gray-400 focus:outline-none";
const labelCls = "mb-1 block text-xs font-medium text-gray-500";

/** 系統沒有留職停薪狀態：整月留停且退保的人靠投保薪資設 0。 */
export function InsuredLeaveHint() {
  return (
    <p className="text-xs text-gray-500 sm:col-span-2">
      整月留職停薪且已退保的人，請把勞保、健保都設為 0（勾「不在本公司投保」）；復職後取消勾選、清空，就會恢復自動計算。
    </p>
  );
}

/** 投保薪資欄：空白＝自動、勾「不在本公司投保」＝0、有值＝申報值。 */
function InsuredSalaryField({
  id,
  label,
  value,
  auto,
  onChange,
}: {
  id: string;
  label: string;
  value: string;
  auto: number | null | undefined;
  onChange: (v: string) => void;
}) {
  const notInsured = value.trim() !== "" && Number(value) === 0;
  return (
    <div>
      <label className={labelCls}>{label}</label>
      <MoneyInput
        className={inputCls}
        value={notInsured ? "" : value}
        disabled={notInsured}
        placeholder={notInsured ? "不在本公司投保" : auto != null ? `自動：${auto.toLocaleString("zh-TW")}` : ""}
        onValueChange={onChange}
        data-testid={id}
      />
      <label className="mt-1 flex items-center gap-2 text-xs text-gray-600">
        <input type="checkbox" checked={notInsured} onChange={(e) => onChange(e.target.checked ? "0" : "")} data-testid={`${id}-none`} />
        不在本公司投保（不扣）
      </label>
    </div>
  );
}

/** 頁面底部「儲存」「取消」操作薪資區用的把手（薪資區自己沒有儲存鈕）。 */
export interface SalaryPanelControl {
  /** 存薪資；本薪或投保有變會先跳出生效日視窗。回傳錯誤訊息，沒有錯誤（含等著填生效日）回 null。 */
  submit: () => Promise<string | null>;
  /** 放棄修改，重讀已存的資料。 */
  reset: () => void;
}

const EMPTY_FORM: SalaryFormState = {
  method: "monthly",
  baseSalary: "",
  dailyWage: "",
  hourlyWage: "",
  agreedHoursPerWeek: "",
  laborGrade: "",
  healthGrade: "",
  pensionPct: "",
  pensionWage: "",
  pensionNewSystem: true,
  laborPremium: "",
  healthPremium: "",
  premiumReason: "",
};

const sameForm = (a: SalaryFormState, b: SalaryFormState) =>
  (Object.keys(EMPTY_FORM) as (keyof SalaryFormState)[]).every((key) => a[key] === b[key]);

export function EmployeePayrollPanel({
  employeeId,
  employerPays = false,
  control,
  onDirtyChange,
}: {
  employeeId: string;
  /** 勞健保自付額由公司負擔（個人功能）。 */
  employerPays?: boolean;
  control?: { current: SalaryPanelControl | null };
  onDirtyChange?: (dirty: boolean) => void;
}) {
  const empId = employeeId;

  // 員工薪資保險資料
  const [method, setMethod] = useState<"monthly" | "by_attendance_days" | "hourly">("monthly");
  const [baseSalary, setBaseSalary] = useState("");
  const [dailyWage, setDailyWage] = useState("");
  const [hourlyWage, setHourlyWage] = useState("");
  // 約定每週工時：時薪制用它算每日應到時數（週工時 ÷ 5）與自動投保基數，兼職的法定假別額度也按它的比例算。
  const [agreedHoursPerWeek, setAgreedHoursPerWeek] = useState("");
  const [laborGrade, setLaborGrade] = useState("");
  const [healthGrade, setHealthGrade] = useState("");
  // 畫面用「%」(0–6)，API 用比例 (0–0.06)
  const [pensionPct, setPensionPct] = useState("");
  // 2026-11-08 勞退月提繳工資（空白＝依分級表自動算）／適用勞退新制。loaded* 是讀進來的值：沒改就不送，
  // migration 0086 還沒套用的環境存薪資資料才不會被 409 擋下。
  const [pensionWage, setPensionWage] = useState("");
  const [pensionNewSystem, setPensionNewSystem] = useState(true);
  // 手填每月勞健保自付額（I-14）：空白＝系統計算。
  const [laborPremium, setLaborPremium] = useState("");
  const [healthPremium, setHealthPremium] = useState("");
  const [premiumReason, setPremiumReason] = useState("");
  const [loadedPension, setLoadedPension] = useState<{ wage: string; newSystem: boolean }>({ wage: "", newSystem: true });
  const [allowanceSummary, setAllowanceSummary] = useState<FixedAllowanceSummary | null>(null);
  const [allowanceReloadKey, setAllowanceReloadKey] = useState(0);
  const [salaryMsg, setSalaryMsg] = useState<string | null>(null);
  /** 薪資結構讀好了沒。只有 ready 才能存：讀取失敗不能當成「還沒設定」，否則會用空白蓋掉原本的薪資。 */
  const [loadState, setLoadState] = useState<"loading" | "ready" | "error">("loading");
  const [loadError, setLoadError] = useState<string | null>(null);
  // 2026-11-10 調薪／投保調整歷程：讀進來的本薪與投保三項（存檔前比對，有變就先問生效日與原因）。
  const [loadedValues, setLoadedValues] = useState<SalaryFormValues>({ baseSalary: "", laborGrade: "", healthGrade: "", pensionWage: "" });
  /** 載入時的計薪方式＋三個薪資欄位；null＝還沒有薪資結構（新建）。沒改就不送這四欄、不檢查完整度。 */
  const [loadedWage, setLoadedWage] = useState<WageFormValues | null>(null);
  const [changePrompt, setChangePrompt] = useState<{ base: boolean; insured: boolean } | null>(null);
  const [changeDate, setChangeDate] = useState("");
  const [changeReason, setChangeReason] = useState("");
  const [changeNote, setChangeNote] = useState("");
  const [changeError, setChangeError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  /** 剛讀進來的整份表單：決定哪些「這個計薪方式用不到」的欄位因為有值仍要顯示。 */
  const [loadedForm, setLoadedForm] = useState<SalaryFormState | null>(null);
  /** 已存的內容：和畫面不同＝有未儲存的修改。 */
  const [savedForm, setSavedForm] = useState<SalaryFormState>(EMPTY_FORM);
  // 「進階」：讀進來有已填的值、或切換計薪方式後有值被移進來 → 自動展開；只會自動開、不會自動收。
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const advancedId = useId();
  /** 等著確認刪除的扶養親屬。 */
  const [taxToDelete, setTaxToDelete] = useState<TaxDependent | null>(null);
  const [taxDeleting, setTaxDeleting] = useState(false);
  const [taxListError, setTaxListError] = useState<string | null>(null);
  const [historyReloadKey, setHistoryReloadKey] = useState(0);
  // 投保薪資留空時，API 回目前依法定級距會用的投保薪資。
  const [insuredHint, setInsuredHint] = useState<string | null>(null);
  const [taxDeps, setTaxDeps] = useState<TaxDependent[]>([]);
  const [taxName, setTaxName] = useState("");
  const [taxRelationship, setTaxRelationship] = useState("");
  const [taxIdNumber, setTaxIdNumber] = useState("");
  const [taxBirthYear, setTaxBirthYear] = useState("");
  // 「＋ 新增」子表單預設收起（比照員工詳細資料的學歷／證照）。收合只是 hidden、不卸載，
  // 填到一半的欄位會保留；送出成功後照舊清空欄位但維持展開，方便連續新增。
  const [showTaxForm, setShowTaxForm] = useState(false);
  // 兩個子表單各自的送出狀態與錯誤：錯誤顯示在各自面板裡（姓名空白的提示也走這裡）。改任何欄位、重新送出、
  // 換員工時清掉；送出中停用按鈕防連點。失敗時欄位原樣保留，方便修正後重送。
  const [taxSubmitting, setTaxSubmitting] = useState(false);
  const [taxError, setTaxError] = useState<string | null>(null);
  const taxPanelId = useId();
  const nhiControl = useRef<NhiCardControl | null>(null);
  const [nhiPending, setNhiPending] = useState(false);

  /** 扶養親屬只重讀自己：重讀整份薪資會蓋掉上面還沒儲存的修改。 */
  const loadTaxDeps = useCallback(async (id: string) => {
    try {
      setTaxDeps((await getTaxDependents(id))["income-tax-dependents"]);
    } catch {
      /* 只存查，讀不到就先留白 */
    }
  }, []);

  const loadEmployee = useCallback(async (id: string) => {
    setSalaryMsg(null);
    setInsuredHint(null);
    setTaxDeps([]);
    setLoadState("loading");
    setLoadError(null);
    if (!id) return;
    try {
      const { salary } = await getSalaryStructure(id);
      // 2026-11-17：一律先轉成表單字串（PostgREST numeric 可能回數字，直接放進 state 會讓存檔比對 .trim() 丟錯、按了沒反應）。
      const f = salaryFormFromStructure(salary);
      setLoadedForm(f);
      setSavedForm(f);
      setAdvancedOpen(advancedFilledCount(f) > 0);
      setMethod(f.method);
      setBaseSalary(f.baseSalary);
      setDailyWage(f.dailyWage);
      setHourlyWage(f.hourlyWage);
      setAgreedHoursPerWeek(f.agreedHoursPerWeek);
      setLaborGrade(f.laborGrade);
      setHealthGrade(f.healthGrade);
      setPensionPct(f.pensionPct);
      setPensionWage(f.pensionWage);
      setPensionNewSystem(f.pensionNewSystem);
      setLaborPremium(f.laborPremium ?? "");
      setHealthPremium(f.healthPremium ?? "");
      setPremiumReason(f.premiumReason ?? "");
      setLoadedPension({ wage: f.pensionWage, newSystem: f.pensionNewSystem });
      setLoadedWage({ method: f.method, baseSalary: f.baseSalary, dailyWage: f.dailyWage, hourlyWage: f.hourlyWage });
      setLoadedValues({ baseSalary: f.baseSalary, laborGrade: f.laborGrade, healthGrade: f.healthGrade, pensionWage: f.pensionWage });
      setLoadState("ready");
    } catch (err) {
      // 只有 404＝確定還沒設定過薪資 → 空白表單；其他錯誤一律當成「沒讀到」。
      const noData = isSalaryNotSet(err);
      setLoadState(noData ? "ready" : "error");
      setLoadError(noData ? null : apiErrorMessage(err, "請稍後再試"));
      setChangePrompt(null);
      setLoadedForm(null);
      setSavedForm(EMPTY_FORM);
      setAdvancedOpen(false);
      setMethod("monthly");
      setBaseSalary("");
      setDailyWage("");
      setHourlyWage("");
      setAgreedHoursPerWeek("");
      setLaborGrade("");
      setHealthGrade("");
      setPensionPct("");
      setPensionWage("");
      setPensionNewSystem(true);
      setLaborPremium("");
      setHealthPremium("");
      setPremiumReason("");
      setLoadedPension({ wage: "", newSystem: true });
      setLoadedWage(null);
      setLoadedValues({ baseSalary: "", laborGrade: "", healthGrade: "", pensionWage: "" });
    }
    await loadTaxDeps(id);
  }, [loadTaxDeps]);

  /** 底部「儲存」按下來走這裡；回傳要顯示的錯誤。 */
  async function submitFromPage(): Promise<string | null> {
    if (!empId || saving) return null;
    setSalaryMsg(null);
    setInsuredHint(null);
    try {
      // 填到一半的眷屬一起存；眷屬沒存成不擋薪資，錯誤一起回報。
      const nhiFailed = nhiPending ? ((await nhiControl.current?.submit()) ?? null) : null;
      const failed = formDirty ? await submitSalaryForm() : null;
      return [nhiFailed && `眷屬沒有存成：${nhiFailed}`, failed && `薪資沒有存成：${failed}`].filter(Boolean).join("；") || null;
    } catch (err) {
      const msg = `儲存失敗：${err instanceof Error ? err.message : String(err)}`;
      setSalaryMsg(msg);
      return msg;
    }
  }

  async function submitSalaryForm(): Promise<string | null> {
    // 2026-11-17：月薪制本薪 > 0、時薪制時薪 > 0、按出勤天數制日薪 > 0 且有時薪／本薪基準（API 也會擋）。
    // 計薪方式與三個薪資欄位都沒改（例如舊資料不完整、這次只改勞健保／工時／勞退）→ 不檢查、也不送這四欄。
    const wageError = wageFieldsChanged(loadedWage, { method, baseSalary, dailyWage, hourlyWage })
      ? salaryFormError({ method, baseSalary, dailyWage, hourlyWage })
      : null;
    if (wageError) {
      setSalaryMsg(wageError);
      return wageError;
    }
    const wageCheck = pensionWageInputCheck(pensionWage, allowanceSummary?.pension?.levels);
    if (wageCheck.error) {
      setSalaryMsg(wageCheck.error);
      setAdvancedOpen(true);
      return wageCheck.error;
    }
    const premiumError = premiumOverrideError({ labor: laborPremium, health: healthPremium, reason: premiumReason });
    if (premiumError) {
      setSalaryMsg(premiumError);
      setAdvancedOpen(true);
      return premiumError;
    }
    // 本薪或投保三項有變 → 先問生效日（預設今天）與原因，確認後才存（存檔時 API 寫一筆調薪／投保調整紀錄）。
    const changes = salaryFormChanges(loadedValues, { baseSalary, laborGrade, healthGrade, pensionWage: pensionWage.trim() });
    if (changes.base || changes.insured) {
      setChangeDate(todayDateKey());
      setChangeReason("");
      setChangeNote("");
      setChangeError(null);
      setChangePrompt(changes);
      return null;
    }
    return saveSalary();
  }

  async function onConfirmChange() {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(changeDate)) {
      setChangeError("請填生效日");
      return;
    }
    const failed = await saveSalary({ effectiveDate: changeDate, reason: changeReason.trim() || null, note: changeNote.trim() || null });
    if (failed === null) setChangePrompt(null);
  }

  /** 成功回 null，失敗回錯誤訊息。 */
  async function saveSalary(change?: { effectiveDate: string; reason: string | null; note: string | null }): Promise<string | null> {
    if (!empId || loadState !== "ready") return "薪資資料還沒讀到，請稍後再試";
    setSaving(true);
    try {
      // 投保薪資：空白＝自動（每月依法定級距算）、0＝不在本公司投保、有值＝申報值。
      const res = await putSalaryStructure(
        empId,
        buildSalaryPutBody(
          form,
          { wage: loadedWage, pension: loadedPension, insured: { labor: loadedValues.laborGrade, health: loadedValues.healthGrade }, premium: { labor: savedForm.laborPremium ?? "", health: savedForm.healthPremium ?? "", reason: savedForm.premiumReason ?? "" } },
          change,
        ),
      );
      setSavedForm(form);
      setLoadedPension({ wage: pensionWage.trim(), newSystem: pensionNewSystem });
      setLoadedWage({ method, baseSalary, dailyWage, hourlyWage });
      setAllowanceReloadKey((n) => n + 1);
      setHistoryReloadKey((n) => n + 1);
      const warn = res.history?.warnings?.length ? `（${res.history.warnings.join(" ")}）` : "";
      setSalaryMsg(`已儲存${warn}`);
      setLoadedValues({ baseSalary, laborGrade, healthGrade, pensionWage: pensionWage.trim() });
      const s = res.insuredSuggested;
      if (s) {
        const parts = [
          ...(laborGrade.trim() === "" ? [`勞保 ${s.labor.toLocaleString("zh-TW")}`] : []),
          ...(healthGrade.trim() === "" ? [`健保 ${s.health.toLocaleString("zh-TW")}`] : []),
        ];
        setInsuredHint(
          `投保薪資依法定級距（${s.effectiveFrom} 生效）自動計算：投保基數 ${s.base.toLocaleString("zh-TW")}　${parts.join("　")}。級距更新時會自動跟著換。`,
        );
      }
      return null;
    } catch (err) {
      // API 的中文訊息（例如「月薪制的本薪必須大於 0」）優先，不顯示「[400] base_salary_required」。
      const msg = apiErrorMessage(err, "儲存失敗");
      setSalaryMsg(msg);
      if (change) setChangeError(msg);
      return msg;
    } finally {
      setSaving(false);
    }
  }

  async function onAddTax(e: FormEvent) {
    e.preventDefault();
    if (!empId || taxSubmitting) return;
    const built = buildTaxDependentBody(empId, {
      name: taxName,
      relationship: taxRelationship,
      idNumber: taxIdNumber,
      birthYear: taxBirthYear,
    });
    if (!built.ok) {
      setTaxError(built.error);
      return;
    }
    setTaxError(null);
    setTaxSubmitting(true);
    try {
      await addTaxDependent(built.body);
    } catch (err) {
      setTaxError(dependentErrorMessage(err, "新增扶養親屬"));
      setShowTaxForm(true);
      setTaxSubmitting(false);
      return;
    }
    setTaxName("");
    setTaxRelationship("");
    setTaxIdNumber("");
    setTaxBirthYear("");
    await loadTaxDeps(empId);
    setTaxSubmitting(false);
  }

  useEffect(() => {
    // 換員工時清掉上一位的新增錯誤。
    setTaxError(null);
    void loadEmployee(empId);
  }, [empId, loadEmployee]);

  const form: SalaryFormState = {
    method,
    baseSalary,
    dailyWage,
    hourlyWage,
    agreedHoursPerWeek,
    laborGrade,
    healthGrade,
    pensionPct,
    pensionWage,
    pensionNewSystem,
    laborPremium,
    healthPremium,
    premiumReason,
  };
  const formDirty = loadState === "ready" && !sameForm(form, savedForm);
  const dirty = formDirty || nhiPending;
  useEffect(() => void onDirtyChange?.(dirty), [dirty, onDirtyChange]);
  useEffect(() => {
    if (!control) return;
    control.current = {
      submit: submitFromPage,
      reset: () => {
        nhiControl.current?.reset();
        if (formDirty) void loadEmployee(empId);
      },
    };
    return () => {
      control.current = null;
    };
  });
  const layout = salaryFieldLayout(form, loadedForm);
  const advancedFilled = advancedFilledCount(form);
  const basisNote = insuredBasisNote(form);
  // 還沒設定過薪資的空白月薪表單不先跳警告（本薪沒填本來就不能存）。
  const showBasisNote = basisNote !== null && (loadedForm !== null || method !== "monthly");
  const hoursNote = residualHoursNote(form);
  const hourlyNote = residualHourlyWageNote(form);

  function onChangeMethod(next: SalaryFormState["method"]) {
    setMethod(next);
    // 換計薪方式不清任何欄位；用不到但有值的欄位移到「進階」並展開，讓人看得到。
    if (advancedFilledCount({ ...form, method: next }) > 0) setAdvancedOpen(true);
  }

  async function onConfirmDeleteTax() {
    if (!taxToDelete) return;
    setTaxDeleting(true);
    try {
      await deleteTaxDependent(taxToDelete.id);
      await loadTaxDeps(empId);
    } catch (err) {
      setTaxListError(dependentErrorMessage(err, "刪除扶養親屬"));
    } finally {
      setTaxDeleting(false);
      setTaxToDelete(null);
    }
  }

  const unused = "（目前計薪方式用不到，保留原值）";
  const salaryField: Record<SalaryField, () => ReactNode> = {
    baseSalary: () => (
      <div>
        <label className={labelCls}>
          {method === "by_attendance_days"
            ? "本薪（月；勞健保自動投保的基數，也是時薪留空時的加班費基準）"
            : `本薪（月）${method === "hourly" ? unused : ""}`}
        </label>
        <MoneyInput className={inputCls} value={baseSalary} onValueChange={(v) => setBaseSalary(v)} />
      </div>
    ),
    dailyWage: () => (
      <div>
        <label className={labelCls}>日薪{method === "by_attendance_days" ? "" : unused}</label>
        <MoneyInput allowDecimal className={inputCls} value={dailyWage} onValueChange={(v) => setDailyWage(v)} />
      </div>
    ),
    hourlyWage: () => (
      <div>
        <label className={labelCls}>{method === "hourly" ? "時薪（本俸＋加班費基準）" : "時薪（加班費基準；0／留空＝依本薪自動換算）"}</label>
        <MoneyInput allowDecimal className={inputCls} value={hourlyWage} onValueChange={(v) => setHourlyWage(v)} />
        {hourlyNote && <p className="mt-1 text-xs text-amber-700" data-testid="residual-hourly-wage">{hourlyNote}</p>}
      </div>
    ),
    agreedHoursPerWeek: () => (
      <div>
        <label className={labelCls}>約定每週工時（小時）</label>
        <input
          type="number"
          min={0}
          step="any"
          className={inputCls}
          value={agreedHoursPerWeek}
          onChange={(e) => setAgreedHoursPerWeek(e.target.value)}
        />
        {hoursNote && <p className="mt-1 text-xs text-amber-700" data-testid="residual-hours">{hoursNote}</p>}
      </div>
    ),
    laborGrade: () => (
      <InsuredSalaryField
        id="labor-insured"
        label="勞保投保薪資（留空＝依法定級距自動算）"
        value={laborGrade}
        auto={allowanceSummary?.pension?.autoLaborInsured}
        onChange={setLaborGrade}
      />
    ),
    healthGrade: () => (
      <>
        <InsuredSalaryField
          id="health-insured"
          label="健保投保金額（留空＝依法定級距自動算）"
          value={healthGrade}
          auto={allowanceSummary?.pension?.autoHealthInsured}
          onChange={setHealthGrade}
        />
        <InsuredLeaveHint />
      </>
    ),
    pensionWage: () => (
      <div>
        <label className={labelCls}>勞退月提繳工資（留空＝依分級表自動算）</label>
        <MoneyInput
          className={inputCls}
          value={pensionWage}
          disabled={!pensionNewSystem}
          placeholder={allowanceSummary?.pension?.autoWage != null ? `自動：${allowanceSummary.pension.autoWage}` : ""}
          onValueChange={(v) => setPensionWage(v)}
          data-testid="pension-wage"
        />
      </div>
    ),
    pensionNewSystem: () => (
      <label className="flex items-center gap-2 self-end pb-2 text-sm text-gray-600">
        <input type="checkbox" checked={pensionNewSystem} onChange={(e) => setPensionNewSystem(e.target.checked)} data-testid="pension-new-system" />
        適用勞退新制（取消＝雇主提撥與自提都為 0）
      </label>
    ),
  };
  const pensionHint = pensionWageHintText(
    allowanceSummary?.pension ? { ...allowanceSummary.pension, newSystem: pensionNewSystem } : null,
    pensionWage,
  );

  const taxStatusLabel = (status: TaxDependent["support_status"]) => (status === "claimed" ? "扶養中" : status);

  return (
    <Card>
      <h2 className="mb-4 text-base font-semibold text-gray-900">薪資與勞健保</h2>
      <>
        {loadState === "error" && (
          <div className="space-y-2" data-testid="salary-load-error">
            <ErrorText>讀不到這位員工的薪資資料，不代表還沒設定；為避免蓋掉原本的資料，先不開放編輯。（{loadError}）</ErrorText>
            <Button type="button" onClick={() => void loadEmployee(empId)}>重試</Button>
          </div>
        )}
        <div className="space-y-3" hidden={loadState === "error"}>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div>
              <label className={labelCls}>計薪方式</label>
              <select
                className={inputCls}
                value={method}
                onChange={(e) => onChangeMethod(e.target.value as SalaryFormState["method"])}
              >
                <option value="monthly">月薪</option>
                <option value="by_attendance_days">按出勤天數</option>
                <option value="hourly">時薪制</option>
              </select>
            </div>
            {layout.main.map((f) => (
              <Fragment key={f}>{salaryField[f]()}</Fragment>
            ))}
            <div>
              <label className={labelCls}>勞退自提率（%，0–6）</label>
              <input type="number" min={0} max={6} step={0.5} className={inputCls} value={pensionPct} onChange={(e) => setPensionPct(e.target.value)} />
            </div>
          </div>
          <div data-testid="salary-advanced">
            <button
              type="button"
              className="text-sm text-gray-700 hover:underline"
              aria-expanded={advancedOpen}
              aria-controls={advancedId}
              onClick={() => setAdvancedOpen((v) => !v)}
            >
              進階：勞健保投保薪資與手填金額、勞退月提繳（{advancedFilled > 0 ? `已填 ${advancedFilled} 項` : showBasisNote ? "都留空，但目前算不出投保薪資" : "都留空，系統自動計算"}）
              <span aria-hidden="true"> {advancedOpen ? "▾" : "▸"}</span>
            </button>
            <div id={advancedId} hidden={!advancedOpen}>
              <div className="mt-2 grid grid-cols-1 gap-3 sm:grid-cols-3">
                {layout.advanced.map((f) => (
                  <Fragment key={f}>{salaryField[f]()}</Fragment>
                ))}
              </div>
              <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-3" data-testid="premium-override">
                <div>
                  <label className={labelCls}>手填每月勞保自付額（留空＝系統計算）</label>
                  <MoneyInput className={inputCls} value={laborPremium} onValueChange={setLaborPremium} />
                </div>
                <div>
                  <label className={labelCls}>手填每月健保自付額，含眷屬（留空＝系統計算）</label>
                  <MoneyInput className={inputCls} value={healthPremium} onValueChange={setHealthPremium} />
                </div>
                {(laborPremium.trim() !== "" || healthPremium.trim() !== "") && (
                  <div>
                    <label className={labelCls}>手填原因（必填，會留下修改紀錄）</label>
                    <input className={inputCls} maxLength={500} value={premiumReason} onChange={(e) => setPremiumReason(e.target.value)} placeholder="例：依健保署繳款單" />
                  </div>
                )}
              </div>
              {pensionHint && <p className="mt-2 text-xs text-gray-500">{pensionHint} 雇主提撥與勞工自提都以此為基數。</p>}
            </div>
          </div>
          {showBasisNote && (
            <p className="rounded-md bg-amber-50 px-3 py-2 text-xs text-amber-800" role="status" data-testid="insured-basis-note">
              {basisNote}
            </p>
          )}
          {(() => {
            const w = pensionWageInputCheck(pensionWage, allowanceSummary?.pension?.levels);
            const text = w.error ?? w.warning;
            return text ? (
              <p className={`rounded-md px-3 py-2 text-xs ${w.error ? "bg-rose-50 text-rose-800" : "bg-amber-50 text-amber-800"}`} data-testid="pension-wage-level-hint">
                {text}
              </p>
            ) : null;
          })()}
          {allowanceSummary?.pension?.nationalityHint && (
            <p className="rounded-md bg-amber-50 px-3 py-2 text-xs text-amber-800" data-testid="pension-nationality-hint">
              {allowanceSummary.pension.nationalityHint}
            </p>
          )}
          <div className="flex flex-wrap items-center gap-3">
            {salaryMsg && (
              <span
                role={salaryMsg.startsWith("已儲存") ? "status" : "alert"}
                className={`text-sm ${salaryMsg.startsWith("已儲存") ? "text-green-600" : "text-red-600"}`}
                data-testid="salary-save-msg"
              >
                {salaryMsg}
              </span>
            )}
          </div>
          {insuredHint && (
            <p className="rounded-md bg-sky-50 px-3 py-2 text-xs text-sky-800">{insuredHint}</p>
          )}
        </div>

        <BottomSheet
          open={changePrompt !== null}
          onClose={() => (saving ? undefined : setChangePrompt(null))}
          title={changePrompt?.base && changePrompt?.insured ? "本薪與投保薪資有變動" : changePrompt?.base ? "本薪有變動" : "投保薪資有變動"}
        >
          <div className="space-y-3" data-testid="salary-change-dialog">
            <p className="text-sm text-gray-600">
              存檔後會寫一筆{changePrompt?.base ? "「調薪紀錄」" : ""}
              {changePrompt?.base && changePrompt?.insured ? "與" : ""}
              {changePrompt?.insured ? "「勞健保調整紀錄」" : ""}
              ，請填生效日。只是紀錄，不影響薪資計算。
            </p>
            <div>
              <label className={labelCls}>生效日</label>
              <input type="date" className={inputCls} value={changeDate} onChange={(e) => { setChangeDate(e.target.value); setChangeError(null); }} data-testid="salary-change-date" />
            </div>
            {changePrompt?.base && (
              <div>
                <label className={labelCls}>調薪原因（選填）</label>
                <input className={inputCls} maxLength={500} value={changeReason} onChange={(e) => setChangeReason(e.target.value)} placeholder="例：年度調薪、職務調整" />
              </div>
            )}
            {changePrompt?.insured && (
              <div>
                <label className={labelCls}>投保調整原因／備註（選填）</label>
                <input className={inputCls} maxLength={500} value={changeNote} onChange={(e) => setChangeNote(e.target.value)} placeholder="例：投保薪資調整" />
              </div>
            )}
            {changeError && <ErrorText>{changeError}</ErrorText>}
            <div className="grid grid-cols-2 gap-3 pt-2">
              <Button variant="secondary" type="button" onClick={() => setChangePrompt(null)} disabled={saving}>
                取消
              </Button>
              <Button type="button" onClick={() => void onConfirmChange()} loading={saving}>
                儲存
              </Button>
            </div>
          </div>
        </BottomSheet>

        {/* 2026-11-17 下半部精簡：每區一行，有資料／點開才展開（payroll-ui.tsx）。 */}
        <div className="mt-6 divide-y divide-gray-100 border-t border-gray-100">
          <NhiDependentsCard
            key={`nhi-${empId}`}
            employeeId={empId}
            perPerson={
              loadState !== "ready" || (healthGrade.trim() === "" && !allowanceSummary)
                ? undefined
                : nhiPerPerson(healthGrade, allowanceSummary?.pension?.autoHealthInsured, todayDateKey().slice(0, 7))
            }
            premiumNote={
              healthGrade.trim() === "" && (baseSalary !== savedForm.baseSalary || hourlyWage !== savedForm.hourlyWage || method !== savedForm.method)
                ? "薪資改了還沒儲存，存檔後會更新。"
                : null
            }
            control={nhiControl}
            onPendingChange={setNhiPending}
            employerPays={employerPays}
          />

          {/* 2026-11-08 員工固定津貼：每月執行薪資時自動帶入；合計提示用上方表單目前的本薪與勞保級距。 */}
          <FixedAllowancesCard
            employeeId={empId}
            baseSalary={baseSalary}
            laborGrade={laborGrade}
            onSummary={setAllowanceSummary}
            reloadKey={allowanceReloadKey}
          />

          {/* 2026-11-17 調薪中：新本薪先發、勞健保照舊級距扣，政府端調整完成後按「調薪完成」。 */}
          <SalaryRaiseSection
            employeeId={empId}
            method={loadedWage?.method ?? method}
            currentBase={loadedValues.baseSalary}
            onChanged={() => {
              void loadEmployee(empId);
              setAllowanceReloadKey((n) => n + 1);
              setHistoryReloadKey((n) => n + 1);
            }}
          />

          {/* 2026-11-10 調薪歷程＋勞健保調整歷程 → 合併成可收合的「歷程紀錄」 */}
          <SalaryHistorySection employeeId={empId} reloadKey={historyReloadKey} />

          {/* 所得稅扶養親屬：收合成一行，新增在展開後。只存查：薪資扣繳不讀這份名單。 */}
          <section className="py-3" data-testid="tax-dependents">
            <Disclosure
              key={`tax-${empId}`}
              title={taxDependentsHeadline(taxDeps.length)}
              actions={
                <LinkButton onClick={() => setShowTaxForm((open) => !open)} aria-expanded={showTaxForm} aria-controls={taxPanelId}>
                  {showTaxForm ? "收合" : "＋新增"}
                </LinkButton>
              }
            >
              <div id={taxPanelId} hidden={!showTaxForm}>
                <form onSubmit={onAddTax} onChange={() => setTaxError(null)} className={`${formBoxCls} grid grid-cols-1 gap-2 sm:grid-cols-2`}>
                  <input className={inputCls} value={taxName} onChange={(event) => setTaxName(event.target.value)} placeholder="親屬姓名" />
                  <input className={inputCls} value={taxRelationship} onChange={(event) => setTaxRelationship(event.target.value)} placeholder="關係" />
                  <input className={inputCls} value={taxIdNumber} onChange={(event) => setTaxIdNumber(event.target.value)} placeholder="身分證字號" />
                  <input className={inputCls} type="number" value={taxBirthYear} onChange={(event) => setTaxBirthYear(event.target.value)} placeholder="出生年" />
                  <div className="sm:col-span-2">
                    <Button size="sm" type="submit" loading={taxSubmitting}>
                      新增扶養親屬
                    </Button>
                  </div>
                  {taxError && <ErrorText className="sm:col-span-2">{taxError}</ErrorText>}
                </form>
              </div>
              {taxDeps.length > 0 && (
                <ul className="divide-y divide-gray-100">
                  {taxDeps.map((d) => (
                    <ListRow
                      key={d.id}
                      main={d.name}
                      meta={[d.relationship, d.id_number ?? "無證號", d.birth_year != null ? `出生年 ${d.birth_year}` : null, taxStatusLabel(d.support_status)].filter(hasValue).join("｜")}
                      actions={
                        <button type="button" onClick={() => { setTaxListError(null); setTaxToDelete(d); }} className={dangerLinkCls}>
                          刪除
                        </button>
                      }
                    />
                  ))}
                </ul>
              )}
              {taxListError && <ErrorText>{taxListError}</ErrorText>}
            </Disclosure>
            <ConfirmDialog
              open={taxToDelete !== null}
              title="刪除這位扶養親屬？"
              message={`${taxToDelete?.name ?? ""}的資料會直接刪除、無法復原。只是存查資料，不影響扣繳。`}
              confirmLabel="刪除"
              danger
              busy={taxDeleting}
              onConfirm={() => void onConfirmDeleteTax()}
              onCancel={() => setTaxToDelete(null)}
            />
          </section>
        </div>
      </>
    </Card>
  );
}

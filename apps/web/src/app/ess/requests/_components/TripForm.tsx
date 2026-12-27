"use client";

/**
 * 公出／出差：「公出｜出差」切換（公出＝日期＋起訖時間；出差＝起迄日期全天＋出差範圍）
 * ＋ 地點（必填）＋ 預估花費（選填）＋「費用方式」二選一 ＋ 事由（選填）。
 *
 * 費用方式（2026-10-11）：○ 先預支（出發前撥款，回來核銷）→ 才出現預支金額（預設帶預估花費、可改）；
 * ○ 自行墊付，回來報銷 → 不送 advanceRequested，後端核准時不開預支，憑證之後走月報銷。預設＝自行墊付
 * （與舊版「沒勾需要預支」一樣）。
 * body 欄位名沿用舊頁面：tripType / location / tripScope / estimatedCost / advanceRequested。
 *
 * 自行墊付＋當場填報銷（2026-10-16）：選自行墊付時多一個預設收合的「現在就填報銷明細（選填）」
 * （TripExpenseDrafts）。有填明細 → 交給 `onSubmitWithExpenses`（先建公出單、再逐筆建報銷，見 lib/trip-expense.ts）；
 * 沒填或選先預支 → 照舊走 `onSubmit`，行為與以前相同。
 */
import { useCallback, useId, useState, type FormEvent } from "react";
import { MoneyInput } from "@/components/MoneyInput";
import type { CreateRequestBody, MyExpenseCategory } from "@/lib/ess-api";
import { Field, Input, Segmented, Select } from "@/components/ess-ui";
import { fmtMoney } from "@/lib/ess-format";
import {
  BOSS_APPROVAL_HINT,
  TRIP_EXPENSE_METHOD_LABEL,
  TRIP_SCOPE_LABEL,
  TRIP_TYPE_LABEL,
  advanceFieldValue,
  buildCreateBody,
  describeBody,
  isBuildError,
  type ExpenseMethod,
} from "@/lib/request-forms";
import { tripExpenseNote, validateExpenseDrafts, type ExpenseDraft, type ReadyExpense } from "@/lib/trip-expense";
import { AttachmentField, ExpenseMethodField, ReasonField, SubmitBar, validateFiles, type FormCommonProps } from "./form-shared";
import { TripExpenseDrafts } from "./TripExpenseDrafts";

type TripType = "outing" | "business_trip";
type TripScope = "local" | "domestic_intercity" | "overseas";

const TYPE_OPTIONS: { value: TripType; label: string }[] = [
  { value: "outing", label: `${TRIP_TYPE_LABEL.outing}（一天以內）` },
  { value: "business_trip", label: `${TRIP_TYPE_LABEL.business_trip}（一天以上）` },
];

const SCOPES: TripScope[] = ["local", "domestic_intercity", "overseas"];

export interface TripFormProps extends FormCommonProps {
  /** 建議提出預支的門檻（伺服器設定）；null＝沒設定就不提示。 */
  advanceThreshold: number | null;
  /** 報銷類別（自行墊付當場填明細用）；null＝載入中或失敗，不顯示明細區。 */
  expenseCategories: MyExpenseCategory[] | null;
  /** 自行墊付且有填報銷明細時的送出（公出單＋報銷單）；沒填明細仍走 onSubmit。 */
  onSubmitWithExpenses: (body: CreateRequestBody, summary: string, expenses: ReadyExpense[], files: File[]) => Promise<void>;
}

export function TripForm({
  advanceThreshold,
  expenseCategories,
  initialDate,
  submitting,
  submitError,
  onSubmit,
  onSubmitWithExpenses,
}: TripFormProps) {
  const ids = { date: useId(), start: useId(), end: useId(), sDate: useId(), eDate: useId(), scope: useId(), loc: useId(), ticket: useId(), cost: useId(), adv: useId() };
  const [tripType, setTripType] = useState<TripType>("outing");
  const [date, setDate] = useState(initialDate);
  const [startTime, setStartTime] = useState("09:00");
  const [endTime, setEndTime] = useState("18:00");
  const [startDate, setStartDate] = useState(initialDate);
  const [endDate, setEndDate] = useState(initialDate);
  const [tripScope, setTripScope] = useState<TripScope>("domestic_intercity");
  const [location, setLocation] = useState("");
  const [companyPaidTicket, setCompanyPaidTicket] = useState("");
  const [estimatedCost, setEstimatedCost] = useState("");
  const [method, setMethod] = useState<ExpenseMethod>("self_paid");
  const [advanceRequested, setAdvanceRequested] = useState("");
  // 預支金額欄：沒動過就帶預估花費當預設（可改）；改過就是員工填的值。
  const [advanceTouched, setAdvanceTouched] = useState(false);
  const [reason, setReason] = useState("");
  const [files, setFiles] = useState<File[]>([]);
  const [localError, setLocalError] = useState<string | null>(null);
  const [drafts, setDrafts] = useState<ExpenseDraft[]>([]);
  const [draftErrorIndex, setDraftErrorIndex] = useState<number | null>(null);

  const clear = () => {
    setLocalError(null);
    setDraftErrorIndex(null);
  };
  const changeDrafts = useCallback((next: ExpenseDraft[]) => {
    setDrafts(next);
    setLocalError(null);
    setDraftErrorIndex(null);
  }, []);
  const tripDate = tripType === "outing" ? date : startDate;
  const defaultNote = tripExpenseNote({ trip_type: tripType, location, reason });
  const advanceWanted = method === "advance";
  const advanceValue = advanceFieldValue(advanceTouched, advanceRequested, estimatedCost);
  const advanceAmount = Number(advanceValue.replace(/,/g, ""));
  const belowThreshold =
    advanceWanted && advanceThreshold != null && advanceValue.trim() !== "" && Number.isFinite(advanceAmount) && advanceAmount < advanceThreshold;

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    setLocalError(null);
    const fileError = validateFiles(files);
    if (fileError) return setLocalError(fileError);
    const body = buildCreateBody("business_trip", {
      tripType,
      date,
      startTime,
      endTime,
      startDate,
      endDate,
      tripScope,
      location,
      estimatedCost,
      advanceWanted,
      advanceRequested: advanceValue,
      companyPaidTicket,
      reason,
    });
    if (isBuildError(body)) return setLocalError(body.error);
    const summary = `${TRIP_TYPE_LABEL[tripType]} · ${describeBody(body)}`;
    // 先預支：明細區不顯示，也不送（就算之前填過又切回先預支）。
    if (!advanceWanted && expenseCategories) {
      const checked = validateExpenseDrafts(drafts, expenseCategories, defaultNote);
      if (!checked.ok) {
        setDraftErrorIndex(checked.index);
        return setLocalError(checked.error);
      }
      if (checked.ready.length > 0) return onSubmitWithExpenses(body, summary, checked.ready, files);
    }
    await onSubmit(body, files, summary);
  }

  return (
    <form onSubmit={handleSubmit} className="space-y-4" noValidate>
      <Segmented<TripType>
        aria-label="公出或出差"
        options={TYPE_OPTIONS}
        value={tripType}
        onChange={(next) => {
          setTripType(next);
          clear();
        }}
      />

      {tripType === "outing" ? (
        <>
          <Field label="日期" required htmlFor={ids.date}>
            <Input
              id={ids.date}
              type="date"
              value={date}
              onChange={(e) => {
                setDate(e.target.value);
                clear();
              }}
              required
            />
          </Field>
          <div className="grid grid-cols-2 gap-3">
            <Field label="開始時間" required htmlFor={ids.start}>
              <Input
                id={ids.start}
                type="time"
                value={startTime}
                onChange={(e) => {
                  setStartTime(e.target.value);
                  clear();
                }}
                required
              />
            </Field>
            <Field label="結束時間" required htmlFor={ids.end}>
              <Input
                id={ids.end}
                type="time"
                value={endTime}
                onChange={(e) => {
                  setEndTime(e.target.value);
                  clear();
                }}
                required
              />
            </Field>
          </div>
          <p className="-mt-1 text-xs text-gray-400">{BOSS_APPROVAL_HINT}</p>
        </>
      ) : (
        <>
          <div className="grid grid-cols-2 gap-3">
            <Field label="開始日期" required htmlFor={ids.sDate}>
              <Input
                id={ids.sDate}
                type="date"
                value={startDate}
                onChange={(e) => {
                  setStartDate(e.target.value);
                  if (endDate < e.target.value) setEndDate(e.target.value);
                  clear();
                }}
                required
              />
            </Field>
            <Field label="結束日期" required htmlFor={ids.eDate}>
              <Input
                id={ids.eDate}
                type="date"
                min={startDate}
                value={endDate}
                onChange={(e) => {
                  setEndDate(e.target.value);
                  clear();
                }}
                required
              />
            </Field>
          </div>
          <Field
            label="出差範圍"
            required
            htmlFor={ids.scope}
            hint={BOSS_APPROVAL_HINT}
          >
            <Select
              id={ids.scope}
              value={tripScope}
              onChange={(e) => {
                setTripScope(e.target.value as TripScope);
                clear();
              }}
            >
              {SCOPES.map((scope) => (
                <option key={scope} value={scope}>
                  {TRIP_SCOPE_LABEL[scope]}
                </option>
              ))}
            </Select>
          </Field>
        </>
      )}

      <Field label="地點" required htmlFor={ids.loc}>
        <Input
          id={ids.loc}
          value={location}
          maxLength={250}
          placeholder="例如：台中客戶公司"
          onChange={(e) => {
            setLocation(e.target.value);
            clear();
          }}
          aria-invalid={localError === "請填寫地點" ? true : undefined}
          required
        />
      </Field>

      <Field label="公司代刷車票" htmlFor={ids.ticket} hint="公司已經幫你買好的票才填，這張票不用再報銷">
        <Input
          id={ids.ticket}
          value={companyPaidTicket}
          maxLength={200}
          placeholder="選填，例如：高鐵台北－左營來回"
          onChange={(e) => {
            setCompanyPaidTicket(e.target.value);
            clear();
          }}
        />
      </Field>

      <Field label="預估花費（元）" htmlFor={ids.cost} hint="供簽核者判斷，不是申請金額">
        <MoneyInput fieldStyle
          id={ids.cost}
          value={estimatedCost}
          placeholder="選填"
          onValueChange={(v) => {
            setEstimatedCost(v);
            clear();
          }}
        />
      </Field>

      <ExpenseMethodField
        value={method}
        labels={TRIP_EXPENSE_METHOD_LABEL}
        onChange={(next) => {
          setMethod(next);
          clear();
        }}
      >
        {advanceWanted ? (
          <div className="mt-1">
            <Field
              label="預支金額（元）"
              required
              htmlFor={ids.adv}
              hint={
                belowThreshold
                  ? `此金額低於建議門檻 ${fmtMoney(advanceThreshold)}，仍可送出，但會在簽核時標示——請在事由說明原因`
                  : "預設帶預估花費，可修改。核准後由公司先撥款；回來後到「報銷」頁新增單據並選這筆預支，由公司核銷、多退少補"
              }
            >
              <MoneyInput fieldStyle
                id={ids.adv}
                value={advanceValue}
                onValueChange={(v) => {
                  setAdvanceTouched(true);
                  setAdvanceRequested(v);
                  clear();
                }}
                aria-invalid={localError === "請填寫預支金額" ? true : undefined}
              />
            </Field>
          </div>
        ) : (
          <TripExpenseDrafts
            categories={expenseCategories}
            drafts={drafts}
            onChange={changeDrafts}
            tripDate={tripDate}
            defaultNote={defaultNote}
            errorIndex={draftErrorIndex}
            disabled={submitting}
          />
        )}
      </ExpenseMethodField>

      <ReasonField value={reason} onChange={setReason} placeholder="選填，例如：客戶拜訪、展會" />

      <AttachmentField
        files={files}
        onChange={(next) => {
          setFiles(next);
          clear();
        }}
        label="佐證照片（選填）"
        hint="例如邀約信、行程或會議通知截圖；最多 3 個，照片會自動壓縮"
      />

      <SubmitBar submitting={submitting} error={localError ?? submitError} />
    </form>
  );
}

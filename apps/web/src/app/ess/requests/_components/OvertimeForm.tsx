"use client";

/**
 * 加班：日期 ＋ 起訖時間 ＋ 給付（加班費｜補休）＋ 事由（選填；本月累計會超過月上限時必填）。2026-10-12 業主決定拿掉「休息扣除」欄位，
 * 時數＝起訖差（結束不晚於開始視為跨日）。body：`hours`、`payout`、reason 後綴「給付方式：X」。
 */
import { useEffect, useId, useState, type FormEvent } from "react";
import { Field, Input, Segmented } from "@/components/ess-ui";
import { fmtHours } from "@/lib/ess-format";
import { getMyOvertimeCap, overtimeReasonRequired, type OvertimeCap } from "@/lib/overtime-api";
import { PAYOUT_LABEL, REQUEST_ERROR_MESSAGES, buildCreateBody, describeBody, isBuildError, overtimeHours } from "@/lib/request-forms";
import { AttachmentField, ReasonField, SubmitBar, SummaryLine, validateFiles, type FormCommonProps } from "./form-shared";

type Payout = "pay" | "comp_time";

/** 特休日出勤依法給付工資（勞基法 §39），選補休也一律付現金、不入補休帳（2026-12-15；結算與薪資引擎同口徑）。 */
export const PTO_WORK_COMP_HINT = "特休日出勤依法給付工資，不轉補休（當天若是特休日，選補休也會改發加班費）";

const PAYOUT_OPTIONS: { value: Payout; label: string }[] = [
  { value: "pay", label: PAYOUT_LABEL.pay },
  { value: "comp_time", label: PAYOUT_LABEL.comp_time },
];

export function OvertimeForm({ initialDate, submitting, submitError, onSubmit }: FormCommonProps) {
  const ids = { date: useId(), start: useId(), end: useId() };
  const [date, setDate] = useState(initialDate);
  const [startTime, setStartTime] = useState("18:00");
  const [endTime, setEndTime] = useState("20:00");
  const [payout, setPayout] = useState<Payout>("pay");
  const [reason, setReason] = useState("");
  const [files, setFiles] = useState<File[]>([]);
  const [localError, setLocalError] = useState<string | null>(null);

  const hours = overtimeHours(startTime, endTime, 0);
  // 月加班累計：這張送出後會超過上限（預設 40 小時）→ 事由改必填（不擋單、不鎖打卡）。抓不到就由 API 把關。
  const period = date.slice(0, 7);
  const [cap, setCap] = useState<OvertimeCap | null>(null);
  useEffect(() => {
    if (!/^\d{4}-\d{2}$/.test(period)) return;
    let active = true;
    getMyOvertimeCap(period).then(
      (data) => active && setCap(data),
      () => active && setCap(null),
    );
    return () => {
      active = false;
    };
  }, [period]);
  const reasonRequired = overtimeReasonRequired(cap, hours);
  const clear = () => setLocalError(null);

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    setLocalError(null);
    const fileError = validateFiles(files);
    if (fileError) return setLocalError(fileError);
    if (reasonRequired && !reason.trim()) return setLocalError(REQUEST_ERROR_MESSAGES.overtime_cap_reason_required);
    const body = buildCreateBody("ot", {
      date,
      startTime,
      endTime,
      breakMinutes: 0,
      payout,
      reason,
    });
    if (isBuildError(body)) return setLocalError(body.error);
    await onSubmit(body, files, `加班 · ${describeBody(body)}`);
  }

  return (
    <form onSubmit={handleSubmit} className="space-y-4" noValidate>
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
        <Field label="結束時間" required htmlFor={ids.end} hint="結束早於開始視為跨日">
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

      <Field label="給付方式" required>
        <Segmented<Payout>
          aria-label="給付方式"
          options={PAYOUT_OPTIONS}
          value={payout}
          onChange={(next) => {
            setPayout(next);
            clear();
          }}
        />
        {payout === "comp_time" && (
          <p className="mt-1.5 text-xs text-amber-700" data-testid="ot-pto-comp-hint">
            {PTO_WORK_COMP_HINT}
          </p>
        )}
      </Field>

      <div className="rounded-xl bg-gray-50 px-3 py-2.5">
        {hours == null ? (
          <SummaryLine tone="red">請輸入起訖時間</SummaryLine>
        ) : hours <= 0 ? (
          <SummaryLine tone="red">加班時數需大於 0，請確認起訖時間</SummaryLine>
        ) : (
          <SummaryLine tone="brand">
            加班 {fmtHours(hours)} · {PAYOUT_LABEL[payout]}
          </SummaryLine>
        )}
      </div>

      <ReasonField
        value={reason}
        onChange={(next) => {
          setReason(next);
          clear();
        }}
        required={reasonRequired}
        label={reasonRequired && cap ? `超過 ${fmtHours(cap.capMinutes / 60)} 的原因` : "事由"}
        placeholder={reasonRequired ? "必填，例如：趕送審、支援工地" : "選填，例如：趕結案、支援活動"}
        hint={reasonRequired ? "仍可送出與打卡，只需要說明原因" : undefined}
      />

      <AttachmentField
        files={files}
        onChange={(next) => {
          setFiles(next);
          clear();
        }}
        label="佐證照片（選填）"
        hint="例如現場工作照、加班成果截圖；最多 3 個，照片會自動壓縮"
      />

      <SubmitBar submitting={submitting} error={localError ?? submitError} />
    </form>
  );
}

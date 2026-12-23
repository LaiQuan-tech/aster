"use client";

/**
 * 補卡：日期 ＋「上班｜下班」＋ 時間 ＋ 補卡原因（必填）。
 * body：`segments:[{date,startTime:t,endTime:t,hours:0,type:"in"|"out"}]`、`startAt = endAt`。
 * 卡別預設上班；從打卡紀錄頁「申請補卡」進來時，缺下班的那天帶 `type=out`（請假頁讀網址傳 `initialPunchType`）。
 *
 * 時間規則（2026-12-24，12/10 會議；以 API services/fix-punch-policy.ts 為準，表單向 GET /requests/fix-punch-context 問）：
 *   - 當天的上班補卡：以「申請送出的時間」認定，唯讀顯示，不能自己填（後端也會用送出當下覆寫）。
 *   - 隔天以後補的上班卡：自己填實際到班時間，標示「事後補卡」，主管看得到送出時間與填寫時間。
 *   - 下班補卡：預設帶本人班別的下班時間（沒有班別＝上班後滿 8 小時含午休）；填得比它晚 → 提示另送加班單。
 *   - 上班補卡晚於遲到門檻：API 回 late_reason_required → 顯示遲到原因欄（`lateRequired`）。
 * 規則查不到（斷線、舊 API）→ 日期是今天就當成送出時間、其他日子自己填；送出後仍以後端為準。
 * 佐證照片（選填，2026-11-09）：最多 3 個，交給頁面層 onSubmit 的 files——與請假憑證同一條路。
 */
import { useEffect, useId, useState, type FormEvent } from "react";
import Link from "next/link";
import { Field, Input, Segmented, Textarea } from "@/components/ess-ui";
import { getFixPunchContext, type FixPunchContext, type LateReasonRequired } from "@/lib/ess-api";
import { fmtHm, todayKey } from "@/lib/ess-format";
import { fixPunchTimeRule, outInFuture, outLaterThanDefault } from "@/lib/fix-punch-form";
import { LATE_REASON_MAX, lateReasonError, lateReasonPrompt } from "@/lib/late-reason";
import { PUNCH_TYPE_LABEL, buildCreateBody, describeBody, isBuildError } from "@/lib/request-forms";
import { AttachmentField, ReasonField, SubmitBar, validateFiles, type FormCommonProps } from "./form-shared";

type PunchType = "in" | "out";

const TYPE_OPTIONS: { value: PunchType; label: string }[] = [
  { value: "in", label: PUNCH_TYPE_LABEL.in },
  { value: "out", label: PUNCH_TYPE_LABEL.out },
];

export interface FixPunchFormProps extends FormCommonProps {
  /** 預設補哪一種卡（網址 `type=in|out`）；省略＝上班。 */
  initialPunchType?: PunchType;
  /** 送出被 API 擋下要求遲到原因（400 late_reason_required）。 */
  lateRequired?: LateReasonRequired | null;
}

export function FixPunchForm({ initialPunchType, initialDate, submitting, submitError, onSubmit, lateRequired }: FixPunchFormProps) {
  const ids = { date: useId(), time: useId(), late: useId() };
  const [date, setDate] = useState(initialDate);
  const [type, setType] = useState<PunchType>(initialPunchType === "out" ? "out" : "in");
  const [time, setTime] = useState("");
  const [reason, setReason] = useState("");
  const [lateReason, setLateReason] = useState("");
  const [files, setFiles] = useState<File[]>([]);
  const [localError, setLocalError] = useState<string | null>(null);
  const [context, setContext] = useState<FixPunchContext | null>(null);

  useEffect(() => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return;
    let active = true;
    getFixPunchContext(date)
      .then((res) => active && setContext(res))
      .catch(() => active && setContext(null));
    return () => {
      active = false;
    };
  }, [date]);

  const rule = fixPunchTimeRule({ date, type, today: todayKey(), context });
  const timeValue = time || rule.defaultTime;
  const showLate = type === "in" && !!lateRequired && lateRequired.workDate === date;
  const lateOut = type === "out" && outLaterThanDefault(timeValue, rule.defaultTime);

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    setLocalError(null);
    const fileError = validateFiles(files);
    if (fileError) return setLocalError(fileError);
    if (type === "out" && outInFuture({ date, time: timeValue, today: todayKey(), now: fmtHm(new Date().toISOString()) })) {
      return setLocalError("下班時間不可以是未來，請在實際下班後再送出，或改成實際離開的時間");
    }
    if (showLate) {
      const err = lateReasonError(lateReason);
      if (err) return setLocalError(err);
    }
    const body = buildCreateBody("fix_punch", {
      date,
      type,
      // 當天的上班補卡：帶現在的時間只是讓格式完整，實際以後端收到的當下為準。
      time: rule.mode === "submission" ? fmtHm(new Date().toISOString()) : timeValue,
      reason,
      lateReason: showLate ? lateReason : undefined,
    });
    if (isBuildError(body)) return setLocalError(body.error);
    await onSubmit(body, files, `補卡 · ${describeBody(body)}`);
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
            setContext(null);
            setTime("");
            setLocalError(null);
          }}
          required
        />
      </Field>

      <Field label="補哪一種卡" required>
        <Segmented<PunchType>
          aria-label="上班或下班"
          options={TYPE_OPTIONS}
          value={type}
          onChange={(next) => {
            setType(next);
            setTime("");
            setLocalError(null);
          }}
        />
      </Field>

      {rule.mode === "submission" ? (
        <div className="rounded-xl bg-gray-50 px-3.5 py-3 text-sm text-gray-700" role="note">
          <p className="font-medium">上班時間：以申請送出的時間認定</p>
          <p className="mt-1 text-xs text-gray-500">當天的上班補卡不能自己填時間，按下「送出」的當下就是上班時間；核准後會補一筆打卡紀錄。</p>
        </div>
      ) : (
        <Field
          label={rule.mode === "backfill" ? "實際到班時間（事後補卡）" : "實際下班時間"}
          required
          htmlFor={ids.time}
          hint={
            rule.mode === "backfill"
              ? "隔天以後才補的上班卡會標示「事後補卡」，主管會看到送出時間與你填的時間；核准後會補一筆打卡紀錄"
              : "預設是你的班別下班時間；當天實際離開的時間不同請修改。核准後會補一筆打卡紀錄"
          }
        >
          <Input
            id={ids.time}
            type="time"
            value={timeValue}
            onChange={(e) => {
              setTime(e.target.value);
              setLocalError(null);
            }}
            required
          />
        </Field>
      )}

      {lateOut && (
        <p className="rounded-xl bg-amber-50 px-3.5 py-3 text-sm text-amber-800" role="status">
          填的時間晚於下班時間 {rule.defaultTime}。補卡不等於申請加班，若當天有加班請另外送
          <Link href="/ess/requests?kind=ot" className="ml-1 underline">
            加班單
          </Link>
          。
        </p>
      )}

      {showLate && lateRequired && (
        <Field label="遲到原因" required htmlFor={ids.late} hint={lateReasonPrompt(lateRequired)}>
          <Textarea
            id={ids.late}
            rows={3}
            maxLength={LATE_REASON_MAX}
            value={lateReason}
            onChange={(e) => {
              setLateReason(e.target.value);
              setLocalError(null);
            }}
          />
        </Field>
      )}

      <ReasonField value={reason} onChange={setReason} required label="補卡原因" placeholder="例如：忘記打卡、手機沒電" />

      <AttachmentField
        files={files}
        onChange={(next) => {
          setFiles(next);
          setLocalError(null);
        }}
        label="佐證照片（選填）"
        hint="例如當天的工作照、門禁紀錄截圖；最多 3 個，照片會自動壓縮"
      />

      <SubmitBar submitting={submitting} error={localError ?? submitError} />
    </form>
  );
}

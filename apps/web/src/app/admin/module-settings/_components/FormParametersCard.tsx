"use client";

/** 表單參數（員工改個人資料要不要送審、附件大小）：與規則版本無關，存檔立即生效。 */
import { apiErrorMessage } from "@/lib/api-client";
import { useEffect, useState } from "react";
import { Card, Empty, ErrorText, PrimaryButton, inputCls, labelCls } from "@/components/admin-ui";
import { getBranding, saveTenantSettings } from "@/lib/admin-api";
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
import { NumberInput } from "./fields";

export function FormParametersCard() {
  /** 目前存的值（null＝還沒載入）；formEdits＝這次改過的欄位。 */
  const [storedFormParams, setStoredFormParams] = useState<FormParametersValue | null>(null);
  const [formParamsError, setFormParamsError] = useState<string | null>(null);
  const [formEdits, setFormEdits] = useState<{ myDataRequiresApproval?: boolean; editableFields?: string[]; attachmentLimitKb?: string }>({});
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const requiresApproval = formEdits.myDataRequiresApproval ?? storedFormParams?.myDataRequiresApproval ?? false;
  const editableFields = formEdits.editableFields ?? storedFormParams?.editableFields;

  useEffect(() => {
    getBranding()
      .then((res) => setStoredFormParams(formParametersOf(res.features)))
      .catch((err) => setFormParamsError(apiErrorMessage(err, "載入表單參數失敗")));
  }, []);

  function toggleEditableField(field: string) {
    setFormEdits((prev) => ({ ...prev, editableFields: toggleSection(field, requiresApproval, editableFields, EDITABLE_SECTION_OPTIONS.map((f) => f.value)) }));
  }

  async function onSaveFormParameters() {
    setError(null);
    setMessage(null);
    try {
      // 後端對 formParameters 是整鍵取代：先讀最新的值，再疊上這次改過的欄位；沒設定過、也沒碰的欄位維持「沒設定」。
      // 只送自己的鍵：不要把整包 features 送回去，否則舊的老闆、解鎖名單會被當成有人在改。
      const latest = formParametersOf((await getBranding({ fresh: true })).features);
      const formParameters = mergeFormParameters(latest, formEdits);
      const saved = await saveTenantSettings({ features: { formParameters } });
      setStoredFormParams(saved.features ? formParametersOf(saved.features) : formParameters);
      setFormEdits({});
      setMessage("表單參數已儲存，立即生效");
    } catch (err) {
      setError(apiErrorMessage(err, "儲存表單參數失敗"));
    }
  }

  return (
    <Card>
      <h2 className="mb-4 text-base font-semibold text-gray-900">表單參數</h2>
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
          {message && <p role="status" className="mt-2 text-sm text-green-700">{message}</p>}
          {error && <ErrorText>{error}</ErrorText>}
        </div>
        </>
      )}
    </Card>
  );
}

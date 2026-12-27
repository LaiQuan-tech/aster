"use client";

/** 「其他」分頁：規則版本（歷史＋比對）與原始 JSON，兩張卡預設收合。 */
import { Fragment, useState } from "react";
import { CollapsibleCard } from "@/components/CollapsibleCard";
import { RuleConfigDiff } from "@/components/RuleConfigDiff";
import { StickyTableScroll } from "@/components/StickyTableScroll";
import { Empty, ErrorText, PrimaryButton, inputCls, labelCls } from "@/components/admin-ui";
import { fmtLocaleDateTime as fmtDateTime } from "@/lib/ess-format";
import { isDefaultRuleVersion, ruleVersionLabel, type RuleConfigVersionFull } from "@/lib/rule-config-api";
import { EffectiveMonthFields } from "./fields";
import type { RuleSettings } from "./useRuleSettings";

/** 版本比對下拉的選項文字：v0 不寫生效日（它沒有），其餘寫「v3（生效 2026-10-01）」。 */
function ruleVersionOptionLabel(v: RuleConfigVersionFull): string {
  return isDefaultRuleVersion(v) ? ruleVersionLabel(v) : `${ruleVersionLabel(v)}（生效 ${v.effectiveFrom ?? "—"}）`;
}

export function RuleVersionsCard({ s }: { s: RuleSettings }) {
  const { ruleConfig, ruleVersions, ruleVersionsError } = s;
  const [viewVersion, setViewVersion] = useState<number | null>(null);
  // 還沒自己選過（或選的那版不見了）就比最新兩版；清單是新版在前、v0（系統預設）在最後。
  const [pickedBase, setDiffBase] = useState<number | null>(null);
  const [pickedTarget, setDiffTarget] = useState<number | null>(null);
  const find = (version: number | null) => ruleVersions?.find((v) => v.version === version);
  const base = find(pickedBase) ?? ruleVersions?.[1];
  const target = find(pickedTarget) ?? ruleVersions?.[0];
  return (
    <CollapsibleCard
      title="規則版本"
      hint="每次儲存都會多一個新版本。以月為單位採用：生效日所在的月份，整個月都用那一版。v0（系統預設）是還沒存過任何版本時用的內建規則。"
    >
      <h3 className="mb-2 text-sm font-semibold text-gray-900">歷史</h3>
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
      <h3 className="mb-1 mt-6 text-sm font-semibold text-gray-900">比對兩個版本</h3>
      <p className="mb-3 text-sm text-gray-500">只列出不一樣的設定。</p>
      {ruleVersions && ruleVersions.length >= 2 ? (
        <div className="space-y-4">
          <div className="flex flex-wrap items-end gap-3">
            <div>
              <label className={labelCls}>基準版本</label>
              <select
                className={inputCls}
                value={base?.version ?? ""}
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
                value={target?.version ?? ""}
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
          {base && target && <RuleConfigDiff base={base} target={target} />}
        </div>
      ) : (
        <Empty>至少要有兩個版本才能比對。</Empty>
      )}
    </CollapsibleCard>
  );
}

/** 原始 JSON：整份取代，給工程人員用。 */
export function RawJsonCard({ s }: { s: RuleSettings }) {
  const { ruleConfig, draft, draftVersion } = s;
  return (
    <CollapsibleCard title="原始 JSON（工程人員用）" hint="完整的規則內容。在總覽存檔後，這裡會跟著更新（你已經改到一半時不會動）。">
      {ruleConfig ? (
        <fieldset disabled={s.locked} className="min-w-0">
          <p className="mb-2 text-xs text-gray-500">
            目前生效：第 {ruleConfig.version} 版{ruleConfig.isDefault ? "（預設值）" : ""}
            {draftVersion ? `；編輯框裡是第 ${draftVersion.version} 版${draftVersion.effectiveFrom ? `（${draftVersion.effectiveFrom.slice(0, 7)} 起採用）` : ""}的內容` : ""}
          </p>
          <textarea
            aria-label="原始 JSON"
            value={draft}
            onChange={(e) => s.setDraft(e.target.value)}
            className="h-96 w-full rounded-md border border-gray-300 p-3 font-mono text-xs focus:outline-none focus:ring-2 focus:ring-[var(--brand)]"
          />
          <div className="mt-4">
            <EffectiveMonthFields now={s.shownMonth} value={s.effective.json} onChange={(next) => s.setEffective("json", next)} groupName="json-effective-mode" />
          </div>
          <div className="mt-4">
            <PrimaryButton onClick={() => void s.saveJson()} disabled={s.locked}>儲存規則</PrimaryButton>
          </div>
        </fieldset>
      ) : (
        <Empty>{s.loadError ? "沒有載入成功，請按上面的「重新載入」" : "載入中…"}</Empty>
      )}
    </CollapsibleCard>
  );
}

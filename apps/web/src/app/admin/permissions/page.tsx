"use client";

/**
 * 權限總覽（2026-12-27 業主追加）：所有角色 × 功能矩陣一目瞭然，管理員在此調整。
 * 資料與守門都在 API（GET/PUT /permissions，權限模型單一來源 @hr/rules permissions）：
 * 改一格立即生效、留稽核；老闆／平台管理員那一欄鎖定；防把自己或最後一位管理員鎖死。
 * 2026-12-28：下拉只列「改了真的有作用」的等級，不能調整的格子標明原因；金流／薪資／獎金／改權限只有老闆能改。
 * 指派某個人是什麼角色在「人資 → 公司組織表」的人員卡上（權限開關），這裡管的是角色本身的權限。
 */
import { useCallback, useEffect, useState } from "react";
import { Card, InlineError, Pill, Skeleton, useToast } from "@/components/admin-ui";
import { apiFetch, apiErrorMessage } from "@/lib/api-client";

type Level = "none" | "view" | "edit" | "approve";
const LEVEL_LABEL: Record<Level, string> = { none: "看不到", view: "只能看", edit: "可編輯", approve: "可審核" };

interface Cell { level: Level; overridden: boolean; locked: boolean; options: Level[]; lockReason: string | null }
interface Row { capability: string; cells: Record<string, Cell>; editable: boolean; readOnlyReason: string | null }
interface Data {
  roles: Array<{ role: string; label: string; activeCount: number }>;
  capabilities: Array<{ key: string; label: string; group: string; desc: string }>;
  matrix: Row[];
  canEdit: boolean;
  myRole: string;
  note: string;
}

export default function PermissionsPage() {
  const toast = useToast();
  const [data, setData] = useState<Data | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setData(await apiFetch<Data>("/permissions"));
      setError(null);
    } catch (err) {
      setError(apiErrorMessage(err, "權限總覽載入失敗"));
    }
  }, []);
  useEffect(() => { void load(); }, [load]);

  async function change(capability: string, role: string, level: Level) {
    setSaving(`${capability}|${role}`);
    try {
      await apiFetch("/permissions/cell", { method: "PUT", body: JSON.stringify({ capability, role, level }) });
      toast.show("權限已更新，立即生效（已留稽核紀錄）", "success");
      await load();
    } catch (err) {
      toast.show(apiErrorMessage(err, "權限更新失敗"), "error");
      await load();
    } finally {
      setSaving(null);
    }
  }

  if (error) return <InlineError>{error}（請重新整理後再試）</InlineError>;
  if (!data) return <Skeleton />;

  const groups = [...new Set(data.capabilities.map((c) => c.group))];
  const rowOf = (cap: string) => data.matrix.find((r) => r.capability === cap);
  const cellOf = (cap: string, role: string): Cell =>
    rowOf(cap)?.cells[role] ?? { level: "none", overridden: false, locked: true, options: [], lockReason: "尚未開放調整" };

  return (
    <div className="space-y-4">
      <Card>
        <p className="text-sm text-gray-700">
          這張表就是全公司權限的單一來源：選單看不看得到、API 擋不擋，都照這裡。
          {data.canEdit ? "直接改下拉選單就會生效，並留稽核紀錄；標示「尚未開放調整」的格子目前固定，不能改。" : "你目前只能看，不能改（要調整請找老闆或 HR）。"}
          老闆／平台管理員那一欄鎖定，不能降權；也不能把自己或最後一位管理員鎖在外面。
          某個人是什麼角色，在「人資 → 公司組織表」的人員卡上指派。
        </p>
        <p className="mt-2 text-xs text-gray-500">
          調成「看不到」或「只能看」，只會收回那個角色的管理權限：每個人看自己的出勤、薪資單、送單，
          以及主管看部屬、專案負責人管自己的案子、被指定的人簽核，都不受影響。
        </p>
      </Card>
      {groups.map((group) => (
        <Card key={group}>
          <h2 className="mb-3 text-base font-semibold text-gray-900">{group}</h2>
          <div className="overflow-x-auto">
            <table className="w-full min-w-[760px] text-sm">
              <thead>
                <tr className="border-b text-left text-gray-500">
                  <th className="py-2 pr-3 font-medium">功能</th>
                  {data.roles.map((r) => (
                    <th key={r.role} className="px-2 py-2 font-medium">
                      {r.label}
                      <span className="ml-1 text-xs text-gray-400">（{r.activeCount} 人）</span>
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {data.capabilities.filter((c) => c.group === group).map((cap) => (
                  <tr key={cap.key} className="border-b last:border-0">
                    <td className="py-2 pr-3">
                      <div className="font-medium text-gray-900">{cap.label}</div>
                      <div className="text-xs text-gray-500">{cap.desc}</div>
                      {data.canEdit && rowOf(cap.key)?.readOnlyReason ? (
                        <div className="mt-0.5 text-xs text-amber-700">{rowOf(cap.key)?.readOnlyReason}</div>
                      ) : null}
                    </td>
                    {data.roles.map((r) => {
                      const cell = cellOf(cap.key, r.role);
                      const key = `${cap.key}|${r.role}`;
                      return (
                        <td key={r.role} className="px-2 py-2">
                          {cell.locked || !rowOf(cap.key)?.editable ? (
                            <span className="inline-flex flex-wrap items-center gap-1">
                              <Pill tone={cell.level === "none" ? "gray" : cell.level === "view" ? "blue" : "green"}>{LEVEL_LABEL[cell.level]}</Pill>
                              {cell.locked ? <span className="text-xs text-gray-500">{cell.lockReason ?? "鎖定"}</span> : null}
                            </span>
                          ) : (
                            <select
                              aria-label={`${r.label}的${cap.label}權限`}
                              className="rounded-md border border-gray-300 px-2 py-1 text-sm"
                              value={cell.level}
                              disabled={saving === key}
                              onChange={(e) => void change(cap.key, r.role, e.target.value as Level)}
                            >
                              {cell.options.map((lv) => (
                                <option key={lv} value={lv}>{LEVEL_LABEL[lv]}</option>
                              ))}
                            </select>
                          )}
                          {cell.overridden ? <div className="mt-0.5 text-xs text-amber-600">已調整（非預設）</div> : null}
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
      ))}
    </div>
  );
}

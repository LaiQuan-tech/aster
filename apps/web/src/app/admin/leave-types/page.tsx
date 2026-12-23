"use client";

import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import { Button, Card, PrimaryButton, ErrorText, Empty, inputCls, labelCls } from "@/components/admin-ui";
import { CollapsibleCard } from "@/components/CollapsibleCard";
import { STATUTORY_LEAVES, statutoryLeaveDef, statutoryLeaveKindOf, type StatutoryLeaveKind } from "@hr/rules";
import { StatutoryPresetsCard, deductRateErrorText } from "./_statutory-presets";
import {
  getLeaveTypes,
  createLeaveType,
  updateLeaveType,
  deleteLeaveType,
  getApprovalFlows,
  setApprovalFlow,
  getEmployees,
  getBranding,
  saveTenantSettings,
  type LeaveType,
  type ApprovalFlow,
  type ApprovalFlowKind,
  type ApprovalFlowMode,
  type ApprovalFeatureSettings,
  type Employee,
} from "@/lib/admin-api";
import { getMeCached } from "@/lib/ess-state";
import { statutoryKindMissingWarning } from "@/lib/leave-balance-cap";
import {
  bossSettingNote,
  canChangeBossSetting,
  needsBossHandoverConfirm,
  privilegeErrorMessage,
  type PrivilegeViewer,
} from "@/lib/privileged-accounts";

import { EmployeeCombobox } from "@/components/EmployeeCombobox";
import { employeeOptionsOf } from "@/lib/employee-combobox";
import { isEmployeeActive, pickableEmployees } from "@/lib/employee-status";
/**
 * 可設定簽核流程的申請種類。
 *
 * `business_trip_intercity`（跨縣市出差）不是新的表單種類，而是**同一張出差單**
 * 在 `tripScope ≠ 市內` 時改查的流程：沒有設定就走「主管逐關 → 老闆」的預設鏈
 * （老闆＝下方「找不到主管時的簽核者」）。`disbursement` 是放款單（不是員工表單，
 * 但簽核鏈同一套設定，放在這裡一起維護）。
 */
const KINDS: { kind: ApprovalFlowKind; label: string; hint?: string }[] = [
  { kind: "leave", label: "請假" },
  { kind: "ot", label: "加班" },
  { kind: "fix_punch", label: "補卡" },
  { kind: "wfh", label: "在家工作" },
  { kind: "business_trip", label: "公出/出差（市內）" },
  {
    kind: "business_trip_intercity",
    label: "跨縣市出差",
    hint: "出差範圍選「跨縣市」或「海外」時走這條；不設定＝主管逐關簽完後由老闆最後簽核。",
  },
  { kind: "petty_cash", label: "零用金預支" },
  // 公務車預約（2026-11-05）：只有開啟公務車模組時才有人會送這種單；不設定＝直屬主管單關。
  { kind: "vehicle_booking", label: "公務車預約", hint: "預設：直屬主管單關（找不到主管 → 老闆 → HR）。" },
  {
    kind: "disbursement",
    label: "放款單",
    hint: "對廠商的印刷費／快遞費等放款；不設定＝建單人主管逐關 → 會計 → 老闆。",
  },
];

/** 沒有 flow 列時系統的實際行為就是直屬主管鏈，畫面預設也顯示「直屬主管」。 */
const DEFAULT_MODE: ApprovalFlowMode = "manager";

/** 三種簽核模式的 radio 標籤（順序即畫面順序）。 */
const MODE_OPTIONS: ReadonlyArray<{ value: ApprovalFlowMode; label: string }> = [
  { value: "manager", label: "直屬主管" },
  { value: "manager_hr", label: "主管逐級簽核 → HR 覆核" },
  { value: "list", label: "固定名單" },
];

const MODE_LABEL: Record<ApprovalFlowMode, string> = Object.fromEntries(MODE_OPTIONS.map((o) => [o.value, o.label])) as Record<
  ApprovalFlowMode,
  string
>;

/** API 回來的 mode 正規化：認得的三種原樣保留（不再把 manager_hr 打回 manager），其他一律視為直屬主管。 */
function normalizeMode(mode: string | null | undefined): ApprovalFlowMode {
  return mode === "list" || mode === "manager_hr" ? mode : "manager";
}

/** 扣薪比例顯示用：deduct_rate 為 null 時依 paid 推算（有薪 0、無薪 1），與 DB 欄位註解一致。 */
/** 法定假別種類：指定後給薪與額度照該種類的法規；不指定時系統只認內建代碼與精確名稱。 */
type StatutoryKindValue = "" | StatutoryLeaveKind;
const STATUTORY_KIND_OPTIONS: { value: StatutoryKindValue; label: string }[] = [
  { value: "", label: "不指定" },
  ...STATUTORY_LEAVES.map((d) => ({ value: d.kind, label: d.name })),
];
const toStatutoryKind = (v: StatutoryKindValue): StatutoryLeaveKind | null => (v === "" ? null : v);
/** 指定失敗、扣薪比例不合法定等：API 附的中文說明優先。 */
const saveErrorText = (err: unknown, fallback: string): string => {
  const message = (err as { body?: { message?: unknown } | null } | null)?.body?.message;
  return deductRateErrorText(err) ?? (typeof message === "string" && message ? message : err instanceof Error ? err.message : fallback);
};

const kindOfType = (lt: LeaveType): StatutoryLeaveKind | null => statutoryLeaveKindOf({ ...lt, statutory_kind: lt.statutoryKind });

function effectiveDeductRate(lt: Pick<LeaveType, "deduct_rate" | "paid">): number {
  if (lt.deduct_rate !== null && lt.deduct_rate !== undefined && lt.deduct_rate !== "") {
    const n = Number(lt.deduct_rate);
    if (Number.isFinite(n)) return n;
  }
  return lt.paid ? 0 : 1;
}

export default function LeaveTypesPage() {
  const [types, setTypes] = useState<LeaveType[]>([]);
  const [flows, setFlows] = useState<ApprovalFlow[]>([]);
  const [employees, setEmployees] = useState<Employee[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // create leave type
  const [name, setName] = useState("");
  const [paid, setPaid] = useState(true);
  const [special, setSpecial] = useState(false);
  const [deductRate, setDeductRate] = useState("");
  const [requiresAttachment, setRequiresAttachment] = useState(false);
  const [statutoryKind, setStatutoryKind] = useState<StatutoryKindValue>("");
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  // edit leave type
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editName, setEditName] = useState("");
  const [editPaid, setEditPaid] = useState(true);
  const [editSpecial, setEditSpecial] = useState(false);
  const [editDeductRate, setEditDeductRate] = useState("");
  const [editRequiresAttachment, setEditRequiresAttachment] = useState(false);
  const [editStatutoryKind, setEditStatutoryKind] = useState<StatutoryKindValue>("");

  // approval flows: kind -> selected approver emp ids (ordered by employee list) + 簽核模式
  const [flowDraft, setFlowDraft] = useState<Record<string, string[]>>({});
  const [flowMode, setFlowMode] = useState<Record<string, ApprovalFlowMode>>({});
  const [flowMsg, setFlowMsg] = useState<string | null>(null);
  // 找不到主管時的簽核者（老闆）：tenants.features.approval.fallbackApproverEmpId
  const [fallbackEmpId, setFallbackEmpId] = useState("");
  const [fallbackSaved, setFallbackSaved] = useState("");
  const [fallbackMsg, setFallbackMsg] = useState<string | null>(null);
  const [fallbackSaving, setFallbackSaving] = useState(false);
  // 誰能換老闆（2026-10-11 業主拍板，lib/privileged-accounts.ts）：還沒有老闆 → 任何 HR 可做第一次設定；
  // 有老闆 → 只有老闆本人（可交棒）或平台管理員。後端同樣擋（403 not_boss），這裡只是不讓人按了才被拒。
  const [viewer, setViewer] = useState<PrivilegeViewer | null>(null);

  const empName = useMemo(() => {
    const m = new Map<string, string>();
    for (const e of employees) m.set(e.id, e.name);
    return m;
  }, [employees]);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [ltRes, flowRes, empRes, brandRes, me] = await Promise.all([
        getLeaveTypes(true),
        getApprovalFlows(),
        getEmployees(),
        getBranding(),
        getMeCached().catch(() => null),
      ]);
      setViewer(me ? { id: me.id, role: me.role } : null);
      setTypes(ltRes.leaveTypes);
      setFlows(flowRes.flows);
      setEmployees(empRes.employees);
      const draft: Record<string, string[]> = {};
      const modes: Record<string, ApprovalFlowMode> = {};
      for (const f of flowRes.flows) {
        draft[f.applies_to] = f.approver_emp_ids ?? [];
        modes[f.applies_to] = normalizeMode(f.mode);
      }
      setFlowDraft(draft);
      setFlowMode(modes);
      const approval = (brandRes.features?.approval ?? null) as ApprovalFeatureSettings | null;
      const fallback = approval?.fallbackApproverEmpId ?? "";
      setFallbackEmpId(fallback);
      setFallbackSaved(fallback);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "載入失敗");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function onCreate(e: FormEvent) {
    e.preventDefault();
    setFormError(null);
    if (!name.trim()) {
      setFormError("請輸入名稱");
      return;
    }
    setSubmitting(true);
    try {
      await createLeaveType({
        name: name.trim(),
        paid,
        special,
        deductRate: deductRate.trim() === "" ? null : Number(deductRate),
        requiresAttachment,
        statutoryKind: toStatutoryKind(statutoryKind),
      });
      setName("");
      setPaid(true);
      setSpecial(false);
      setDeductRate("");
      setRequiresAttachment(false);
      setStatutoryKind("");
      await load();
    } catch (err) {
      setFormError(saveErrorText(err, "新增失敗"));
    } finally {
      setSubmitting(false);
    }
  }

  async function saveEdit(id: string) {
    if (!editName.trim()) return;
    try {
      await updateLeaveType(id, {
        name: editName.trim(),
        paid: editPaid,
        special: editSpecial,
        deductRate: editDeductRate.trim() === "" ? null : Number(editDeductRate),
        requiresAttachment: editRequiresAttachment,
        statutoryKind: toStatutoryKind(editStatutoryKind),
      });
      setEditingId(null);
      await load();
    } catch (err) {
      setError(saveErrorText(err, "更新失敗"));
    }
  }

  /** 法定假別只能停用（可恢復、不會自動建回）；公司自訂的才真的刪除。 */
  async function onDelete(lt: LeaveType) {
    const statutory = kindOfType(lt) !== null;
    if (!confirm(statutory ? `停用「${lt.name}」？員工不能再請這個假，舊假單不受影響，之後可以恢復。` : "確定刪除此假別？")) return;
    try {
      await deleteLeaveType(lt.id);
      await load();
    } catch (err) {
      setError(saveErrorText(err, statutory ? "停用失敗" : "刪除失敗"));
    }
  }

  async function onRestore(id: string) {
    try {
      await updateLeaveType(id, { disabled: false });
      await load();
    } catch (err) {
      setError(saveErrorText(err, "恢復失敗"));
    }
  }

  function toggleApprover(kind: ApprovalFlowKind, empId: string) {
    setFlowDraft((prev) => {
      const cur = prev[kind] ?? [];
      const next = cur.includes(empId) ? cur.filter((x) => x !== empId) : [...cur, empId];
      return { ...prev, [kind]: next };
    });
  }

  function modeOf(kind: ApprovalFlowKind): ApprovalFlowMode {
    return flowMode[kind] ?? DEFAULT_MODE;
  }

  async function saveFlow(kind: ApprovalFlowKind) {
    setFlowMsg(null);
    const mode = modeOf(kind);
    const selected = flowDraft[kind] ?? [];
    // 只有固定名單模式需要名單；manager／manager_hr 的簽核者由後端依部門主管鏈算，名單可以是空的
    if (mode === "list" && selected.length === 0) {
      setError("固定名單模式至少要勾選一位簽核者；若要依部門主管簽核請改選「直屬主管」或「主管逐級簽核 → HR 覆核」。");
      return;
    }
    try {
      await setApprovalFlow(kind, selected, mode);
      setFlowMsg(`${KINDS.find((k) => k.kind === kind)?.label} 簽核流程已儲存（${MODE_LABEL[mode]}）`);
      setError(null);
      await load();
    } catch (err) {
      const msg = err instanceof Error ? err.message : "";
      // 零用金／出差／放款這類一定要老闆簽的單據，流程只有老闆或平台管理員能改（後端 403 boss_only_flow；安全驗收 H3）。
      setError(msg.includes("boss_only_flow") ? "這類單據需要老闆簽核，簽核流程只有平台管理員（老闆）能修改。" : msg || "儲存簽核流程失敗");
    }
  }

  async function saveFallback() {
    setFallbackMsg(null);
    // 老闆本人把老闆換成別人（或清除）之後，自己就不能再改回來——先讓他確認。
    if (needsBossHandoverConfirm(viewer, fallbackSaved, fallbackEmpId)) {
      const next = fallbackEmpId ? (empName.get(fallbackEmpId) ?? fallbackEmpId) : "（未設定）";
      if (!window.confirm(`把老闆換成「${next}」之後，你就不能再自己改回來，只有新老闆本人或任一位平台管理員（老闆）能更換。確定嗎？`)) return;
    }
    setFallbackSaving(true);
    try {
      const res = await saveTenantSettings({
        features: { approval: { fallbackApproverEmpId: fallbackEmpId || null } },
      });
      const approval = (res.features?.approval ?? null) as ApprovalFeatureSettings | null;
      const saved = approval?.fallbackApproverEmpId ?? "";
      setFallbackEmpId(saved);
      setFallbackSaved(saved);
      setFallbackMsg(saved ? `已設定：${empName.get(saved) ?? saved}` : "已清除（找不到主管時退回 HR）");
      setError(null);
    } catch (err) {
      setError(privilegeErrorMessage(err, "boss") ?? (err instanceof Error ? err.message : "儲存簽核退路設定失敗"));
    } finally {
      setFallbackSaving(false);
    }
  }

  const bossLocked = !canChangeBossSetting(viewer, fallbackSaved || null);
  const bossNote = bossSettingNote(viewer, fallbackSaved || null);

  // 備援簽核人：在職者＋目前已設定的人（離職者標「已離職」，提醒改人）。
  const activeEmployees = pickableEmployees(employees, [fallbackEmpId]);

  return (
    <>
      {/* 法定假別：系統自動建立，這裡顯示規則與狀態，並讓 HR 指定名稱相近的公司假別 */}
      <StatutoryPresetsCard onChanged={load} />

      {/* Leave types */}
      <CollapsibleCard title="新增假別">
        <form onSubmit={onCreate} className="space-y-4">
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
            <div>
              <label className={labelCls}>名稱</label>
              <input className={inputCls} value={name} onChange={(e) => setName(e.target.value)} placeholder="特休" />
            </div>
            <div>
              <label className={labelCls}>扣薪比例（0～1）</label>
              <input
                type="number"
                min={0}
                max={1}
                step={0.5}
                className={inputCls}
                value={deductRate}
                onChange={(e) => setDeductRate(e.target.value)}
                placeholder={paid ? "留空＝0（有薪）" : "留空＝1（無薪）"}
              />
              <p className="mt-1 text-xs text-gray-400">
                留空＝依「支薪」推算：支薪 0、不支薪 1。法定假別可以給得比法定好，不能扣得比法定多（法律規定的最低標準，存檔會擋）。
              </p>
            </div>
            <div>
              <label className={labelCls}>法定假別</label>
              <select
                className={inputCls}
                value={statutoryKind}
                onChange={(e) => setStatutoryKind(e.target.value as StatutoryKindValue)}
              >
                {STATUTORY_KIND_OPTIONS.map((o) => (
                  <option key={o.value} value={o.value}>{o.label}</option>
                ))}
              </select>
              <p className="mt-1 text-xs text-gray-400">指定後，給薪與可請日數照這種法定假的規定；公司設定比法定好就用公司的</p>
            </div>
            <div className="flex items-end gap-4">
              <label className="flex items-center gap-2 pb-2 text-sm text-gray-700">
                <input type="checkbox" checked={paid} onChange={(e) => setPaid(e.target.checked)} />
                支薪
              </label>
              <label className="flex items-center gap-2 pb-2 text-sm text-gray-700">
                <input type="checkbox" checked={special} onChange={(e) => setSpecial(e.target.checked)} />
                特殊假別
              </label>
              <label className="flex items-center gap-2 pb-2 text-sm text-gray-700">
                <input
                  type="checkbox"
                  checked={requiresAttachment}
                  onChange={(e) => setRequiresAttachment(e.target.checked)}
                />
                必附憑證
              </label>
            </div>
          </div>
          {formError && <ErrorText>{formError}</ErrorText>}
          <PrimaryButton type="submit" disabled={submitting}>
            {submitting ? "新增中…" : "新增假別"}
          </PrimaryButton>
        </form>
      </CollapsibleCard>

      <Card>
        <h2 className="mb-4 text-sm font-medium text-gray-500">假別列表</h2>
        {error && <div className="mb-3"><ErrorText>{error}</ErrorText></div>}
        {loading ? (
          <Empty>載入中…</Empty>
        ) : types.length === 0 ? (
          <Empty>尚無假別</Empty>
        ) : (
          <ul className="divide-y divide-gray-100">
            {types.map((lt) => (
              <li key={lt.id} className="flex items-center justify-between gap-3 py-3">
                {editingId === lt.id ? (
                  <>
                    <div className="flex flex-1 flex-wrap items-center gap-3">
                      <input
                        className={inputCls}
                        value={editName}
                        onChange={(e) => setEditName(e.target.value)}
                      />
                      <label className="flex shrink-0 items-center gap-1 text-sm text-gray-700">
                        扣薪
                        <input
                          type="number"
                          min={0}
                          max={1}
                          step={0.5}
                          value={editDeductRate}
                          onChange={(e) => setEditDeductRate(e.target.value)}
                          placeholder={editPaid ? "0" : "1"}
                          className="w-16 rounded-md border border-gray-300 px-2 py-1 text-sm"
                          title="扣薪比例（0～1），留空＝依支薪推算；法定假別不能扣得比法定多"
                        />
                      </label>
                      <label className="flex shrink-0 items-center gap-1 text-sm text-gray-700">
                        <input
                          type="checkbox"
                          checked={editPaid}
                          onChange={(e) => setEditPaid(e.target.checked)}
                        />
                        支薪
                      </label>
                      <label className="flex shrink-0 items-center gap-1 text-sm text-gray-700">
                        <input
                          type="checkbox"
                          checked={editSpecial}
                          onChange={(e) => setEditSpecial(e.target.checked)}
                        />
                        特殊假別
                      </label>
                      <label className="flex shrink-0 items-center gap-1 text-sm text-gray-700">
                        <input
                          type="checkbox"
                          checked={editRequiresAttachment}
                          onChange={(e) => setEditRequiresAttachment(e.target.checked)}
                        />
                        必附憑證
                      </label>
                      <label className="flex shrink-0 items-center gap-1 text-sm text-gray-700">
                        法定假別
                        <select
                          value={editStatutoryKind}
                          onChange={(e) => setEditStatutoryKind(e.target.value as StatutoryKindValue)}
                          className="rounded-md border border-gray-300 px-2 py-1 text-sm"
                          aria-label="法定假別"
                        >
                          {STATUTORY_KIND_OPTIONS.map((o) => (
                            <option key={o.value} value={o.value}>{o.label}</option>
                          ))}
                        </select>
                      </label>
                    </div>
                    <div className="flex shrink-0 gap-2">
                      <Button variant="secondary" size="sm" onClick={() => setEditingId(null)}>取消</Button>
                      <Button size="sm" onClick={() => saveEdit(lt.id)}>儲存</Button>
                    </div>
                  </>
                ) : (
                  <>
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-medium text-gray-800">{lt.name}</span>
                      <span className="rounded bg-gray-100 px-1.5 py-0.5 text-xs text-gray-500">{lt.code}</span>
                      {lt.paid ? (
                        <span className="rounded-full bg-green-100 px-2 py-0.5 text-xs text-green-700">支薪</span>
                      ) : (
                        <span className="rounded-full bg-gray-100 px-2 py-0.5 text-xs text-gray-500">不支薪</span>
                      )}
                      {lt.special && (
                        <span className="rounded-full bg-blue-100 px-2 py-0.5 text-xs text-blue-700">特殊假別</span>
                      )}
                      {lt.requiresAttachment && (
                        <span className="rounded-full bg-rose-100 px-2 py-0.5 text-xs text-rose-700">必附憑證</span>
                      )}
                      {kindOfType(lt) && (
                        <span className="rounded-full bg-violet-100 px-2 py-0.5 text-xs text-violet-700">
                          法定：{statutoryLeaveDef(kindOfType(lt)!).name}
                        </span>
                      )}
                      {lt.disabledAt && <span className="rounded-full bg-gray-200 px-2 py-0.5 text-xs text-gray-600">已停用</span>}
                      {statutoryKindMissingWarning(lt) && (
                        <span
                          className="rounded-full bg-amber-100 px-2 py-0.5 text-xs text-amber-800"
                          role="note"
                          title="按「編輯」指定是哪一種法定假別；公司自己給的假可以不指定"
                        >
                          {statutoryKindMissingWarning(lt)}
                        </span>
                      )}
                      <span
                        className="rounded-full bg-amber-50 px-2 py-0.5 text-xs text-amber-700"
                        title={lt.deduct_rate !== null && lt.deduct_rate !== undefined ? "已明確設定" : "依「支薪」推算"}
                      >
                        扣薪 {Math.round(effectiveDeductRate(lt) * 100)}%
                      </span>
                    </div>
                    <div className="flex shrink-0 gap-3">
                      <button
                        onClick={() => {
                          setEditingId(lt.id);
                          setEditName(lt.name);
                          setEditPaid(lt.paid);
                          setEditSpecial(lt.special);
                          setEditDeductRate(lt.deduct_rate ?? "");
                          setEditRequiresAttachment(lt.requiresAttachment ?? false);
                          setEditStatutoryKind(lt.statutoryKind ?? "");
                        }}
                        className="text-sm text-gray-600 hover:underline"
                      >
                        編輯
                      </button>
                      {lt.disabledAt ? (
                        <button onClick={() => onRestore(lt.id)} className="text-sm text-green-700 hover:underline">
                          恢復
                        </button>
                      ) : (
                        <button onClick={() => onDelete(lt)} className="text-sm text-red-600 hover:underline">
                          {kindOfType(lt) ? "停用" : "刪除"}
                        </button>
                      )}
                    </div>
                  </>
                )}
              </li>
            ))}
          </ul>
        )}
      </Card>

      {/* Approval flows */}
      <Card>
        <h2 className="mb-1 text-sm font-medium text-gray-500">簽核流程</h2>
        <p className="mb-4 text-xs text-gray-400">
          每類申請可選「直屬主管」（依員工所屬部門的第 1 位主管單關簽核，主管是本人或未設定時往上層部門找）、
          「主管逐級簽核 → HR 覆核」（部門主管依順序逐關簽核，最後由任一 HR 覆核）或
          「固定名單」（勾選的員工依勾選順序逐關簽核）。主管找不到時退回下方設定的簽核者，再沒有就退回第一位 HR。
          部門主管的順序在「單位」頁設定（第 1 位＝小主管）。
        </p>
        {flowMsg && <p className="mb-3 text-sm text-green-600">{flowMsg}</p>}
        <div className="space-y-6">
          {KINDS.map(({ kind, label, hint }) => {
            const selected = flowDraft[kind] ?? [];
            const flow = flows.find((f) => f.applies_to === kind);
            const mode = modeOf(kind);
            return (
              <div key={kind} className="rounded-lg border border-gray-100 p-4" data-flow-kind={kind}>
                <div className="mb-3 flex items-center justify-between">
                  <div>
                    <h3 className="font-medium text-gray-800">{label}</h3>
                    {hint && <p className="mt-0.5 text-xs text-gray-400">{hint}</p>}
                  </div>
                  <Button size="sm" onClick={() => saveFlow(kind)}>儲存</Button>
                </div>
                <fieldset className="mb-3">
                  <legend className="mb-1 text-xs font-medium text-gray-500">簽核模式</legend>
                  <div className="flex flex-wrap gap-4">
                    {MODE_OPTIONS.map((option) => (
                      <label key={option.value} className="flex items-center gap-2 text-sm text-gray-700">
                        <input
                          type="radio"
                          name={`mode-${kind}`}
                          value={option.value}
                          checked={mode === option.value}
                          onChange={() => setFlowMode((prev) => ({ ...prev, [kind]: option.value }))}
                        />
                        {option.label}
                      </label>
                    ))}
                  </div>
                </fieldset>
                {/* 名單勾選區只有固定名單模式會用到；其他模式隱藏（已勾的名單保留，切回時沿用） */}
                {mode === "manager" ? (
                  <p className="text-xs text-gray-500">
                    依申請人所屬部門的第 1 位主管單關簽核；找不到主管 → 下方「找不到主管時的簽核者」→ 第一位 HR。
                    {selected.length > 0 && "（已勾選的固定名單會保留，切回「固定名單」時沿用。）"}
                  </p>
                ) : mode === "manager_hr" ? (
                  <p className="text-xs text-gray-500">
                    依部門主管的順序逐關簽核（第 1 位主管→第 2 位…，子部門簽完接母部門），最後由任一 HR 覆核。
                    沒有設主管的部門會由備援簽核人（老闆）代替主管關。
                    {selected.length > 0 && "（已勾選的固定名單會保留，切回「固定名單」時沿用。）"}
                  </p>
                ) : employees.length === 0 ? (
                  <Empty>尚無員工可指派</Empty>
                ) : (
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                    {/* 固定簽核名單：只列在職者＋已勾選的人（已離職標示，方便取消）。 */}
                    {pickableEmployees(employees, selected).map((emp) => (
                      <label key={emp.id} className="flex items-center gap-2 text-sm text-gray-700">
                        <input
                          type="checkbox"
                          checked={selected.includes(emp.id)}
                          onChange={() => toggleApprover(kind, emp.id)}
                        />
                        {emp.name}
                        {!isEmployeeActive(emp) && <span className="text-xs text-gray-400">已離職</span>}
                      </label>
                    ))}
                  </div>
                )}
                {mode === "list" && selected.length > 0 && (
                  <p className="mt-3 text-xs text-gray-500">
                    順序：{selected.map((id, i) => `${i + 1}. ${empName.get(id) ?? id}`).join("　")}
                  </p>
                )}
                {!flow && (
                  <p className="mt-2 text-xs text-gray-400">尚未儲存過設定（目前依直屬主管簽核）。</p>
                )}
              </div>
            );
          })}
        </div>
      </Card>

      {/* Fallback approver（老闆） */}
      <Card>
        <h2 className="mb-1 text-sm font-medium text-gray-500">找不到主管時的簽核者（老闆）</h2>
        <p className="mb-4 text-xs text-gray-400">
          「直屬主管」模式下，申請人沒有部門、部門沒設主管、或主管就是本人且上層也找不到時，改由這位簽核；
          未設定則退回第一位 HR。
        </p>
        {fallbackMsg && <p className="mb-3 text-sm text-green-600">{fallbackMsg}</p>}
        {/* 誰是老闆＝誰能重新開放已結算的月份，所以換老闆是特權操作：不是老闆也不是平台管理員的人看到唯讀並附說明。 */}
        {bossNote && (
          <p
            role="note"
            data-testid={`boss-setting-${bossNote.tone}`}
            className={`mb-3 rounded-lg px-3 py-2 text-sm ${bossNote.tone === "locked" ? "bg-amber-50 text-amber-800" : "bg-gray-50 text-gray-600"}`}
          >
            {bossNote.text}
          </p>
        )}
        <div className="flex flex-col gap-3 sm:flex-row sm:items-end">
          <div className="flex-1">
            <label className={labelCls} htmlFor="fallback-approver">
              簽核者
            </label>
            <EmployeeCombobox
              id="fallback-approver"
              options={employeeOptionsOf(activeEmployees)}
              value={fallbackEmpId}
              disabled={bossLocked}
              onChange={setFallbackEmpId}
              emptyLabel="（未設定：退回 HR）"
            />
          </div>
          <PrimaryButton type="button" onClick={saveFallback} disabled={bossLocked || fallbackSaving || fallbackEmpId === fallbackSaved}>
            {fallbackSaving ? "儲存中…" : "儲存"}
          </PrimaryButton>
        </div>
      </Card>
    </>
  );
}

"use client";

/**
 * 部門與組織圖（圖像化畫布）：部門＝卡片節點、上下層連線、人員＝節點內的人員卡。
 *   - 拖部門卡到另一個部門＝改上層（不能拖到自己或子孫底下）；拖到「未分部門」＝變根部門。
 *   - 拖人員卡到部門＝換部門；人員列直接開關後台權限、選角色（即時生效、變更前確認）。
 *   - 節點上直接操作：＋子部門、＋人員、編輯（改名/主管）、刪除；畫布可縮放、拖背景平移。
 * 權限模型：employees.role（platform_admin 平台管理員／hr_admin HR 全後台／accountant 會計財務範圍／
 * manager 主管無後台／employee 一般員工）。變更走 PATCH /employees/:id，後端守門：只有 HR 以上能改、
 * platform_admin 只有 platform_admin 能指派、受保護帳號角色只有老闆/platform_admin 能改、
 * 最後一位在職管理員不能降級或停用（409 last_admin）。
 */
import { apiErrorMessage } from "@/lib/api-client";
import { SearchableSelect } from "@/components/SearchableSelect";
import { useCallback, useEffect, useMemo, useState, type DragEvent, type FormEvent } from "react";
import Link from "next/link";
import { Button, Card, EmptyState, InlineError, PrimaryButton, Skeleton, inputCls, labelCls, useToast } from "@/components/admin-ui";
import {
  createDepartment,
  deleteDepartment,
  getDepartments,
  getEmployees,
  updateDepartment,
  updateEmployee,
  type Department,
  type Employee,
} from "@/lib/admin-api";
import { bulkInviteEmployees, toInviteCsv } from "@/lib/auth-api";
import { describeEmployeeError } from "@/lib/employee-errors";
import { employeeRoleLabel } from "@/lib/employee-edit";
import { isEmployeeActive } from "@/lib/employee-status";
import { getMeCached } from "@/lib/ess-state";
import { managerIdsOf, managerLabelOf } from "@/lib/manager-order";
import { isAdminRole } from "@/lib/roles";
import { ManagerOrderEditor } from "./_components/ManagerOrderEditor";

const UNASSIGNED = "__unassigned__";

const ROLE_OPTIONS: { value: string; label: string; scope: string }[] = [
  { value: "accountant", label: "會計", scope: "可進後台：專案與財務、報銷、預支、出勤月表、人員基本資料（看不到薪資）" },
  { value: "general_affairs", label: "總務行政", scope: "只進總務區：公務車、值日／總機、公告與公司資訊（看不到薪資／財務／人事明細）" },
  { value: "hr_admin", label: "HR 管理員", scope: "全後台：人事、薪資、設定都能管理" },
  { value: "platform_admin", label: "平台管理員（老闆）", scope: "全後台＋老闆權限（指派管理員、重新開放鎖定月份等）" },
];

type DragPayload = { type: "dept" | "person"; id: string };
type Panel =
  | { kind: "addDept"; parentId: string | null }
  | { kind: "editDept"; dept: Department }
  | { kind: "addPerson"; deptId: string | null }
  | null;

export default function DepartmentsPage() {
  const toast = useToast();
  const [rows, setRows] = useState<Department[]>([]);
  const [employees, setEmployees] = useState<Employee[]>([]);
  const [me, setMe] = useState<{ id: string; role: string } | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [keyword, setKeyword] = useState("");
  const [panel, setPanel] = useState<Panel>(null);
  const [drag, setDrag] = useState<DragPayload | null>(null);
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [deptRes, employeeRes] = await Promise.all([getDepartments(), getEmployees()]);
      setRows(deptRes.departments);
      setEmployees(employeeRes.employees);
      setError(null);
    } catch (err) {
      setError(apiErrorMessage(err, "載入失敗"));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
    getMeCached()
      .then((m) => setMe({ id: m.id, role: m.role }))
      .catch(() => setMe(null));
  }, [load]);

  const activeEmployees = useMemo(() => employees.filter((e) => isEmployeeActive(e)), [employees]);
  const peopleByDept = useMemo(() => {
    const map = new Map<string, Employee[]>();
    for (const e of activeEmployees) {
      const key = e.dept_id && rows.some((r) => r.id === e.dept_id) ? e.dept_id : UNASSIGNED;
      map.set(key, [...(map.get(key) ?? []), e]);
    }
    for (const list of map.values()) list.sort((a, b) => (a.emp_no ?? "").localeCompare(b.emp_no ?? "") || a.name.localeCompare(b.name, "zh-TW"));
    return map;
  }, [activeEmployees, rows]);

  const childrenOf = useMemo(() => {
    const map = new Map<string | null, Department[]>();
    const ids = new Set(rows.map((r) => r.id));
    for (const r of rows) {
      const parent = r.parent_id && ids.has(r.parent_id) ? r.parent_id : null;
      map.set(parent, [...(map.get(parent) ?? []), r]);
    }
    return map;
  }, [rows]);

  const descendantIds = useCallback(
    (deptId: string): Set<string> => {
      const out = new Set<string>();
      const stack = [...(childrenOf.get(deptId) ?? [])];
      while (stack.length > 0) {
        const d = stack.pop()!;
        if (out.has(d.id)) continue;
        out.add(d.id);
        stack.push(...(childrenOf.get(d.id) ?? []));
      }
      return out;
    },
    [childrenOf],
  );

  const subtreePeopleCount = useCallback(
    (deptId: string): number => {
      let n = peopleByDept.get(deptId)?.length ?? 0;
      for (const id of descendantIds(deptId)) n += peopleByDept.get(id)?.length ?? 0;
      return n;
    },
    [peopleByDept, descendantIds],
  );

  const deptById = useMemo(() => new Map(rows.map((r) => [r.id, r])), [rows]);
  const adminCount = activeEmployees.filter((e) => isAdminRole(e.role)).length;

  const kw = keyword.trim().toLowerCase();
  const matchDeptIds = useMemo(() => {
    if (!kw) return null;
    const out = new Set<string>();
    for (const d of rows) if (d.name.toLowerCase().includes(kw) || d.code.toLowerCase().includes(kw)) out.add(d.id);
    for (const e of activeEmployees) {
      if (`${e.emp_no ?? ""} ${e.name}`.toLowerCase().includes(kw)) out.add(e.dept_id ?? UNASSIGNED);
    }
    return out;
  }, [kw, rows, activeEmployees]);

  /* ------------------------------------------------------------ 拖曳 --- */

  function canDrop(targetDeptId: string): boolean {
    if (!drag) return false;
    if (drag.type === "person") {
      const person = employees.find((e) => e.id === drag.id);
      if (!person) return false;
      const current = person.dept_id && deptById.has(person.dept_id) ? person.dept_id : UNASSIGNED;
      return current !== targetDeptId;
    }
    // 部門：不能拖到自己或子孫底下（循環）；拖到未分部門＝變根部門。
    if (targetDeptId === drag.id) return false;
    if (targetDeptId !== UNASSIGNED && descendantIds(drag.id).has(targetDeptId)) return false;
    const dept = deptById.get(drag.id);
    const currentParent = dept?.parent_id && deptById.has(dept.parent_id) ? dept.parent_id : UNASSIGNED;
    return currentParent !== targetDeptId;
  }

  function onDragStart(e: DragEvent, payload: DragPayload) {
    setDrag(payload);
    e.dataTransfer.setData("text/plain", JSON.stringify(payload));
    e.dataTransfer.effectAllowed = "move";
  }
  function onDragEnd() {
    setDrag(null);
    setDropTarget(null);
  }
  function onNodeDragOver(e: DragEvent, targetDeptId: string) {
    if (!drag) return;
    if (canDrop(targetDeptId)) {
      e.preventDefault();
      e.dataTransfer.dropEffect = "move";
      setDropTarget(targetDeptId);
    } else {
      e.dataTransfer.dropEffect = "none";
      setDropTarget(null);
    }
  }

  async function onNodeDrop(e: DragEvent, targetDeptId: string) {
    e.preventDefault();
    const payload = drag;
    setDrag(null);
    setDropTarget(null);
    if (!payload || busy) return;
    setBusy(true);
    try {
      if (payload.type === "person") {
        const person = employees.find((x) => x.id === payload.id);
        await updateEmployee(payload.id, { deptId: targetDeptId === UNASSIGNED ? null : targetDeptId });
        toast.show(`已把 ${person?.name ?? "人員"} 移到${targetDeptId === UNASSIGNED ? "未分部門" : deptById.get(targetDeptId)?.name}`, "success");
      } else {
        const dept = deptById.get(payload.id);
        await updateDepartment(payload.id, { parentId: targetDeptId === UNASSIGNED ? null : targetDeptId });
        toast.show(`已把「${dept?.name}」移到${targetDeptId === UNASSIGNED ? "根層" : `「${deptById.get(targetDeptId)?.name}」底下`}`, "success");
      }
      await load();
    } catch (err) {
      toast.show(describeEmployeeError(err, "移動失敗"), "error");
    } finally {
      setBusy(false);
    }
  }

  /* -------------------------------------------------------- 權限變更 --- */

  async function changeRole(person: Employee, newRole: string) {
    if (newRole === person.role || busy) return;
    const opt = ROLE_OPTIONS.find((o) => o.value === newRole);
    const scope = opt ? opt.scope : "不能使用後台（只能用員工端）";
    const selfNote = me && person.id === me.id ? "\n⚠️ 這是你自己的帳號，變更後你自己的後台權限會立刻改變。" : "";
    if (!window.confirm(`把 ${person.name} 的後台權限改為「${employeeRoleLabel(newRole)}」？\n${scope}。變更即時生效。${selfNote}`)) return;
    setBusy(true);
    try {
      await updateEmployee(person.id, { role: newRole });
      toast.show(`已更新 ${person.name} 的權限：${employeeRoleLabel(newRole)}`, "success");
      await load();
    } catch (err) {
      toast.show(describeEmployeeError(err, "權限變更失敗"), "error");
    } finally {
      setBusy(false);
    }
  }

  async function onDeleteDept(dept: Department) {
    const people = subtreePeopleCount(dept.id);
    if (!window.confirm(`確定刪除「${dept.name}」？${people > 0 ? `底下還有 ${people} 人，刪除可能失敗。` : ""}`)) return;
    try {
      await deleteDepartment(dept.id);
      toast.show("已刪除部門", "success");
      await load();
    } catch (err) {
      toast.show(apiErrorMessage(err, "刪除失敗（可能仍有員工或子部門）"), "error");
    }
  }

  const dragLabel = drag
    ? drag.type === "dept"
      ? `部門「${deptById.get(drag.id)?.name ?? ""}」`
      : (employees.find((e) => e.id === drag.id)?.name ?? "人員")
    : null;

  /* ------------------------------------------------------------ 節點 --- */

  function PersonRow({ person }: { person: Employee }) {
    const hasAdmin = isAdminRole(person.role);
    return (
      <div
        draggable
        onDragStart={(e) => onDragStart(e, { type: "person", id: person.id })}
        onDragEnd={onDragEnd}
        className={`flex flex-wrap items-center gap-2 rounded-lg border border-gray-100 bg-white px-2.5 py-2 ${drag?.type === "person" && drag.id === person.id ? "opacity-40" : ""}`}
        data-person-row={person.id}
      >
        <span className="cursor-grab rounded bg-gray-50 px-1.5 py-1 text-xs text-gray-400" title="按住拖到其他部門">⠿ 拖</span>
        <Link href={`/admin/employees/${person.id}`} className="min-w-[120px] flex-1 truncate text-sm font-medium text-gray-900 hover:underline">
          {person.name}
          {person.emp_no && <span className="ml-1 text-xs font-normal text-gray-400">{person.emp_no}</span>}
        </Link>
        <label className="flex items-center gap-1 text-xs text-gray-500">移到
          <select aria-label={`把 ${person.name} 移到部門`} className="rounded-md border border-gray-200 bg-white px-1.5 py-1 text-xs" value={person.dept_id && deptById.has(person.dept_id) ? person.dept_id : UNASSIGNED} disabled={busy}
            onChange={(e)=>{ const t=e.target.value; void (async()=>{ setBusy(true); try{ await updateEmployee(person.id,{deptId:t===UNASSIGNED?null:t}); toast.show(`已把 ${person.name} 移到${t===UNASSIGNED?"未分部門":deptById.get(t)?.name}`,"success"); await load(); }catch(err){ toast.show(describeEmployeeError(err,"移動失敗"),"error"); } finally{ setBusy(false);} })(); }}>
            <option value={UNASSIGNED}>未分部門</option>
            {rows.map((d)=><option key={d.id} value={d.id}>{d.name}</option>)}
          </select>
        </label>
        <label className="flex items-center gap-1 text-xs text-gray-500">後台權限
          <select aria-label={`${person.name} 後台權限`} className={`rounded-md border px-1.5 py-1 text-xs ${hasAdmin?"border-blue-200 bg-blue-50 font-medium text-blue-700":"border-gray-200 bg-white text-gray-500"}`} value={hasAdmin?person.role:"employee"} disabled={busy} onChange={(e)=>void changeRole(person,e.target.value)}>
            <option value="employee">無後台（員工端）</option>
            {ROLE_OPTIONS.map((o)=><option key={o.value} value={o.value} disabled={o.value==="platform_admin" && me?.role!=="platform_admin" && person.role!=="platform_admin"}>{o.label}</option>)}
          </select>
        </label>
      </div>
    );
  }

  function DeptSection({ deptId, depth = 0 }: { deptId: string; depth?: number }) {
    const isUnassigned = deptId === UNASSIGNED;
    const dept = isUnassigned ? null : deptById.get(deptId);
    const people = peopleByDept.get(deptId) ?? [];
    const kids = isUnassigned ? [] : (childrenOf.get(deptId) ?? []);
    const isCollapsed = collapsed.has(deptId);
    const isDrop = dropTarget === deptId;
    const dimmed = matchDeptIds !== null && !matchDeptIds.has(deptId);
    const managerLabel = dept ? managerLabelOf(dept) : "";
    if (dimmed && !isUnassigned) return null;
    return (
      <div style={{ marginLeft: depth * 24 }} className="mt-2">
        <section
          data-org-node={deptId}
          onDragOver={(e) => onNodeDragOver(e, deptId)}
          onDragLeave={() => setDropTarget((t) => (t === deptId ? null : t))}
          onDrop={(e) => void onNodeDrop(e, deptId)}
          className={`rounded-2xl border-2 bg-white transition ${isDrop ? "border-green-500 bg-green-50 ring-4 ring-green-200" : isUnassigned && people.length>0 ? "border-amber-300 bg-amber-50/50" : "border-gray-200"}`}
        >
          <div draggable={!isUnassigned} onDragStart={(e)=>dept&&onDragStart(e,{type:"dept",id:dept.id})} onDragEnd={onDragEnd}
            className={`flex flex-wrap items-center gap-2 rounded-t-2xl px-3 py-2.5 ${isUnassigned?"bg-amber-100/60":"cursor-grab bg-slate-50"}`} title={isUnassigned?undefined:"按住拖到其他部門＝改上層"}>
            {kids.length>0 && <button type="button" aria-label={isCollapsed?"展開子部門":"收合子部門"} className="rounded-md px-1 text-gray-500 hover:bg-gray-100" onClick={()=>setCollapsed(prev=>{const n=new Set(prev); if(n.has(deptId))n.delete(deptId); else n.add(deptId); return n;})}>{isCollapsed?"▸":"▾"}</button>}
            {!isUnassigned && <span className="rounded bg-white px-1.5 py-0.5 text-xs text-gray-400">⠿ 拖部門</span>}
            <span className="text-base font-bold text-gray-900">{isUnassigned?"⚠️ 未分部門":dept?.name}</span>
            <span className="rounded-full bg-white px-2 py-0.5 text-xs tabular-nums text-gray-600">{isUnassigned?people.length:subtreePeopleCount(deptId)} 人</span>
            {managerLabel && <span className="text-xs text-gray-500">主管：{managerLabel}</span>}
            {isUnassigned && people.length>0 && <span className="text-xs font-medium text-amber-700">請把這些人拖到下面部門，或用每列「移到」選部門</span>}
            {isDrop && <span className="ml-auto rounded-full bg-green-600 px-2 py-0.5 text-xs font-bold text-white">放開就移到這裡</span>}
            <span className="ml-auto flex gap-1">
              {!isUnassigned && <button type="button" className="rounded-md border border-gray-200 bg-white px-2 py-1 text-xs" onClick={()=>setPanel({kind:"addDept",parentId:deptId})}>＋子部門</button>}
              <button type="button" className="rounded-md border border-gray-200 bg-white px-2 py-1 text-xs" onClick={()=>setPanel({kind:"addPerson",deptId:isUnassigned?null:deptId})}>＋人員</button>
              {dept && <><button type="button" className="rounded-md border border-gray-200 bg-white px-2 py-1 text-xs" onClick={()=>setPanel({kind:"editDept",dept})}>編輯</button>
              <button type="button" className="rounded-md border border-gray-200 bg-white px-2 py-1 text-xs text-red-600" onClick={()=>void onDeleteDept(dept)}>刪除</button></>}
            </span>
          </div>
          <div className="space-y-1.5 px-3 py-2">
            {people.length===0 ? <p className="rounded-lg border border-dashed border-gray-200 py-2 text-center text-xs text-gray-400">把人員拖到這裡，或按右上「＋人員」</p>
              : people.map((person)=><PersonRow key={person.id} person={person} />)}
          </div>
        </section>
        {!isCollapsed && kids.map((k)=><DeptSection key={k.id} deptId={k.id} depth={depth+1} />)}
      </div>
    );
  }

  /* ------------------------------------------------------------ 畫面 --- */

  return (
    <div className="space-y-4">
      <Card>
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="text-base font-semibold text-gray-900">公司組織表（組織圖）</h2>
          <span className="text-xs tabular-nums text-gray-400">
            {rows.length} 個部門 · 在職 {activeEmployees.length} 人 · 可用後台 {adminCount} 人
            {(peopleByDept.get(UNASSIGNED)?.length ?? 0) > 0 && ` · 未分部門 ${peopleByDept.get(UNASSIGNED)!.length} 人`}
          </span>
          <div className="ml-auto flex flex-wrap items-center gap-2">
            <input
              value={keyword}
              onChange={(e) => setKeyword(e.target.value)}
              placeholder="搜尋部門或人員"
              aria-label="搜尋部門或人員"
              className="w-44 rounded-lg border border-gray-200 px-3 py-1.5 text-sm"
            />
            <PrimaryButton onClick={() => setPanel({ kind: "addDept", parentId: null })}>＋新增部門</PrimaryButton>
          </div>
        </div>
        <ol className="mt-2 grid gap-1.5 text-sm text-gray-700 sm:grid-cols-3">
          <li className="rounded-lg bg-blue-50 px-3 py-2"><b>1. 換部門</b>：拖人員列到部門，或用「移到」直接選</li>
          <li className="rounded-lg bg-blue-50 px-3 py-2"><b>2. 改組織層級</b>：拖部門標題到另一個部門底下</li>
          <li className="rounded-lg bg-blue-50 px-3 py-2"><b>3. 後台權限</b>：每人右邊選「無後台／會計／HR…」即時生效</li>
        </ol>
        {drag && (
          <p role="status" className="mt-2 rounded-lg bg-blue-50 px-3 py-1.5 text-xs font-medium text-blue-700">
            拖曳中：{dragLabel}
            {dropTarget ? ` → 放開移到「${dropTarget === UNASSIGNED ? "未分部門" : deptById.get(dropTarget)?.name}」` : "（移到目標部門上放開）"}
          </p>
        )}
        {error && <InlineError className="mt-2">{error}</InlineError>}

        {loading ? (
          <Skeleton lines={6} />
        ) : rows.length === 0 && activeEmployees.length === 0 ? (
          error ? <EmptyState title="讀不到資料，請重試" /> : <EmptyState title="尚無部門與人員" hint="按「＋新增部門」建立第一個部門" />
        ) : (
          <div data-testid="org-tree">
            {(peopleByDept.get(UNASSIGNED)?.length ?? 0) > 0 && <DeptSection deptId={UNASSIGNED} />}
            {(childrenOf.get(null) ?? []).map((d) => <DeptSection key={d.id} deptId={d.id} />)}
            {(peopleByDept.get(UNASSIGNED)?.length ?? 0) === 0 && <DeptSection deptId={UNASSIGNED} />}
          </div>
        )}
      </Card>

      {panel && (
        <DeptPanel
          panel={panel}
          rows={rows}
          employees={employees}
          meRole={me?.role ?? null}
          onClose={() => setPanel(null)}
          onDone={async (msg) => {
            toast.show(msg, "success");
            setPanel(null);
            await load();
          }}
          onError={(msg) => toast.show(msg, "error")}
        />
      )}
    </div>
  );
}

/* ---------------------------------------------------------- 操作面板 --- */

function DeptPanel({
  panel,
  rows,
  employees,
  meRole,
  onClose,
  onDone,
  onError,
}: {
  panel: NonNullable<Panel>;
  rows: Department[];
  employees: Employee[];
  meRole: string | null;
  onClose: () => void;
  onDone: (msg: string) => Promise<void>;
  onError: (msg: string) => void;
}) {
  const deptName = (id: string | null) => (id ? (rows.find((r) => r.id === id)?.name ?? "") : "根層");
  const [name, setName] = useState(panel.kind === "editDept" ? panel.dept.name : "");
  const [parentId, setParentId] = useState(panel.kind === "editDept" ? (panel.dept.parent_id ?? "") : panel.kind === "addDept" ? (panel.parentId ?? "") : "");
  const [managerEmpIds, setManagerEmpIds] = useState<readonly string[]>(panel.kind === "editDept" ? managerIdsOf(panel.dept) : []);
  const [email, setEmail] = useState("");
  const [role, setRole] = useState("employee");
  const [inviteLink, setInviteLink] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const employeeName = useMemo(
    () => new Map(employees.map((e) => [e.id, e.emp_no ? `${e.emp_no} · ${e.name}` : e.name])),
    [employees],
  );

  const title =
    panel.kind === "addDept"
      ? `新增部門（上層：${deptName(panel.parentId)}）`
      : panel.kind === "editDept"
        ? `編輯部門：${panel.dept.name}`
        : `新增人員（${panel.deptId ? deptName(panel.deptId) : "未分部門"}）`;

  async function submit(event: FormEvent) {
    event.preventDefault();
    setFormError(null);
    setSubmitting(true);
    try {
      if (panel.kind === "addDept") {
        if (!name.trim()) throw new Error("請輸入部門名稱");
        await createDepartment({ name: name.trim(), parentId: parentId || null, managerEmpIds: [...managerEmpIds] });
        await onDone("已新增部門");
      } else if (panel.kind === "editDept") {
        if (!name.trim()) throw new Error("請輸入部門名稱");
        await updateDepartment(panel.dept.id, { name: name.trim(), parentId: parentId || null, managerEmpIds: [...managerEmpIds] });
        await onDone("已更新部門");
      } else {
        if (!name.trim() || !email.trim()) throw new Error("請填姓名與 Email");
        const res = await bulkInviteEmployees(
          toInviteCsv({
            name: name.trim(),
            email: email.trim(),
            deptName: panel.deptId ? deptName(panel.deptId) : undefined,
            role,
          }),
          { singleCreate: true },
        );
        const row = res.rows[0];
        if (!row || row.action === "skipped") throw new Error(row?.error ?? "邀請失敗");
        if (row.link) {
          setInviteLink(row.link);
          setSubmitting(false);
          return;
        }
        await onDone(`已建立 ${name.trim()} 的帳號並寄出邀請信`);
      }
    } catch (err) {
      const msg = describeEmployeeError(err, "操作失敗");
      setFormError(msg);
      onError(msg);
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Card title={title}>
      <form onSubmit={submit} className="grid grid-cols-1 gap-4 lg:grid-cols-3">
        <div>
          <label className={labelCls}>{panel.kind === "addPerson" ? "姓名" : "部門名稱"}</label>
          <input className={inputCls} value={name} onChange={(e) => setName(e.target.value)} autoFocus />
        </div>
        {panel.kind === "addPerson" ? (
          <>
            <div>
              <label className={labelCls}>Email（寄邀請信、自設密碼）</label>
              <input className={inputCls} type="email" value={email} onChange={(e) => setEmail(e.target.value)} />
            </div>
            <div>
              <label className={labelCls}>後台權限</label>
              <select className={inputCls} value={role} onChange={(e) => setRole(e.target.value)}>
                <option value="employee">一般員工（無後台）</option>
                {ROLE_OPTIONS.map((o) => (
                  <option key={o.value} value={o.value} disabled={o.value === "platform_admin" && meRole !== "platform_admin"}>
                    {o.label}
                  </option>
                ))}
              </select>
            </div>
          </>
        ) : (
          <>
            <div>
              <label className={labelCls}>上層部門</label>
              <SearchableSelect
                options={rows
                  .filter((r) => {
                    if (panel.kind !== "editDept") return true;
                    if (r.id === panel.dept.id) return false;
                    // 不能選自己或子孫當上層（循環）
                    let cur: Department | undefined = r;
                    const seen = new Set<string>();
                    while (cur?.parent_id && !seen.has(cur.id)) {
                      if (cur.parent_id === panel.dept.id) return false;
                      seen.add(cur.id);
                      cur = rows.find((x) => x.id === cur!.parent_id);
                    }
                    return true;
                  })
                  .map((r) => ({ id: r.id, label: `${r.code} · ${r.name}`, searchText: `${r.code} ${r.name}` }))}
                value={parentId}
                onChange={setParentId}
                placeholder="輸入部門編號／名稱搜尋"
                emptyLabel="根層"
                ariaLabel="上層部門"
              />
            </div>
            <div>
              <label className={labelCls}>主管（依簽核順序：第 1 位＝小主管）</label>
              <ManagerOrderEditor
                idPrefix="dept-panel"
                value={managerEmpIds}
                onChange={setManagerEmpIds}
                employees={employees}
                employeeName={(id) => employeeName.get(id)}
                disabled={submitting}
              />
            </div>
          </>
        )}
        <div className="flex items-end gap-2 lg:col-span-3">
          <PrimaryButton type="submit" disabled={submitting}>
            {submitting ? "處理中…" : panel.kind === "addPerson" ? "建立並寄邀請" : "儲存"}
          </PrimaryButton>
          <Button variant="secondary" onClick={onClose}>
            取消
          </Button>
        </div>
      </form>
      {inviteLink && (
        <div className="mt-3 rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-800">
          帳號已建立（未寄信），請複製邀請連結轉交本人：
          <span className="mt-1 block break-all font-mono text-xs">{inviteLink}</span>
          <button type="button" className="mt-2 text-xs font-medium underline" onClick={() => void onDone("已新增人員")}>
            完成
          </button>
        </div>
      )}
      {formError && <InlineError className="mt-2">{formError}</InlineError>}
    </Card>
  );
}

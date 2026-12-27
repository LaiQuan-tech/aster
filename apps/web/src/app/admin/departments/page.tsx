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
import { SearchableSelect } from "@/components/SearchableSelect";
import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent, type FormEvent, type PointerEvent } from "react";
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
import { layoutOrgCanvas, orgNodeHeight, ORG_NODE_W, type OrgLayoutNode } from "@/lib/org-canvas-layout";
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
  const [zoom, setZoom] = useState(1);
  const [keyword, setKeyword] = useState("");
  const [panel, setPanel] = useState<Panel>(null);
  const [drag, setDrag] = useState<DragPayload | null>(null);
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const canvasRef = useRef<HTMLDivElement>(null);
  const panRef = useRef<{ x: number; y: number; sl: number; st: number } | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [deptRes, employeeRes] = await Promise.all([getDepartments(), getEmployees()]);
      setRows(deptRes.departments);
      setEmployees(employeeRes.employees);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "載入失敗");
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

  /** 畫布節點樹（含未分部門偽節點，放在最後一個根）。 */
  const layoutTree = useMemo((): OrgLayoutNode[] => {
    const build = (d: Department): OrgLayoutNode => ({
      id: d.id,
      height: orgNodeHeight(peopleByDept.get(d.id)?.length ?? 0),
      children: collapsed.has(d.id) ? [] : (childrenOf.get(d.id) ?? []).map(build),
    });
    const roots = (childrenOf.get(null) ?? []).map(build);
    roots.push({ id: UNASSIGNED, height: orgNodeHeight(peopleByDept.get(UNASSIGNED)?.length ?? 0), children: [] });
    return roots;
  }, [childrenOf, collapsed, peopleByDept]);

  const layout = useMemo(() => layoutOrgCanvas(layoutTree), [layoutTree]);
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
      toast.show(err instanceof Error ? err.message : "刪除失敗（可能仍有員工或子部門）", "error");
    }
  }

  function fitZoom() {
    const el = canvasRef.current;
    if (!el || layout.width === 0) return;
    setZoom(Math.min(1, Math.max(0.3, (el.clientWidth - 24) / layout.width)));
  }

  function onCanvasPointerDown(e: PointerEvent<HTMLDivElement>) {
    if ((e.target as Element).closest("[data-org-node]")) return;
    const el = canvasRef.current;
    if (!el) return;
    panRef.current = { x: e.clientX, y: e.clientY, sl: el.scrollLeft, st: el.scrollTop };
  }
  function onCanvasPointerMove(e: PointerEvent<HTMLDivElement>) {
    const pan = panRef.current;
    const el = canvasRef.current;
    if (!pan || !el) return;
    el.scrollLeft = pan.sl - (e.clientX - pan.x);
    el.scrollTop = pan.st - (e.clientY - pan.y);
  }

  const dragLabel = drag
    ? drag.type === "dept"
      ? `部門「${deptById.get(drag.id)?.name ?? ""}」`
      : (employees.find((e) => e.id === drag.id)?.name ?? "人員")
    : null;

  /* ------------------------------------------------------------ 節點 --- */

  function PersonRow({ person }: { person: Employee }) {
    const hasAdmin = isAdminRole(person.role);
    const roleValue = hasAdmin ? person.role : "hr_admin";
    return (
      <div
        draggable
        onDragStart={(e) => onDragStart(e, { type: "person", id: person.id })}
        onDragEnd={onDragEnd}
        className={`rounded-lg border border-gray-100 bg-white px-2 py-1.5 ${drag?.type === "person" && drag.id === person.id ? "opacity-40" : ""}`}
        data-person-row={person.id}
      >
        <div className="flex items-center gap-1.5">
          <span className="cursor-grab text-gray-300" title="拖曳換部門" aria-hidden>⠿</span>
          <Link href={`/admin/employees/${person.id}`} className="min-w-0 flex-1 truncate text-sm font-medium text-gray-900 hover:underline">
            {person.name}
            {person.emp_no && <span className="ml-1 text-xs font-normal text-gray-400">{person.emp_no}</span>}
          </Link>
          {hasAdmin && (
            <span className="shrink-0 rounded-full bg-blue-50 px-1.5 py-0.5 text-[11px] font-medium text-blue-700">{employeeRoleLabel(person.role)}</span>
          )}
        </div>
        <div className="mt-1 flex items-center gap-2 pl-5">
          <label className="flex shrink-0 cursor-pointer items-center gap-1 text-xs text-gray-500">
            <button
              type="button"
              role="switch"
              aria-checked={hasAdmin}
              aria-label={`${person.name} 後台權限`}
              disabled={busy}
              onClick={() => void changeRole(person, hasAdmin ? "employee" : roleValue)}
              className={`relative h-5 w-9 shrink-0 rounded-full transition ${hasAdmin ? "bg-blue-600" : "bg-gray-200"}`}
            >
              <span className={`absolute top-0.5 h-4 w-4 rounded-full bg-white shadow transition-all ${hasAdmin ? "left-[18px]" : "left-0.5"}`} />
            </button>
            後台
          </label>
          <select
            aria-label={`${person.name} 後台角色`}
            className="min-w-0 flex-1 rounded-md border border-gray-200 bg-white px-1.5 py-1 text-xs disabled:bg-gray-50 disabled:text-gray-400"
            value={roleValue}
            disabled={!hasAdmin || busy}
            onChange={(e) => void changeRole(person, e.target.value)}
          >
            {ROLE_OPTIONS.map((o) => (
              <option key={o.value} value={o.value} disabled={o.value === "platform_admin" && me?.role !== "platform_admin" && person.role !== "platform_admin"}>
                {o.label}
                {o.value === "platform_admin" && me?.role !== "platform_admin" && person.role !== "platform_admin" ? "（僅平台管理員可指派）" : ""}
              </option>
            ))}
          </select>
        </div>
      </div>
    );
  }

  function DeptNode({ deptId }: { deptId: string }) {
    const pos = layout.positions.get(deptId);
    if (!pos) return null;
    const isUnassigned = deptId === UNASSIGNED;
    const dept = isUnassigned ? null : deptById.get(deptId);
    const people = peopleByDept.get(deptId) ?? [];
    const kids = isUnassigned ? [] : (childrenOf.get(deptId) ?? []);
    const isCollapsed = collapsed.has(deptId);
    const isDrop = dropTarget === deptId;
    const dimmed = matchDeptIds !== null && !matchDeptIds.has(deptId);
    const managerLabel = dept ? managerLabelOf(dept) : "";
    return (
      <div
        data-org-node={deptId}
        onDragOver={(e) => onNodeDragOver(e, deptId)}
        onDragLeave={() => setDropTarget((t) => (t === deptId ? null : t))}
        onDrop={(e) => void onNodeDrop(e, deptId)}
        className={`absolute rounded-2xl border bg-white shadow-sm transition ${isDrop ? "border-green-500 ring-4 ring-green-200" : "border-gray-200"} ${dimmed ? "opacity-35" : ""} ${drag?.type === "dept" && drag.id === deptId ? "opacity-40" : ""}`}
        style={{ left: pos.x, top: pos.y, width: ORG_NODE_W, minHeight: pos.height }}
      >
        <div
          draggable={!isUnassigned}
          onDragStart={(e) => dept && onDragStart(e, { type: "dept", id: dept.id })}
          onDragEnd={onDragEnd}
          className={`flex items-center gap-1.5 rounded-t-2xl px-3 py-2 ${isUnassigned ? "bg-gray-50" : "cursor-grab bg-slate-50 active:cursor-grabbing"}`}
          title={isUnassigned ? undefined : "拖曳部門卡到另一個部門＝改上層"}
        >
          {!isUnassigned && <span className="text-gray-300" aria-hidden>⠿</span>}
          <span className="min-w-0 flex-1 truncate font-semibold text-gray-900">{isUnassigned ? "未分部門" : dept?.name}</span>
          <span className="shrink-0 rounded-full bg-gray-100 px-1.5 py-0.5 text-[11px] tabular-nums text-gray-500">
            {isUnassigned ? `${people.length} 人` : `${subtreePeopleCount(deptId)} 人`}
          </span>
          {kids.length > 0 && (
            <button
              type="button"
              aria-label={isCollapsed ? "展開子部門" : "收合子部門"}
              className="shrink-0 rounded-md px-1 text-xs text-gray-500 hover:bg-gray-100"
              onClick={() =>
                setCollapsed((prev) => {
                  const next = new Set(prev);
                  if (next.has(deptId)) next.delete(deptId);
                  else next.add(deptId);
                  return next;
                })
              }
            >
              {isCollapsed ? `▸ ${kids.length}` : "▾"}
            </button>
          )}
        </div>
        <div className="px-3 pt-1 text-[11px] text-gray-400">
          {isUnassigned ? "拖人員到這裡＝移出部門；拖部門到這裡＝變根部門" : `${dept?.code ?? ""}${managerLabel ? ` · 主管 ${managerLabel}` : ""}`}
        </div>
        <div className="space-y-1.5 px-2.5 py-2">
          {people.length === 0 ? (
            <p className="py-1 text-center text-xs text-gray-300">尚無人員（拖人員卡到這裡）</p>
          ) : (
            people.map((person) => <PersonRow key={person.id} person={person} />)
          )}
        </div>
        <div className="flex gap-1 px-2.5 pb-2.5">
          {!isUnassigned && (
            <button type="button" className="flex-1 rounded-md border border-gray-200 py-1 text-xs text-gray-600 hover:bg-gray-50" onClick={() => setPanel({ kind: "addDept", parentId: deptId })}>
              ＋子部門
            </button>
          )}
          <button
            type="button"
            className="flex-1 rounded-md border border-gray-200 py-1 text-xs text-gray-600 hover:bg-gray-50"
            onClick={() => setPanel({ kind: "addPerson", deptId: isUnassigned ? null : deptId })}
          >
            ＋人員
          </button>
          {dept && (
            <>
              <button type="button" className="rounded-md border border-gray-200 px-2 py-1 text-xs text-gray-600 hover:bg-gray-50" onClick={() => setPanel({ kind: "editDept", dept })}>
                編輯
              </button>
              <button type="button" aria-label={`刪除${dept.name}`} className="rounded-md border border-gray-200 px-2 py-1 text-xs text-red-600 hover:bg-red-50" onClick={() => void onDeleteDept(dept)}>
                刪
              </button>
            </>
          )}
        </div>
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
            <div className="flex items-center gap-1" aria-label="畫布縮放">
              <button type="button" className="rounded-md border border-gray-200 px-2 py-1 text-xs" onClick={() => setZoom((z) => Math.max(0.3, Math.round((z - 0.1) * 10) / 10))}>−</button>
              <span className="w-11 text-center text-xs tabular-nums text-gray-500">{Math.round(zoom * 100)}%</span>
              <button type="button" className="rounded-md border border-gray-200 px-2 py-1 text-xs" onClick={() => setZoom((z) => Math.min(1.5, Math.round((z + 0.1) * 10) / 10))}>＋</button>
              <button type="button" className="rounded-md border border-gray-200 px-2 py-1 text-xs" onClick={fitZoom}>全覽</button>
            </div>
            <PrimaryButton onClick={() => setPanel({ kind: "addDept", parentId: null })}>＋新增部門</PrimaryButton>
          </div>
        </div>
        <p className="mt-1 text-xs text-gray-400">拖部門卡到另一個部門＝改上層；拖人員卡到部門＝換部門；人員列的「後台」開關與角色即時生效。</p>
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
          <EmptyState title="尚無部門與人員" hint="按「＋新增部門」建立第一個部門" />
        ) : (
          <div
            ref={canvasRef}
            data-testid="org-canvas"
            className="mt-3 max-h-[75vh] cursor-grab overflow-auto rounded-xl bg-[radial-gradient(circle,#e5e7eb_1px,transparent_1px)] [background-size:22px_22px] active:cursor-grabbing"
            onPointerDown={onCanvasPointerDown}
            onPointerMove={onCanvasPointerMove}
            onPointerUp={() => (panRef.current = null)}
            onPointerLeave={() => (panRef.current = null)}
          >
            <div style={{ width: layout.width * zoom + 24, height: layout.height * zoom + 24 }} className="relative">
              <div className="absolute left-3 top-3 origin-top-left" style={{ width: layout.width, height: layout.height, transform: `scale(${zoom})` }}>
                <svg className="pointer-events-none absolute inset-0" width={layout.width} height={layout.height} aria-hidden>
                  {rows.map((d) => {
                    if (!d.parent_id || collapsed.has(d.parent_id)) return null;
                    const parent = layout.positions.get(d.parent_id);
                    const child = layout.positions.get(d.id);
                    if (!parent || !child) return null;
                    const x1 = parent.x + parent.width / 2;
                    const y1 = parent.y + parent.height;
                    const x2 = child.x + child.width / 2;
                    const y2 = child.y;
                    const midY = (y1 + y2) / 2;
                    return (
                      <path key={d.id} d={`M ${x1} ${y1} V ${midY} H ${x2} V ${y2}`} fill="none" stroke="#cbd5e1" strokeWidth={2} />
                    );
                  })}
                </svg>
                {[...layout.positions.keys()].map((id) => (
                  <DeptNode key={id} deptId={id} />
                ))}
              </div>
            </div>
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

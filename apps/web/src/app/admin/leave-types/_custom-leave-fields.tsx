"use client";

/**
 * 公司自訂假別欄位（2026-12-27）：額度、適用對象、行事曆顏色、說明。
 * 新增與編輯共用；法定假別只顯示顏色與說明（額度與適用對象照法規，不可縮小）。
 * sql/0204 未套用（available=false）時整組停用並說明待套用，基本欄位照常可存。
 */
import { inputCls, labelCls } from "@/components/admin-ui";
import type { Department, Employee } from "@/lib/admin-api";
import type { CustomLeaveDraft } from "@/lib/custom-leave";
import { isEmployeeActive, pickableEmployees } from "@/lib/employee-status";

export function CustomLeaveFields({
  value,
  onChange,
  departments,
  employees,
  statutory,
  available,
}: {
  value: CustomLeaveDraft;
  onChange: (v: CustomLeaveDraft) => void;
  departments: Department[];
  employees: Employee[];
  /** 已指定法定假別：額度／適用對象不顯示（照法規）。 */
  statutory: boolean;
  /** sql/0204 是否已套用；false＝欄位停用、顯示待套用說明。 */
  available: boolean;
}) {
  const set = (patch: Partial<CustomLeaveDraft>) => onChange({ ...value, ...patch });
  const toggle = (key: "departmentIds" | "employeeIds", id: string) =>
    set({ [key]: value[key].includes(id) ? value[key].filter((x) => x !== id) : [...value[key], id] } as Partial<CustomLeaveDraft>);

  if (!available) {
    return (
      <p className="rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-800" role="note">
        公司自訂假別的額度／適用對象／行事曆顏色欄位尚未套用（sql/0204 待套用）：目前可先建假別（名稱、給薪、必附憑證照常，薪資依給薪比例連動），套用後再回來編輯補設定。
      </p>
    );
  }

  return (
    <div className="space-y-4">
      {!statutory && (
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
          <div>
            <label className={labelCls}>額度期間</label>
            <select
              className={inputCls}
              value={value.quotaPeriod}
              onChange={(e) => set({ quotaPeriod: e.target.value as CustomLeaveDraft["quotaPeriod"] })}
            >
              <option value="">不限額</option>
              <option value="year">每年</option>
              <option value="month">每月</option>
            </select>
          </div>
          <div>
            <label className={labelCls}>額度天數</label>
            <input
              className={inputCls}
              type="number"
              min={0}
              step={0.5}
              value={value.quotaDays}
              disabled={value.quotaPeriod === ""}
              onChange={(e) => set({ quotaDays: e.target.value })}
              placeholder={value.quotaPeriod === "" ? "不限額" : "例如 3（可填 0.5）"}
            />
            <p className="mt-1 text-xs text-gray-400">超過額度員工送不出假單（已核准＋簽核中一起算）</p>
          </div>
          <div>
            <label className={labelCls}>適用對象</label>
            <select
              className={inputCls}
              value={value.appliesTo}
              onChange={(e) => set({ appliesTo: e.target.value as CustomLeaveDraft["appliesTo"] })}
            >
              <option value="all">全公司</option>
              <option value="departments">指定部門</option>
              <option value="employees">指定員工</option>
            </select>
            <p className="mt-1 text-xs text-gray-400">不適用的人在請假頁看不到這個假別</p>
          </div>
          <div>
            <label className={labelCls}>行事曆顏色</label>
            <input
              className="h-10 w-full cursor-pointer rounded-md border border-gray-300 bg-white px-1 py-1"
              type="color"
              value={value.color}
              onChange={(e) => set({ color: e.target.value })}
              aria-label="行事曆標記顏色"
            />
          </div>
        </div>
      )}
      {!statutory && value.appliesTo === "departments" && (
        <fieldset>
          <legend className="mb-1 text-xs font-medium text-gray-500">適用部門（至少勾一個）</legend>
          {departments.length === 0 ? (
            <p className="text-sm text-gray-400">尚無部門可選，請先到「單位」頁建立部門，或改選全公司。</p>
          ) : (
            <div className="flex flex-wrap gap-x-4 gap-y-2">
              {departments.map((d) => (
                <label key={d.id} className="flex items-center gap-2 text-sm text-gray-700">
                  <input type="checkbox" checked={value.departmentIds.includes(d.id)} onChange={() => toggle("departmentIds", d.id)} />
                  {d.name}
                </label>
              ))}
            </div>
          )}
        </fieldset>
      )}
      {!statutory && value.appliesTo === "employees" && (
        <fieldset>
          <legend className="mb-1 text-xs font-medium text-gray-500">適用員工（至少勾一位）</legend>
          <div className="grid max-h-48 grid-cols-1 gap-2 overflow-y-auto sm:grid-cols-2 lg:grid-cols-3">
            {pickableEmployees(employees, value.employeeIds).map((emp) => (
              <label key={emp.id} className="flex items-center gap-2 text-sm text-gray-700">
                <input type="checkbox" checked={value.employeeIds.includes(emp.id)} onChange={() => toggle("employeeIds", emp.id)} />
                {emp.name}
                {!isEmployeeActive(emp) && <span className="text-xs text-gray-400">已離職</span>}
              </label>
            ))}
          </div>
        </fieldset>
      )}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        {statutory && (
          <div>
            <label className={labelCls}>行事曆顏色</label>
            <input
              className="h-10 w-full cursor-pointer rounded-md border border-gray-300 bg-white px-1 py-1"
              type="color"
              value={value.color}
              onChange={(e) => set({ color: e.target.value })}
              aria-label="行事曆標記顏色"
            />
            <p className="mt-1 text-xs text-gray-400">法定假別的額度與適用對象照法規，這裡只設標記顏色與說明</p>
          </div>
        )}
        <div>
          <label className={labelCls}>說明（員工請假時看得到）</label>
          <input
            className={inputCls}
            value={value.note}
            maxLength={500}
            onChange={(e) => set({ note: e.target.value })}
            placeholder="例如：生日當月可請，需附證明"
          />
        </div>
      </div>
    </div>
  );
}

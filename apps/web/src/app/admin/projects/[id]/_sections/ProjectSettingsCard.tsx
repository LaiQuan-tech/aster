"use client";

import { departmentOptionsOf } from "@/lib/entity-options";
import { SearchableSelect } from "@/components/SearchableSelect";
import { Card, ErrorText, inputCls, labelCls } from "@/components/admin-ui";
import type { Department, Employee } from "@/lib/admin-api";
import type { ProjectDetail, UpdateProjectExtBody } from "@/lib/projects-ext-api";
import { parentProjectPatch } from "../../_components/project-application-form";

import { EmployeeCombobox } from "@/components/EmployeeCombobox";
import { employeeStatusNote } from "@/lib/employee-status";
import { FISCAL_YEAR_EDIT_HINT, FISCAL_YEAR_EDIT_NOTE } from "@/lib/project-application-copy";
interface ProjectSettingsCardProps {
  project: ProjectDetail;
  depts: Department[];
  emps: Employee[];
  /**
   * 「母案」下拉的選項（page.tsx 以 `parentProjectChoices` 算好）：同租戶的主案、已排除本案；
   * 只有變更設計／追加／代墊會用到（主案不能掛母案，下拉不顯示）。
   */
  parentChoices: Array<{ id: string; label: string }>;
  /** 後端 PATCH 需要 canManage（＝access.finance）；false 時欄位唯讀。 */
  canEdit: boolean;
  saveProjectField: (patch: UpdateProjectExtBody) => Promise<void>;
  error: string | null;
}

/**
 * 申請單上沒有、但系統要的專案設定（母案／部門／負責人／歸屬年度）。欄位即存，走
 * page.tsx 的 saveProjectField。申請單上有的欄位（工程名稱、開案日期、承接公司、客戶…）
 * 在上方的申請單表格裡改；分潤模式與獎金池在頁面最下方的「專案獎金與分潤」。
 */
export function ProjectSettingsCard({ project, depts, emps, parentChoices, canEdit, saveProjectField, error }: ProjectSettingsCardProps) {
  const lockedTitle = canEdit ? undefined : "需要本案的財務權限才能修改";
  return (
    <Card>
      <h2 className="mb-3 text-sm font-semibold text-gray-700">其他專案設定</h2>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        {project.kind !== "main" && (
          <details className="sm:col-span-2" open={!!project.parentProjectId || undefined}>
            <summary className="cursor-pointer text-sm text-gray-600">進階（母案）</summary>
            <label className={`${labelCls} mt-2`} htmlFor="project-parent">母案</label>
            <SearchableSelect
              id="project-parent"
              options={parentChoices.map((choice) => ({ id: choice.id, label: choice.label, searchText: choice.label }))}
              value={project.parentProjectId ?? ""}
              disabled={!canEdit}
              title={lockedTitle}
              onChange={(id) => {
                const patch = parentProjectPatch(project, id);
                if (Object.keys(patch).length > 0) void saveProjectField(patch);
              }}
              placeholder="輸入母案編號／名稱搜尋"
              emptyLabel="未指定（可事後補上）"
              ariaLabel="母案"
              footerLink={{ href: "/admin/projects", label: "＋ 新增專案（到專案頁建立，另開分頁）" }}
            />
            <p className="mt-1 text-xs text-gray-400">母案是選填，可隨時補上或清空；只能選主案，不能選自己。</p>
          </details>
        )}
        <div>
          <label className={labelCls} htmlFor="project-dept">所屬部門</label>
          <SearchableSelect
            id="project-dept"
            options={departmentOptionsOf(depts)}
            value={project.deptId ?? ""}
            disabled={!canEdit}
            title={lockedTitle}
            onChange={(id) => void saveProjectField({ deptId: id || null })}
            placeholder="輸入部門名稱搜尋"
            emptyLabel="不指定"
            ariaLabel="所屬部門"
          />
        </div>
        <div>
          <label className={labelCls} htmlFor="project-lead">專案負責人</label>
          <EmployeeCombobox
            id="project-lead"
            options={emps.map((e) => ({ id: e.id, label: e.name, searchText: `${(e as { emp_no?: string | null }).emp_no ?? ""} ${e.name}`, note: employeeStatusNote(e) }))}
            value={project.leadEmpId ?? ""}
            disabled={!canEdit}
            title={lockedTitle}
            onChange={(id) => {
              const deptId = project.deptId ? null : emps.find((e) => e.id === id)?.dept_id;
              void saveProjectField({ leadEmpId: id || null, ...(deptId ? { deptId } : {}) });
            }}
            emptyLabel="不指定"
          />
          <p className="mt-1 text-xs text-gray-400">部門空白時，會一起帶入負責人的部門。</p>
        </div>
        <div>
          <label className={labelCls} htmlFor="project-fiscal-year">歸屬年度</label>
          <input
            id="project-fiscal-year"
            className={inputCls}
            type="number"
            min="1"
            max="2100"
            placeholder={FISCAL_YEAR_EDIT_HINT}
            disabled={!canEdit}
            title={lockedTitle}
            defaultValue={project.fiscalYear ?? ""}
            onBlur={(e) => {
              const v = e.target.value === "" ? null : Number(e.target.value);
              if (v !== project.fiscalYear) saveProjectField({ fiscalYear: v });
            }}
          />
          <p className="mt-1 text-xs text-gray-400">
            獎金歸在哪一年。編號裡的年度是建立年，已印在合約上，不隨這裡改動。{FISCAL_YEAR_EDIT_NOTE}
          </p>
        </div>
        {/* 說明（2026-12-10：新增頁有、編輯頁原本沒有）：離開欄位即存。 */}
        <div className="sm:col-span-2">
          <label className={labelCls} htmlFor="project-description">說明</label>
          <textarea
            id="project-description"
            className={inputCls}
            rows={3}
            maxLength={4000}
            disabled={!canEdit}
            title={lockedTitle}
            defaultValue={project.description ?? ""}
            onBlur={(e) => {
              const v = e.target.value.trim() === "" ? null : e.target.value.trim();
              if (v !== (project.description ?? null)) saveProjectField({ description: v });
            }}
          />
        </div>
      </div>

      <ErrorText>{error}</ErrorText>
    </Card>
  );
}

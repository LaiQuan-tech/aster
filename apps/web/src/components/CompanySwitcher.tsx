"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { GROUP_LABEL, refreshCompanyScope, setCompanyScope, switchableCompanies, useCompanyScope } from "@/lib/company-scope";

const itemCls = "flex min-h-10 w-full items-center gap-2 rounded-lg px-3 py-2 text-left text-sm";

/**
 * 側欄左下角的公司切換（lib/company-scope.ts）。桌機往上展開；`inline`＝手機抽屜裡直接往下展開，不會被抽屜的捲動範圍切掉。
 * 只有一家公司時顯示公司名稱，點開只看得到那家與「新增公司」。
 */
export function CompanySwitcher({ canManage, inline = false, onNavigate, className = "" }: { canManage: boolean; inline?: boolean; onNavigate?: () => void; className?: string }) {
  const { companyId, companyName, companies } = useCompanyScope();
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    const onPointer = (e: PointerEvent) => !root.current?.contains(e.target as Node) && setOpen(false);
    document.addEventListener("pointerdown", onPointer);
    return () => document.removeEventListener("pointerdown", onPointer);
  }, [open]);

  const options = switchableCompanies(companies);
  if (options.length === 0 && !canManage) return null;
  const only = options.length === 1 ? options[0] : null;
  const label = companyName ?? only?.name ?? GROUP_LABEL;
  const choices = only
    ? [{ id: null as string | null, name: only.name, inactive: only.isActive === false }]
    : [{ id: null as string | null, name: GROUP_LABEL, inactive: false }, ...options.map((c) => ({ id: c.id as string | null, name: c.name, inactive: c.isActive === false }))];

  function choose(id: string | null) {
    setCompanyScope(id);
    setOpen(false);
    button.current?.focus();
  }

  return (
    <div
      ref={root}
      className={`relative ${className}`}
      onKeyDown={(e) => {
        if (e.key !== "Escape" || !open) return;
        e.stopPropagation();
        setOpen(false);
        button.current?.focus();
      }}
    >
      <button
        ref={button}
        type="button"
        aria-expanded={open}
        aria-label={`切換公司，目前：${label}`}
        onClick={() => {
          if (!open) void refreshCompanyScope();
          setOpen(!open);
        }}
        className="flex min-h-11 w-full items-center gap-2 rounded-xl border border-gray-300 bg-white px-3 py-1.5 text-left hover:bg-gray-50"
      >
        <span className="min-w-0 flex-1">
          <span className="block text-[11px] leading-4 text-gray-500">公司</span>
          <span className="block truncate text-sm font-medium text-gray-900">{label}</span>
        </span>
        <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round" className="h-4 w-4 shrink-0 text-gray-500" aria-hidden="true">
          <path d="M6.5 8 10 4.5 13.5 8M6.5 12l3.5 3.5 3.5-3.5" />
        </svg>
      </button>
      {open && (
        <div className={`${inline ? "mt-2" : "absolute inset-x-0 bottom-full z-50 mb-2 shadow-lg"} max-h-[50vh] overflow-y-auto rounded-xl border border-gray-200 bg-white p-1`}>
          <ul aria-label="選擇公司">
            {choices.map((c) => {
              const current = c.id === companyId;
              return (
                <li key={c.id ?? "group"}>
                  <button type="button" aria-current={current ? "true" : undefined} onClick={() => choose(c.id)} className={`${itemCls} ${current ? "bg-gray-100 font-semibold text-gray-900" : "text-gray-700 hover:bg-gray-50"}`}>
                    <span className="min-w-0 flex-1 break-words">{c.name}</span>
                    {c.inactive && <span className="shrink-0 text-xs font-normal text-gray-500">已停用</span>}
                    {current && (
                      <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" className="h-4 w-4 shrink-0" aria-hidden="true">
                        <path d="m4.5 10.5 3.5 3.5 7.5-8" />
                      </svg>
                    )}
                  </button>
                </li>
              );
            })}
          </ul>
          {canManage && (
            <Link
              href="/admin/companies"
              onClick={() => {
                setOpen(false);
                onNavigate?.();
              }}
              className={`${itemCls} mt-1 border-t border-gray-100 font-medium hover:bg-gray-50`}
              style={{ color: "var(--brand)" }}
            >
              新增公司
            </Link>
          )}
        </div>
      )}
    </div>
  );
}

/** 頁首標題旁：這一頁正在看哪一家。只在有套用公司篩選的頁顯示。 */
export function CompanyScopeBadge({ className = "" }: { className?: string }) {
  const { companyName, companies } = useCompanyScope();
  const options = switchableCompanies(companies);
  if (options.length === 0) return null;
  return (
    <span
      className={`inline-block max-w-full truncate rounded-full px-2.5 py-0.5 text-xs font-medium ${companyName ? "bg-gray-900 text-white" : "bg-gray-100 text-gray-600"} ${className}`}
    >
      {companyName ?? (options.length === 1 ? options[0].name : GROUP_LABEL)}
    </span>
  );
}

/** 切到單一公司時，說明有東西沒列在這裡（未指派公司的人、其他公司的單），並可一鍵回全集團。 */
export function CompanyHiddenNote({ children, className = "" }: { children: string | null | false; className?: string }) {
  const { companyId } = useCompanyScope();
  if (!companyId || !children) return null;
  return (
    <p className={`text-xs leading-5 text-gray-600 ${className}`}>
      {children}
      <button type="button" onClick={() => setCompanyScope(null)} className="ml-2 font-medium underline">
        看全集團
      </button>
    </p>
  );
}

/** 整批按鈕旁：這些動作不受公司切換影響。 */
export function WholeGroupNote({ children, className = "" }: { children: string; className?: string }) {
  const { companyId } = useCompanyScope();
  return companyId ? <p className={`text-xs leading-5 text-amber-800 ${className}`}>{children}</p> : null;
}

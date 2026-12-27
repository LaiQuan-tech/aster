"use client";

import { useMemo, useState } from "react";
import { QuickNewVendorForm } from "@/components/QuickNewVendorForm";
import { SearchableSelect } from "@/components/SearchableSelect";
import { inputCls } from "@/components/admin-ui";
import type { Vendor } from "@/lib/company-api";
import { vendorOptionsOf } from "@/lib/entity-options";
import { vendorIdForTypedName } from "@/lib/vendor-name-binding";

/**
 * 廠商挑選：可搜尋下拉（打簡稱／全名／編號／統編即篩選）選名冊裡的 vendor，
 * 也可以直接輸入自由文字名稱。兩者並存（選了 vendor 就把名稱一併帶入，之後改名冊不影響這裡已存的字串）。
 *
 * 找不到方便新增：下拉底部「＋ 新增廠商『xxx』」開啟引導式新增表單（QuickNewVendorForm，
 * 必填填完才能儲存），建好自動選中、不離開目前表單。`onVendorCreated` 讓呼叫端把新廠商
 * 加進名單（其他列也選得到）；沒給也沒關係，這一格會自己記住剛建的廠商。
 */
export function VendorCombo({
  vendors,
  vendorId,
  name,
  onChange,
  onVendorCreated,
}: {
  vendors: Vendor[];
  vendorId: string | null | undefined;
  name: string | null | undefined;
  onChange: (v: { vendorId: string | null; name: string | null }) => void;
  onVendorCreated?: (vendor: Vendor) => void;
}) {
  const [extraVendors, setExtraVendors] = useState<Vendor[]>([]);
  const [newVendorName, setNewVendorName] = useState<string | null>(null);
  const allVendors = useMemo(() => {
    const ids = new Set(vendors.map((v) => v.id));
    return [...vendors, ...extraVendors.filter((v) => !ids.has(v.id))];
  }, [vendors, extraVendors]);

  return (
    <div className="flex flex-col gap-1">
      <SearchableSelect
        options={vendorOptionsOf(allVendors)}
        value={vendorId ?? ""}
        onChange={(id) => {
          const v = allVendors.find((x) => x.id === id);
          onChange({ vendorId: id || null, name: v ? v.name : (name ?? null) });
        }}
        placeholder="輸入廠商簡稱／名稱搜尋"
        emptyLabel="自由輸入／未建檔"
        notFoundText="名冊裡找不到這家廠商"
        ariaLabel="廠商"
        inputClassName={`${inputCls} text-xs`}
        onQuickCreate={(typed) => setNewVendorName(typed)}
        quickCreateLabel={(typed) => `＋ 新增廠商「${typed}」`}
      />
      <input
        className={`${inputCls} text-xs`}
        value={name ?? ""}
        placeholder="名稱"
        aria-label="廠商名稱（自由輸入）"
        // 手改名稱：只有（trim 後）完全等於名冊名稱才保留／綁定 vendorId，否則清成 null，
        // 避免「名稱寫乙、vendor_id 仍是甲」→ 放款單顯示乙、帳號帶甲（見 vendorIdForTypedName）。
        onChange={(e) => onChange({ vendorId: vendorIdForTypedName(allVendors, vendorId, e.target.value), name: e.target.value })}
      />
      {newVendorName !== null && (
        <QuickNewVendorForm
          key={newVendorName}
          vendors={allVendors}
          initialName={newVendorName}
          onCancel={() => setNewVendorName(null)}
          onPicked={(vendor, created) => {
            if (created) {
              setExtraVendors((cur) => [...cur, vendor]);
              onVendorCreated?.(vendor);
            }
            onChange({ vendorId: vendor.id, name: vendor.name });
            setNewVendorName(null);
          }}
        />
      )}
    </div>
  );
}

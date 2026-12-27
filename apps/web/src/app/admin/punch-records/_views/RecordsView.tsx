"use client";

import { memo, useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { Card, Empty, ErrorText, PrimaryButton } from "@/components/admin-ui";
import { BatchImportButton } from "@/components/BatchImport";
import { CollapsibleCard } from "@/components/CollapsibleCard";
import { TAIPEI_TZ, addDays, fmtHm, localDateKey, todayKey } from "@/lib/ess-format";
import { errorMessageOf } from "@/lib/period-closed";
import { punchLocationReason } from "@/lib/punch-location-reason";
import {
  getPunchRecordsAdmin,
  createManualPunch,
  type PunchRecord,
  type Employee,
  type Department,
} from "@/lib/admin-api";

import { EmployeeCombobox } from "@/components/EmployeeCombobox";
import { employedInPeriod, employeeStatusNote } from "@/lib/employee-status";
import { useEssState } from "@/lib/ess-state";
import { blankIfEmpty, visibleColumns } from "@/lib/visible-columns";
import { CollapsibleFilters } from "@/components/CollapsibleFilters";
import { StickyTableScroll } from "@/components/StickyTableScroll";
import { punchFilterSummary } from "@/lib/punch-filter-summary";
const inputCls =
  "w-full rounded-md border border-gray-300 px-3 py-2 text-sm focus:border-gray-400 focus:outline-none";
const labelCls = "mb-1 block text-xs font-medium text-gray-500";

/**
 * 後台列表（GET /punch，HR 且沒帶 mine）每列多一個 ipAddress：打卡當下的來源 IP，
 * 補登／匯入／IP 功能上線前的舊資料為 null。PunchRecord（lib/admin-api.ts）尚未宣告這個鍵，
 * 先在這裡擴充；其他呼叫端（員工端 mine=1 等）拿不到這個欄位。
 */
type AdminPunchRecord = PunchRecord & { ipAddress?: string | null };

const SOURCE_LABEL: Record<string, string> = {
  gps: "定位打卡",
  web: "網頁打卡",
  line: "LINE 打卡",
  manual: "補登",
};

const TYPE_LABEL: Record<PunchRecord["type"], string> = {
  in: "上班",
  out: "下班",
  break_in: "休息開始",
  break_out: "休息結束",
  outing_in: "外出開始",
  outing_out: "外出結束",
};

// 2026-09-30：業主要求補登只留上班/下班，休息/外出四種移除（舊資料仍可能有這些
// type，顯示照樣吃 TYPE_LABEL；只是這裡的篩選 pill 與補登表單不再讓人選）。
const TYPE_GROUPS: { label: string; value: "" | PunchRecord["type"] }[] = [
  { label: "全部", value: "" },
  { label: "上班", value: "in" },
  { label: "下班", value: "out" },
];

function csvCell(value: string | number | null | undefined): string {
  const text = value == null ? "" : String(value);
  return /[",\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

/**
 * 「打卡紀錄」分頁：原本的流水帳頁（篩選、欄位不變）。2026-10-27 起單位／員工篩選由外層三個分頁共用
 * （page.tsx 持有狀態），員工與部門清單也由外層載入一次傳進來。
 */
const SELF_PUNCH_TEXT = "自己的打卡請到員工端送補卡申請";

/**
 * 打卡紀錄維護的預設日期區間：今天（台北）往前 6 天～今天。2026-12-17：以前用 UTC 切日期，
 * 台北 00:00–08:00 會拿到前一天；改用 ess-format 的 todayKey(TAIPEI_TZ)。`now` 可注入以利測試。
 */
export function defaultRecordsRange(now: Date | number | string = new Date()): { today: string; weekAgo: string } {
  const today = todayKey(TAIPEI_TZ, now);
  return { today, weekAgo: addDays(today, -6) };
}

export function RecordsView({
  employees,
  departments,
  fDept,
  setFDept,
  fEmp,
  setFEmp,
}: {
  employees: Employee[];
  departments: Department[];
  fDept: string;
  setFDept: (value: string) => void;
  fEmp: string;
  setFEmp: (value: string) => void;
}) {
  // 原始回應；「有地點」只是前端過濾（下方 useMemo），勾選不再重打 API。
  const [rawRecords, setRawRecords] = useState<AdminPunchRecord[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  // 打卡紀錄維護 filters: 資料類型/日期/單位/工號姓名/地點/打卡方式.
  const { today, weekAgo } = defaultRecordsRange();
  const [fType, setFType] = useState<"" | PunchRecord["type"]>("");
  const [fSource, setFSource] = useState<"" | "gps" | "web" | "line" | "manual">("");
  const [locationOnly, setLocationOnly] = useState(false);
  const [fFrom, setFFrom] = useState(weekAgo);
  const [fTo, setFTo] = useState(today);

  // 補登 form
  // 2026-11-10 業主：HR（含平台管理員）不能補登自己的打卡 → 員工選單排除自己；自己的卡走員工端補卡申請（API 也會擋 403）。
  const myId = useEssState().me?.id ?? null;
  const [mEmp, setMEmp] = useState("");
  const selfSelected = !!myId && mEmp === myId;
  const [mAt, setMAt] = useState("");
  const [mType, setMType] = useState<PunchRecord["type"]>("in");
  // 補登結果：成功是綠字；失敗（含送出前的欄位檢查）走 ErrorText（紅字、role="alert"），不能共用綠字。
  const [mMsg, setMMsg] = useState<{ ok: boolean; text: string } | null>(null);

  // 請求序號：日期／篩選連續改動時，慢回來的舊回應不能蓋掉新結果。
  const reqSeq = useRef(0);
  const load = useCallback(async () => {
    const seq = ++reqSeq.current;
    setLoading(true);
    try {
      const res = await getPunchRecordsAdmin({
        employeeId: fEmp || undefined,
        deptId: fDept || undefined,
        type: fType || undefined,
        source: fSource || undefined,
        from: fFrom || undefined,
        to: fTo || undefined,
      });
      if (seq !== reqSeq.current) return;
      setRawRecords(res.records);
      setError(null);
    } catch (err) {
      if (seq !== reqSeq.current) return;
      setError(err instanceof Error ? err.message : "載入失敗");
    } finally {
      if (seq === reqSeq.current) setLoading(false);
    }
  }, [fDept, fEmp, fFrom, fSource, fTo, fType]);

  // 第一次立刻載入；之後篩選／日期變動防抖 250ms（打日期時不會每個字發一支）。按「搜尋」、補登、批次匯入仍立即重抓。
  const firstLoad = useRef(true);
  useEffect(() => {
    if (firstLoad.current) {
      firstLoad.current = false;
      void load();
      return;
    }
    const t = setTimeout(() => void load(), 250);
    return () => clearTimeout(t);
  }, [load]);

  const records = useMemo(
    () => (locationOnly ? rawRecords.filter((record) => record.lat != null && record.lng != null) : rawRecords),
    [rawRecords, locationOnly],
  );

  const { deptName, empLabel } = useMemo(() => punchNameLookups(employees, departments), [employees, departments]);

  /** 有資料才顯示（2026-12 業主）：整批都沒單位／都沒 IP（舊資料）就整欄隱藏，部分沒有留白；CSV 匯出欄位不變。 */
  const show = useMemo(
    () =>
      visibleColumns(records, {
        dept: (r) => deptName(r.employee_id),
        ip: (r) => r.ipAddress,
      }),
    [records, deptName],
  );

  const sourceSummary = useMemo(() => {
    const totals = new Map<string, number>();
    for (const record of records) totals.set(record.source ?? "unknown", (totals.get(record.source ?? "unknown") ?? 0) + 1);
    return totals;
  }, [records]);

  const typeSummary = useMemo(() => {
    const totals = new Map<PunchRecord["type"], number>();
    for (const record of records) totals.set(record.type, (totals.get(record.type) ?? 0) + 1);
    return totals;
  }, [records]);

  async function onManual(e: FormEvent) {
    e.preventDefault();
    setMMsg(null);
    if (!mEmp || !mAt) {
      setMMsg({ ok: false, text: "請選擇員工與時間" });
      return;
    }
    if (selfSelected) {
      setMMsg({ ok: false, text: SELF_PUNCH_TEXT });
      return;
    }
    try {
      await createManualPunch({ employeeId: mEmp, punchAt: new Date(mAt).toISOString(), type: mType });
      setMMsg({ ok: true, text: "補登完成" });
      setMAt("");
      await load();
    } catch (err) {
      // 補登的打卡時間落在已發薪鎖定的月份 → 409 period_closed →「YYYY-MM 已結算，請洽管理者」。
      // 補登自己 → 403 self_manual_punch_forbidden → 中文說明。
      const code = (err as { code?: string } | null)?.code;
      const isSelf = code === "self_manual_punch_forbidden" || (err instanceof Error && err.message.includes("self_manual_punch_forbidden"));
      setMMsg({ ok: false, text: isSelf ? SELF_PUNCH_TEXT : errorMessageOf(err, "補登失敗") });
    }
  }

  function exportCsv() {
    const header = ["department", "employee", "date", "time", "type", "source", "lat", "lng", "deviceId", "ip"];
    const rows = records.map((record) => [
      deptName(record.employee_id),
      empLabel(record.employee_id),
      localDateKey(record.punch_at) || record.punch_at.slice(0, 10),
      fmtHm(record.punch_at),
      TYPE_LABEL[record.type],
      SOURCE_LABEL[record.source ?? ""] ?? record.source ?? "",
      record.lat,
      record.lng,
      record.device_id,
      record.ipAddress,
    ]);
    const content = [header, ...rows].map((row) => row.map(csvCell).join(",")).join("\n");
    const blob = new Blob([content], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `punch-records-${fFrom || "all"}-${fTo || "all"}.csv`;
    link.click();
    URL.revokeObjectURL(url);
  }

  /** 折疊列上的條件文字（lib/punch-filter-summary）：預設的近 7 天不算條件，只當成中性的「目前範圍」。 */
  const filterSummary = punchFilterSummary({
    deptName: fDept ? (departments.find((dept) => dept.id === fDept)?.name ?? "已選") : "",
    employeeName: fEmp ? (employees.find((e) => e.id === fEmp)?.name ?? "已選") : "",
    typeLabel: fType ? (TYPE_GROUPS.find((item) => item.value === fType)?.label ?? fType) : "",
    sourceLabel: fSource ? (SOURCE_LABEL[fSource] ?? fSource) : "",
    locationOnly,
    from: fFrom,
    to: fTo,
    defaultFrom: weekAgo,
    defaultTo: today,
  });

  /** 清除＝回到進頁時的樣子：類型／單位／員工／打卡方式／有地點清空，日期回預設的近 7 天（不清成「全部歷史」）。 */
  function clearFilters() {
    setFType("");
    setFDept("");
    setFEmp("");
    setFSource("");
    setLocationOnly(false);
    setFFrom(weekAgo);
    setFTo(today);
  }

  return (
    <>
      <CollapsibleCard
        title="打卡補登"
        hint={
          <>
            支援忘打卡補登與休息/外出紀錄補登。
            <span className="ml-2 rounded-full bg-amber-50 px-2 py-0.5 text-xs font-medium text-amber-700">source = manual</span>
          </>
        }
      >
        <form onSubmit={onManual} className="space-y-3">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-4">
            <div>
              <label className={labelCls}>員工</label>
              <EmployeeCombobox
                // 補打卡：在職者＋補登日期當天仍在職的離職者（標「已離職」）。
                options={employedInPeriod(employees, (mAt || fFrom).slice(0, 10), (mAt || fTo).slice(0, 10), [mEmp])
                  .filter((e) => e.id !== myId)
                  .map((e) => ({ id: e.id, label: e.name, searchText: `${(e as { emp_no?: string | null }).emp_no ?? ""} ${e.name}`, note: employeeStatusNote(e) }))}
                value={mEmp}
                onChange={setMEmp}
                emptyLabel="請選擇"
                ariaLabel="員工"
              />
            </div>
            <div>
              <label className={labelCls}>時間</label>
              <input type="datetime-local" className={inputCls} value={mAt} onChange={(e) => setMAt(e.target.value)} />
            </div>
            <div>
              <label className={labelCls}>類型</label>
              <select className={inputCls} value={mType} onChange={(e) => setMType(e.target.value as PunchRecord["type"])}>
                <option value="in">上班</option>
                <option value="out">下班</option>
              </select>
            </div>
            <div className="flex items-end">
              <PrimaryButton type="submit" disabled={selfSelected}>補登</PrimaryButton>
            </div>
          </div>
          <p className={`text-xs ${selfSelected ? "text-amber-700" : "text-gray-500"}`}>不能補登自己的打卡；{SELF_PUNCH_TEXT}。</p>
          {mMsg &&
            (mMsg.ok ? (
              <p role="status" className="text-sm text-green-600">{mMsg.text}</p>
            ) : (
              <ErrorText>{mMsg.text}</ErrorText>
            ))}
        </form>
      </CollapsibleCard>

      <Card>
        <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-base font-semibold text-gray-900">打卡紀錄</h2>
            <p className="mt-1 text-sm text-gray-500">資料類型、日期、單位、工號姓名、地點與打卡方式皆可查詢。</p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {/* 批次補登改成「下載 Excel 範本 → 填完上傳」的面板，不再在頁面放大貼文字框。 */}
            <BatchImportButton kind="punches" label="批次補登" onDone={load} />
            <button
              type="button"
              onClick={exportCsv}
              disabled={records.length === 0}
              className="rounded-md border border-gray-200 px-3 py-2 text-sm font-medium text-gray-700 disabled:opacity-50"
            >
              匯出 CSV
            </button>
            <div className="text-sm text-gray-500">共 {records.length} 筆</div>
          </div>
        </div>

        <div className="mb-4 grid grid-cols-2 gap-3 sm:grid-cols-4">
          <div className="rounded-xl bg-gray-50 p-3">
            <p className="text-xs text-gray-500">上班/下班</p>
            <p className="mt-1 text-lg font-semibold text-gray-900">
              {(typeSummary.get("in") ?? 0) + (typeSummary.get("out") ?? 0)}
            </p>
          </div>
          <div className="rounded-xl bg-gray-50 p-3">
            <p className="text-xs text-gray-500">休息/外出</p>
            <p className="mt-1 text-lg font-semibold text-gray-900">
              {(typeSummary.get("break_in") ?? 0) +
                (typeSummary.get("break_out") ?? 0) +
                (typeSummary.get("outing_in") ?? 0) +
                (typeSummary.get("outing_out") ?? 0)}
            </p>
          </div>
          <div className="rounded-xl bg-gray-50 p-3">
            <p className="text-xs text-gray-500">補登</p>
            <p className="mt-1 text-lg font-semibold text-gray-900">{sourceSummary.get("manual") ?? 0}</p>
          </div>
          <div className="rounded-xl bg-gray-50 p-3">
            <p className="text-xs text-gray-500">有定位</p>
            <p className="mt-1 text-lg font-semibold text-gray-900">
              {records.filter((record) => record.lat != null && record.lng != null).length}
            </p>
          </div>
        </div>

        <div className="mb-4 flex flex-wrap gap-2">
          {TYPE_GROUPS.map((item) => (
            <button
              key={item.label}
              type="button"
              onClick={() => setFType(item.value)}
              className={`rounded-full px-3 py-1.5 text-sm font-medium ${
                fType === item.value ? "text-white" : "bg-gray-100 text-gray-600 hover:bg-gray-200"
              }`}
              style={fType === item.value ? { backgroundColor: "var(--brand)" } : undefined}
            >
              {item.label}
            </button>
          ))}
        </div>

        <CollapsibleFilters pageKey="punch-records" applied={filterSummary.applied} scope={filterSummary.scope} onClear={clearFilters} className="mb-4">
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-6">
          <div>
            <label className={labelCls}>單位</label>
            <select className={inputCls} value={fDept} onChange={(e) => setFDept(e.target.value)}>
              <option value="">全部</option>
              {departments.map((dept) => (
                <option key={dept.id} value={dept.id}>{dept.name}</option>
              ))}
            </select>
          </div>
          <div>
            <label className={labelCls}>員工</label>
            <EmployeeCombobox
              // 查歷史：在職者＋查詢期間仍在職的離職者（標「已離職」）。
              options={employedInPeriod(employees, fFrom, fTo, [fEmp]).map((e) => ({ id: e.id, label: e.name, searchText: `${(e as { emp_no?: string | null }).emp_no ?? ""} ${e.name}`, note: employeeStatusNote(e) }))}
              value={fEmp}
              onChange={setFEmp}
              emptyLabel="全部"
              ariaLabel="員工"
            />
          </div>
          <div>
            <label className={labelCls}>查詢日期（起）</label>
            <input type="date" className={inputCls} value={fFrom} onChange={(e) => setFFrom(e.target.value)} />
          </div>
          <div>
            <label className={labelCls}>查詢日期（迄）</label>
            <input type="date" className={inputCls} value={fTo} onChange={(e) => setFTo(e.target.value)} />
          </div>
          <div>
            <label className={labelCls}>打卡方式</label>
            <select className={inputCls} value={fSource} onChange={(e) => setFSource(e.target.value as "" | "gps" | "web" | "line" | "manual")}>
              <option value="">全部</option>
              <option value="gps">定位打卡</option>
              <option value="web">網頁打卡</option>
              <option value="line">LINE 打卡</option>
              <option value="manual">補登</option>
            </select>
          </div>
          <div className="flex items-end">
            <label className="flex items-center gap-2 rounded-md border border-gray-200 px-3 py-2 text-sm text-gray-600">
              <input type="checkbox" checked={locationOnly} onChange={(e) => setLocationOnly(e.target.checked)} />
              有地點
            </label>
          </div>
          <div className="flex items-end">
            <PrimaryButton type="button" onClick={() => void load()}>搜尋</PrimaryButton>
          </div>
        </div>
        </CollapsibleFilters>
        {error && <div className="mb-3"><ErrorText>{error}</ErrorText></div>}
        {loading ? (
          <Empty>載入中…</Empty>
        ) : records.length === 0 ? (
          <Empty>查無資料</Empty>
        ) : (
          <RecordsTable records={records} show={show} deptName={deptName} empLabel={empLabel} />
        )}
      </Card>
    </>
  );
}

/** 員工／單位名稱查詢：一次建 Map（以前每列各做 employees.find＋departments.find）。輸出規則不變。 */
export function punchNameLookups(employees: readonly Employee[], departments: readonly Department[]) {
  const empById = new Map<string, Employee>();
  for (const e of employees) if (!empById.has(e.id)) empById.set(e.id, e);
  const deptNameById = new Map<string, string>();
  for (const d of departments) if (!deptNameById.has(d.id)) deptNameById.set(d.id, d.name);
  const deptName = (employeeId: string) => {
    const deptId = empById.get(employeeId)?.dept_id;
    return (deptId == null ? undefined : deptNameById.get(deptId)) ?? "—";
  };
  const empLabel = (id: string) => {
    const employee = empById.get(id);
    if (!employee) return id.slice(0, 8);
    return employee.emp_no ? `${employee.emp_no} / ${employee.name}` : employee.name;
  };
  return { deptName, empLabel };
}

// 2026-09-30：沒座標時不能只顯示「—」，要看得出為什麼（業主追加需求 F）。
const locationText = (record: PunchRecord) =>
  record.lat != null && record.lng != null
    ? `${record.lat.toFixed(5)}, ${record.lng.toFixed(5)}`
    : `—（${punchLocationReason(record)}）`;

/** 打卡紀錄表（最多上千列）。React.memo：補登表單打字時不重繪整表。 */
export const RecordsTable = memo(function RecordsTable({
  records,
  show,
  deptName,
  empLabel,
}: {
  records: AdminPunchRecord[];
  show: { dept: boolean; ip: boolean };
  deptName: (employeeId: string) => string;
  empLabel: (id: string) => string;
}) {
  return (
    <StickyTableScroll label="打卡紀錄">
      <table className="w-full text-left text-sm">
        <thead>
          <tr className="border-b border-gray-200 text-xs text-gray-500">
            {show.dept && <th className="py-2 pr-4">單位</th>}
            <th className="py-2 pr-4">工號/姓名</th>
            <th className="py-2 pr-4">日期</th>
            <th className="py-2 pr-4">時間</th>
            <th className="py-2 pr-4">資料類型</th>
            <th className="py-2 pr-4">地點</th>
            {show.ip && <th className="py-2">IP</th>}
          </tr>
        </thead>
        <tbody>
          {records.map((r) => (
            <tr key={r.id} className="border-b border-gray-50">
              {show.dept && <td className="py-2 pr-4">{blankIfEmpty(deptName(r.employee_id))}</td>}
              <td className="py-2 pr-4 font-medium text-gray-800">{empLabel(r.employee_id)}</td>
              <td className="py-2 pr-4">{localDateKey(r.punch_at) || r.punch_at.slice(0, 10)}</td>
              <td className="py-2 pr-4">{fmtHm(r.punch_at)}</td>
              <td className="py-2 pr-4">{TYPE_LABEL[r.type]}</td>
              <td className="py-2 pr-4">{locationText(r)}</td>
              {show.ip && (
                <td className="py-2">
                  {/* IPv4 一行放得下；IPv6 很長，限寬後折行，免得手機版把表格撐得更寬。 */}
                  <span className="block max-w-[11rem] break-all font-mono text-xs text-gray-600">{r.ipAddress ?? ""}</span>
                </td>
              )}
            </tr>
          ))}
        </tbody>
      </table>
    </StickyTableScroll>
  );
});

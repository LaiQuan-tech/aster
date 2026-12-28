"use client";

import { useEffect, useMemo, useState } from "react";
import { Button, Card, ErrorText, Input } from "@/components/admin-ui";
import { putSalaryStructure } from "@/lib/admin-api";
import { apiErrorMessage } from "@/lib/api-client";
import { matchSalaryPaste, parseSalaryPaste } from "@/lib/month-close-flow";
import type { PeriodEmployeeRow } from "@/lib/payroll-month-api";

type Method = "monthly" | "hourly";
interface Draft {
  method: Method;
  amount: string;
  insured: string;
  status: string | null;
  ok: boolean;
}

/**
 * 沒薪資設定批次補齊（2026-12-27）：15 人不用逐人進員工頁——一頁清單逐人填本薪／時薪，
 * 可套範本金額、貼上 Excel 兩欄（工號或姓名＋金額）匯入，一次儲存。
 * 儲存逐人走既有 PUT /salary/:id（完整度檢查、調薪中擋下、稽核與歷程同單筆），
 * 失敗的逐人列原因、成功的保留；投保級距留空＝系統依法定級距自動算。
 */
export function SalaryGapBatchCard({
  people,
  onChanged,
  openKey = 0,
}: {
  people: readonly PeriodEmployeeRow[];
  onChanged: () => void;
  /** 變動（>0）＝從頁面頂列的數字點進來，把收合的表打開。 */
  openKey?: number;
}) {
  const [open, setOpen] = useState(false);
  const [showMore, setShowMore] = useState(false);
  useEffect(() => {
    if (openKey > 0) setOpen(true);
  }, [openKey]);
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [template, setTemplate] = useState("");
  const [paste, setPaste] = useState("");
  const [showPaste, setShowPaste] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const draftOf = (r: PeriodEmployeeRow): Draft =>
    drafts[r.employeeId] ?? {
      method: r.salaryGap?.label.includes("時薪") ? "hourly" : "monthly",
      amount: "",
      insured: "",
      status: null,
      ok: false,
    };
  const setDraft = (r: PeriodEmployeeRow, patch: Partial<Draft>) =>
    setDrafts((prev) => ({ ...prev, [r.employeeId]: { ...draftOf(r), ...patch } }));

  const filled = useMemo(
    () => people.filter((r) => Number(draftOf(r).amount.replace(/,/g, "")) > 0),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [people, drafts],
  );

  if (people.length === 0) return null;

  function applyTemplate() {
    const amount = template.replace(/,/g, "").trim();
    if (!(Number(amount) > 0)) return;
    setDrafts((prev) => {
      const next = { ...prev };
      for (const r of people) {
        const d = next[r.employeeId] ?? draftOf(r);
        if (!d.amount.trim()) next[r.employeeId] = { ...d, amount, status: null, ok: false };
      }
      return next;
    });
  }

  function applyPaste() {
    const { rows, bad } = parseSalaryPaste(paste);
    const { matched, unmatched } = matchSalaryPaste(people, rows);
    setDrafts((prev) => {
      const next = { ...prev };
      for (const r of people) {
        const amount = matched.get(r.employeeId);
        if (amount != null) next[r.employeeId] = { ...(next[r.employeeId] ?? draftOf(r)), amount: String(amount), status: null, ok: false };
      }
      return next;
    });
    setMessage(
      `匯入對上 ${matched.size} 人${unmatched.length > 0 ? `；對不上：${unmatched.join("、")}` : ""}${bad.length > 0 ? `；看不懂 ${bad.length} 行` : ""}`,
    );
  }

  async function saveAll() {
    if (busy || filled.length === 0) return;
    if (!confirm(`一次儲存 ${filled.length} 人的薪資設定？\n投保級距留空的人，系統會依法定級距自動算。`)) return;
    setBusy(true);
    setMessage(null);
    setError(null);
    let ok = 0;
    const failed: string[] = [];
    for (const r of filled) {
      const d = draftOf(r);
      const amount = Number(d.amount.replace(/,/g, ""));
      const insured = Number(d.insured.replace(/,/g, ""));
      try {
        await putSalaryStructure(r.employeeId, {
          method: d.method,
          ...(d.method === "monthly" ? { baseSalary: amount } : { hourlyWage: amount }),
          ...(insured > 0 ? { laborInsuredSalary: insured, healthInsuredSalary: insured } : {}),
          change: { reason: "月結批次補齊薪資設定" },
        });
        ok += 1;
        setDraft(r, { status: "已儲存 ✓", ok: true });
      } catch (err) {
        const text = apiErrorMessage(err, "儲存失敗");
        failed.push(`${r.employeeName}：${text}`);
        setDraft(r, { status: text, ok: false });
      }
    }
    setBusy(false);
    setMessage(`已儲存 ${ok} 人${failed.length > 0 ? `；${failed.length} 人失敗（見各列）` : "，全部補齊"}。接著按「執行薪資」就會算到他們。`);
    if (ok > 0) onChanged();
  }

  return (
    <Card>
      <div id="salary-gap-batch" className="scroll-mt-4">
        {/* 2026-12-28 業主：「這下面好複雜，簡化他」——預設收合成一行（人數＋下一步），展開才看表；
            展開後主要動作只有「一次儲存」，套用範本／貼上匯入收進「更多」。 */}
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="text-sm font-semibold text-gray-900">沒薪資設定</h2>
          <span className="rounded-full bg-red-100 px-2 py-0.5 text-xs font-semibold tabular-nums text-red-700">{people.length} 人</span>
          <span className="min-w-0 truncate text-xs text-gray-400">下一步：補上本薪／時薪，才算得出薪資</span>
          <button
            type="button"
            onClick={() => setOpen((v) => !v)}
            aria-expanded={open}
            className="ml-auto shrink-0 rounded-md border border-gray-200 px-3 py-1 text-xs font-medium"
            data-testid="salary-gap-toggle"
          >
            {open ? "收合" : "展開補齊"}
          </button>
        </div>
        {message && <p className="mt-2 text-sm text-green-700">{message}</p>}
        {error && <div className="mt-2"><ErrorText>{error}</ErrorText></div>}

        {open && (<>
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <Button onClick={() => void saveAll()} disabled={busy || filled.length === 0} data-testid="salary-gap-save">
            {busy ? "儲存中…" : `一次儲存 ${filled.length} 人`}
          </Button>
          <button
            type="button"
            onClick={() => setShowMore((v) => !v)}
            aria-expanded={showMore}
            className="rounded-md border border-gray-300 px-3 py-1.5 text-sm text-gray-700"
          >
            更多 {showMore ? "▴" : "▾"}
          </button>
          <span className="text-xs text-gray-400">逐人填本薪／時薪，投保級距留空＝自動對級距</span>
        </div>
        {showMore && (
          <div className="mt-2 flex flex-wrap items-end gap-2 border-t border-gray-100 pt-2">
            <label className="text-xs font-medium text-gray-500">
              範本金額（套用到還沒填的人）
              <Input value={template} onChange={(e) => setTemplate(e.target.value)} inputMode="numeric" placeholder="例：30000" className="mt-1 w-36" />
            </label>
            <Button variant="secondary" onClick={applyTemplate} disabled={busy}>套用範本</Button>
            <Button variant="secondary" onClick={() => setShowPaste((v) => !v)} disabled={busy}>貼上匯入</Button>
          </div>
        )}
        {showMore && showPaste && (
          <div className="mt-2">
            <textarea
              value={paste}
              onChange={(e) => setPaste(e.target.value)}
              rows={5}
              placeholder={"從 Excel 貼兩欄，一行一人：\nA001\t30000\n王小明\t32000"}
              aria-label="貼上匯入薪資"
              className="w-full rounded-md border border-gray-300 px-3 py-2 text-sm focus:border-gray-400 focus:outline-none"
            />
            <Button variant="secondary" onClick={applyPaste} disabled={busy || !paste.trim()}>對上清單</Button>
          </div>
        )}

        <div className="mt-3 overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead>
              <tr className="border-b border-gray-200 text-xs text-gray-500">
                <th className="py-2 pr-3">員工</th>
                <th className="py-2 pr-3">缺什麼</th>
                <th className="py-2 pr-3">計薪方式</th>
                <th className="py-2 pr-3">本薪／時薪</th>
                <th className="py-2 pr-3">投保級距（選填）</th>
                <th className="py-2">狀態</th>
              </tr>
            </thead>
            <tbody>
              {people.map((r) => {
                const d = draftOf(r);
                return (
                  <tr key={r.employeeId} className="border-b border-gray-50">
                    <td className="whitespace-nowrap py-2 pr-3 font-medium text-gray-900">
                      {r.empNo ? `${r.empNo} · ` : ""}{r.employeeName}
                    </td>
                    <td className="py-2 pr-3 text-xs text-gray-500">{r.salaryGap?.label}</td>
                    <td className="py-2 pr-3">
                      <select
                        value={d.method}
                        onChange={(e) => setDraft(r, { method: e.target.value as Method, status: null, ok: false })}
                        aria-label={`${r.employeeName} 計薪方式`}
                        className="rounded-md border border-gray-300 px-2 py-1.5 text-sm"
                      >
                        <option value="monthly">月薪制</option>
                        <option value="hourly">時薪制</option>
                      </select>
                    </td>
                    <td className="py-2 pr-3">
                      <Input
                        value={d.amount}
                        onChange={(e) => setDraft(r, { amount: e.target.value, status: null, ok: false })}
                        inputMode="numeric"
                        placeholder={d.method === "monthly" ? "本薪" : "時薪"}
                        aria-label={`${r.employeeName} ${d.method === "monthly" ? "本薪" : "時薪"}`}
                        className="w-32"
                      />
                    </td>
                    <td className="py-2 pr-3">
                      <Input
                        value={d.insured}
                        onChange={(e) => setDraft(r, { insured: e.target.value })}
                        inputMode="numeric"
                        placeholder="留空自動"
                        aria-label={`${r.employeeName} 投保級距`}
                        className="w-32"
                      />
                    </td>
                    <td className={`py-2 text-xs ${d.ok ? "text-green-700" : "text-red-600"}`}>{d.status ?? ""}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <p className="mt-2 text-xs text-gray-400">按出勤天數計薪、固定津貼、眷屬等進階設定，仍在員工頁「薪資」分頁；這裡只補讓薪資算得出來的最低設定。</p>
        </>)}
      </div>
    </Card>
  );
}

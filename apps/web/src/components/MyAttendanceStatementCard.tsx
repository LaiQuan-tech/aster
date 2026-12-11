"use client";

import { useEffect, useState } from "react";
import { Button, Card, useToast } from "@/components/ess-ui";
import { StatementTable } from "@/components/StatementTable";
import { apiErrorMessage } from "@/lib/api-client";
import { downloadStatementPdf } from "@/lib/statement-pdf";
import {
  attendanceStatementFilename,
  downloadMyAttendanceStatementXlsx,
  getMyAttendanceStatement,
  type MyAttendanceStatement,
} from "@/lib/statements-api";

/**
 * 員工端「出勤統計表」（2026-12-11）：跟後台同一份 A:J Excel 版面（/my/attendance-statement），只有本人、
 * 已核准／鎖定或薪資單已定案的月份才有（其他月份 404 → 整張卡不顯示）。可下載 PDF（前端產生）與 Excel。
 * 薪資單未定案的月份金額格顯示「—」。
 */
export function MyAttendanceStatementCard({
  period,
  title = "出勤統計表",
  onLoaded,
}: {
  period: string;
  title?: string;
  onLoaded?: (data: MyAttendanceStatement | null) => void;
}) {
  const toast = useToast();
  const [data, setData] = useState<MyAttendanceStatement | null>(null);
  const [busy, setBusy] = useState<"pdf" | "xlsx" | null>(null);

  useEffect(() => {
    if (!period) return;
    let active = true;
    setData(null);
    getMyAttendanceStatement(period)
      .then((r) => {
        if (!active) return;
        setData(r);
        onLoaded?.(r);
      })
      .catch(() => {
        // 404（未核准／不是可看的月份）或其他錯誤：不顯示這張卡，下方 App 表格照常。
        if (!active) return;
        setData(null);
        onLoaded?.(null);
      });
    return () => {
      active = false;
    };
    // onLoaded 只在月份變動時回報
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [period]);

  if (!data) return null;

  async function run(kind: "pdf" | "xlsx") {
    if (!data) return;
    setBusy(kind);
    try {
      if (kind === "pdf") {
        await downloadStatementPdf(data.attendance.grid, attendanceStatementFilename(data.period, data.employee.empNo, "pdf"));
      } else {
        await downloadMyAttendanceStatementXlsx(data.period, data.employee.empNo);
      }
    } catch (err) {
      toast.show(apiErrorMessage(err, kind === "pdf" ? "PDF 產生失敗" : "下載失敗"), "error");
    } finally {
      setBusy(null);
    }
  }

  return (
    <Card className="no-print">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="font-semibold text-gray-900">{title}</h2>
          {!data.canSeeMoney && <p className="text-xs text-gray-400">薪資單定案後才顯示金額</p>}
        </div>
        <div className="flex items-center gap-2">
          <Button variant="secondary" onClick={() => void run("pdf")} loading={busy === "pdf"} disabled={busy !== null}>
            下載 PDF
          </Button>
          <Button variant="secondary" onClick={() => void run("xlsx")} loading={busy === "xlsx"} disabled={busy !== null}>
            下載 Excel
          </Button>
        </div>
      </div>
      <StatementTable grid={data.attendance.grid} fit printing />
    </Card>
  );
}

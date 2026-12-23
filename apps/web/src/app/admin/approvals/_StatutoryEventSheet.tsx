"use client";

/** HR 補登（或更正）婚、喪、產檢、陪產假的事件日期與往生者關係；只改這兩項，不重算已核准的單。 */
import { useState } from "react";
import { BEREAVEMENT_RELATION_OPTIONS } from "@hr/rules";
import { BottomSheet, Button, Field, Input, Select } from "@/components/ess-ui";
import { setStatutoryEvent, type LeaveRequest } from "@/lib/admin-api";
import { eventNeedsRelation } from "@/lib/statutory-request-info";

export function StatutoryEventSheet({
  row,
  name,
  onClose,
  onSaved,
  errorText,
}: {
  row: LeaveRequest;
  name: string;
  onClose: () => void;
  onSaved: () => void;
  errorText: (err: unknown) => string;
}) {
  const info = row.statutory_info!;
  const needsRelation = eventNeedsRelation(info);
  const [date, setDate] = useState(info.eventDate ?? "");
  const [relation, setRelation] = useState(info.relation ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function save() {
    if (!date) return setError(`請填${info.eventLabel}`);
    if (needsRelation && !relation) return setError("請選擇往生者與員工的關係");
    setBusy(true);
    setError(null);
    try {
      await setStatutoryEvent(row.id, { eventDate: date, ...(needsRelation ? { relation } : {}) });
      onSaved();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <BottomSheet open onClose={onClose} title="補事件日期">
      <div className="space-y-4">
        <p className="text-sm text-gray-600">
          {name} 的{row.leave_type_name ?? "請假"}。系統用這項資料判斷是不是同一次事件；已核准的單不會重算。
        </p>
        <Field label={info.eventLabel ?? "事件日期"} required htmlFor="statutory-event-date">
          <Input id="statutory-event-date" type="date" value={date} onChange={(e) => setDate(e.target.value)} />
        </Field>
        {needsRelation && (
          <Field label="往生者與員工的關係" required htmlFor="statutory-event-relation">
            <Select id="statutory-event-relation" value={relation} onChange={(e) => setRelation(e.target.value)}>
              <option value="">請選擇</option>
              {BEREAVEMENT_RELATION_OPTIONS.map((o) => (
                <option key={o.value} value={o.value}>{`${o.label}（${o.days} 日）`}</option>
              ))}
            </Select>
          </Field>
        )}
        {error && <p role="alert" className="text-sm text-red-600">{error}</p>}
        <div className="grid grid-cols-2 gap-3">
          <Button variant="secondary" onClick={onClose} disabled={busy}>
            取消
          </Button>
          <Button onClick={() => void save()} loading={busy}>
            儲存
          </Button>
        </div>
      </div>
    </BottomSheet>
  );
}

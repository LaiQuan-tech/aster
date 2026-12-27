"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import {
  BottomSheet,
  Button,
  Card,
  EmptyState,
  Field,
  InlineError,
  Pill,
  Segmented,
  Select,
  Textarea,
  useToast,
} from "@/components/ess-ui";
import { useEssPageTitle } from "@/components/ess-page-title";
import { apiErrorMessage } from "@/lib/api-client";
import { DUTY_LABEL } from "@/lib/people-extras-api";
import {
  SWAP_MODE_LABEL,
  SWAP_STATUS_LABEL,
  createDutySwap,
  decideDutySwap,
  getDutySwapOverview,
  type DutyBoardRow,
  type DutySwap,
  type DutySwapOverview,
  type SwapMode,
} from "@/lib/duty-swap-api";

/**
 * 值日／總機換班（員工手機端自己換，sql/0206）。
 *
 * 三種換法：跟同事互換日期（選對方同職務的那一天）、請特定同事代班、
 * 開放認領（任一同事接）。對方同意後排班自動更新，雙方與管理員收到通知。
 * 值日只能換值日、總機只能換總機；已過日期、請假日、同日已有另一班
 * 都由後端擋下並回白話訊息。
 */

const WEEKDAY = ["日", "一", "二", "三", "四", "五", "六"];

function dateLabel(date: string): string {
  const wd = WEEKDAY[new Date(`${date}T00:00:00Z`).getUTCDay()];
  return `${date.slice(5).replace("-", "/")}（${wd}）`;
}

function swapTitle(swap: DutySwap): string {
  const label = DUTY_LABEL[swap.duty_type];
  if (swap.mode === "swap_date") {
    return `${dateLabel(swap.work_date)} ${label} ↔ ${swap.target_work_date ? dateLabel(swap.target_work_date) : ""} ${label}`;
  }
  return `${dateLabel(swap.work_date)} ${label}`;
}

export default function EssDutyPage() {
  useEssPageTitle("值日換班");
  const toast = useToast();
  const [data, setData] = useState<DutySwapOverview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  // 提出換班 sheet
  const [sheetRoster, setSheetRoster] = useState<DutyBoardRow | null>(null);
  const [mode, setMode] = useState<SwapMode>("swap_date");
  const [targetRosterId, setTargetRosterId] = useState("");
  const [targetEmpId, setTargetEmpId] = useState("");
  const [note, setNote] = useState("");
  const [submitting, setSubmitting] = useState(false);

  const load = useCallback(async () => {
    try {
      setData(await getDutySwapOverview());
      setError(null);
    } catch (err) {
      setError(apiErrorMessage(err, "載入失敗，請稍後再試"));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const meId = data?.meId ?? "";
  const pendingMine = useMemo(
    () => (data?.swaps ?? []).filter((s) => s.effective_status === "pending" && s.requester_emp_id === meId),
    [data, meId],
  );
  const pendingRosterIds = useMemo(() => new Set(pendingMine.map((s) => s.roster_id)), [pendingMine]);
  const awaitingMe = useMemo(
    () =>
      (data?.swaps ?? []).filter(
        (s) =>
          s.effective_status === "pending" &&
          s.requester_emp_id !== meId &&
          s.mode !== "open_claim" &&
          s.counterpartId === meId,
      ),
    [data, meId],
  );
  const openClaims = useMemo(
    () =>
      (data?.swaps ?? []).filter(
        (s) => s.effective_status === "pending" && s.mode === "open_claim" && s.requester_emp_id !== meId,
      ),
    [data, meId],
  );
  const myHistory = useMemo(
    () => (data?.swaps ?? []).filter((s) => s.requester_emp_id === meId && s.effective_status !== "pending"),
    [data, meId],
  );

  // 互換日期候選：同職務、不是我的、未來的排班格。
  const swapCandidates = useMemo(() => {
    if (!data || !sheetRoster) return [];
    return data.board.filter(
      (r) => r.duty_type === sheetRoster.duty_type && r.employee_id !== meId && r.id !== sheetRoster.id,
    );
  }, [data, sheetRoster, meId]);

  function openSheet(roster: DutyBoardRow) {
    setSheetRoster(roster);
    setMode("swap_date");
    setTargetRosterId("");
    setTargetEmpId("");
    setNote("");
  }

  async function submit() {
    if (!sheetRoster) return;
    if (mode === "swap_date" && !targetRosterId) {
      toast.show("請選擇要跟誰換哪一天", "error");
      return;
    }
    if (mode === "ask_person" && !targetEmpId) {
      toast.show("請選擇要請哪位同事代班", "error");
      return;
    }
    setSubmitting(true);
    try {
      await createDutySwap({
        rosterId: sheetRoster.id,
        mode,
        ...(mode === "swap_date" ? { targetRosterId } : {}),
        ...(mode === "ask_person" ? { targetEmpId } : {}),
        ...(note.trim() ? { note: note.trim() } : {}),
      });
      toast.show(
        mode === "open_claim" ? "已開放認領，同事可在這頁接班" : "已送出，等對方同意後排班自動更新",
        "success",
      );
      setSheetRoster(null);
      await load();
    } catch (err) {
      toast.show(apiErrorMessage(err, "送出失敗"), "error");
    } finally {
      setSubmitting(false);
    }
  }

  async function decide(swap: DutySwap, action: "accept" | "reject" | "cancel") {
    setBusyId(swap.id);
    try {
      await decideDutySwap(swap.id, action);
      toast.show(
        action === "accept" ? "換班成立，排班已更新" : action === "reject" ? "已拒絕這筆換班" : "已取消申請",
        "success",
      );
      await load();
    } catch (err) {
      toast.show(apiErrorMessage(err, "處理失敗"), "error");
      await load();
    } finally {
      setBusyId(null);
    }
  }

  if (!data) {
    return (
      <div className="space-y-4">
        <Card title="值日換班">{error ? <InlineError>{error}</InlineError> : <p className="text-sm text-gray-500">載入中…</p>}</Card>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {error && <InlineError>{error}</InlineError>}
      {!data.ready && (
        <Card title="值日換班">
          <p className="text-sm text-gray-600">
            {data.message ?? "換班功能待套用資料庫更新，請洽管理員。"}你的值日日期仍可在下方查看。
          </p>
        </Card>
      )}

      {awaitingMe.length > 0 && (
        <Card title={`等你回覆（${awaitingMe.length}）`}>
          <ul className="space-y-3">
            {awaitingMe.map((swap) => (
              <li key={swap.id} className="rounded-2xl border border-gray-100 bg-gray-50 p-3">
                <p className="text-sm font-medium text-gray-900">
                  {swap.requesterName ?? "同事"} 想跟你換：{swapTitle(swap)}
                </p>
                <p className="mt-0.5 text-xs text-gray-500">
                  {SWAP_MODE_LABEL[swap.mode]}
                  {swap.note ? `・留言：${swap.note}` : ""}
                </p>
                <div className="mt-3 flex gap-2">
                  <Button block loading={busyId === swap.id} onClick={() => void decide(swap, "accept")}>
                    同意換班
                  </Button>
                  <Button
                    block
                    variant="secondary"
                    loading={busyId === swap.id}
                    onClick={() => void decide(swap, "reject")}
                  >
                    拒絕
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        </Card>
      )}

      {openClaims.length > 0 && (
        <Card title={`開放認領（${openClaims.length}）`}>
          <ul className="space-y-3">
            {openClaims.map((swap) => (
              <li key={swap.id} className="rounded-2xl border border-gray-100 bg-gray-50 p-3">
                <p className="text-sm font-medium text-gray-900">
                  {swap.requesterName ?? "同事"} 的 {swapTitle(swap)} 開放認領
                </p>
                {swap.note && <p className="mt-0.5 text-xs text-gray-500">留言：{swap.note}</p>}
                <div className="mt-3">
                  <Button block loading={busyId === swap.id} onClick={() => void decide(swap, "accept")}>
                    我來接這班
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        </Card>
      )}

      <Card title="我的值日／總機">
        {data.mine.length === 0 ? (
          <EmptyState title="近期沒有排到你" hint="未來約兩個月內沒有你的值日或總機。" />
        ) : (
          <ul className="divide-y divide-gray-100">
            {data.mine.map((roster) => {
              const pending = pendingRosterIds.has(roster.id);
              return (
                <li key={roster.id} className="flex items-center justify-between gap-3 py-3">
                  <div>
                    <p className="text-sm font-medium text-gray-900">
                      {dateLabel(roster.work_date)}・{DUTY_LABEL[roster.duty_type]}
                      {roster.work_date === data.today && (
                        <Pill tone="brand" className="ml-2">
                          今天
                        </Pill>
                      )}
                    </p>
                    {pending && <p className="mt-0.5 text-xs text-gray-500">換班申請待回覆中</p>}
                  </div>
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={!data.ready || pending}
                    onClick={() => openSheet(roster)}
                  >
                    換班
                  </Button>
                </li>
              );
            })}
          </ul>
        )}
        <p className="mt-2 text-xs text-gray-400">
          換班只改那一天是誰，不影響之後的輪播順序。對方同意後排班自動更新，你、對方與管理員都會收到通知。
        </p>
      </Card>

      {pendingMine.length > 0 && (
        <Card title={`我提出的（${pendingMine.length}）`}>
          <ul className="space-y-3">
            {pendingMine.map((swap) => (
              <li key={swap.id} className="rounded-2xl border border-gray-100 bg-gray-50 p-3">
                <p className="text-sm font-medium text-gray-900">{swapTitle(swap)}</p>
                <p className="mt-0.5 text-xs text-gray-500">
                  {SWAP_MODE_LABEL[swap.mode]}
                  {swap.counterpartName ? `・等 ${swap.counterpartName} 回覆` : "・等同事認領"}
                  {swap.note ? `・留言：${swap.note}` : ""}
                </p>
                <div className="mt-3">
                  <Button
                    block
                    variant="secondary"
                    loading={busyId === swap.id}
                    onClick={() => void decide(swap, "cancel")}
                  >
                    取消申請
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        </Card>
      )}

      {myHistory.length > 0 && (
        <Card title="最近的換班結果">
          <ul className="divide-y divide-gray-100">
            {myHistory.map((swap) => (
              <li key={swap.id} className="flex items-center justify-between gap-3 py-2.5 text-sm">
                <span className="text-gray-800">
                  {swapTitle(swap)}
                  <span className="ml-2 text-xs text-gray-400">
                    {SWAP_MODE_LABEL[swap.mode]}
                    {swap.acceptedByName ? `・${swap.acceptedByName} 接` : ""}
                  </span>
                </span>
                <Pill
                  tone={
                    swap.effective_status === "accepted"
                      ? "green"
                      : swap.effective_status === "rejected"
                        ? "red"
                        : "gray"
                  }
                >
                  {SWAP_STATUS_LABEL[swap.effective_status]}
                </Pill>
              </li>
            ))}
          </ul>
        </Card>
      )}

      <BottomSheet
        open={!!sheetRoster}
        onClose={() => setSheetRoster(null)}
        title={sheetRoster ? `${dateLabel(sheetRoster.work_date)} ${DUTY_LABEL[sheetRoster.duty_type]}換班` : undefined}
        footer={
          <Button block loading={submitting} onClick={() => void submit()}>
            {mode === "open_claim" ? "開放認領" : "送出換班申請"}
          </Button>
        }
      >
        {sheetRoster && (
          <div className="space-y-4">
            <Segmented
              aria-label="換班方式"
              compact
              value={mode}
              onChange={setMode}
              options={[
                { value: "swap_date", label: "互換日期" },
                { value: "ask_person", label: "請同事代班" },
                { value: "open_claim", label: "開放認領" },
              ]}
            />
            {mode === "swap_date" && (
              <Field
                label={`換對方哪一天的${DUTY_LABEL[sheetRoster.duty_type]}？`}
                hint="只能跟同職務互換；對方同意後兩天自動對調。"
              >
                <Select value={targetRosterId} onChange={(e) => setTargetRosterId(e.target.value)}>
                  <option value="">請選擇日期與同事</option>
                  {swapCandidates.map((r) => (
                    <option key={r.id} value={r.id}>
                      {dateLabel(r.work_date)}・{r.employeeName ?? "同事"}
                    </option>
                  ))}
                </Select>
                {swapCandidates.length === 0 && (
                  <p className="mt-1 text-xs text-gray-400">近期沒有其他同事的同職務排班可互換，可改用開放認領。</p>
                )}
              </Field>
            )}
            {mode === "ask_person" && (
              <Field label="請誰代班？" hint="對方同意後這天改由他值，不用回換。">
                <Select value={targetEmpId} onChange={(e) => setTargetEmpId(e.target.value)}>
                  <option value="">請選擇同事</option>
                  {data.colleagues.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                    </option>
                  ))}
                </Select>
              </Field>
            )}
            {mode === "open_claim" && (
              <p className="text-sm text-gray-600">
                開放給所有同事認領，先接先贏。有人認領後排班自動更新並通知你與管理員。
              </p>
            )}
            <Field label="留言（選填）">
              <Textarea
                value={note}
                onChange={(e) => setNote(e.target.value)}
                maxLength={200}
                rows={2}
                placeholder="例：那天要出差，拜託了"
              />
            </Field>
          </div>
        )}
      </BottomSheet>
    </div>
  );
}

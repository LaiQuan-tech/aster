"use client";

/**
 * 「我的申請」清單（`GET /requests?scope=mine`）：每列三行（種類＋假別名｜狀態 Pill、期間摘要、
 * 等誰簽／駁回理由／核准時間）＋事由與備註（有填才顯示）＋各關簽核意見（有意見才多一塊，見 `approvalComments`）＋附件數＋「缺憑證」＋「上傳憑證」＋
 * pending「撤回」（ConfirmDialog）。
 * 頂部 chips 全部｜待簽核｜已核准｜已駁回（前端過濾）；預設 30 筆＋「顯示更多」；`?id=` 高亮並捲到。
 * API 新欄位（leave_type_name／current_approver_name／attachment_count…）缺席時各行優雅退化。
 * 自行墊付的公出／出差單（簽核中或已核准，2026-10-16）：多「填報銷單」連到報銷頁（預填這張單），
 * 已報銷過的另顯示「已報銷 N 筆・NT$ X」；撤回這種單時提醒綁定的報銷會一併撤回（API 自動撤回，2026-10-17）。
 */
import Link from "next/link";
import { useEffect, useMemo, useRef, useState, type ChangeEvent } from "react";
import { Button, Card, ConfirmDialog, EmptyState, Icon, InlineError, Pill, Segmented, Skeleton, useToast } from "@/components/ess-ui";
import { StatutoryInfoText } from "@/components/StatutoryInfo";
import { cancelRequest, confirmStatutorySplit, uploadAttachment, type LeaveRequest } from "@/lib/ess-api";
import { invalidateEssState } from "@/lib/ess-state";
import type { ShiftLike } from "@/lib/leave-hours";
import {
  BEYOND_CAP_LABEL,
  STATUS_LABEL,
  STATUS_TONE,
  approvalComments,
  approvalLine,
  describeRequest,
  needsAttachment,
  canAddAttachment,
  requestNoteLines,
  requestTitle,
} from "@/lib/request-forms";
import { pickedFileError } from "@/lib/upload-prep";
import {
  cancelledToastText,
  showFillExpense,
  tripCancelClaimsNotice,
  tripClaimSummaryText,
  tripExpenseHref,
  type TripClaimSummary,
} from "@/lib/trip-expense";
import { needsSplitConfirm } from "@/lib/statutory-request-info";
import { STATUTORY_SPLIT_CONFIRM_REQUIRED, promptSplitHours, statutoryPromptText } from "@/lib/statutory-split-prompt";
import { describeError } from "./form-shared";

type Filter = "all" | "pending" | "approved" | "rejected";

const FILTER_OPTIONS: { value: Filter; label: string }[] = [
  { value: "all", label: "全部" },
  { value: "pending", label: "待簽核" },
  { value: "approved", label: "已核准" },
  { value: "rejected", label: "已駁回" },
];

const PAGE_SIZE = 30;

export interface MyRequestsProps {
  requests: LeaveRequest[];
  loading: boolean;
  error: string | null;
  /** `?id=`：高亮並捲到該列。 */
  highlightId: string | null;
  /** 判斷「全天／上午／下午」文案用的班別。 */
  defaultShift: ShiftLike;
  /** 1 天 ＝ 幾小時（規則 payroll.dailyRegularHours）：只用在把請假時數顯示成天＋時；缺席＝8。 */
  hoursPerDay?: number;
  /** 每張出差單已報銷幾筆（key＝申請單 id）；沒有＝沒報銷過或沒載到。 */
  tripClaims?: ReadonlyMap<string, TripClaimSummary>;
  onReload: () => Promise<void>;
}

export function MyRequests({ requests, loading, error, highlightId, defaultShift, hoursPerDay, tripClaims, onReload }: MyRequestsProps) {
  const toast = useToast();
  const [filter, setFilter] = useState<Filter>("all");
  const [limit, setLimit] = useState(PAGE_SIZE);
  const [cancelTarget, setCancelTarget] = useState<LeaveRequest | null>(null);
  const [cancelling, setCancelling] = useState(false);
  // 確認拆分：先向 API 要最新的拆法與約扣金額，員工按確認才寫入（主管之後才能核准）。
  const [splitPrompt, setSplitPrompt] = useState<{ id: string; message: string; hours: number } | null>(null);
  const [confirmingId, setConfirmingId] = useState<string | null>(null);
  const [uploadingId, setUploadingId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const uploadTargetRef = useRef<string | null>(null);
  const scrolledRef = useRef<string | null>(null);

  const filtered = useMemo(
    () => (filter === "all" ? requests : requests.filter((r) => r.status === filter)),
    [requests, filter],
  );

  // ?id= 高亮：確保在可見範圍內（超過 limit 就展開到它），並捲到該列（只做一次）。
  useEffect(() => {
    if (!highlightId || loading) return;
    const idx = filtered.findIndex((r) => r.id === highlightId);
    if (idx < 0) return;
    if (idx >= limit) {
      setLimit(idx + 1);
      return;
    }
    if (scrolledRef.current === highlightId) return;
    scrolledRef.current = highlightId;
    const frame = requestAnimationFrame(() => {
      document.getElementById(`req-${highlightId}`)?.scrollIntoView({ behavior: "smooth", block: "center" });
    });
    return () => cancelAnimationFrame(frame);
  }, [highlightId, filtered, limit, loading]);

  function cancelMessage(r: LeaveRequest): string {
    const base = `${requestTitle(r)}\n${describeRequest(r, { shift: defaultShift, hoursPerDay })}\n\n撤回後簽核者不會再看到這張單；需要的話可以再填一張新的。`;
    const claims = tripClaims?.get(r.id);
    return claims ? `${base}\n\n${tripCancelClaimsNotice(claims)}` : base;
  }

  const visible = filtered.slice(0, limit);
  const hidden = Math.max(0, filtered.length - visible.length);

  function pickFile(requestId: string) {
    uploadTargetRef.current = requestId;
    fileInputRef.current?.click();
  }

  async function onFilePicked(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = "";
    const requestId = uploadTargetRef.current;
    uploadTargetRef.current = null;
    if (!file || !requestId) return;
    // 選檔當下的檢查看 pickedFileError：空檔、PDF 等非圖片超過 3 MB、照片原檔超過 25 MB 才擋；
    // 照片超過 3 MB 放行——uploadAttachment 上傳前會先壓縮（lib/upload-prep.ts）。
    const problem = pickedFileError(file);
    if (problem) {
      toast.show(problem, "error");
      return;
    }
    setActionError(null);
    setUploadingId(requestId);
    try {
      await uploadAttachment(requestId, file);
      toast.show("已上傳附件", "success");
      await onReload();
    } catch (err) {
      setActionError(describeError(err, "上傳憑證失敗"));
    } finally {
      setUploadingId(null);
    }
  }

  async function confirmSplit(id: string, splitHours?: number) {
    setActionError(null);
    setConfirmingId(id);
    try {
      const res = await confirmStatutorySplit(id, splitHours);
      setSplitPrompt(null);
      toast.show(res.splitHours > 0 ? "已確認，主管可以核准了" : "這張單現在不需要拆分", "success");
      await onReload();
    } catch (err) {
      const message = statutoryPromptText(err, STATUTORY_SPLIT_CONFIRM_REQUIRED);
      if (message) setSplitPrompt({ id, message, hours: promptSplitHours(err) });
      else {
        setSplitPrompt(null);
        setActionError(describeError(err, "確認失敗，請稍後再試"));
      }
    } finally {
      setConfirmingId(null);
    }
  }

  async function confirmCancel() {
    if (!cancelTarget) return;
    setActionError(null);
    setCancelling(true);
    try {
      const res = await cancelRequest(cancelTarget.id);
      toast.show(cancelledToastText(res.expenseClaims), "success");
      setCancelTarget(null);
      invalidateEssState();
      await onReload();
    } catch (err) {
      setActionError(describeError(err, "撤回失敗"));
      setCancelTarget(null);
    } finally {
      setCancelling(false);
    }
  }

  return (
    <Card title={`我的申請（顯示 ${visible.length}／共 ${filtered.length} 筆）`}>
      <input ref={fileInputRef} type="file" accept="image/*,application/pdf" className="sr-only" onChange={onFilePicked} />

      <Segmented<Filter>
        aria-label="篩選狀態"
        size="sm"
        options={FILTER_OPTIONS}
        value={filter}
        onChange={(next) => {
          setFilter(next);
          setLimit(PAGE_SIZE);
        }}
        className="mb-3"
      />

      <InlineError className="mb-3">{error ?? actionError}</InlineError>

      {loading && requests.length === 0 ? (
        <Skeleton lines={4} />
      ) : filtered.length === 0 ? (
        <EmptyState
          title={filter === "all" ? "還沒有申請紀錄" : `沒有${FILTER_OPTIONS.find((o) => o.value === filter)?.label ?? ""}的申請`}
          hint={filter === "all" ? "送出的請假、補卡、加班等申請會列在這裡" : undefined}
        />
      ) : (
        <ul className="divide-y divide-gray-100">
          {visible.map((r) => (
            <RequestRow
              key={r.id}
              request={r}
              highlighted={r.id === highlightId}
              defaultShift={defaultShift}
              hoursPerDay={hoursPerDay}
              claims={tripClaims?.get(r.id)}
              uploading={uploadingId === r.id}
              onUpload={() => pickFile(r.id)}
              onCancel={() => setCancelTarget(r)}
              confirming={confirmingId === r.id}
              onConfirmSplit={() => void confirmSplit(r.id)}
            />
          ))}
        </ul>
      )}

      {hidden > 0 && (
        <div className="mt-3">
          <Button variant="secondary" block onClick={() => setLimit((l) => l + PAGE_SIZE)}>
            顯示更多（還有 {hidden} 筆）
          </Button>
        </div>
      )}

      <ConfirmDialog
        open={splitPrompt !== null}
        title="確認請假拆分"
        message={splitPrompt?.message}
        confirmLabel="確認這樣拆"
        busy={splitPrompt !== null && confirmingId === splitPrompt.id}
        onConfirm={() => {
          if (splitPrompt) void confirmSplit(splitPrompt.id, splitPrompt.hours);
        }}
        onCancel={() => (confirmingId ? undefined : setSplitPrompt(null))}
      />

      <ConfirmDialog
        open={cancelTarget !== null}
        title="撤回這張申請？"
        message={cancelTarget ? cancelMessage(cancelTarget) : undefined}
        confirmLabel="撤回"
        danger
        busy={cancelling}
        onConfirm={confirmCancel}
        onCancel={() => (cancelling ? undefined : setCancelTarget(null))}
      />
    </Card>
  );
}

function RequestRow({
  request: r,
  highlighted,
  defaultShift,
  hoursPerDay,
  claims,
  uploading,
  onUpload,
  onCancel,
  confirming,
  onConfirmSplit,
}: {
  request: LeaveRequest;
  highlighted: boolean;
  defaultShift: ShiftLike;
  hoursPerDay?: number;
  claims?: TripClaimSummary;
  uploading: boolean;
  onUpload: () => void;
  onCancel: () => void;
  confirming: boolean;
  onConfirmSplit: () => void;
}) {
  const line = approvalLine(r);
  const comments = approvalComments(r);
  const missing = needsAttachment(r);
  const canUpload = canAddAttachment(r);
  const attachments = typeof r.attachment_count === "number" ? r.attachment_count : null;
  const fillExpense = showFillExpense(r);
  const showFooter = (attachments != null && attachments > 0) || missing || canUpload || r.status === "pending" || fillExpense || !!claims;

  return (
    <li
      id={`req-${r.id}`}
      className={`py-3 first:pt-0 last:pb-0 ${highlighted ? "-mx-2 rounded-xl px-2 ring-2 ring-[var(--brand)] ring-offset-2" : ""}`}
    >
      <div className="flex items-start justify-between gap-3">
        <p className="min-w-0 font-medium text-gray-800">{requestTitle(r)}</p>
        <Pill tone={STATUS_TONE[r.status] ?? "gray"}>{STATUS_LABEL[r.status] ?? r.status}</Pill>
      </div>
      <p className="mt-0.5 text-sm text-gray-600">{describeRequest(r, { shift: defaultShift, hoursPerDay })}</p>
      {requestNoteLines(r).map((text) => (
        <p key={text} className="mt-0.5 whitespace-pre-wrap break-words text-sm text-gray-600">
          {text}
        </p>
      ))}
      <StatutoryInfoText row={r} className="mt-0.5 text-xs" />
      {/* M1：送單時就標記的月加班上限旗標（只標不擋；超額部分由公司另行給付） */}
      {r.beyond_cap === true && (
        <p className="mt-1">
          <Pill tone="amber">{BEYOND_CAP_LABEL}</Pill>
        </p>
      )}
      {line && <p className={`mt-0.5 text-sm ${r.status === "rejected" ? "text-red-600" : "text-gray-500"}`}>{line}</p>}
      {/* 各關簽核意見（含兩關以上的單第一關主管加註的）：有意見才出現，沒意見的單不多一行 */}
      {comments.length > 0 && (
        <ul aria-label="簽核意見" className="mt-1 space-y-0.5 border-l-2 border-gray-200 pl-2 text-xs text-gray-500">
          {comments.map((text, i) => (
            <li key={i} className="break-words">
              {text}
            </li>
          ))}
        </ul>
      )}
      {showFooter && (
        <div className="mt-2 flex flex-wrap items-center gap-2">
          {attachments != null && attachments > 0 && (
            <span className="inline-flex items-center gap-1 text-xs text-gray-500">
              <Icon name="paperclip" className="h-3.5 w-3.5" />
              附件 {attachments}
            </span>
          )}
          {missing && <Pill tone="red">缺憑證</Pill>}
          {needsSplitConfirm(r) && (
            <Button size="sm" onClick={onConfirmSplit} loading={confirming}>
              確認拆分
            </Button>
          )}
          {canUpload && (
            <Button size="sm" variant="secondary" onClick={onUpload} loading={uploading}>
              {missing ? "上傳憑證" : "補傳附件"}
            </Button>
          )}
          {/* 已駁回／撤回的單：報銷頁不再列它（預填不到），只顯示文字不可點 */}
          {claims &&
            (r.status === "rejected" || r.status === "cancelled" ? (
              <span className="text-xs text-gray-500">{tripClaimSummaryText(claims)}</span>
            ) : (
              <Link href={tripExpenseHref(r.id)} className="text-xs text-green-700 underline-offset-2 hover:underline">
                {tripClaimSummaryText(claims)}
              </Link>
            ))}
          {fillExpense && (
            <Link
              href={tripExpenseHref(r.id)}
              className="inline-flex min-h-9 items-center rounded-xl border border-gray-200 bg-white px-3 text-sm font-medium text-gray-700 hover:bg-gray-50"
            >
              {claims ? "再填一筆" : "填報銷單"}
            </Link>
          )}
          {r.status === "pending" && (
            <Button
              size="sm"
              variant="ghost"
              className="ml-auto hover:bg-red-50"
              style={{ color: "var(--color-red-600, #dc2626)" }}
              onClick={onCancel}
            >
              撤回
            </Button>
          )}
        </div>
      )}
    </li>
  );
}

"use client";

/**
 * 員工報銷 `/ess/expenses`。
 * `?trip=<出差單 id>`（2026-10-16，公出／出差申請的「填報銷單」）：從自己的出差單找到那張，預填發生日期（起日）、
 * 備註（類型＋地點＋事由）、綁定出差單，並在表單頂端顯示「來自 MM/DD 公出申請」。簽核中的出差單也能綁，
 * 但只限類別沒要求出差核准的費用（lib/trip-expense.ts isCategoryUsableForTrip；API 對要求核准的回 trip_not_approved）。
 */
import { SearchableSelect } from "@/components/SearchableSelect";
import { useCallback, useEffect, useMemo, useState } from "react";
import { formatMoney } from "@/lib/money";
import { MoneyInput } from "@/components/MoneyInput";
import Link from "next/link";
import { Button, Card, Field, Icon, InlineError, Input } from "@/components/ess-ui";
import {
  getMyExpenseCategories,
  getMyExpenses,
  fileExpense,
  cancelExpense,
  uploadExpenseReceipt,
  getMyTrips,
  getMyAdvances,
  getMyWorklogProjects,
  getVehicleMatch,
  type VehicleMatchBooking,
  type MyExpenseCategory,
  type MyExpenseClaim,
  type MyTrip,
  type MyAdvance,
} from "@/lib/ess-api";
import {
  advanceDate,
  advanceOptionLabel,
  advanceStatusLabel,
  advanceSubject,
  bindableAdvances,
  expenseErrorMessage,
  expenseLoadErrorMessage,
  leftoverCancelFailedMessage,
  leftoverClaimNotice,
  leftoverGoneMessage,
  readLeftoverClaim,
  receiptUploadFailedMessage,
  RECEIPT_AUTO_CANCEL_REASON,
  saveLeftoverClaim,
  type AdvanceRequestInfo,
  type LeftoverClaim,
  type StorageLike,
} from "@/lib/advance-view";
import { todayKey } from "@/lib/ess-format";
import { createThenUpload, leftoverAfter, pickedFileError } from "@/lib/upload-prep";
import {
  isTripListedForExpenses,
  parseTripParam,
  tripExpenseNote,
  tripOptionLabel,
  tripOriginLabel,
  tripStartDate,
} from "@/lib/trip-expense";

/** GET /advances 每列附對應申請單的摘要（2026-10-11）；MyAdvance 沒宣告，這裡補。 */
type AdvanceRow = MyAdvance & { request?: AdvanceRequestInfo | null; created_at?: string };
/** GET /expenses 的列另外有 advance_id／trip_request_id；MyExpenseClaim 沒宣告，這裡補。 */
type ClaimRow = MyExpenseClaim & { advance_id?: string | null; trip_request_id?: string | null };

// 本地日期（不用 UTC 切片：台北每月 1 日 00:00–08:00 UTC 還在上個月，預設日期／月份會差一個月）。
function thisPeriod(): string {
  return todayKey().slice(0, 7);
}

function today(): string {
  return todayKey();
}

function money(n: number): string {
  return formatMoney(n);
}

const STATUS_LABEL: Record<string, string> = {
  submitted: "待核銷",
  settled: "已核銷",
  cancelled: "已撤回",
  rejected: "已退件",
};

/** 這個分頁的 sessionStorage；瀏覽器擋住存取（有的設定一碰就丟 SecurityError）→ null。只在 effect 裡呼叫（伺服器端沒有 window）。 */
function sessionStore(): StorageLike | null {
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
}

/**
 * 憑證沒傳上、自動撤回也失敗而留下的單（還在、沒有憑證）：用法同 useState，另外記在 sessionStorage——
 * 重新整理同一分頁仍記得，下次按送出照樣先重試撤回（關掉分頁才忘；讀寫失敗、壞值都當沒有，見 lib/advance-view.ts）。
 * 掛載後才讀回來（伺服器端渲染沒有 sessionStorage，一開始就讀會讓 hydration 對不上）；讀回之前不寫，免得把還沒讀的紀錄蓋掉。
 */
function useLeftoverClaim() {
  const [leftover, setLeftover] = useState<LeftoverClaim | null>(null);
  const [restored, setRestored] = useState(false);

  useEffect(() => {
    setLeftover(readLeftoverClaim(sessionStore()));
    setRestored(true);
  }, []);

  useEffect(() => {
    if (restored) saveLeftoverClaim(sessionStore(), leftover);
  }, [leftover, restored]);

  return [leftover, setLeftover] as const;
}

export default function EssExpensesPage() {
  const [categories, setCategories] = useState<MyExpenseCategory[]>([]);
  const [claims, setClaims] = useState<ClaimRow[]>([]);
  const [period, setPeriod] = useState(thisPeriod);
  // 三種錯誤各放一格，互不覆蓋：載入失敗（卡片上方）、列表撤回失敗（那一列下方）、送出失敗（送出按鈕上方）。
  // 以前共用一格：送出時憑證上傳＋撤回都失敗、切月份重新載入又失敗，「請先撤回」的提示就被「Load failed」蓋掉。
  // 列表撤回失敗的訊息跟著按下的那一列（以前放在第一張卡片頂端，手機上要往上捲才看得到）。
  const [loadError, setLoadError] = useState<string | null>(null);
  const [cancelError, setCancelError] = useState<{ id: string; message: string } | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  // 憑證沒傳上、自動撤回也失敗而留下的單（還在、沒有憑證）：下次按送出先撤回它、撤不掉就不建新單，
  // 員工不知道單已建好、再按一次也不會多一筆（見 lib/upload-prep.ts createThenUpload 的 leftover）。
  const [leftover, setLeftover] = useLeftoverClaim();

  // 填報表單
  const [categoryId, setCategoryId] = useState("");
  const [amount, setAmount] = useState("");
  const [incurredOn, setIncurredOn] = useState(today);
  const [note, setNote] = useState("");
  const [receipt, setReceipt] = useState<File | null>(null);
  // 憑證欄是非受控的 <input type="file">：送出成功後換 key 讓它重建，才不會還顯示上一張的檔名。
  const [receiptInputKey, setReceiptInputKey] = useState(0);
  const [busy, setBusy] = useState(false);
  // 出差軌（模組三第 2 條）：這類報銷必須綁一張已核准的出差單。
  // trips＝我的出差單（已核准＋簽核中的自行墊付單；駁回、撤回、簽核中的先預支單濾掉）；要求出差核准的類別只列已核准的。
  const [trips, setTrips] = useState<MyTrip[]>([]);
  // `?trip=` 預填（公出申請的「填報銷單」）：id、是否已套用、找不到時的說明。
  const [prefillTripId, setPrefillTripId] = useState<string | null>(null);
  const [prefillApplied, setPrefillApplied] = useState(false);
  const [prefillMissing, setPrefillMissing] = useState(false);
  const [tripsLoaded, setTripsLoaded] = useState(false);
  const [tripRequestId, setTripRequestId] = useState("");
  const [advances, setAdvances] = useState<AdvanceRow[]>([]);
  // 這筆是哪次預支的花費（選填）：員工選了「先預支」的出差／零用金，回來報銷時在這裡選對應那一次，
  // 公司核銷預支時才算得到這筆（多退少補）；自行墊付的留空，走月報銷。
  const [advanceId, setAdvanceId] = useState("");
  // 專案歸屬（支出明細「專案名稱」）＋公務車比對（油資/停車費自動帶出該日申請）。
  const [projects, setProjects] = useState<Array<{ id: string; name: string }>>([]);
  const [projectId, setProjectId] = useState("");
  const [vehicleBookings, setVehicleBookings] = useState<VehicleMatchBooking[] | null>(null);
  const [vehicleBookingId, setVehicleBookingId] = useState("");

  const load = useCallback(async () => {
    try {
      const [c, e, t, a] = await Promise.all([
        getMyExpenseCategories(),
        getMyExpenses(period),
        getMyTrips(),
        getMyAdvances(),
      ]);
      setCategories(c.categories.filter((x) => x.active));
      setClaims(e.claims);
      // 已核准的全列；簽核中的只列自行墊付的（先預支的維持核准後才列）。
      setTrips((t.requests ?? []).filter(isTripListedForExpenses));
      setTripsLoaded(true);
      setAdvances(a.advances);
      setLoadError(null);
    } catch (err) {
      console.warn("[報銷] 載入失敗", err);
      setLoadError(expenseLoadErrorMessage(err));
    }
  }, [period]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    getMyWorklogProjects()
      .then((r) => setProjects(r.projects.map((p) => ({ id: p.id, name: p.name }))))
      .catch(() => setProjects([]));
  }, []);

  const isVehicle = /油資|停車|加油|過路費/.test(`${categories.find((c) => c.id === categoryId)?.name ?? ""} ${note}`);
  useEffect(() => {
    if (!isVehicle || !incurredOn) {
      setVehicleBookings(null);
      return;
    }
    let alive = true;
    getVehicleMatch(incurredOn)
      .then((r) => {
        if (!alive) return;
        setVehicleBookings(r.bookings);
        // 只有一筆該日公務車申請 → 自動綁定（可改選/取消）。
        if (r.bookings.length === 1) setVehicleBookingId(r.bookings[0].id);
      })
      .catch(() => alive && setVehicleBookings([]));
    return () => {
      alive = false;
    };
  }, [isVehicle, incurredOn]);

  // 讀 `?trip=`（只在掛載時讀一次；用 window 而不是 useSearchParams，免得整頁要包 Suspense）。
  useEffect(() => {
    setPrefillTripId(parseTripParam(window.location.search));
  }, []);

  // 出差單載入後套用預填：日期＝起日、備註＝類型＋地點＋事由、綁定這張。找不到（已駁回、撤回或不是你的）→ 提示。
  useEffect(() => {
    if (!prefillTripId || prefillApplied || !tripsLoaded) return;
    const trip = trips.find((t) => t.id === prefillTripId);
    setPrefillApplied(true);
    if (!trip) {
      setPrefillMissing(true);
      return;
    }
    setTripRequestId(trip.id);
    const start = tripStartDate(trip);
    if (start) setIncurredOn(start);
    setNote(tripExpenseNote(trip));
  }, [prefillTripId, prefillApplied, tripsLoaded, trips]);

  const selected = categories.find((c) => c.id === categoryId);
  // 尚未核銷（已核准待撥款、已撥款待核銷）的預支，新的在前。
  const bindable = useMemo(() => bindableAdvances(advances), [advances]);
  // 已核銷的預支：綁它的憑證已鎖（API 回 409 advance_settled），畫面不再給「撤回」。
  const settledAdvanceIds = useMemo(
    () => new Set(advances.filter((a) => a.status === "settled").map((a) => a.id)),
    [advances],
  );
  // 定額補貼（屬薪資所得）不能綁預支：不顯示預支欄位、送出也不帶。
  const allowanceSelected = selected?.nature === "allowance";
  // 選的項目若已不在清單裡（例如頁面開著時那筆預支剛被核銷、重新載入後不見了），視為沒選——
  // 否則 <select> 顯示「不是預支的花費」，送出卻還帶著舊 id 被 API 擋（invalid_advance）而且重送也一樣。
  const effectiveAdvanceId = !allowanceSelected && bindable.some((a) => a.id === advanceId) ? advanceId : "";
  // 可綁的出差單：要求出差核准的類別只列已核准的；其他類別連簽核中的也列（標「簽核中」）。
  const approvedTrips = useMemo(() => trips.filter((t) => t.status === "approved"), [trips]);
  const selectableTrips = selected?.requires_trip_approval ? approvedTrips : trips;
  const effectiveTripId = selectableTrips.some((t) => t.id === tripRequestId) ? tripRequestId : "";
  const boundTicket = trips.find((t) => t.id === effectiveTripId)?.company_paid_ticket ?? null;
  // 預填的那張出差單（還綁著才算）：表單頂端顯示「來自 MM/DD 公出申請」。
  const prefillTrip = prefillTripId ? trips.find((t) => t.id === prefillTripId) : undefined;
  const prefillActive = !!prefillTrip && tripRequestId === prefillTrip.id;
  // 預填的出差單還在簽核、類別卻要求出差核准 → 說明為什麼沒綁上。
  const prefillBlocked = prefillActive && prefillTrip?.status !== "approved" && selected?.requires_trip_approval === true;
  // 選的出差單若已開了預支，送出時後端會自動綁上（沒選預支也一樣；定額補貼不綁）。
  const tripAdvance =
    effectiveTripId && !allowanceSelected ? bindable.find((a) => a.request_id === effectiveTripId) : undefined;

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setCancelError(null);
    setSubmitError(null);
    setMessage(null);
    const hadLeftover = leftover !== null;
    try {
      // 憑證跟著單子一起送：事前審核可以省，憑證不能省。
      // 順序（2026-10-12）：先準備憑證（照片壓縮＋3 MB 檢查），過不了就不建單；建單後才上傳，上傳失敗就撤回剛建的單。
      // 以前先建單再傳，傳失敗時單已存在、表單又沒清，員工再按送出就多一筆沒有憑證的重複單。
      // 上一次留下的單（撤回也失敗）在建新單前先撤回；選「撤回再重建」而不是「把憑證補傳到舊單」：
      // 新單一定是員工現在表單上的內容（失敗後可能改過金額、日期），也不會把憑證掛到員工已自己撤回的舊單上。
      const result = await createThenUpload({
        file: receipt,
        leftover,
        create: () =>
          fileExpense({
            categoryId,
            amount: Number(amount),
            incurredOn,
            note: note.trim() || undefined,
            // 類別要求出差單時必帶；沒要求時選了就帶（自行墊付的出差憑證靠它對回哪一趟）。
            tripRequestId: effectiveTripId || undefined,
            advanceId: effectiveAdvanceId || undefined,
            projectId: projectId || undefined,
            vehicleBookingId: isVehicle && vehicleBookingId ? vehicleBookingId : undefined,
          }),
        upload: (claim, file) => uploadExpenseReceipt(claim.id, file),
        rollback: (claim) => cancelExpense(claim.id, RECEIPT_AUTO_CANCEL_REASON),
      });
      setLeftover((current) => leftoverAfter(current, result));
      if (!result.ok) {
        // 畫面只放依步驟的中文說明；原始錯誤（[500] upload_failed 之類）記在 console 給除錯用。
        console.warn(`[報銷] 送出失敗（${result.stage}）`, result.error);
        if (result.stage === "prepare") {
          setSubmitError(expenseErrorMessage(result.error, "這個憑證檔案無法使用，請換一個檔案", "upload"));
        } else if (result.stage === "leftover") {
          setSubmitError(leftoverCancelFailedMessage(result.error));
        } else if (result.stage === "leftover-gone") {
          // 上一筆再撤也撤不掉（已不存在、已核銷或月份已結算）：記錄已清掉、這次不送出，請員工確認後再按一次送出。
          // 重新載入，列表才看得到那一筆現在的狀態。
          setSubmitError(leftoverGoneMessage(result.error, result.leftover.period));
          await load();
        } else if (result.stage === "create") {
          setSubmitError(expenseErrorMessage(result.error, "送出失敗，請稍後再試", "create"));
          // 上一筆已在建單前撤回：重新載入，列表才看得到它變成已撤回。
          if (hadLeftover) await load();
        } else {
          setSubmitError(receiptUploadFailedMessage(result.error, result.rolledBack));
          // 表單保留，換個檔或稍後直接再按送出。撤回也失敗＝單還在：列表切到那筆的月份，員工才看得到、撤得掉。
          if (!result.rolledBack && result.created.period !== period) setPeriod(result.created.period);
          else await load();
        }
        return;
      }
      const created = result.created;
      // 綁了預支（自己選的，或該趟出差的預支被自動綁上）→ 隨預支核銷；否則歸屬月結。
      const boundAdvance = effectiveAdvanceId || (created as { advanceId?: string | null }).advanceId;
      setMessage(
        boundAdvance
          ? "已送出，這筆會隨預支一起核銷（多退少補），不會再隨月結另外發放"
          : `已送出，歸屬 ${created.period} 月結`,
      );
      setAmount("");
      setNote("");
      setReceipt(null);
      setReceiptInputKey((k) => k + 1);
      // 從公出申請來的：繼續綁同一趟（多半還有下一張單據），日期、備註保留；其他情況照舊清掉。
      if (!prefillActive) setTripRequestId("");
      else if (prefillTrip) setNote(tripExpenseNote(prefillTrip));
      setAdvanceId("");
      await load();
    } catch (err) {
      console.warn("[報銷] 送出失敗", err);
      setSubmitError(expenseErrorMessage(err, "送出失敗，請稍後再試", "create"));
    } finally {
      setBusy(false);
    }
  }

  async function onCancel(id: string) {
    const reason = window.prompt("撤回理由（必填）：");
    if (reason === null) return;
    setCancelError(null);
    if (!reason.trim()) {
      setCancelError({ id, message: "撤回理由為必填" });
      return;
    }
    try {
      await cancelExpense(id, reason.trim());
      // 員工自己撤回了留下的那一筆 → 下次送出不必再撤
      setLeftover((current) => (current?.id === id ? null : current));
      await load();
    } catch (err) {
      console.warn("[報銷] 撤回失敗", err);
      setCancelError({ id, message: expenseErrorMessage(err, "撤回失敗，請稍後再試", "cancel") });
    }
  }

  const total = claims
    .filter((c) => c.status === "submitted" || c.status === "settled")
    .reduce((a, c) => a + Number(c.amount), 0);

  return (
    <div className="space-y-4">
      <Card title="填報日常支出">
        <p className="mb-4 text-xs text-gray-500">
          送出後不需逐筆審核，由管理者於月結時一次核銷。請附上憑證。
        </p>

        {prefillActive && prefillTrip && (
          <div className="mb-3 flex items-start justify-between gap-3 rounded-xl bg-blue-50 px-3 py-2 text-sm text-blue-800">
            <span>
              {tripOriginLabel(prefillTrip)}
              <span className="block text-xs text-blue-700">已帶入日期與事由，並綁定這張申請；可直接修改。</span>
            </span>
            <button
              type="button"
              onClick={() => setTripRequestId("")}
              className="shrink-0 text-xs text-blue-700 underline"
            >
              不綁定
            </button>
          </div>
        )}
        {prefillMissing && (
          <p className="mb-3 rounded-xl bg-amber-50 px-3 py-2 text-xs text-amber-800">
            找不到那張公出／出差申請（可能已駁回、撤回，或是先預支、還在簽核的單），這筆會當一般報銷送出；需要的話可在下方選擇要綁的出差單。
          </p>
        )}
        {loadError && <InlineError className="mb-3">{loadError}</InlineError>}
        {message && <p className="mb-3 text-sm text-green-700">{message}</p>}

        <form onSubmit={onSubmit} className="space-y-4">
          <div>
            <Field label="類別" htmlFor="cat" required>
              <SearchableSelect id="cat" options={categories.map((c) => ({ id: c.id, label: c.name, searchText: c.name }))} value={categoryId} onChange={setCategoryId} placeholder="輸入類別名稱搜尋" emptyLabel="請選擇" ariaLabel="類別" required requiredMessage="請選擇類別" />
            </Field>
            {selected?.nature === "allowance" && (
              <p className="mt-2 rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-800">
                此類別為<strong>定額補貼</strong>，屬薪資所得，會併入當月薪資扣繳。
              </p>
            )}
            {selected && selected.nature === "reimbursement" && selected.requires_receipt && (
              <p className="mt-2 text-xs text-gray-500">此類別需附憑證。</p>
            )}
          </div>

          {/* 出差軌：日常費用不必事前審核，長途出差必須先核准——類別要求時必選；沒要求時選填
              （自行墊付的出差憑證靠它對回哪一趟；日常費用留空）。 */}
          {selected?.requires_trip_approval && (
            <div>
              {prefillBlocked && (
                <p className="mb-2 rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-800">
                  這張公出／出差申請還在簽核，「{selected.name}」要等核准後才能報銷；可先改選其他類別。
                </p>
              )}
              {approvedTrips.length === 0 ? (
                <Field label="綁定出差單">
                  <p className="rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-800">
                    你目前沒有已核准的出差單。此類別的費用必須先提出「公出/出差」
                    申請並經簽核，核准後才能報銷。
                  </p>
                </Field>
              ) : (
                <Field label="綁定出差單" htmlFor="trip" required hint="此類別的費用須掛在已核准的出差之下。">
                  <SearchableSelect id="trip" options={approvedTrips.map((t) => ({ id: t.id, label: tripOptionLabel(t), searchText: tripOptionLabel(t) }))} value={effectiveTripId} onChange={setTripRequestId} placeholder="輸入日期／地點搜尋" emptyLabel="請選擇" ariaLabel="綁定出差單" required requiredMessage="請選擇出差單" />
                </Field>
              )}
            </div>
          )}
          {selected && !selected.requires_trip_approval && trips.length > 0 && (
            <Field label="綁定出差單（選填）" htmlFor="trip-optional" hint="這筆是出差的花費就選對應那一趟；日常費用留空。">
              <SearchableSelect id="trip-optional" options={trips.map((t) => ({ id: t.id, label: tripOptionLabel(t), searchText: tripOptionLabel(t) }))} value={effectiveTripId} onChange={setTripRequestId} placeholder="輸入日期／地點搜尋" emptyLabel="不綁定" ariaLabel="綁定出差單（選填）" />
            </Field>
          )}

          {boundTicket && (
            <p className="rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-800">公司已代刷這趟的車票（{boundTicket}），同一張票不用再報。</p>
          )}

          {/* 預支沖抵：有未核銷預支的人才會出現。選了，這筆在預支核銷時一起算（多退少補），不再隨月薪另外發放。 */}
          {bindable.length > 0 && !allowanceSelected && (
            <Field
              label="這筆是哪次預支的花費？（選填）"
              htmlFor="adv"
              hint={
                effectiveAdvanceId
                  ? "這筆會跟著該次預支一起核銷（多退少補），不會再隨月結另外發放。"
                  : tripAdvance
                    ? "你選的出差單有預支，送出時會自動綁到該筆預支。"
                    : "用預支的錢付的，請選對應那一次，公司核銷時才算得到；自行墊付的留空即可。"
              }
            >
              <SearchableSelect id="adv" options={bindable.map((a) => ({ id: a.id, label: advanceOptionLabel(a), searchText: advanceOptionLabel(a) }))} value={effectiveAdvanceId} onChange={setAdvanceId} placeholder="輸入預支日期／金額搜尋" emptyLabel="不是預支的花費（自行墊付，隨月結報銷）" ariaLabel="預支" />
            </Field>
          )}

          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="金額" htmlFor="amt" required>
              <MoneyInput fieldStyle
                id="amt"
                value={amount}
                onValueChange={(v) => setAmount(v)}
                required
              />
            </Field>
            <Field label="發生日期" htmlFor="date" required hint="填實際發生日。該月份若已月結鎖定就不能再送出；用預支的錢付的（選了預支）會自動歸入本月。">
              <Input
                id="date"
                type="date"
                value={incurredOn}
                onChange={(e) => setIncurredOn(e.target.value)}
                required
              />
            </Field>
          </div>

          <Field label="備註（選填）" htmlFor="note">
            <Input
              id="note"
              value={note}
              onChange={(e) => setNote(e.target.value)}
              maxLength={250}
            />
          </Field>

          {projects.length > 0 && (
            <Field label="專案（選填）" htmlFor="project" hint="會列在出勤支出統計表的「專案名稱」欄。">
              <SearchableSelect id="project" options={projects.map((p) => ({ id: p.id, label: p.name, searchText: p.name }))} value={projectId} onChange={setProjectId} placeholder="輸入專案名稱搜尋" emptyLabel="不歸屬專案" ariaLabel="專案" />
            </Field>
          )}

          {isVehicle && (
            <div className="rounded-xl bg-slate-50 px-3 py-2 text-sm">
              {vehicleBookings === null ? (
                <span className="text-gray-500">正在對照該日公務車申請…</span>
              ) : vehicleBookings.length === 0 ? (
                <span className="text-amber-800">該日查無公務車申請紀錄，送出後審核會標「待確認」（不擋送出）。</span>
              ) : (
                <Field label="對應公務車申請" htmlFor="vehicle-booking" hint="已自動帶出該日用車紀錄，確認後綁定供審核 double check。">
                  <SearchableSelect
                    id="vehicle-booking"
                    options={vehicleBookings.map((b) => ({
                      id: b.id,
                      label: `${b.startDate} ${b.purpose ?? ""}${b.destination ? ` → ${b.destination}` : ""}${b.tripKm != null ? `（${b.tripKm} km）` : ""}`,
                      searchText: `${b.purpose ?? ""} ${b.destination ?? ""}`,
                    }))}
                    value={vehicleBookingId}
                    onChange={setVehicleBookingId}
                    placeholder="選擇公務車申請"
                    emptyLabel="不綁定"
                    ariaLabel="對應公務車申請"
                  />
                </Field>
              )}
            </div>
          )}

          <Field
            label="憑證（發票／收據／乘車明細）"
            htmlFor="receipt"
            hint="照片會自動壓縮後上傳；PDF 單檔 3 MB 以內"
            error={receipt ? (pickedFileError(receipt) ?? undefined) : undefined}
          >
            <input
              key={receiptInputKey}
              id="receipt"
              type="file"
              accept="image/*,application/pdf"
              onChange={(e) => setReceipt(e.target.files?.[0] ?? null)}
              className="w-full text-sm"
            />
          </Field>

          {/* 送出失敗的說明放在按鈕正上方：手機上按完送出畫面停在這裡，放卡片頂端要往上捲才看得到。 */}
          <InlineError>{submitError}</InlineError>
          {leftover && (
            <p className="rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-800">
              {leftoverClaimNotice(leftover.period)}
            </p>
          )}

          <Button
            type="submit"
            block
            size="lg"
            loading={busy}
            disabled={!categoryId || (selected?.requires_trip_approval === true && !effectiveTripId)}
          >
            {busy ? "送出中…" : "送出"}
          </Button>
        </form>
      </Card>

      {/* 代廠商請款（I-13）：付給廠商的錢不走個人報銷，另一張表單。 */}
      <Link
        href="/ess/expenses/vendor"
        className="ios-card flex min-h-[56px] items-center gap-3 rounded-[20px] border border-gray-100 bg-white px-4 py-3 shadow-sm active:bg-gray-50"
      >
        <span className="min-w-0 flex-1">
          <span className="block text-base font-medium text-gray-900">代廠商請款</span>
          <span className="block text-sm text-gray-500">收到廠商的東西後簽收，由公司匯款</span>
        </span>
        <Icon name="chevron" className="h-5 w-5 shrink-0 text-gray-300" />
      </Link>

      {advances.length > 0 && (
        <Card title={`我的預支（${advances.length} 筆）`}>
          <p className="mb-4 text-xs text-gray-500">
            已撥款但尚未核銷的金額，請憑單據報銷後由公司沖抵，多退少補。新增單據時，在「這筆是哪次預支的花費？」
            選對應那一次。
          </p>
          <ul className="space-y-2">
            {advances.map((a) => {
              const bal = a.balance === null ? null : Number(a.balance);
              return (
                <li
                  key={a.id}
                  className="rounded-2xl border border-gray-100 bg-gray-50 p-3 text-sm"
                >
                  <div className="flex items-start justify-between gap-3">
                    <div>
                      <div className="font-medium text-gray-900">
                        {money(Number(a.amount))} 元
                        <span className="ml-2 text-xs font-normal text-gray-500">
                          {advanceDate(a)} {advanceSubject(a)}
                        </span>
                      </div>
                      <div className="text-xs text-gray-500">
                        {a.status === "paid"
                          ? `已撥款 ${a.paid_at?.slice(0, 10) ?? ""}・待核銷`
                          : a.status === "settled"
                            ? `已核銷 ${a.settled_at?.slice(0, 10) ?? ""}`
                            : advanceStatusLabel(a.status)}
                      </div>
                    </div>
                    {a.status === "settled" && bal !== null && (
                      <span className="text-xs text-gray-600">
                        {bal === 0
                          ? "剛好結清"
                          : bal > 0
                            ? `公司補你 ${money(bal)}`
                            : `應退回 ${money(Math.abs(bal))}`}
                      </span>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        </Card>
      )}

      <Card
        title={`我的報銷（本期 ${claims.length} 筆）`}
        action={
          <input
            type="month"
            value={period}
            onChange={(e) => {
              setPeriod(e.target.value);
              setCancelError(null);
            }}
            className="rounded-xl border border-gray-200 px-3 py-1.5 text-sm"
          />
        }
      >

        {claims.length === 0 ? (
          <p className="py-6 text-center text-sm text-gray-400">本期沒有報銷紀錄。</p>
        ) : (
          <>
            <p className="mb-3 text-sm text-gray-600">
              本期共 {claims.length} 筆，合計 <strong>{money(total)}</strong> 元
            </p>
            <ul className="space-y-2">
              {claims.map((c) => (
                <li
                  key={c.id}
                  className="rounded-2xl border border-gray-100 bg-gray-50 p-3 text-sm"
                >
                  <div className="flex items-start justify-between gap-3">
                    <div>
                      <div className="font-medium text-gray-900">
                        {money(Number(c.amount))} 元
                        {c.nature === "allowance" && (
                          <span className="ml-2 rounded bg-amber-100 px-1.5 py-0.5 text-xs text-amber-900">
                            補貼
                          </span>
                        )}
                        {c.advance_id && (
                          <span className="ml-2 rounded bg-blue-50 px-1.5 py-0.5 text-xs text-blue-700">
                            隨預支核銷
                          </span>
                        )}
                      </div>
                      <div className="text-xs text-gray-500">
                        {c.incurred_on}
                        {c.note ? ` · ${c.note}` : ""}
                      </div>
                    </div>
                    <div className="text-right">
                      <span className="text-xs text-gray-500">
                        {STATUS_LABEL[c.status] ?? c.status}
                      </span>
                      {c.status === "submitted" && !(c.advance_id && settledAdvanceIds.has(c.advance_id)) && (
                        <button
                          type="button"
                          onClick={() => void onCancel(c.id)}
                          className="mt-1 block text-xs text-red-600 underline"
                        >
                          撤回
                        </button>
                      )}
                    </div>
                  </div>
                  {/* 撤回失敗的說明放在按下的那一列：手機上列表一長，放卡片頂端要往上捲才看得到。 */}
                  {cancelError?.id === c.id && <InlineError className="mt-2">{cancelError.message}</InlineError>}
                </li>
              ))}
            </ul>
          </>
        )}
      </Card>
    </div>
  );
}

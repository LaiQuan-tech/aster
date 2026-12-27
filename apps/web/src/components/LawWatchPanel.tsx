"use client";
import { useCallback, useEffect, useState } from "react";
import { BottomSheet, Button, Card, Empty, ErrorText, Pill, Textarea, useToast } from "@/components/admin-ui";
import {
  checkLawWatch,
  checkSummary,
  cronSummary,
  getLawWatch,
  getLawWatchRun,
  getLawWatchRuns,
  lawWatchError,
  OUTCOME_LABEL,
  resolveLawChange,
  runSummary,
  safeUrl,
  sourceStatus,
  taipeiTime,
  type LawReadDetail,
  type LawWatchChange,
  type LawWatchRunDetail,
  type LawWatchRunSummary,
  type LawWatchSource,
  type LawWatchView,
} from "@/lib/law-watch-api";

/**
 * 法規更新（2026-12-24）：系統定期查官方法規網站的結果。唯讀提醒——不會改任何費率、假別或計薪。
 * HR／平台管理員可看；「立即檢查」與「標為已處理」只有平台管理員（後端同樣把關）。
 *
 * 2026-12-27 從 app/admin/settings/law-watch/page.tsx 原樣搬來，兩個入口共用：
 *   • 設定 → 法規更新：<LawWatchPanel />（行為不變）
 *   • 出勤與簽核 → 法規追蹤 → 法規更新紀錄：<LawWatchPanel readOnly />——只查看，不出現「立即檢查」與「標為已處理」
 *     （這兩個會寫資料、可能寄通知）。
 */

function OfficialLink({ url, children }: { url: string | null; children: React.ReactNode }) {
  const href = safeUrl(url);
  if (!href) return <>{children}</>;
  return (
    <a href={href} target="_blank" rel="noopener noreferrer" className="text-[var(--brand)] underline underline-offset-2">
      {children}
    </a>
  );
}

/** 文字裡的 https 網址變成連結。 */
function Linkified({ text }: { text: string }) {
  return text.split(/(https:\/\/[\w./-]+)/).map((part, i) =>
    i % 2 ? (
      <OfficialLink key={i} url={part}>
        {part}
      </OfficialLink>
    ) : (
      part
    ),
  );
}

function ChangeRow({ change, onResolve }: { change: LawWatchChange; onResolve?: () => void }) {
  const open = change.status === "open";
  return (
    <li className="py-4 first:pt-0 last:pb-0">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0 space-y-1 text-sm text-gray-600">
          <p className="font-semibold text-gray-900">{change.sourceName}</p>
          <p className="break-words text-gray-800">{change.summary}</p>
          <p>
            偵測時間 {taipeiTime(change.detectedAt)}
            {change.amendedOn ? `．最新日期 ${change.amendedOn}` : ""}
            {"．"}
            <OfficialLink url={change.officialUrl}>官方頁面</OfficialLink>
          </p>
          {change.impacts.length > 0 && <p>可能影響：{change.impacts.join("、")}</p>}
          {!open && (
            <p>
              {taipeiTime(change.resolvedAt)} {change.resolvedBy === "系統" ? "由系統記錄" : `由${change.resolvedBy}標為已處理`}{change.resolveNote ? `：${change.resolveNote}` : ""}
            </p>
          )}
        </div>
        {onResolve && (
          <Button variant="secondary" size="sm" onClick={onResolve} className="shrink-0">
            標為已處理
          </Button>
        )}
      </div>
    </li>
  );
}

/** 從官方網頁讀到的內容：日期、條數或筆數、附件與最新項目。 */
function ReadDetail({ read }: { read: LawReadDetail }) {
  return (
    <div className="space-y-1 text-sm text-gray-600">
      <p>
        {read.dateLabel} {read.amendedOn ?? "—"}．{read.unit === "筆" ? `符合條件的項目 ${read.count} 筆` : `共 ${read.count} ${read.unit}`}
      </p>
      {read.effectiveNote && <p>{read.effectiveNote}</p>}
      {read.attachments.length > 0 && <p className="break-words">附件：{read.attachments.join("、")}</p>}
      {read.items.length > 0 && (
        <ul className="space-y-1">
          {read.items.map((item) => (
            <li key={item.id} className="break-words">
              {item.date} {item.draft ? "（草案預告）" : ""}
              <OfficialLink url={item.url}>{item.title}</OfficialLink>
            </li>
          ))}
        </ul>
      )}
      {read.count > read.items.length && read.items.length > 0 && <p className="text-gray-500">只列最新 {read.items.length} 筆。</p>}
    </div>
  );
}

/** 查詢紀錄：每次查詢一列，點開看每個來源讀到什麼。version 改變（剛按過立即檢查）就重新載入。 */
function RunHistory({ version }: { version: number }) {
  const [runs, setRuns] = useState<LawWatchRunSummary[] | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<LawWatchRunSummary | null>(null);
  const [detail, setDetail] = useState<LawWatchRunDetail | null>(null);
  const [detailError, setDetailError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    getLawWatchRuns()
      .then((res) => {
        if (!active) return;
        setRuns(res.runs);
        setHasMore(res.hasMore);
        setError(null);
      })
      .catch((err) => active && setError(lawWatchError(err)));
    return () => {
      active = false;
    };
  }, [version]);

  const selectedId = selected?.id;
  useEffect(() => {
    if (!selectedId) return;
    let active = true;
    getLawWatchRun(selectedId)
      .then((res) => active && setDetail(res))
      .catch((err) => active && setDetailError(lawWatchError(err)));
    return () => {
      active = false;
    };
  }, [selectedId]);

  async function more() {
    const last = runs?.at(-1);
    if (!last) return;
    setLoadingMore(true);
    try {
      const res = await getLawWatchRuns(last.startedAt);
      setRuns((prev) => [...(prev ?? []), ...res.runs]);
      setHasMore(res.hasMore);
      setError(null);
    } catch (err) {
      setError(lawWatchError(err));
    }
    setLoadingMore(false);
  }

  function open(run: LawWatchRunSummary) {
    if (run.id === selected?.id) return;
    setDetail(null);
    setDetailError(null);
    setSelected(run);
  }

  const who = (run: LawWatchRunSummary) => (run.trigger === "cron" ? "系統自動" : `${run.actor ?? "平台管理員"}手動檢查`);
  return (
    <Card title="查詢紀錄">
      {error && <ErrorText>{error}</ErrorText>}
      {!runs ? (
        !error && <Empty>載入中…</Empty>
      ) : runs.length === 0 ? (
        <Empty>還沒有紀錄。下次查詢後，這裡會列出查詢時間與每個來源讀到的內容。</Empty>
      ) : (
        <ul className="divide-y divide-gray-100">
          {runs.map((run) => (
            <li key={run.id} className="flex flex-col gap-2 py-3 text-sm first:pt-0 last:pb-0 sm:flex-row sm:items-center sm:justify-between">
              <div className="min-w-0">
                <p className="font-semibold text-gray-900">
                  {taipeiTime(run.startedAt)}．{who(run)}
                </p>
                <p className="text-gray-600">{runSummary(run)}</p>
              </div>
              <Button variant="secondary" size="sm" className="shrink-0" onClick={() => open(run)} aria-label={`看 ${taipeiTime(run.startedAt)} 的查詢細節`}>
                看細節
              </Button>
            </li>
          ))}
        </ul>
      )}
      {hasMore && (
        <div className="mt-3">
          <Button variant="secondary" size="sm" loading={loadingMore} onClick={more}>
            看更早的紀錄
          </Button>
        </div>
      )}

      <BottomSheet open={selected !== null} onClose={() => setSelected(null)} title="查詢細節">
        {selected && (
          <p className="mb-3 text-sm text-gray-600">
            {taipeiTime(selected.startedAt)}．{who(selected)}．{runSummary(selected)}
          </p>
        )}
        {detailError ? (
          <ErrorText>{detailError}</ErrorText>
        ) : !detail ? (
          <Empty>載入中…</Empty>
        ) : (
          <ul className="divide-y divide-gray-100">
            {detail.sources.map((s) => (
              <li key={s.key} className="space-y-1 py-3 text-sm first:pt-0">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-semibold text-gray-900">
                    <OfficialLink url={s.url}>{s.name}</OfficialLink>
                  </span>
                  <Pill tone={OUTCOME_LABEL[s.outcome].tone}>{OUTCOME_LABEL[s.outcome].text}</Pill>
                  {s.ms !== null && <span className="text-xs text-gray-500">{(s.ms / 1000).toFixed(1)} 秒</span>}
                </div>
                {s.error && <p className="break-words text-red-700">{s.error}</p>}
                {s.change && <p className="break-words text-amber-800">{s.outcome === "unchanged" ? "文字小修，只留紀錄" : "變動內容"}：{s.change}</p>}
                {s.read && <ReadDetail read={s.read} />}
              </li>
            ))}
          </ul>
        )}
      </BottomSheet>
    </Card>
  );
}

function SourceRow({ source, builtinConnected, readOnly = false }: { source: LawWatchSource; builtinConnected: boolean; readOnly?: boolean }) {
  const status = sourceStatus(source);
  return (
    <li className="py-4 first:pt-0 last:pb-0">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-semibold text-gray-900">
          <OfficialLink url={source.url}>{source.name}</OfficialLink>
        </span>
        <Pill tone={status.tone}>{status.text}</Pill>
        {source.officialNewer && <Pill tone="amber">官方較內建版本新</Pill>}
      </div>
      <p className="mt-1 text-sm text-gray-500">{source.purpose}</p>
      <dl className="mt-2 grid gap-x-6 gap-y-1 text-sm sm:grid-cols-3">
        <div>
          <dt className="text-gray-500">上次檢查</dt>
          <dd className="text-gray-900">{taipeiTime(source.lastAttemptAt)}</dd>
        </div>
        <div>
          <dt className="text-gray-500">官方最新日期</dt>
          <dd className="text-gray-900">{source.amendedOn ?? "—"}</dd>
        </div>
        <div>
          <dt className="text-gray-500">系統內建版本</dt>
          <dd className="text-gray-900">{source.builtinLabel ?? (builtinConnected ? "無對應的內建數值" : "尚未接上")}</dd>
        </div>
      </dl>
      {source.status === "failed" && (
        <p className="mt-2 text-sm text-red-700">
          {source.lastError}。目前無法確認有沒有變動；上次成功檢查：{taipeiTime(source.lastSuccessAt)}
        </p>
      )}
      {source.overdue && source.status !== "failed" && (
        <p className="mt-2 text-sm text-red-700">太久沒有成功檢查，目前無法確認有沒有變動；上次成功檢查：{taipeiTime(source.lastSuccessAt)}</p>
      )}
      {source.awaitedYear && (
        <p className="mt-2 text-sm text-amber-700">
          {taipeiTime(source.lastSuccessAt)} 查詢時，官網還沒有 {source.awaitedYear - 1911} 年度的表。之後可能已經公布，{readOnly ? "請到「設定 → 法規更新」重新檢查，或到官網確認。" : "請按「立即檢查」或到官網確認。"}
        </p>
      )}
      {source.effectiveNote && <p className="mt-2 text-sm text-amber-700">{source.effectiveNote}</p>}
      {source.read && (
        <details className="mt-2">
          <summary className="cursor-pointer text-sm font-medium text-gray-700">讀到的資料（{taipeiTime(source.lastSuccessAt)}）</summary>
          <div className="mt-2">
            <ReadDetail read={source.read} />
          </div>
        </details>
      )}
      <p className="mt-2 text-xs text-gray-500">比對方式：{source.method}</p>
    </li>
  );
}

/** 畫面本體（無 API 寫入；按鈕動作由外層給）。readOnly＝不出現「立即檢查」與「標為已處理」。 */
export function LawWatchContent({
  view,
  error,
  readOnly,
  checking,
  version,
  onCheck,
  onResolve,
}: {
  view: LawWatchView;
  error: string | null;
  readOnly: boolean;
  checking: boolean;
  version: number;
  onCheck: () => void;
  onResolve: (change: LawWatchChange) => void;
}) {
  const canAct = view.canManage && !readOnly;
  const open = view.changes.filter((c) => c.status === "open");
  const cron = cronSummary(view.cron);
  const overdue = view.sources.filter((s) => s.overdue).length;
  const done = view.changes.filter((c) => c.status === "resolved");
  return (
    <>
      {error && <ErrorText>{error}</ErrorText>}
      <Card
        title="檢查方式"
        action={
          canAct && view.ready ? (
            <Button variant="secondary" size="sm" loading={checking} onClick={onCheck}>
              立即檢查
            </Button>
          ) : undefined
        }
      >
        <div className="space-y-2 text-sm leading-6 text-gray-700">
          <p className={cron.tone === "red" ? "font-medium text-red-700" : cron.tone === "amber" ? "font-medium text-amber-700" : ""}>{cron.text}</p>
          {overdue > 0 && <p className="font-medium text-red-700">{overdue} 個來源逾期未檢查，目前無法確認這些法規有沒有變動。</p>}
          <p className="font-medium text-gray-900">這裡只作提醒。系統不會自動更改費率、假別或計薪；內建數值須人工核對官方公告後，再由系統更新。</p>
          {view.cron.enabled && (
            <p>
              系統每月 1 日早上自動檢查一次；失敗的來源隔天再試，最多試 3 天，仍失敗就等下個月。有變動，或連續 3 天檢查失敗，會通知 HR 與平台管理員。月中想知道最新狀況，{readOnly ? "平台管理員可到「設定 → 法規更新」重新檢查。" : "平台管理員可按「立即檢查」。"}排程每天早上會看有沒有該查的來源，不一定會連到官網；實際查詢時間請看「查詢紀錄」。
            </p>
          )}
          <p>法定數值全系統共用一份，所以「已處理」也是所有公司共用：平台管理員標記後，每家公司都會看到已處理。</p>
          <p>
            <OfficialLink url="https://www.nhi.gov.tw/">健保署網站</OfficialLink>與<OfficialLink url="https://gazette.nat.gov.tw/">行政院公報</OfficialLink>
            拒絕自動存取，系統不會去查。健保費率、平均眷口數與投保金額分級表改由健保署開放資料監測；勞保、就保的公告改由勞保局最新消息與勞動部新聞稿監測。這些來源可能比正式公告晚，也不包含健保的草案預告，年底請人工到官方網站確認。
          </p>
          {checking && <p role="status">正在查詢官方網站，最長約 1 分鐘，請不要關閉頁面。</p>}
          {!view.ready && <p className="text-amber-700">資料表尚未建立，目前還不會執行檢查。</p>}
          {readOnly && <p className="text-gray-500">這裡只供查看。要立即檢查或把變動標為已處理，請到「設定 → 法規更新」。</p>}
        </div>
      </Card>

      {view.annualGap && (
        <Card title={`${view.annualGap.year} 年法定數值尚未齊備`}>
          <ul className="list-disc space-y-1 pl-5 text-sm text-amber-800">
            {view.annualGap.reasons.map((reason) => (
              <li key={reason}>
                <Linkified text={reason} />
              </li>
            ))}
          </ul>
        </Card>
      )}

      <Card title={`待處理變動（${open.length}）`}>
        {open.length === 0 ? (
          <Empty>目前沒有待處理的變動。</Empty>
        ) : (
          <ul className="divide-y divide-gray-100">
            {open.map((c) => (
              <ChangeRow
                key={c.id}
                change={c}
                onResolve={canAct ? () => onResolve(c) : undefined}
              />
            ))}
          </ul>
        )}
      </Card>

      <RunHistory version={version} />

      <Card title="監測來源">
        <ul className="divide-y divide-gray-100">
          {view.sources.map((s) => (
            <SourceRow key={s.key} source={s} builtinConnected={view.builtin.connected} readOnly={readOnly} />
          ))}
        </ul>
      </Card>

      {done.length > 0 && (
        <Card title={`最近處理紀錄（${done.length} 筆）`}>
          <ul className="divide-y divide-gray-100">
            {done.map((c) => (
              <ChangeRow key={c.id} change={c} />
            ))}
          </ul>
        </Card>
      )}
    </>
  );
}

export function LawWatchPanel({ readOnly = false }: { readOnly?: boolean }) {
  const toast = useToast();
  const [view, setView] = useState<LawWatchView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const [target, setTarget] = useState<LawWatchChange | null>(null);
  const [note, setNote] = useState("");
  const [saving, setSaving] = useState(false);
  const [version, setVersion] = useState(0);

  const load = useCallback(async () => {
    try {
      setView(await getLawWatch());
      setError(null);
    } catch (err) {
      setError(lawWatchError(err));
    }
  }, []);

  useEffect(() => {
    let active = true;
    getLawWatch()
      .then((res) => active && setView(res))
      .catch((err) => active && setError(lawWatchError(err)));
    return () => {
      active = false;
    };
  }, []);

  async function check() {
    setChecking(true);
    try {
      const summary = checkSummary(await checkLawWatch());
      toast.show(summary.text, summary.tone);
    } catch (err) {
      toast.show(lawWatchError(err), "error");
    }
    await load();
    setVersion((v) => v + 1);
    setChecking(false);
  }

  async function resolve() {
    if (!target) return;
    setSaving(true);
    try {
      await resolveLawChange(target.id, note.trim());
      toast.show("已標為已處理", "success");
      setTarget(null);
    } catch (err) {
      toast.show(lawWatchError(err), "error");
    }
    await load();
    setSaving(false);
  }

  if (!view) {
    return error ? (
      <ErrorText>{error}</ErrorText>
    ) : (
      <Card>
        <Empty>載入中…</Empty>
      </Card>
    );
  }

  return (
    <>
      <LawWatchContent
        view={view}
        error={error}
        readOnly={readOnly}
        checking={checking}
        version={version}
        onCheck={check}
        onResolve={(c) => {
          setNote("");
          setTarget(c);
        }}
      />
      <BottomSheet open={target !== null} onClose={() => !saving && setTarget(null)} title="標為已處理">
        <div className="space-y-3 text-sm text-gray-700">
          <p>{target?.sourceName}：確認已核對官方公告。所有公司共用這筆紀錄，標記後每家公司都會顯示已處理；不會更改任何費率或計薪。</p>
          <label className="block">
            <span className="mb-1 block font-medium">備註（選填）</span>
            <Textarea value={note} maxLength={500} rows={3} onChange={(e) => setNote(e.target.value)} />
          </label>
          <div className="grid grid-cols-2 gap-3">
            <Button variant="secondary" onClick={() => setTarget(null)} disabled={saving}>
              取消
            </Button>
            <Button onClick={resolve} loading={saving}>
              標為已處理
            </Button>
          </div>
        </div>
      </BottomSheet>
    </>
  );
}

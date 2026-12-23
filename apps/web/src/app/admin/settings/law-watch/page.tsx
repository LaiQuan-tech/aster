"use client";
import { useCallback, useEffect, useState } from "react";
import { BottomSheet, Button, Card, Empty, ErrorText, Pill, Textarea, useToast } from "@/components/admin-ui";
import {
  checkLawWatch,
  checkSummary,
  cronSummary,
  getLawWatch,
  lawWatchError,
  resolveLawChange,
  safeUrl,
  sourceStatus,
  taipeiTime,
  type LawWatchChange,
  type LawWatchSource,
  type LawWatchView,
} from "@/lib/law-watch-api";

/**
 * 法規更新（2026-12-24）：系統定期查官方法規網站的結果。唯讀提醒——不會改任何費率、假別或計薪。
 * HR／平台管理員可看；「立即檢查」與「標為已處理」只有平台管理員（後端同樣把關）。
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

function SourceRow({ source, builtinConnected }: { source: LawWatchSource; builtinConnected: boolean }) {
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
          官網還找不到 {source.awaitedYear - 1911} 年度的表，可能尚未公布，也可能換了頁面，請人工確認。
        </p>
      )}
      {source.effectiveNote && <p className="mt-2 text-sm text-amber-700">{source.effectiveNote}</p>}
      {source.latestItems.length > 0 && (
        <ul className="mt-2 space-y-1 text-sm text-gray-600">
          {source.latestItems.map((item) => (
            <li key={item.id}>
              {item.date} {item.draft ? "（草案預告）" : ""}
              <OfficialLink url={item.url}>{item.title}</OfficialLink>
            </li>
          ))}
        </ul>
      )}
      <p className="mt-2 text-xs text-gray-500">比對方式：{source.method}</p>
    </li>
  );
}

export default function LawWatchPage() {
  const toast = useToast();
  const [view, setView] = useState<LawWatchView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const [target, setTarget] = useState<LawWatchChange | null>(null);
  const [note, setNote] = useState("");
  const [saving, setSaving] = useState(false);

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
          view.canManage && view.ready ? (
            <Button variant="secondary" size="sm" loading={checking} onClick={check}>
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
              系統目前{view.cadence === "daily" ? "每天" : "每週一"}早上自動檢查（10 月到隔年 1 月每天，其他月份每週一次）。有變動，或連續 3 天檢查失敗，會通知 HR 與平台管理員；持續失敗每 7 天再通知一次。
            </p>
          )}
          <p>法定數值全系統共用一份，所以「已處理」也是所有公司共用：平台管理員標記後，每家公司都會看到已處理。</p>
          <p>
            <OfficialLink url="https://www.nhi.gov.tw/">健保署網站</OfficialLink>與<OfficialLink url="https://gazette.nat.gov.tw/">行政院公報</OfficialLink>
            拒絕自動存取，系統不會去查。健保費率、平均眷口數與投保金額分級表改由健保署開放資料監測；勞保、就保的公告改由勞保局最新消息與勞動部新聞稿監測。這些來源可能比正式公告晚，也不包含健保的草案預告，年底請人工到官方網站確認。
          </p>
          {checking && <p role="status">正在查詢官方網站，最長約 1 分鐘，請不要關閉頁面。</p>}
          {!view.ready && <p className="text-amber-700">資料表尚未建立，目前還不會執行檢查。</p>}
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
                onResolve={
                  view.canManage
                    ? () => {
                        setNote("");
                        setTarget(c);
                      }
                    : undefined
                }
              />
            ))}
          </ul>
        )}
      </Card>

      <Card title="監測來源">
        <ul className="divide-y divide-gray-100">
          {view.sources.map((s) => (
            <SourceRow key={s.key} source={s} builtinConnected={view.builtin.connected} />
          ))}
        </ul>
      </Card>

      {done.length > 0 && (
        <Card title="最近處理紀錄">
          <ul className="divide-y divide-gray-100">
            {done.map((c) => (
              <ChangeRow key={c.id} change={c} />
            ))}
          </ul>
        </Card>
      )}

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

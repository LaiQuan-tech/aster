"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { apiErrorMessage } from "@/lib/api-client";
import { recordAnnouncementView } from "@/lib/ess-api";
import { localDateKey } from "@/lib/ess-format";
import { Button, Card, EmptyState, InlineError, Pill, Segmented, Skeleton } from "@/components/ess-ui";
import {
  checkAnnouncement,
  getAnnouncementYears,
  listAnnouncementsBy,
  openAnnouncementFile,
  type AnnouncementFile,
  type AnnouncementListItem as Announcement,
} from "@/lib/people-extras-api";

/**
 * 公告頁 `/ess/announcements`（從舊首頁的「最新公告」區獨立出來；標題由 EssShell 路由表提供）。
 * 列表：標題、日期、需簽收 Pill、內文預設收合 3 行、點一下展開。
 *
 * M10 年度分區：公告放久了是一長串平鋪清單，這裡用年份切換（租戶時區歸年）；
 * 預設「全部」維持原本的行為，切到某一年只打該年的資料（切換即重抓；快速連切時以最後一次為準，
 * 晚到的舊回應丟掉）。
 *
 * 被動查閱紀錄（從舊首頁搬來）：每次載入（進頁、切年份）只對**需簽收且尚未查閱**的現行版呼叫
 * `recordAnnouncementView`——伺服器只保留第一次，所以已查閱（viewed_at 有值）的不重打；
 * 舊 API 沒有 viewed_at（undefined）時視為未查閱照打。這是 log 不是「勾選同意」，失敗不影響畫面。
 *
 * 2026-12-27：每則可看附加檔、人資開放的「簽完名的掃描檔」，並由本人按「我已看過」打勾（人資看得到誰還沒勾）。
 */

/** 附加檔／掃描檔連結列。 */
function FileLinks({ label, kind, files, onError }: {
  label: string;
  kind: "attachment" | "sheet";
  files: AnnouncementFile[] | undefined;
  onError: (message: string) => void;
}) {
  if (!files || files.length === 0) return null;
  return (
    <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
      <span className="text-xs text-gray-500">{label}</span>
      {files.map((f) => (
        <button
          key={f.id}
          type="button"
          onClick={() => openAnnouncementFile(kind, f.id).catch((err) => onError(apiErrorMessage(err, "開啟失敗")))}
          className="min-h-9 break-all text-left hover:underline"
          style={{ color: "var(--brand)" }}
        >
          {f.fileName}
        </button>
      ))}
    </div>
  );
}

/** 是否尚未查閱現行版。 */
function isUnviewed(a: Announcement): boolean {
  return a.viewed_at === null || a.viewed_at === undefined;
}

/** 內文夠長才顯示展開／收合提示（短內文本來就不會被夾到 3 行）。 */
function isLongBody(body: string): boolean {
  return body.length > 80 || (body.match(/\n/g)?.length ?? 0) >= 3;
}

function fmtDate(iso: string): string {
  const key = localDateKey(iso);
  return key ? key.replace(/-/g, "/") : "—";
}

function AnnouncementItem({ a }: { a: Announcement }) {
  const [checkedAt, setCheckedAt] = useState<string | null>(a.checked_at ?? null);
  const [checking, setChecking] = useState(false);
  const [itemError, setItemError] = useState<string | null>(null);

  async function check() {
    if (!a.current_version_id || checkedAt || checking) return;
    setChecking(true);
    setItemError(null);
    try {
      setCheckedAt((await checkAnnouncement(a.current_version_id)).checkedAt);
    } catch (err) {
      setItemError(apiErrorMessage(err, "打勾失敗，請再試一次"));
    } finally {
      setChecking(false);
    }
  }
  const [open, setOpen] = useState(false);
  const long = isLongBody(a.body);
  return (
    <li className="py-4 first:pt-0 last:pb-0">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="block w-full rounded-lg text-left active:bg-gray-50"
      >
        <div className="flex items-start justify-between gap-3">
          <h3 className="min-w-0 text-base font-semibold text-gray-900">{a.title}</h3>
          {a.requires_signature && <Pill tone="amber">需簽收</Pill>}
        </div>
        <p className="mt-0.5 text-xs text-gray-400">{fmtDate(a.created_at)}</p>
        <p className={`mt-2 whitespace-pre-wrap text-sm text-gray-700 ${open ? "" : "line-clamp-3"}`}>{a.body}</p>
        {long && <span className="mt-1 inline-block text-xs text-gray-400">{open ? "收合" : "展開全文"}</span>}
      </button>
      <FileLinks label="附加檔" kind="attachment" files={a.attachments} onError={setItemError} />
      <FileLinks label="已簽名的掃描檔" kind="sheet" files={a.signed_sheets} onError={setItemError} />
      {a.can_check && (
        <label className="mt-2 flex min-h-11 w-fit items-center gap-2 text-sm text-gray-700">
          <input type="checkbox" className="size-5" checked={checkedAt !== null} disabled={checkedAt !== null || checking} onChange={() => void check()} />
          {checkedAt ? `我已看過（${fmtDate(checkedAt)}）` : checking ? "儲存中…" : "我已看過這則公告"}
        </label>
      )}
      {itemError && <div className="mt-2"><InlineError>{itemError}</InlineError></div>}
    </li>
  );
}

const ALL = "all";

export default function AnnouncementsPage() {
  const [list, setList] = useState<Announcement[] | null>(null);
  const [years, setYears] = useState<number[]>([]);
  const [year, setYear] = useState<string>(ALL);
  const [error, setError] = useState<string | null>(null);
  // 載入序號：每次載入 +1，回應回來時不是最新那次就丟掉——快速切年份時，晚到的舊年份回應不會蓋掉新結果；
  // 卸載時也 +1，在途回應一律作廢。
  const seqRef = useRef(0);

  // 依年份重抓（2026-10-12 修：以前 useCallback 依賴是 []，永遠用第一次的「全部」，切年份沒作用）。
  const load = useCallback(async () => {
    const seq = ++seqRef.current;
    setError(null);
    setList(null); // 換年份先回骨架，不讓上一個年份的清單掛在新年份底下
    try {
      const res = await listAnnouncementsBy(year === ALL ? {} : { year: Number(year) });
      if (seq !== seqRef.current) return;
      setList(res.announcements);
      for (const a of res.announcements) {
        if (a.requires_signature && a.current_version_id && isUnviewed(a)) {
          void recordAnnouncementView(a.current_version_id).catch(() => null);
        }
      }
    } catch (err) {
      if (seq !== seqRef.current) return;
      setList([]);
      setError(err instanceof Error && err.message ? err.message : "載入公告失敗");
    }
  }, [year]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(
    () => () => {
      seqRef.current += 1;
    },
    [],
  );

  useEffect(() => {
    getAnnouncementYears()
      .then((r) => setYears(r.years))
      .catch(() => setYears([]));
  }, []);

  const yearOptions = [
    { value: ALL, label: "全部" },
    ...years.map((y) => ({ value: String(y), label: `${y}` })),
  ];

  return (
    <Card
      action={
        yearOptions.length > 1 ? (
          <Segmented
            aria-label="年度"
            size="sm"
            className="w-auto"
            options={yearOptions}
            value={year}
            onChange={setYear}
          />
        ) : undefined
      }
    >
      {list === null ? (
        <Skeleton lines={4} />
      ) : error ? (
        <div className="flex flex-col items-center gap-3 py-6">
          <InlineError>{error}</InlineError>
          <Button variant="secondary" size="sm" onClick={() => void load()}>
            重試
          </Button>
        </div>
      ) : list.length === 0 ? (
        <EmptyState
          title={year === ALL ? "目前沒有公告" : `${year} 年沒有公告`}
          hint="公司發布公告後會顯示在這裡"
        />
      ) : (
        <>
        <p role="status" className="mb-2 text-sm text-gray-600">共 <strong className="text-gray-900">{list.length}</strong> 則</p>
        <ul className="divide-y divide-gray-100">
          {list.map((a) => (
            <AnnouncementItem key={a.id} a={a} />
          ))}
        </ul>
        </>
      )}
    </Card>
  );
}

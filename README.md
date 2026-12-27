# HR 差勤 SaaS（白標多租戶）

多租戶白標人資差勤管理系統。差勤打卡 + 排班 + 簽核 + 工時 + 薪資 + 考核 KPI + 報表 + AI 自動化。

- 設計文件：[`docs/plans/2026-06-23-hr-saas-design.md`](docs/plans/2026-06-23-hr-saas-design.md)
- P0 實作計畫：[`docs/plans/2026-06-23-p0-foundation.md`](docs/plans/2026-06-23-p0-foundation.md)

## 技術棧

Monorepo（npm workspace + Turbo）｜`apps/web` Next.js 16｜`apps/api` Express 5｜`apps/worker` BullMQ｜`packages/db` Drizzle + Supabase + RLS｜`packages/rules` 規則/薪資引擎。

> 狀態：核心模組已實作（差勤、人事主檔、招募 ATS、台灣薪資法規等）。
> 對標 Apollo/MayoHR 的補齊計畫見 [`docs/plans/2026-07-01-apollo-parity.md`](docs/plans/2026-07-01-apollo-parity.md)。

## 線上環境
- Web（Vercel）: https://aster-system.vercel.app
- API（Vercel）: https://aster-hr-api.vercel.app/health
- Worker（Railway，2026-09-14 上線）: `apps/worker`，排程時鐘，本身不碰 DB，
  全部透過 API 的 `/internal/*` 端點執行。Railway 專案 `aster`（帳號 gathertaiwan@gmail.com）
  底下兩個服務：`Redis`（BullMQ 用）與 `worker`。

  **12 支排程**（2026-12-27 盤點實數 12 個 id，含工作日誌 2 支與未打卡提醒；台北時間；啟動 log 會把 `SCHEDULER_IDS` 整串印出來，數量對不上就是沒部署新版）：

  | 排程 id | 時間 | 打的端點 |
  |---|---|---|
  | `annual-leave-grant` | 每日 01:30 | `/internal/leave/annual-grant`（特休週年制自動給假，W1） |
  | `daily-attendance-settle` | 每日 02:00 | `/internal/attendance/daily-settle` |
  | `detect-and-notify-attendance` | 每日 03:00 | `/internal/attendance/detect-and-notify` |
  | `auto-archive-projects` | 每日 04:00 | `/internal/projects/auto-archive` |
  | `deliver-pending-notifications` | 每 5 分鐘 | `/internal/notifications/deliver-pending` |
  | `generate-attendance-sheets` | 每月 1 日 05:00 | `/internal/attendance-sheets/generate` |
  | `monthly-snapshot` | 每月 1 日 06:00 | `/internal/backups/monthly-snapshot`（分頁續打，帶 run 序號） |
  | `holiday-calendar-import` | 每日 07:30 | `/internal/calendar/holiday-import`（國定假日年度匯入草稿） |
  | `vehicle-reminders` | 每日 08:00 | `/internal/vehicles/reminders`（公務車保養／保險／牌照稅到期、逾時未還車提醒，2026-11-05；只跑開了公務車模組的租戶） |
  | `worklog-weekly-reminder` | 週二 12:00 | `/internal/worklog/weekly-reminder`（工作日誌週計畫提醒） |
  | `worklog-overdue-scan` | 每日 07:30 | `/internal/worklog/overdue-scan`（工作日誌缺寫掃描） |
  | `punch-reminders` | 每 5 分鐘 | `/internal/attendance/punch-reminders`（未打卡提醒，到點與去重由 API 判斷；後台「模組設定」開啟並勾 LINE／Email 才外送，預設關閉。`deliver-pending-notifications` 開頭也會跑一次，兩邊同時跑只發一次） |

  - **部署方式是 `railway up`，不是 GitHub 自動部署**：這個 Railway 帳號沒接 LaiQuan-tech 這個
    GitHub 組織（`railway add --repo` 回 repo not found），所以改 worker 程式後要在 repo 根目錄跑
    `railway up -s worker -c`（先 `railway link -p 2136f8c1-04b4-4693-8de6-47c4c1496fc1`）。
  - **建置／啟動指令設在 Railway 服務設定上，不在 repo**：Railway 已把 `railway.json` 這種
    config-as-code 列為 deprecated，新服務會直接忽略它（實測：檔案在、設定全沒套上，Railpack 找不到
    start command 而失敗）。現行設定＝builder Nixpacks、build `npm run build -w @hr/worker`、
    start `npm run start -w @hr/worker`、healthcheck `/health`。
  - worker 需要的變數：`REDIS_URL=${{Redis.REDIS_URL}}?family=0`（Railway 內網是 IPv6-only，
    ioredis 預設只解 IPv4，沒有 `?family=0` 會連不上）、`ENABLE_WORKER_SCHEDULERS=true`、
    `API_INTERNAL_URL=https://aster-hr-api.vercel.app`、`INTERNAL_JOB_TOKEN`；
    API 端（Vercel）要對應開 `ENABLE_INTERNAL_JOBS=true` 並設同一把 `INTERNAL_JOB_TOKEN`。
  - 通知外送管道看 API（Vercel）環境變數：簽核等一般通知要 `NOTIFICATION_DEFAULT_CHANNELS`
    含 `email`／`line`，Email 另需 `RESEND_API_KEY`＋`NOTIFICATION_EMAIL_FROM`，LINE 另需
    通知專用帳號 `LINE_CHANNEL_SECRET`＋`LINE_CHANNEL_ACCESS_TOKEN`（沿用收檔帳號 `LINE_FILES_*`
    只發未打卡提醒，不發簽核通知）。沒設齊＝只發站內通知。後台「通知」頁上方有「通知管道狀態」
    卡（`GET /notifications/channel-status`，只回有沒有設定、不回金鑰）可直接看現況與缺什麼；
    未打卡提醒的開關與管道在後台「模組設定」。盤點與待提供清單見
    `docs/系統定位盤點-2026-12-27.md`。

> 舊的 `hr-theta-peach.vercel.app`（更名前的 HRLink 版本）與 Railway 上的 API
> 皆已停用（API 現在只在 Vercel）。上面三個才是現行環境。

## 環境變數

完整清單與說明見 [`.env.example`](.env.example)（複製成 repo 根目錄 `.env`；web／api／worker 三邊都讀同一份）。
線上由 Vercel／Railway 各自注入。與帳號／寄信相關的幾個：

| 變數 | 誰用 | 說明 |
|---|---|---|
| `RESEND_API_KEY` | API | Resend 金鑰。**未設時邀請信／重設密碼信改走 dryRun**：不寄信，API 把設密碼連結回給 HR 手動轉交（後台會顯示可複製的連結）。 |
| `NOTIFICATION_EMAIL_FROM` | API | 寄件人（需為 Resend 已驗證網域）。有 `RESEND_API_KEY` 卻缺這個會直接報錯。 |
| `WEB_URL` | API | 邀請信／重設密碼信裡連結指向的前台網址。未設預設 `https://aster-system.vercel.app`；本機開發填 `http://localhost:3000`。 |
| `WEB_ORIGINS` | API | CORS 白名單（逗號分隔），改前台網域要同步更新並重新部署 API。 |
| `NEXT_PUBLIC_API_URL` | web | 前台打的 API 位址（build 時 inline 進 bundle）。 |
| `NOTIFICATION_DEFAULT_CHANNELS` | API | 通知預設投遞管道（逗號分隔，如 `email`）。未設＝只產生站內通知。員工可在 ESS 逐管道關閉（`user_preferences` 的 `notify.channels.v1`）。 |
| `ENABLE_INTERNAL_JOBS` | API | `true` 才開 `/internal/*` 排程端點。非 true 時一律 409 `internal_jobs_paused`。 |
| `INTERNAL_JOB_TOKEN` | API + worker | 排程端點的共用密鑰（header `x-internal-job-token`）。**API 端沒設＝所有 `/internal/*` 回 404**（對外裝作沒這條路由）；兩邊必須是同一把。 |
| `CRON_SECRET` | API | Vercel Cron 打 `GET /internal/cron/law-watch`（法規更新監測，每天台北 06:00～09:00 每小時醒來一次，但每個來源每月只查一次（1 日；失敗補查到滿 3 天）；見 `apps/api/vercel.json`）時驗的密鑰，Vercel 會自動帶 `Authorization: Bearer`。**未設＝回 503、不會執行**；`ENABLE_INTERNAL_JOBS` 不是 `true` 也不會執行（409，「法規更新」頁會顯示「自動檢查已關閉」）。與 `INTERNAL_JOB_TOKEN`、worker 無關。 |
| `ENABLE_WORKER_SCHEDULERS` | worker | `true` 才註冊上面 9 支排程；非 true 會把已註冊的移除（暫停用）。 |

帳號流程（A1）：HR 在後台「員工主檔」單筆或貼 CSV 批次建帳號 → 系統寄邀請信（`/auth/set-password?token_hash=…&type=invite`）→ 員工自設密碼；
HR 配發暫時密碼（`POST /employees` 帶密碼、或「配發暫時密碼」）會把 `employees.must_change_password` 設為 true，員工首次登入會被導去強制改密碼；
員工可在「我的資料」改密碼、在登入頁「忘記密碼？」自助重設。

## Demo 租戶灌測試資料

正式站的 demo 租戶（`admin@kimihr.app`）給老闆看後台用，本身沒有員工/出勤資料。兩支
可重跑腳本直接打線上 API 把資料灌進去：

- [`docs/test/seed-attendance-demo.mjs`](docs/test/seed-attendance-demo.mjs) — 五名員工
  （依 `docs/test/fixtures/attendance-115-06/` 的真實 Excel 出勤表轉出的 fixture）+
  部門/班別/假別/薪資/排班/打卡/請假，跑完呼叫 `attendance-sheets/generate` 產生
  2026-06 出勤月表，並把系統算出來的數字跟 Excel 原始查核值並排印出來比對。
- [`docs/test/seed-projects-demo.mjs`](docs/test/seed-projects-demo.mjs) — 專案申請單/
  合約/請款/副委託等 P3 模組的示範資料（不動員工/出勤，只讀 `GET /employees`）。

跑法：`node docs/test/seed-attendance-demo.mjs`（`API_URL`／`ADMIN_EMAIL`／
`ADMIN_PASSWORD` 可用環境變數覆寫；讀 repo 根目錄 `.env` 的 `SUPABASE_URL`／
`SUPABASE_ANON_KEY` 換 HR 的 JWT，值不會被印出來）。兩支都是冪等設計，
已存在的部門/員工/打卡/請假單/專案會直接沿用、不重複建立，可放心重跑。

## 備份政策（C3，2026-09-15）

客戶要求「每月一次全系統資料快照（Final 版鎖定）備查，資料被覆蓋／誤刪回得去」。分三層：

1. **應用層月度快照（已上線）** — worker 排程 `monthly-snapshot`（每月 1 日 06:00 台北，排在月表產生之後）
   打 `POST /internal/backups/monthly-snapshot`，對每個 active 租戶把 `apps/api/src/services/backup-snapshot.ts`
   裡 `SNAPSHOT_TABLES` 列的業務表（人事／出勤／月表／請假／薪資／專案／放款／公告／招募／稽核 log 等 60 餘張；
   刻意不收 notifications、knowledge_chunks、personal_notes、user_preferences）**全表**（非增量）逐表分頁讀出、gzip
   後上傳私有 bucket `tenant-snapshots/{tenantId}/{period}/r{run:03}/{table}.json.gz`，最後寫 `manifest.json`
   （每表列數／bytes／sha256、產生時間、drizzle／sql schema 版本）。
   - **同月重跑不覆蓋（W7，2026-09-23）**：每一輪配一個新的 run 序號（該月現有最大值＋1）、各自一個
     `r{run:03}` 資料夾。2026-09-23 之前的舊檔直接躺在 `{period}/` 下，一律視為 **run 0**——不搬、
     可讀可下載，但不再往裡面寫。
   - API 端一次呼叫只做一段（12 秒軟預算，Vercel maxDuration 60），回 `run` 與
     `nextRun/nextTenantId/nextTable/nextOffset`，worker 端 `while(!done)` 續打（上限 300 次）並把
     `nextRun` 原樣帶回；換下一個租戶時 API 不回 `nextRun`（那是新一輪，由 API 自己配號）。
     完整契約寫在 `apps/api/src/routes/internal-jobs.ts` 檔頭。進度存在 Storage 的 manifest
     （`status: running → complete`）。
   - 後台「系統設定 › 資料快照備份」（`/admin/backups`）：看每月各次執行的 manifest（各表列數、大小）、
     「立即產生本月快照」（前端迴圈續打並顯示進度）、下載 manifest／各表 gz（15 分鐘 signed URL）、
     **直接在頁面上翻該次快照的表內容**（`/backups/:period/runs/:run/tables/:table/rows`，每頁 ≤ 200 列）。
   - **保留 84 個月（7 年）**，超過的由維護人員手動從 Storage 清（目前沒有自動清除，避免誤刪）。
2. **發薪鎖定＝整公司月結 Final**（2026-10-11 業主拍板：每個月一個月結開關，HR 按「完成本月發薪」就鎖住該月）——
   `POST /payroll-periods/:period/close`（HR；後台「人事與薪資 › 月結發薪」的「月結與發薪鎖定」卡）：**四項檢查全過才能鎖，沒有強制略過**——
   ① 在職員工的月表全部 approved／locked ② 該月已核准假單全部核銷 ③ 該月報銷已月結 ④ 該月薪資單全部定稿
   （`GET /payroll-periods/:period/checklist` 看每項完成數／應完成數與未完成清單）。未全過 → 409 `checklist_incomplete`
   附整份清單；通過就把 approved 月表轉 locked（沿用 `lockSheet`）並寫 `period_closes`（status `closed`，記 sheet_count／
   locked_count／操作者／該月快照 manifest 路徑）。
   - **鎖住後擋什麼**：打卡（`POST /punch` 當下月份、`/punch/manual`、匯入）、申請單（新增、撤回、刪除、核准、駁回、批次簽核、
     變更簽核人；日期／segment／跨月只要碰到已結算月）、出勤（`/attendance/settle`、月表產生／重算／逐日修改／送出／審核／
     核准／退回／重開）、假單核銷（settle／unsettle）、報銷（新增／修改，鎖的是歸屬期）、預支核銷的扣回月份、
     `POST /payroll/run`、遲到說明決定——一律 **409 `{ error: "period_closed", period }`**。守門員是
     `apps/api/src/services/period-lock.ts` 的 `assertPeriodOpen`（日期歸月以租戶時區為準）；各端點只呼叫它，
     全域錯誤處理 `middleware/period-closed.ts` 轉成回應。專案、獎金、公告、名冊等與薪資無關的資料不擋。
   - **重新開放**：`POST /payroll-periods/:period/reopen {reason}`（理由至少 5 個字）——**只有老闆**
     （`tenants.features.approval.fallbackApproverEmpId`）**與老闆指定的人**（`features.payroll.periodUnlockEmpIds`，
     後台「設定 › 進階功能」只有老闆或 platform_admin 能改）；HR 不是就 403。成功後 locked 月表轉回 approved、
     finalized 薪資單轉回 draft、`period_closes` 標 `reopened`（誰／何時／理由，欄位 `reopened_*`）、寫 audit、通知老闆與 HR；
     之後要再鎖必須重新過一次檢查清單。已匯款的更正不要重新開放，改在下月薪資用「前期更正」補發或扣回（見下一條）。
   - **權限邊界：HR 不能靠三條路變成老闆**（2026-10-11 業主拍板，`apps/api/src/services/privileged-accounts.ts`；
     誰是老闆＝誰能重新開放已結算月份，所以這三件事只有老闆或 platform_admin 能做，其他人含 HR 一律 403）：
     ① **換老闆設定**（`PUT /api/tenant/settings` 的 `features.approval.fallbackApproverEmpId`，後台「假別與簽核流程」頁）——
     目前有老闆 → 只有老闆本人（可以交棒給別人，交棒後自己就不能再改回來）或 platform_admin 能換／清除，403 `not_boss`；
     **還沒有老闆**時任何 HR 可做第一次設定（否則沒人能設）。比對的是合併後的有效值（`approval: {}` 不會洗掉老闆）；
     新老闆必須是本租戶員工（400 `invalid_employee`）。
     ② **指派 platform_admin 角色**（`POST /employees`、`PATCH /employees/:id`、批次建立帳號 CSV 的 role 欄）——只有 platform_admin，
     否則 403 `platform_admin_required`；HR 不能升自己。只擋「變成」：目標本來就是 platform_admin、帶原值存檔照常通過。
     ③ **重設／接管受保護帳號的密碼**——受保護帳號＝老闆、老闆指定的解鎖人（`periodUnlockEmpIds`）、hr_admin、platform_admin；
     範圍含 `POST /employees/:id/reset-password`、`/send-reset`、`/invite`（dryRun 或沒設信件服務時，連結會直接回給 HR，
     拿到連結等於能替對方設新密碼）與批次建立／匯入時綁到「尚未開通的受保護列」（該列 skipped）。對自己例外（改自己的密碼走員工自助
     `/me/password`）；HR 重設一般員工照舊。
     剩下 HR 仍能做、但**不會**變成老闆的事：停用／改名等員工維護、建立新的 hr_admin 帳號、重設一般員工密碼。
     前端對應：假別與簽核流程頁的老闆欄位、員工管理頁的角色下拉（「平台管理員」選項）與重設密碼／寄信動作，
     非老闆／非 platform_admin 看到的是停用並附說明（`apps/web/src/lib/privileged-accounts.ts`）。
     另外：**變更受保護帳號的角色（含降級）**同樣只有老闆或 platform_admin（本人除外）——否則 HR 可以先把另一位 HR 降成一般員工、
     重設密碼、再升回去，上面的保護就白做了；角色字串寫入前統一成標準寫法（`Platform_Admin` 存成 `platform_admin`）；
     批次建立帳號的表頭不能有重複欄位（`role` 與 `角色` 同時出現 → 400）；平台操作員白名單 email 不能拿來建員工帳號。
     受保護帳號（老闆、解鎖人、hr_admin、platform_admin）**還沒綁登入帳號**時，寄邀請信（`POST /employees/:id/invite`）一定要明確帶
     收件信箱（400 `email_required`，員工管理頁會跳出輸入框）——My Data 的信箱 HR 改得動，照那個信箱寄的話連結會落到 HR 手上。
     ⚠️ **DB 層要另外套 SQL**：`sql/0001` 的 `employees_hr_write` 讓任何 HR 用自己的 JWT 經 PostgREST 直接改 employees
     （例如把自己的 role 改成 platform_admin），會繞過上面全部的 API 檢查——`packages/db/sql/0056_employees_api_only_writes.sql`
     （`migrations/0066`、維護人員用的 `docs/套用-2026-10-11-employees收掉HR直連寫入.sql`）收掉它（網頁從不直連資料表、API 走
     service role，不影響功能）。**這份 SQL 需由維護人員套到正式庫，撰寫時尚未套用。** 套用前順便查一次非標準寫法的角色列
     （`SELECT id, role FROM employees WHERE role <> lower(btrim(role))`——權限判斷是精確比對，這類列其實沒有權限；
     API 已把寫入統一成小寫標準寫法，且這類列「帶原值存檔」算升級，HR 不能靠它變成 platform_admin）。
     發薪鎖定相關的其他表仍有 HR 寫入 policy（payslips、attendance_days、punch_records、leave_requests；sql/0049 當時保留的取捨。
     attendance_sheets、period_closes、payroll_adjustments、tenants 沒有），所以整套仍然是 API 層的防線，不是對「會直接打資料庫」的
     惡意內部人員的完整防線；platform_admin 本人與有資料庫權限的人不受限。每一步都留 audit，重新開放時老闆與 HR 都會收到通知。
   - **前期更正＝薪資一次性加減項**（2026-10-11 業主拍板）：已匯款的月份不重新開放、不改原薪資單，改在**下個月**薪資補發或扣回。
     資料表 `payroll_adjustments`（`packages/db/sql/0055_payroll_adjustments.sql`，軟刪除 `deleted_at`）；HR 專用 API
     `GET|POST /payroll-adjustments`、`PATCH|DELETE /payroll-adjustments/:id`（`apps/api/src/routes/payroll-adjustments.ts`）：
     每筆＝員工＋`period`（放進哪一期的薪資單）＋名稱＋帶正負號的金額＋是否課稅＋更正的月份（`related_period`）＋HR 備註
     （備註不會印在薪資單上）。新增／修改／刪除遇到該月已發薪鎖定 → 409 `period_closed`、該員工該期薪資單已定稿 → 409
     `payslip_finalized`；非 HR 403；寫 audit。後台入口：「人事與薪資 › 月結發薪」的「薪資加減項（前期更正）」卡
     （每位員工可展開編輯；重新開放月結的對話框裡「前往前期更正」連結也指到這裡）。
     **併進薪資單的方式**（`POST /payroll/run` → 引擎 `computePayslip` 第 6 個參數；`packages/rules/src/payroll-engine.ts` 檔頭有完整說明）：
     課稅的補發 → 計入**應發 gross**（併入扣繳基礎＝薪資所得）；不課稅的補發 → 不進 gross、只加在實發；扣回（負）→ 計入**應扣**、
     只減實發，**不減 gross**——保守處理：已扣繳的稅不因這筆扣回而退（不少扣），年度結算再調整；勞健保以投保薪資為基數，不受影響。
     對帳：`gross = … + adjustmentEarnings`、`totalDeductions = … + adjustmentDeductions`、
     `net = gross − totalDeductions + expenses + adjustmentNonTaxable`、`Σ lines = net`；`breakdown.adjustments` 逐筆內嵌（含 id）。
     **薪資單每一筆都列出**（標題帶「(更正 YYYY-MM)」）：後台列印版與逐項明細、員工端「我的薪資單 › 看明細」、Email（html 與純文字，
     `apps/api/src/services/payslip-html.ts`）；沒有加減項的薪資單版面不變。工資清冊（`/reports/payroll`，JSON 與 CSV）多四欄：
     補發（計入應發）、扣回（拆成「追回課稅所得」與「追回非課稅」兩欄——年度申報才知道全年應發合計裡有多少是已經收回的）、
     不課稅補發（只加實發）。出勤月表**未核准**時的薪資試算同樣帶入加減項（試算＝薪資單）；已核准的月表讀核准當下凍結的快照，
     核准之後才加的加減項不會回頭改它（和報銷、定額補貼一樣），月表也沒有單獨一欄列加減項，合計已含在應發／應扣／實發。
     **草稿不會自己跟上**：新增／修改／刪除後要**重新執行薪資作業**才會反映；回應的 `payslip.stale: true`、列表的
     `staleEmployees`（含加減項已全刪光、草稿卻還內嵌舊的那種）與畫面「草稿未更新」就是提醒，而且草稿過期時定稿會被擋
     （409 `adjustments_stale`）。與定稿同時發生也有保護：加減項端點寫入後再查一次是否已定稿（是就還原並回 409；還原本身失敗回
     500 並記 log，不假裝還原了），定稿更新後再比對一次加減項（不一致就退回草稿，退不回也是 500 並記 log），兩邊至少一邊會發現。
     修改是樂觀鎖（`updated_at` 沒變才改，同時改同一筆後到的回 409 `conflict`）。
     **範圍外員工會被提醒**：薪資執行以薪資結構為準、月結檢查只看在職員工，所以加在「沒有薪資結構」或「已離職／停用」的人身上的
     加減項會靜默不發或月結檢查看不到（「該月在職」用月結檢查清單同一個判準，預定月底才離職的人不會被誤報）——新增時回 `warnings`、
     列表帶 `employeeNotes`、畫面標紅。實發為負數時
     `POST /payroll/run` 的 `warnings` 帶 `negative_net`。重新開放某月前，對話框會列出「已經在後續月份更正過這個月」的加減項
     （`GET /payroll-adjustments?relatedPeriod=`），重算可能和它們重複入帳。
   - 舊的 `POST /attendance-sheets/close-period`／`reopen-period`（含 `force`）已移除，`GET /attendance-sheets/period-closes` 仍在。
3. **月表快照歷史** — 每次 `approveSheet` 都往 `attendance_sheet_snapshots` 追加一列（seq 遞增、不可刪），
   return／reopen 只清 `attendance_sheets.snapshot`、歷史不動；`GET /attendance-sheets/:id/snapshots`（HR）列出。

**平台側（待確認方案）**：資料庫本體由 Supabase 託管。Free 方案沒有自動備份、也沒有 PITR；Pro 方案有每日
備份（保留 7 天），PITR（時間點還原）是 Pro 以上的付費加購、要另外開啟才有。**目前這個專案用哪個方案、
有沒有開 PITR，請以 Supabase dashboard 為準（待確認）**——上面的應用層快照是「不管平台方案為何都一定有的」那一層。

**還原方式（人工，不做一鍵還原）**：從 `/admin/backups` 或直接從 Storage 下載該月**某一次執行**（`r{run:03}/`；
2026-09-23 之前的舊檔在 `{period}/` 根下＝run 0）的 `manifest.json` 與各表
`.json.gz`；`gunzip` 後每個檔案是該表整份列陣列（PostgREST 原始欄位名，含 id／tenant_id）。先比對 manifest 的
`schemaVersion` 與現行 migration 是否一致（不一致要先處理欄位差異），再由維護人員用 service_role 對目標表
`upsert`（以 id 為鍵；只還原確認要救回的那幾張表／那幾列），還原前先對現況再做一次快照。多頁的表會拆成
`{table}.part-0001.json.gz`…，manifest 的 `files` 列出順序；表級 sha256＝各檔 sha256 以換行串起再 sha256。

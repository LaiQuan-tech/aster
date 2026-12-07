# LINE 官方帳號收檔 → NAS 備份：設定步驟（2026-12-04）

有人在 LINE 官方帳號傳檔案、圖片、影片或語音，系統會自動備份到公司 NAS。私訊官方帳號，或在拉了官方帳號的群組裡傳，都算。

## 怎麼運作

```
LINE ──webhook──▶ aster API（Vercel）──存──▶ Supabase 私有 bucket line-file-backups
                                                     ▲
NAS 同步程式（每 10 分鐘）──往外問「有哪些新檔」──────┘ 下載 → 比對 sha256 → 存檔 → 回報已收到
```

- **NAS 不對外開放**：所有連線都由 NAS 往外連。
- **雲端只當中繼站**：NAS 回報收到後，雲端那份過 `LINE_FILES_RETENTION_DAYS` 天（預設 7 天）自動刪除，收檔紀錄留在 `line_file_backups` 表。
- **為什麼不讓 NAS 直接同步 bucket**：Supabase Storage 的檔名只收英數字，所以雲端用代碼命名，中文檔名、傳送人、群組名記在資料表裡。同步程式照資料表記的路徑存檔，NAS 上就是看得懂的中文。
- **NAS 上的樣子**：
  - 群組：`<備份根目錄>/群組/<群組名>/2026-12/20261204-153012_王小明_報價單.pdf`
  - 私訊：`<備份根目錄>/私訊/王小明/2026-12/20261204-153012_報價單.pdf`
  - 圖片、影片、語音沒有檔名，會存成 `…_圖片.jpg`、`…_影片.mp4`、`…_語音.m4a`。
- **重試**：LINE 的檔案只保留一段時間，所以 webhook 收到就馬上下載。下載失敗的，NAS 每次來拉時系統會補試，最多 5 次。超過大小上限（預設 100 MB），或 LINE 已經不提供的，記成 `skipped`，原因寫在 `last_error`。

## 上線順序（照順序做）

### 1. 套 SQL（先套 SQL 再推 main）

```bash
npm run db:apply -- "docs/套用-2026-12-04-LINE檔案備份.sql"
```

這份 SQL 會建 `line_file_backups` 表和私有 bucket `line-file-backups`，只新增、不動既有資料，重跑也沒關係。

### 2. LINE Developers 後台（測試官方帳號的 Messaging API channel）

1. **Basic settings** → 複製 **Channel secret**。
2. **Messaging API** → **Channel access token (long-lived)** → Issue → 複製。
3. **Messaging API** → **Webhook URL** 填 `https://aster-hr-api.vercel.app/line/files/webhook`，打開 **Use webhook**。
   - 第 6 步設好環境變數並重新部署之後，按 **Verify** 應該顯示 Success。
4. **Messaging API** → 打開 **Allow bot to join group chats**，官方帳號才能被拉進群組。
5. **LINE Official Account Manager** → 回應設定：關掉「自動回應訊息」，免得每傳一個檔就回罐頭訊息。

> 金鑰請直接貼進 Vercel 和 `.env`，**不要貼在對話、Slack 或 Email**。

### 3. 產生 NAS 同步 token

```bash
openssl rand -hex 32
```

這串同時填進 Vercel 的 `LINE_FILES_SYNC_TOKEN`，以及 NAS 的設定檔（第 7 步）。

### 4. 查正式租戶 id

就是 `docs/交接-2026-09-23-需求補齊.md` §1 寫的正式租戶 `0507ad78-27f4-480e-b99f-a72db2aee50c`。

### 5. Vercel 環境變數（aster-hr-api 專案，Production）

| 變數 | 值 |
|---|---|
| `LINE_FILES_CHANNEL_SECRET` | 第 2 步的 Channel secret |
| `LINE_FILES_CHANNEL_ACCESS_TOKEN` | 第 2 步的 access token |
| `LINE_FILES_TENANT_ID` | 第 4 步的租戶 id |
| `LINE_FILES_SYNC_TOKEN` | 第 3 步的亂碼 |
| `LINE_FILES_MAX_MB` | 選填，預設 100 |
| `LINE_FILES_RETENTION_DAYS` | 選填，預設 7 |

前四個沒設齊的話，webhook 和同步端點一律回 404（對外裝作沒有這條路）。

### 6. 推 main → Vercel 自動部署 → 回 LINE 後台按 Verify

### 7. NAS 端

1. 把 `tools/line-nas-sync/` 裡的兩個檔，複製到 NAS 上一個只有管理員能讀的資料夾，例如 `/volume1/scripts/line-nas-sync/`。
2. 建備份根目錄，例如 `/volume1/LINE備份`。
3. `line_nas_sync.example.ini` 複製成 `line_nas_sync.ini`，填 `api_url`、`token`、`dest`，再執行 `chmod 600 line_nas_sync.ini`。
4. 先手動跑一次，看會拉到哪些檔（只列出、不下載）：
   ```bash
   python3 /volume1/scripts/line-nas-sync/line_nas_sync.py --dry-run
   ```
5. 設排程，每 10 分鐘跑一次：
   - **Synology**：控制台 → 任務排程表 → 新增 → 排定的任務 → 使用者自訂的指令碼。使用者選 root 或有權寫備份目錄的帳號，排程設每天、每 10 分鐘，指令填：
     ```bash
     python3 /volume1/scripts/line-nas-sync/line_nas_sync.py >> /volume1/scripts/line-nas-sync/sync.log 2>&1
     ```
     DSM 7 內建 Python 3。如果顯示找不到 `python3`，到套件中心裝 Python 3.x。
   - **QNAP**：用 crontab，或在 Container Station 跑一個 `python:3-alpine` 容器，掛載備份目錄。

## 怎麼驗

1. 用手機加測試官方帳號好友，私訊傳一個 PDF。
2. 到 Supabase 查 `line_file_backups`，應該有一列 `status='stored'`，`nas_path` 是中文路徑。
3. 在 NAS 上手動跑一次同步程式，或等排程，檔案應該出現在 `<備份根目錄>/私訊/<你的名字>/…`，那一列的 `synced_at` 也會有值。
4. 把官方帳號拉進一個測試群組，傳一張照片，檔案應該出現在 `群組/<群組名>/…`。

## 已知限制

- **傳送人或群組名查不到**時，路徑改用 id 末 6 碼（例如 `使用者-a1b2c3`），備份照常進行。常見原因是私訊對象沒加好友，或剛被封鎖。
- **單檔上限 100 MB**（`LINE_FILES_MAX_MB`）。Vercel 函式最多跑 60 秒，太大的影片可能下載逾時，會留在 pending 等重試，試滿 5 次記成 skipped。
- **不會回覆傳送人**「已收到」。要加的話是另一個小功能。
- **後台沒有收檔紀錄的畫面**，目前只能到 Supabase 查 `line_file_backups`。

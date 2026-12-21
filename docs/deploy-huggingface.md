# 部署到 Hugging Face Docker Space（Node／Docker）

EdgeMind 的 Node／Docker 部署目標：**一個 Node 行程、一個連接埠**（預設 `7860`）同時提供網頁介面（`web/dist`）與 `/api`，不需要反向代理。除了 Hugging Face Space，任何能跑 Docker 的主機（VPS、Fly.io、Railway、自家 NAS…）都適用同一個映像。

與 Serverless 平台（Netlify／Cloudflare／Vercel）相比：

| | Serverless | Node／Docker |
|---|---|---|
| 單次回覆時間 | 受平台上限切段（Netlify 60 秒、背景 15 分鐘） | **沒有平台上限**，串流與背景都在同一個行程內執行 |
| 排程 | 平台排程函式或外部觸發 | **行程內每 60 秒檢查一次**；Space 休眠時需外部觸發叫醒 |
| 伺服器端程式執行 | QuickJS JavaScript（`code_run`） | 另外提供 **`local_exec`**：python／node／bash 子行程，可 `pip install` |
| MCP | 只有遠端（Streamable HTTP／SSE） | 另外支援 **stdio**（指令＋參數＋環境變數） |
| 資料 | Neon Postgres＋S3 | **相同**：Neon Postgres＋S3（容器磁碟不保存資料） |

> 本版本**不包含**本機 Embedding 或本機模型；Embedding、LLM 一律照常在「設定 → 供應商」使用雲端 API。

## 1. 事前準備

1. **Neon Postgres**（含 pgvector）：建立專案後複製連線字串（`postgresql://…neon.tech/…?sslmode=require`）。EdgeMind 透過 Neon 的 HTTP 驅動（443 埠）連線，符合 Space 的對外連接埠限制。
2. **S3 相容物件儲存**：Cloudflare R2、Backblaze B2、Neon Object Storage、AWS S3…，端點必須是 **443（https）或 80／8080** 埠，見下方「對外連接埠」。
3. **兩把金鑰**：
   ```bash
   openssl rand -base64 32   # ENCRYPTION_KEY
   openssl rand -base64 48   # JWT_SECRET
   ```

## 2. 建立 Space

> ⚠️ Hugging Face 目前**新建** Docker Space 需要付費方案（個人帳號為 PRO）。免費帳號只能建立 Static Space；**已經存在**的免費 Docker Space 仍可繼續使用免費的 CPU Basic（2 vCPU、16 GB RAM、50 GB 不保存的磁碟）。若你有舊的免費 Docker Space，可以直接把它改成部署 EdgeMind，不要刪掉重建。

1. 在 huggingface.co → **New Space**，SDK 選 **Docker**（Blank），硬體 **CPU Basic** 即可。
2. **可見度**：建議 **Public**（或你的方案提供的 Protected）。EdgeMind 有自己的登入密碼；Space 的程式碼本來就是開源的 MIT 專案，密鑰放在 Space Secrets 不會公開。
   *Private* Space 的 `*.hf.space` 網址每個請求都需要 HF Access Token，瀏覽器與外部排程都比較麻煩（排程的做法見第 5 節）。
3. Space 的 `README.md` 開頭必須有下面的 YAML（範本：[`docs/huggingface-space-README.md`](huggingface-space-README.md)）：
   ```yaml
   ---
   title: EdgeMind
   emoji: 🧠
   colorFrom: indigo
   colorTo: gray
   sdk: docker
   app_port: 7860
   pinned: false
   ---
   ```
   Space 只對外開放 `app_port` 這一個連接埠；EdgeMind 預設就聽 `7860`（環境變數 `PORT`）。

### 推送程式碼

Space 本身是一個 git repo，推上去就會用根目錄的 `Dockerfile` 建置並啟動：

```bash
git clone <這個 repo> edgemind && cd edgemind
cp docs/huggingface-space-README.md README.md      # Space 需要的 YAML 開頭（只放在推給 Space 的版本）
git commit -am "Hugging Face Space README"
git remote add space https://huggingface.co/spaces/<帳號>/<space 名稱>
git push space HEAD:main                            # 密碼欄位使用有 write 權限的 HF Access Token
```

之後更新：把新版合併進來，保留 Space 版 `README.md`，再 `git push space HEAD:main`。

## 3. 設定 Secrets

Space → **Settings → Variables and secrets → New secret**，逐一加入（**用 Secret，不要用 Variable**，Variable 是公開的）：

| 名稱 | 說明 |
|---|---|
| `DATABASE_URL` | Neon 連線字串 |
| `S3_ENDPOINT` | 例：`https://<account>.r2.cloudflarestorage.com` |
| `S3_REGION` | R2 填 `auto` |
| `S3_BUCKET` | bucket 名稱 |
| `S3_ACCESS_KEY_ID`／`S3_SECRET_ACCESS_KEY` | bucket 讀寫金鑰 |
| `ENCRYPTION_KEY` | 32 位元組 base64；部署後不要更換 |
| `JWT_SECRET` | 至少 32 字元 |
| `S3_FORCE_PATH_STYLE` | 選填，預設 `true` |

選填的 Node 平台設定（可用 Variable）：

| 名稱 | 預設 | 說明 |
|---|---|---|
| `PORT` | `7860`（映像內設定；不用 Docker 時預設 `3000`） | 監聽連接埠（需與 `app_port` 一致） |
| `EDGEMIND_SCHEDULER` | `on` | `off` 關閉行程內排程 |
| `EDGEMIND_TICK_INTERVAL_SEC` | `60` | 行程內排程檢查間隔；`0` 關閉 |
| `EDGEMIND_SEGMENT_SECONDS` | `600` | 串流模式一段最長時間（30–3600），之後頁面自動續跑（不會中斷進行中的步驟）；舊名 `EDGEMIND_SEGMENT_SOFT_SEC` 仍可用 |
| `PG_POOL_MAX` | `5` | 一般 Postgres（node-postgres）連線池大小 |
| `EDGEMIND_BACKGROUND_SOFT_SEC` | `21600` | 背景模式一次驅動的時間預算 |
| `EDGEMIND_LOCAL_EXEC` | `true` | `false` 關閉 `local_exec` 工具 |
| `EDGEMIND_EXEC_TIMEOUT_SEC`／`EDGEMIND_EXEC_MAX_TIMEOUT_SEC` | `60`／`900` | `local_exec` 預設／最長逾時 |
| `EDGEMIND_EXEC_MEMORY_MB` | `2048` | `local_exec` 整個行程群組的記憶體上限 |
| `EDGEMIND_STDIO_MCP` | `true` | `false` 關閉 stdio MCP |
| `EDGEMIND_DB_DRIVER` | 自動 | `neon`（`*.neon.tech` 預設）或 `pg`（一般 Postgres，TCP 連線；HF Space 上 5432 埠連不出去） |

設定完成後 Space 會重新啟動。

## 4. 首次使用

1. **用 Space 的直接網址開啟**：`https://<帳號>-<space 名稱>.hf.space`。
   不要在 huggingface.co 的 Space 頁面（iframe）裡使用：EdgeMind 的登入 Cookie 是 `SameSite=Strict`，在跨站 iframe 中不會送出，會一直回到登入畫面。
2. **立即設定擁有者密碼**（在設定之前，任何先打開網站的人都能完成首次設定）。
3. 依 [verification-checklist.md](verification-checklist.md) 檢查，第 15 節是 Node／Docker 專屬項目。

## 5. 休眠與排程

免費的 CPU Basic Space **閒置一段時間（目前為 48 小時）會休眠**，休眠時容器完全停止：行程內的排程計時器不會跑，到期的排程任務要等 Space 被叫醒才會執行（錯過的時段只執行一次，見 [cron-worker/README.md](../cron-worker/README.md)）。

建議同時設定外部觸發，讓它定時呼叫 Space，既能叫醒休眠的 Space，也作為行程內排程的備援：

- **`cron-worker/`（Cloudflare Worker，免費）**：`EDGEMIND_URL` 設成 `https://<帳號>-<space 名稱>.hf.space`，`CRON_TOKEN` 用「排程」頁產生的 token。Worker 遇到 Space 正在啟動（5xx 或非 JSON 回應）時會每 20 秒重試，最多 4 次。
- **cron-job.org 等服務**：每 5–15 分鐘 `POST https://<帳號>-<space 名稱>.hf.space/api/cron/tick`，標頭 `Authorization: Bearer <token>`。
- **Private Space**：`*.hf.space` 需要 HF Access Token。cron-worker 另外設定 secret `HF_TOKEN`（read 權限即可），它會把 HF token 放在 `Authorization`、EdgeMind 的 token 改放在 `?token=` 查詢參數；其他服務請照同樣方式設定。

沒有到期任務的檢查只讀物件儲存裡的提示檔，不會喚醒 Neon，所以觸發頻率可以放心調高。外部請求是否算作「造訪」而延後休眠，由 Hugging Face 決定（未保證）；就算 Space 已休眠，下一次觸發也會把它叫醒。

## 6. 磁碟不保存資料

Space 的 50 GB 磁碟在每次重啟、重新建置或休眠後**清空**。EdgeMind 的所有資料本來就在外部：

- 對話、設定、記憶、排程、知識庫向量：**Neon Postgres**
- 專案檔案與上傳：**S3**

容器內只有暫存：`local_exec` 每次執行的工作目錄（執行完即刪除）、`pip install`／`npm install -g` 的套件與快取（保留到容器重啟為止，重啟後需要重新安裝）、stdio MCP 伺服器的 HOME 目錄。
Hugging Face 的 Storage Bucket（掛在 `/data`）或私人 dataset 只適合**選用的備份**（例如定期匯出），不要拿來放 EdgeMind 的資料庫或檔案。

## 7. 對外連接埠限制

Space 只能連到外部的 **80、443、8080** 埠，其他連接埠一律被擋。因此：

- 遠端 MCP 伺服器、自架 API、`http_request`／`web_fetch` 的目標若在其他連接埠（例如 `https://example.com:8443`、`:3000`），**連不到**。
- 一般 Postgres 的 5432 埠連不出去：資料庫請用 Neon（HTTP 驅動走 443）。
- S3 端點請用 https（443）。MinIO 等自架服務請放在 443／80／8080 後面。
- `local_exec` 裡的 `pip install`、`npm install`、`git clone https://…` 都走 443，可以正常使用；`git clone git@…`（SSH 22 埠）不行。

## 8. 伺服器端程式執行（`local_exec`）的安全性

Node／Docker 平台多了 `local_exec` 工具：以子行程執行 **python、node、bash**。映像內附 python3＋pip、pandoc、ffmpeg、chromium（無頭瀏覽：`chromium --headless --no-sandbox --dump-dom <網址>`）、git、curl、uv。

它做了這些防護：

- **環境變數清空**：子行程只拿到 `PATH`、`HOME`（每次執行的暫存工作目錄）、`LANG` 與 pip／npm 的位置；**不會**拿到 `DATABASE_URL`、`ENCRYPTION_KEY`、`JWT_SECRET`、`S3_*` 或伺服器的任何環境變數。
- 每次執行一個全新的暫存工作目錄，結束後刪除；專案檔案可以複製進去，新增或變更的檔案存回專案。
- 逾時（預設 60 秒、最長 900 秒）、中止或超過記憶體上限時，**整個行程群組**被強制終止；輸出有上限，過長時完整輸出另存為專案檔。

但這**不是隔離沙盒**：子行程與 EdgeMind 伺服器是**同一個使用者（uid 1000）、同一個磁碟、同一個網路**。它可以讀寫容器內使用者可讀寫的檔案、看到行程清單、對外連線。請把它當成「在你自己的伺服器上開一個 shell」：

- 權限模式中它屬於「危險」工具，預設每次都需要你批准；
- **不可信任的程式碼**（來路不明的腳本、要給別人用的執行環境）請改用內建 Skill **e2b-sandbox** 或 **vercel-sandbox**，在真正隔離的雲端沙盒執行；
- 不需要時可設定 `EDGEMIND_LOCAL_EXEC=false` 關閉。

stdio MCP 伺服器同理：行程只拿到 `PATH`、`HOME`、`LANG` 與你在設定中填的環境變數，但同樣與伺服器同一使用者，只啟動你信任的 MCP 伺服器（例如 `npx -y @modelcontextprotocol/server-…`、`uvx mcp-server-…`）。

## 9. 本機或其他主機執行

```bash
docker build -t edgemind .
docker run --rm -p 7860:7860 --env-file .env edgemind
# 開啟 http://localhost:7860
```

不用 Docker 也可以直接跑 Node（需要 Node 20+；`local_exec` 需要系統有 python3／bash）：

```bash
npm ci
npm run build             # 內嵌 migration → 建置 web/dist → 打包 build-out/node/server.mjs（與上游相同）
PORT=7860 npm start       # = node build-out/node/server.mjs，讀取環境變數 DATABASE_URL、S3_* …
```

`DATABASE_URL` 指向一般 Postgres（需已安裝 pgvector）時會自動改用 node-postgres（TCP）驅動。

## 10. 疑難排解

- **一直回到登入畫面**：請用 `https://<帳號>-<space 名稱>.hf.space` 直接開啟，不要在 huggingface.co 的 iframe 裡使用。
- **「環境設定錯誤」畫面**：Secrets 名稱或格式有誤，畫面會列出是哪一項。
- **建置失敗**：在 Space 的 **Logs → Build** 查看；第一次建置（`npm ci`、apt 安裝 chromium 等）需要幾分鐘。
- **啟動後打不開**：確認 `README.md` 的 `app_port: 7860` 與 `PORT` 一致；**Logs → Container** 應該看到 `[edgemind] listening on http://0.0.0.0:7860`；`/healthz` 回 `ok`。
- **MCP／API 連線逾時**：檢查目標的連接埠是否為 80／443／8080。

# 常駐 Node 伺服器部署（orkestr.eu、pxxl.app、Docker、VPS）

Netlify 與 Cloudflare Pages 是 serverless：每次請求有時間上限，代理迴圈必須切成約 50 秒一段。
常駐 Node 伺服器沒有這個限制：同一個程序提供前端（`web/dist`）與 `/api`，背景執行與知識庫索引都在程序內跑，排程也由程序自己每分鐘觸發。

程式碼與 Netlify／Cloudflare 共用同一個 main 分支，不需要另開分支。

## 差異一覽

| 項目 | Netlify／Cloudflare | 常駐 Node |
|---|---|---|
| 單段對話上限 | 約 50 秒，之後自動續跑 | 預設 600 秒（`EDGEMIND_SEGMENT_SECONDS`，30–3600） |
| 背景執行 | 背景函式（15 分鐘）或自我呼叫串接 | 程序內執行，每 13 分鐘存一次檢查點 |
| 排程 | Netlify 排程函式／外部 cron | 內建，每分鐘一次（`EDGEMIND_SCHEDULER=off` 可關閉） |
| 資料庫 | Neon HTTP 驅動 | `*.neon.tech` 用 Neon 驅動，其他 Postgres 用 node-postgres 連線池 |

## 建置與啟動

```bash
npm ci --include=dev
npm run build      # 產出 web/dist 與 build-out/node/server.mjs
npm start          # node build-out/node/server.mjs
```

- 監聽 `PORT`（預設 3000）與 `HOST`（預設 `0.0.0.0`）。
- 健康檢查：`GET /healthz` 回 `ok`。
- 需要 Node 20 以上（建議 22）。

## 環境變數

與 Netlify 相同：`DATABASE_URL`、`S3_ENDPOINT`、`S3_BUCKET`、`S3_REGION`、`S3_ACCESS_KEY_ID`、`S3_SECRET_ACCESS_KEY`、`ENCRYPTION_KEY`、`JWT_SECRET`（說明見 [configuration.md](configuration.md)）。

選填：

| 變數 | 預設 | 用途 |
|---|---|---|
| `PORT` | 3000 | 監聽埠（平台通常自動設定） |
| `EDGEMIND_SEGMENT_SECONDS` | 600 | 單段對話秒數上限 |
| `EDGEMIND_SCHEDULER` | on | `off` 關閉內建排程（改用外部 cron 時） |
| `PG_POOL_MAX` | 5 | node-postgres 連線池大小 |
| `STATIC_DIR` | `web/dist` | 前端檔案目錄 |

與其他平台共用同一個資料庫時，`ENCRYPTION_KEY` 必須完全相同，否則已儲存的金鑰無法解密；`JWT_SECRET` 可以不同。
共用 bucket 時，CORS 的 AllowedOrigins 要加上新網址。

使用平台自帶的 Postgres 時，資料庫必須能啟用 `vector` 擴充（pgvector），否則知識庫與記憶的向量搜尋無法使用；不確定時沿用 Neon 最保險。

## pxxl.app

1. 以 GitHub 匯入儲存庫（免費方案只能從 Git 部署，Docker／Dockerfile 來源需付費）。
2. 儲存庫根目錄的 `pxxl.toml` 已設定安裝、建置、啟動指令與埠 3000，類型為 Web service。
3. 在控制台填入上面的環境變數後部署。

注意事項（2026-12-07 依官方文件）：

- 免費方案 1 個 Web service，每個專案 0.5 vCPU／0.5 GB RAM，每月 300 建置分鐘、50 GiB 流量。
- 免費方案沒有平台 cron，但內建排程在程序內執行，不受影響。
- 機房在奈及利亞拉哥斯，對台灣與美國延遲較高。
- 儲存庫根目錄不要放 `Dockerfile`，否則 pxxl 會改用 Docker 建置（免費方案不支援）；Dockerfile 因此放在 `deploy/docker/`。

## orkestr.eu

1. 連接 GitHub 並建立專案，orkestr 會依 `package.json` 自動產生 Dockerfile（執行 `npm run build` 與 `npm start`）。
2. 若自動偵測不正確，可在自己的分支把 `deploy/docker/Dockerfile` 複製到根目錄（orkestr 優先使用根目錄的 Dockerfile）。
3. 填入環境變數，埠為 3000（或平台提供的 `PORT`）。

注意事項（2026-12-07 依官方文件）：

- 免費方案（Starter）1 個專案，可加 1 個 Postgres 或 Redis，每月 300 建置分鐘、100 GB 流量，容器磁碟 1 GB。
- **閒置 30 分鐘會休眠**，休眠期間內建排程不會執行。需要準時排程時，用 cron-job.org 等外部服務每 5–10 分鐘呼叫 `POST https://你的網域/api/cron/tick`（`Authorization: Bearer <token>`，token 在「設定 → 排程」產生），呼叫同時會喚醒服務。
- 機房在德國、芬蘭、法國。

## Docker（任何主機）

```bash
docker build -f deploy/docker/Dockerfile -t edgemind .
docker run -p 3000:3000 --env-file .env edgemind
```

## 反向代理

串流回應使用 SSE。自架 nginx 等反向代理時，請關閉 `/api/chat` 的回應緩衝（`proxy_buffering off`），並把讀取逾時設得比 `EDGEMIND_SEGMENT_SECONDS` 長。

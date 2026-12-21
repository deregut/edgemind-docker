# 部署到 Vercel

[English](deploy-vercel.md) ｜ 正體中文

EdgeMind 可以部署到 Vercel，**不使用 Vercel AI SDK，也不使用 Vercel AI Gateway**：模型金鑰照常在介面設定、加密存在 Neon，由伺服器端自寫的 fetch 適配層直接呼叫各家供應商。

建置採用 [Build Output API v3](https://vercel.com/docs/build-output-api)：`scripts/build-vercel.mjs` 把網頁輸出到 `.vercel/output/static`，並用 esbuild 把 `vercel/api.ts` 打包成單一 Node.js 函式，處理所有 `/api/*`（支援 SSE 串流）。整個流程大約 15 分鐘。

## 你需要準備

| 項目 | 用途 | 免費方案可用 |
|---|---|---|
| GitHub（或 GitLab／Bitbucket）上的 EdgeMind 儲存庫 | Vercel 從這裡建置 | ✅ |
| Vercel 帳號 | 託管靜態網頁與函式 | ✅（Hobby） |
| Neon 帳號 | Postgres + pgvector | ✅ |
| S3 相容 bucket | 檔案、知識庫原檔、Skills、附件 | ✅（Neon Object Storage 5 GB、R2 10 GB 等） |

部署順序：**資料庫 → 物件儲存 → 產生金鑰 → 匯入專案並填環境變數 → 部署 → 立即設定密碼 → 新增供應商**。

### 與 Netlify 的差異

| | Netlify | Vercel（Hobby） | Vercel（Pro） |
|---|---|---|---|
| 每個請求的時間 | 60 秒 | 最長 300 秒 | 最長 800 秒（設定 `EDGEMIND_MAX_DURATION`） |
| 背景模式 | 15 分鐘的 Background Function | 以 `waitUntil` 串接自我請求（每段約 4 分鐘） | 同左，每段較長 |
| 排程任務 | 內建（每 15 分鐘） | 外部觸發（Hobby 的 Vercel Cron 每天只能一次） | Vercel Cron 或外部觸發 |
| 請求／回應大小 | 6 MB | 4.5 MB | 4.5 MB |

上傳由瀏覽器直傳 S3、備份分頁進行，所以大小上限不影響一般使用。

---

## 1. 建立 Neon Postgres

步驟與 [deploy-netlify.md 第 1 節](deploy-netlify.md#1-建立-neon-postgres)相同，只有區域不同：

- Vercel 新專案的函式預設在 **Washington, D.C.（`iad1`）**。Neon 區域選 **AWS US East (N. Virginia)（`aws-us-east-1`）** 延遲最低，這個區域也支援 Neon Object Storage。
- 資料庫在其他區域時，把函式移到它旁邊（見「[函式區域](#函式區域)」）。

在 Neon 主控台按 **Connect** 複製連線字串，就是 `DATABASE_URL`。pgvector 由第一個 migration 自動啟用。

## 2. 建立物件儲存 bucket

與 [deploy-netlify.md 第 2 節](deploy-netlify.md#2-建立物件儲存-bucket)相同。瀏覽器以預簽名 URL 直傳，所以 bucket 必須允許你網站來源的 CORS。金鑰有 `PutBucketCors` 權限時，EdgeMind 會在第一次上傳時自動設定；沒有時 **設定 → 儲存空間** 會顯示要手動加入的規則。記得涵蓋你用到的每個網域（`*.vercel.app` 與自訂網域）。

## 3. 產生兩把金鑰

```bash
openssl rand -base64 32   # → ENCRYPTION_KEY（32 位元組）
openssl rand -base64 48   # → JWT_SECRET（至少 32 字元）
```

沒有 openssl 時可用 Node：

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
node -e "console.log(require('crypto').randomBytes(48).toString('base64'))"
```

- `ENCRYPTION_KEY` 用來加密資料庫中所有 API Key、密鑰與 MCP 憑證。**部署後請勿更換**，否則已加密的值都無法解密，需要重新輸入。請另外安全地備份一份。同一個資料庫若也部署在 Netlify 或 Cloudflare，兩邊的 `ENCRYPTION_KEY` 必須**相同**。
- `JWT_SECRET` 用來簽發登入 Cookie 與內部 HMAC（背景執行、排程觸發）。更換後所有登入狀態失效。各平台可以不同。

## 4. 匯入專案

1. Vercel → **Add New… → Project**，匯入 EdgeMind 儲存庫。
2. 建置設定。`vercel.json` 已指定安裝與建置指令，不要開啟覆寫：

   | 欄位 | 值 |
   |---|---|
   | Framework Preset | **Other** |
   | Root Directory | `./`（儲存庫根目錄；不要選 `server` 或 `web`） |
   | Install Command | 取自 `vercel.json`：`npm ci` |
   | Build Command | 取自 `vercel.json`：`npm run build:vercel` |
   | Output Directory | 留空（建置會自行產生 `.vercel/output`） |

   > ⚠️ EdgeMind 使用 npm workspaces。Vercel 若建議以子資料夾為根目錄，請改回儲存庫根目錄：根目錄的建置才會一次處理 shared、server 與 web。

3. 展開 **Environment Variables**，新增：

   | 變數 | 範例／說明 |
   |---|---|
   | `DATABASE_URL` | Neon 連線字串 |
   | `S3_ENDPOINT` | 物件儲存端點（不含 bucket） |
   | `S3_REGION` | `auto`、`us-east-1`… |
   | `S3_BUCKET` | `edgemind` |
   | `S3_ACCESS_KEY_ID` | 存取金鑰 ID |
   | `S3_SECRET_ACCESS_KEY` | 存取金鑰密碼 |
   | `S3_FORCE_PATH_STYLE` | 選填，預設 `true` |
   | `ENCRYPTION_KEY` | `openssl rand -base64 32` 的輸出 |
   | `JWT_SECRET` | `openssl rand -base64 48` 的輸出 |

   - 套用到 **Production**（有用 Preview 部署時也勾 **Preview**；建議讓 Preview 指向另一個 Neon 分支）。
   - 金鑰可以標為 **Sensitive**。
   - 其他所有設定（LLM、搜尋、Embedding、MCP…）部署後在網頁介面設定，**不需要**環境變數。
   - 選用的建置期變數見「[建置期變數](#建置期變數)」。

4. 按 **Deploy**。建置約 2–4 分鐘：嵌入 migration、建置前端、打包函式，最後載入 bundle 檢查 `/api/status` 的煙霧測試。建置紀錄最後會有一行類似 `vercel output: .vercel/output (maxDuration 300s, no Vercel Cron)`。

5. 確認 **Settings → Functions** 的 **Fluid compute** 為開啟（新專案預設開啟）。Hobby 的 300 秒上限以此為前提。

### 部署的內容

| 項目 | 作用 |
|---|---|
| 靜態檔 | `web/dist` 的 SPA；`/assets/*` 快取一年、`sw.js` 不快取；其他路徑退回 `index.html` |
| 函式 `api`（Node.js 22，串流） | 所有 `/api/*` 與 `/.well-known/agent-card.json`（A2A）；聊天以 SSE 串流；背景執行與知識庫重建索引也透過它串接 |
| Vercel Cron（選用） | 只有建置時設定 `VERCEL_CRON_SCHEDULE` 才會加入；呼叫 `/api/cron/vercel` |

安全標頭（`X-Content-Type-Options`、`Referrer-Policy`、`X-Frame-Options`）與 Netlify 部署相同。

---

## 5. 立即設定登入密碼（重要）

> ⚠️ **部署完成後請馬上開啟網站。** 在設定密碼之前，任何先打開網站的人都能完成首次設定並取得完整管理權（包括你的 API Key 與資料）。

1. 開啟 `https://你的專案.vercel.app`。
   - 若環境變數缺漏或格式錯誤，會看到列出問題的錯誤頁。修正後到 **Deployments → ⋯ → Redeploy**：環境變數變更只對新的部署生效。
2. 第一次載入時會自動建立資料表（migration），接著顯示「設定密碼」畫面。至少 10 個字元。
3. 之後可在 **設定 → 帳號安全** 變更（變更後其他裝置的登入全部失效）。

忘記密碼時：到 Neon SQL Editor 執行下列 SQL，然後**立刻**開啟網站設定新密碼（所有資料都會保留）：

```sql
DELETE FROM sessions;
DELETE FROM users;
```

## 6. 第一次設定

1. **設定 → 供應商 → 新增**：類型選「LLM」，選預設範本（OpenAI、Anthropic、Gemini、OpenRouter…），填 API Key → **測試連線** → 儲存。
2. 在供應商的 ⋯ 選單選 **模型清單**，勾選要用的模型（必要時調整「視覺／工具／推理」能力標記）。
3. **設定 → Agent 與權限**：選預設模型。
4. （建議）新增一個搜尋供應商，讓 `web_search` 可用。
5. 選用：介面預設是 English，可在 **Settings → Appearance → Language** 切換成正體中文。
6. 開新對話測試。

完整設定說明見 [configuration.md](configuration.md)，部署後的逐項檢查見 [verification-checklist.md](verification-checklist.md)。

---

## 建置期變數

這些變數由 `scripts/build-vercel.mjs` 在建置時讀取，請在 **Settings → Environment Variables** 設定，修改後需**重新部署**。

| 變數 | 說明 |
|---|---|
| `EDGEMIND_MAX_DURATION` | 函式 `maxDuration`（秒）。預設 `300`（Hobby＋Fluid compute 的上限），最小 `60`。Pro 與 Enterprise 最高 `800`。串流段與背景執行會自動預留 30–80 秒，用來寫入步驟紀錄與交接。 |
| `EDGEMIND_FUNCTION_REGION` | 一個區域代碼，例如 `iad1`、`sfo1`、`fra1`、`sin1`、`hnd1`。把函式放在 Neon 資料庫旁邊。未設定＝專案預設區域。 |
| `VERCEL_CRON_SCHEDULE` | 例如 `*/15 * * * *`。加入呼叫 `/api/cron/vercel` 的 Vercel Cron，需同時設定 `CRON_SECRET`。Hobby 上比每天一次更頻繁的排程會**讓部署失敗**，所以 Hobby 請不要設定。 |
| `CRON_SECRET` | 搭配 `VERCEL_CRON_SCHEDULE` 的執行期變數，任意長隨機字串。Vercel 以 `Authorization: Bearer …` 送出；未設定時 `/api/cron/vercel` 回 401。 |

## 函式區域

每次資料庫查詢都要跨網路，所以函式與 Neon 的距離對速度影響最大。二擇一：

- 設定 `EDGEMIND_FUNCTION_REGION`（例如 Neon 在 `aws-eu-central-1` 用 `fra1`，在 `aws-ap-southeast-1` 用 `sin1`），或
- 不設定，改在主控台 **Settings → Functions → Function Regions** 調整。

Hobby 只能選一個區域。部署後可在部署摘要確認函式所在區域。

## 長任務與背景模式

- **前景聊天**：每個串流段執行到預算用完（預設 300 秒 `maxDuration` 時約 220 秒），存檔並送出 `continue`，前端自動發下一段請求接續。到達硬性期限時仍在執行的模型步驟會改以背景模式完成，不會重做。
- **背景模式**（輸入框旁的「背景」開關）：Vercel 沒有 15 分鐘的 Background Function，EdgeMind 改用與 Cloudflare 相同的方式：對已簽章的 `/api/internal/runs/:id/drive` 發出自我請求，該請求立即回 202，在 `waitUntil` 中執行一段（約 4 分鐘），未完成就串接下一段，直到任務結束。關掉分頁也會繼續。
- 更換 Embedding 模型後的知識庫重建索引也以相同方式執行。
- Python（`code_run` 的 python）需要瀏覽器，背景模式下會回傳錯誤，並建議改用 JavaScript 或 `e2b-sandbox`／`vercel-sandbox` Skill。

### Preview 部署與 Deployment Protection

**Deployment Protection** 涵蓋 Preview 部署時，上述自我請求會在 Preview 網址被擋下，背景執行會一直停在「等待中」。到 **Settings → Deployment Protection** 開啟 **Protection Bypass for Automation**，Vercel 會把 `VERCEL_AUTOMATION_BYPASS_SECRET` 提供給函式，EdgeMind 會帶在每個自我請求上。Production 網域不受影響。

## 排程任務

EdgeMind 的排程任務需要有東西每隔幾分鐘呼叫它的排程檢查。

### Hobby：外部觸發（建議）

Hobby 的 Vercel Cron 每天只能執行一次，不夠用。改用以下任一：

- [`cron-worker/`](../cron-worker/README.md) 的 Cloudflare Worker（免費），或
- cron-job.org 等外部服務，

每 5–15 分鐘呼叫：

```
POST https://你的網域/api/cron/tick
Authorization: Bearer <排程頁的 token>
```

token 在 EdgeMind 的 **排程** 頁產生（加密保存，可隨時重新產生）。沒有到期任務的檢查只讀物件儲存裡的提示檔，不會喚醒 Neon，所以間隔可以放心調短。

### Pro：Vercel Cron

1. 在 **Settings → Environment Variables** 加入 `CRON_SECRET`（長隨機字串）與 `VERCEL_CRON_SCHEDULE`（例如 `*/5 * * * *`）。
2. 重新部署。排程會出現在 **Settings → Cron Jobs**，只在 Production 部署上執行。
3. **排程** 頁的「最近一次觸發」會顯示 `vercel-cron`。

同時有多個觸發來源也不會重複執行：每個到期任務都以租約（lease）領取。錯過的時段不會補跑。

> Vercel 目前把 Cron Jobs 列為舊功能，之後會遷移到新的 Schedules。EdgeMind 使用 Build Output 的 `crons` 設定，仍可運作；外部觸發則與兩者都無關。

## 自訂網域

在 **Settings → Domains** 加上網域後：

- 物件儲存的 CORS 需要包含新來源。金鑰權限足夠時，EdgeMind 會在新網域第一次上傳時自動補上；手動設定 CORS 的服務商（如 R2 物件權杖）請自行加入。
- MCP 的 OAuth 回呼網址會變成 `https://新網域/api/mcp/oauth/callback`，已登記舊網址的 MCP 伺服器需更新，或重新授權。
- 外部排程觸發要改呼叫新網域（或繼續用 `vercel.app` 網域）。

## 更新版本

推送到連結的分支即會自動重新部署。新的資料庫 migration 會在新版本第一次收到請求時自動執行。

## 本機驗證與預先建置部署

```bash
npm run build:vercel            # 產生 .vercel/output 並執行煙霧測試
npx vercel deploy --prebuilt    # 選用：直接上傳本機建置結果，不在 Vercel 上建置
```

`.vercel/output` 已被 git 忽略。

## 疑難排解

| 症狀 | 可能原因 |
|---|---|
| 建置失敗：`Missing script: "build:vercel"` 或找不到 `web/dist` | Root Directory 指向子資料夾。改回儲存庫根目錄後重新部署 |
| 打開網站看到「環境變數」錯誤頁 | 變數缺漏或格式錯誤（例如 `ENCRYPTION_KEY` 不是 32 位元組）；修正後**重新部署** |
| `/api/*` 回傳網頁 HTML | 建置沒有產生 `.vercel/output`，通常是 Framework Preset 或 Output Directory 的覆寫取代了 Build Output。改用 Preset **Other** 且不要覆寫 |
| 504 `FUNCTION_INVOCATION_TIMEOUT` | `EDGEMIND_MAX_DURATION` 超過方案上限，或 Fluid compute 未開啟。Hobby 請用 `300` 並開啟 Fluid compute |
| Preview 網址的背景模式一直停在「等待中」 | Deployment Protection 擋下自我請求；開啟 Protection Bypass for Automation |
| 部署失敗：「Hobby accounts are limited to daily cron jobs」 | Hobby 設定了 `VERCEL_CRON_SCHEDULE`。移除並改用外部觸發 |
| 紀錄中 `/api/cron/vercel` 回傳 401 | 沒有設定 `CRON_SECRET`，或修改後沒有重新部署 |
| 排程任務從未執行 | 沒有觸發來源呼叫 `/api/cron/tick`，或 token 錯誤。查看排程頁的「最近一次觸發」 |
| 上傳卡在 0% 或大檔最後一步失敗 | bucket CORS 沒有包含目前來源，或沒有公開 `ETag` |
| 整體很慢 | 函式區域離 Neon 區域太遠；見「[函式區域](#函式區域)」 |

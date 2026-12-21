# 備份與還原

**設定 → 備份與還原** 可以把整個 EdgeMind 打包成一個 zip 下載，並在同一個或另一個部署上還原。常見用途：搬家到另一個平台（例如 Netlify → Node）、換掉 `ENCRYPTION_KEY`、定期留存一份備份、把所有對話匯出成 Markdown。

## 匯出

1. 到 **設定 → 備份與還原 → 匯出備份**。
2. 選擇要包含的內容：
   | 選項 | 預設 | 說明 |
   | --- | --- | --- |
   | 包含檔案 | 開 | 專案檔案、聊天附件、知識庫原始檔（`files` 資料列＋物件本體）。關閉時只備份資料，訊息中的附件在還原後會顯示「檔案已不存在」。 |
   | 包含檔案的舊版本 | 開 | `file_versions` 與每個舊版本的物件。 |
   | 另外把所有對話存成 Markdown | 開 | 每個對話（目前的分支）另存為 `conversations/*.md`，方便閱讀或搬到其他工具；還原時不使用。 |
   | 包含用量紀錄 | 關 | `usage_logs`（花費歷史）。 |
   | 包含 API 金鑰與密鑰 | 開 | 需要設定 **備份密碼**（至少 8 個字元，輸入兩次）。 |
3. 按 **下載備份**。支援 File System Access API 的瀏覽器（Chrome、Edge）會先詢問存檔位置，並把 zip 直接串流寫入磁碟；其他瀏覽器在記憶體中組好後下載。

### 金鑰如何加密

API 金鑰、密鑰保險庫、MCP 憑證、排程 token（`cron_token`）與 GitHub token 在資料庫中是以 `ENCRYPTION_KEY` 加密的。匯出時伺服器先用目前的 `ENCRYPTION_KEY` 解密，再用 **備份密碼** 重新加密：

- 金鑰推導：PBKDF2-SHA256，100,000 次迭代（Cloudflare Workers WebCrypto 的上限），16 位元組隨機 salt。
- 加密：AES-256-GCM，每個值各自的隨機 IV，AAD 綁定原本的位置（例如 `edgemind-backup:secret:<id>`），值無法被搬到別的資料列。
- `manifest.json` 只存 KDF 參數與一個「檢查值」（加密的固定字串），還原時先用它驗證備份密碼，密碼錯誤不會動到任何資料。
- 備份密碼只在 HTTPS 請求中送到伺服器，不會被儲存或寫入備份檔。**忘記備份密碼就無法還原金鑰**（其他資料仍可還原）。
- 不使用備份密碼就不能匯出金鑰：關閉「包含 API 金鑰與密鑰」時，金鑰欄位一律留空，`secrets` 整個資料表不會匯出。
- 目前的 `ENCRYPTION_KEY` 無法解密的值（例如以前換過金鑰）會略過並列在警告中。

因此備份可以還原到 `ENCRYPTION_KEY` 不同的部署：還原時伺服器用備份密碼解密，再以該部署的 `ENCRYPTION_KEY` 重新加密。

## 還原

1. 到 **設定 → 備份與還原 → 還原備份**，按 **選擇備份檔**。
2. 頁面會讀取 `manifest.json` 並向伺服器檢查相容性，列出每一類資料在備份中與目前的筆數，以及警告。
3. 選擇模式：
   - **合併**：保留目前的資料，只加入備份中沒有的項目。相同 ID（或相同唯一名稱，例如同名的密鑰或 Skill）的項目會略過；已存在的檔案物件不會被覆蓋。
   - **取代**：先清除目前所有使用者資料（對話、專案、檔案、知識庫、記憶、Skills、MCP、權限、排程、密鑰、設定；備份含用量紀錄時也包含用量），再還原。需要輸入「**清除並還原**」確認。登入密碼、登入工作階段與稽核紀錄不受影響，還原後仍維持登入。舊資料的檔案物件會在還原結束時從物件儲存刪除（備份中重複使用的物件不會刪）。
4. 備份含金鑰時輸入備份密碼；也可以關閉「還原 API 金鑰與密鑰」，只還原其他資料（之後再到設定重新輸入金鑰）。
5. 按 **開始還原**。完成後按「重新整理頁面」。

還原後自動處理：

- **知識庫**：向量不在備份中（體積大且綁定 Embedding 供應商），所有有 Embedding 模型的知識庫會標記為「索引中」並開始重新建立索引（需要 Embedding 供應商的 API 金鑰）。切塊內容與全文檢索索引會直接還原，向量完成前全文檢索仍可用。記憶的向量則照原樣還原。
- **排程任務**：已過期的下一次執行時間會改到下一個排程時間，不會在還原後一口氣補跑。
- MCP 連線暫存（session）不還原，下次使用時自動重新連線。

## 檔案格式

```
edgemind-backup-YYYYMMDD-HHmm.zip
├── manifest.json                 格式與版本、選項、各資料表筆數與分頁檔、物件數量與大小、KDF 參數、未包含的項目、警告
├── data/<資料表>/00001.json      每頁一個 JSON 陣列（依還原順序），欄位名稱即資料庫欄位
├── objects/<S3 key>              檔案物件原樣（不壓縮）：目前的檔案、舊版本、Skill 資料夾
└── conversations/<標題>-<ID前8碼>.md   （選用）Markdown 對話
```

`manifest.json` 的 `formatVersion` 目前是 `1`；`schema.lastMigration` 是匯出時的資料庫版本。還原時：備份來自**較新**的資料庫版本會被拒絕（請先更新部署）；來自較舊版本則可以還原，新欄位使用預設值。

包含的資料表（依還原順序）：`settings`、`providers`、`models`、`projects`、`conversations`、`messages`（所有分支）、`files`、`file_versions`、`kb_collections`、`kb_documents`、`kb_chunks`、`memories`、`skills`、`mcp_servers`、`mcp_tools`、`tool_policies`、`secrets`、`scheduled_tasks`、`scheduled_task_runs`、`usage_logs`（選用）。

**不包含**：`users`（密碼雜湊）、`sessions`、`login_attempts`、JWT／登入 Cookie、`runs`／`run_steps`／`tool_approvals`（執行中的狀態；對話內容都在 `messages`）、`audit_logs`、知識庫向量、MCP session 與 OAuth 暫存 state、部署專屬設定（`s3_cors_origins`、`cron_last_tick`）、尚未完成上傳的檔案。

## Serverless 的大小與時間限制

Netlify Functions（回應 6 MB、60 秒）與 Vercel Functions（請求／回應 4.5 MB）都無法在一個請求裡產生或接收大型 zip，所以備份採用**分頁、由瀏覽器組裝**的設計：

- 匯出：每次請求取一頁資料（最多 500 列且約 2 MB），檔案物件由瀏覽器用預先簽章的網址直接從 S3 下載。zip 在瀏覽器中串流組合（fflate）。
- 還原：瀏覽器在本機讀取 zip，每次送出約 1.5 MB 的資料列；檔案用預先簽章的網址直接上傳到 S3。取代模式的舊物件清理分批進行（每次 300 個）。
- 每個步驟都是冪等的（資料列 `ON CONFLICT DO NOTHING`、物件重複上傳無害）。每一頁在單一 SQL 陳述式中寫入（不可分割）；取代模式的清除在一個交易中完成。整個還原無法放在同一個資料庫交易裡（跨多個請求），中途失敗時已寫入的部分會保留，**用「合併」模式再還原一次同一個備份即可接續**。
- 瀏覽器無法直接存取 S3（Bucket 未設定此網站的 CORS）時，會自動改由伺服器轉送檔案；轉送上傳單檔上限 4 MB，更大的檔案需要先在 **設定 → 儲存空間** 套用 CORS。
- 同一個流程在 Netlify、Vercel、Cloudflare Pages 與常駐 Node 部署上都相同。

## 限制

- zip 不使用 Zip64：單一備份檔需小於 4 GB、少於 65,535 個項目。檔案很多時可以關閉「包含檔案的舊版本」或「包含檔案」。
- 還原時瀏覽器會把整個 zip 讀進記憶體，非常大的備份（數 GB）在記憶體較小的裝置上可能失敗。沒有 File System Access API 的瀏覽器匯出時也會在記憶體中組合 zip。
- 單一資料列超過約 4 MB（例如內嵌大型圖片的訊息）在 Vercel 上可能超過回應大小上限。
- 合併模式以 ID 判斷是否已存在，不會比對內容，也不會更新已存在的項目。
- 還原到另一個部署時，若 Embedding 供應商未還原金鑰，知識庫會停在索引錯誤，設定金鑰後到該知識庫按「繼續索引」即可。

## API

全部需要登入（與 CSRF 標頭），供網頁介面使用：

| 方法與路徑 | 用途 |
| --- | --- |
| `POST /api/backup/export/start` | 選項、備份密碼 → manifest 草稿（含 KDF 參數）與各資料表筆數 |
| `POST /api/backup/export/page` | `{ table, after }` → 一頁資料列、下一頁游標、檔案物件的預先簽章下載網址 |
| `GET /api/backup/export/object?key=` | 經由伺服器下載物件（CORS 備援） |
| `POST /api/backup/export/markdown` | 最多 50 個對話的 Markdown |
| `POST /api/backup/import/check` | 檢查 manifest 相容性並回傳目前筆數 |
| `POST /api/backup/import/begin` | 開始還原（模式、確認文字、備份密碼）；取代模式在此清除資料 |
| `POST /api/backup/import/rows` | 寫入一批資料列（重新加密金鑰） |
| `POST /api/backup/import/object-url` | 取得物件的預先簽章上傳網址（合併模式下已存在則略過） |
| `PUT /api/backup/import/object?importId=&key=` | 經由伺服器上傳物件（≤ 4 MB，CORS 備援） |
| `POST /api/backup/import/finish` | 清理舊物件、知識庫重建索引、排程調整；回傳 `remaining` 為 0 時完成 |

匯出與還原都會寫入稽核紀錄（`backup_export`、`backup_import`）。

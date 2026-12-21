# A2A 伺服器

EdgeMind 可以當成一個標準的 **A2A（Agent2Agent）** agent，讓任何 A2A 用戶端派任務給它：另一個 EdgeMind 的主控臺、其他框架寫的 agent、或你自己的程式。主控臺接入遠端 agent 用的也是同一個協定（見 [console.md](console.md#遠端-agenta2a)）。

- 規格：A2A 1.0（v1.0.1）與 0.3。<https://a2a-protocol.org/v1.0.0/specification>
- 預設**關閉**。在 設定 → A2A 開啟。

## 快速開始

1. 設定 → A2A → 開啟「啟用 A2A」，按「產生 token」，複製 `em_…`（只顯示一次，資料庫只存 SHA-256）。
2. 把網站網址（或 Agent Card 網址）和 token 交給對方。對方以 `Authorization: Bearer em_…` 呼叫。
3. 要限制對方能用的專案，在「公開為 skill 的專案」取消「全部專案」再勾選。

## 端點

| 用途 | 網址 |
|---|---|
| Agent Card（公開） | `/.well-known/agent-card.json`（也接受舊版 `/.well-known/agent.json`；實際由 `/api/a2a/agent-card.json` 提供） |
| JSON-RPC（1.0 與 0.3） | `POST /api/a2a` |
| HTTP+JSON（1.0） | `/api/a2a/rest`：`POST /message:send`、`GET /tasks`、`GET /tasks/{id}`、`POST /tasks/{id}:cancel` |

各部署平台（Netlify、Cloudflare Pages、Vercel、Node）都已把 `/.well-known/agent-card.json` 轉到 API。

版本：依 `A2A-Version` 標頭（或 `?A2A-Version=`）；沒有標頭依規格視為 0.3，但 1.0 的方法名（`SendMessage` 等）沒帶標頭也會以 1.0 處理。不支援的版本回 `VersionNotSupportedError`（-32009）。

| 功能 | 1.0 方法 | 0.3 方法 |
|---|---|---|
| 送訊息 | `SendMessage` | `message/send` |
| 查任務 | `GetTask` | `tasks/get` |
| 列任務 | `ListTasks` | — |
| 取消 | `CancelTask` | `tasks/cancel` |

不提供（Agent Card 宣告為 false，呼叫時回規格要求的錯誤）：串流（`SendStreamingMessage`、`SubscribeToTask` → -32004）、推送通知（-32003）、擴充 Agent Card（-32004）、gRPC。

## 對應方式

- **Task = 一次執行（run）**，`contextId` = 對話。沒有 contextId 的訊息開新對話；帶本伺服器回傳過的 contextId 會在同一個對話開新任務（有前文）。不接受用戶端自創的 contextId（-32602）。
- **skill = 專案**。卡片列出 `general` 與公開的專案；訊息的 `metadata.skillId`（或 `metadata.skill`）選專案，沒指定時用「沒指定 skill 時使用的專案」。任務沿用該專案的指示、模型、工具、知識庫、記憶與權限模式。
- **狀態**：pending → `SUBMITTED`；running／paused／stopping → `WORKING`；等待批准或 ask_user → `INPUT_REQUIRED`；completed → `COMPLETED`（結果在 artifact `result`）；failed → `FAILED`；stopped → `CANCELED`。
- **blocking**：1.0 預設會等到任務結束或需要輸入才回應（`returnImmediately: true` 則立即回應）；0.3 `blocking: true` 才等。受部署平台的時間上限，最多等 20 秒，超過就回傳仍在 `WORKING` 的任務，請改用 `GetTask` 輪詢。
- **可見範圍**：token 只看得到 A2A 開啟的對話（`conversations.origin = 'a2a'`），看不到、也不能插話到擁有者的其他對話；`ListTasks` 同樣只列這些。撤銷 token 立即失效。
- **檔案**：訊息中的檔案網址會以文字附上；直接傳檔案內容（bytes）回 `ContentTypeNotSupportedError`（-32005）。

## 批准（input-required）

任務需要批准工具呼叫或回答 ask_user 時，狀態是 `TASK_STATE_INPUT_REQUIRED`，`status.message` 有兩個 part：

1. 文字：說明要批准什麼／問題內容，以及怎麼回覆。
2. 資料（approvals 擴充，見下）：`{ "approvals": [{ "toolCallId", "toolName", "kind": "approval" | "question", "args" }] }`

在**同一個 taskId** 送一則訊息回覆：

- 文字：工具批准回 `approve`（允許一次）、`approve_conversation`（這個對話都允許）或 `deny`；提問直接回答案（回答第一個尚未回答的問題）。也接受「允許」「拒絕」等中文。
- 或資料 part：`{ "approvals": [{ "toolCallId": "…", "decision": "approve" }] }`、提問用 `{ "toolCallId": "…", "answer": "…" }`。

只有在 `INPUT_REQUIRED` 時才能在既有 task 上送訊息；任務還在跑回 -32004，已結束也回 -32004（請在同一個 contextId 開新任務）。

注意：持有 token 的用戶端可以批准這個部署上的工具呼叫，請只把 token 給你信任的用戶端；需要的話把公開專案的權限模式設得保守一些。

### approvals 擴充

URI：`https://github.com/scupro/edgemind/blob/main/docs/a2a.md#approvals-v1`（`required: false`）

宣告在 Agent Card 的 `capabilities.extensions`，並列在 input-required 狀態訊息的 `extensions`。不認得的用戶端照樣可以讀文字、用文字回覆；認得的用戶端（例如 EdgeMind 主控臺）可以把每個工具呼叫顯示成獨立的批准項目。

## 錯誤

JSON-RPC 錯誤的 `data` 帶 `google.rpc.ErrorInfo`（`reason` 如 `TASK_NOT_FOUND`、`domain: a2a-protocol.org`）；HTTP+JSON 錯誤是 `google.rpc.Status` 格式（`{ "error": { "code", "status", "message", "details" } }`），狀態碼依規格 §5.4。未認證回 HTTP 401（`WWW-Authenticate: Bearer`）；沒開啟 A2A 時所有端點（含 Agent Card）回 404。

## 範例

```bash
# Agent Card
curl https://你的網站/.well-known/agent-card.json

# 送出任務（1.0，立即回傳）
curl -X POST https://你的網站/api/a2a \
  -H 'Authorization: Bearer em_…' -H 'A2A-Version: 1.0' -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"SendMessage","params":{"message":{"messageId":"m1","role":"ROLE_USER","parts":[{"text":"整理這週的待辦"}]},"configuration":{"returnImmediately":true}}}'

# 查詢
curl -X POST https://你的網站/api/a2a \
  -H 'Authorization: Bearer em_…' -H 'A2A-Version: 1.0' -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":2,"method":"GetTask","params":{"id":"<task id>"}}'
```

## 兩種協定

EdgeMind 同時提供兩種讓別人使用它的協定，各自開關、共用同一組 `em_…` token：

| | A2A（建議） | EdgeMind Agent API（舊版） |
|---|---|---|
| 對象 | 任何 A2A 用戶端 | 另一個 EdgeMind 的主控臺 |
| 端點 | `/.well-known/agent-card.json`、`/api/a2a`、`/api/a2a/rest` | `/api/agent-api/v1/*` |
| 預設 | 關閉 | 開啟 |
| 開關 | 設定 → A2A →「啟用 A2A」 | 設定 → A2A →「啟用 EdgeMind Agent API」 |

兩者都只看得到 token 開啟的對話（`conversations.origin` 為 `a2a` 或 `agent-api`），撤銷 token 兩邊同時失效。Agent API 關閉時回 404。新的連線建議用 A2A；Agent API 留給還沒升級的主控臺，端點見 [console.md](console.md#edgemind-agent-api舊版)。

## 設定 API（擁有者登入後）

`GET/PUT /api/settings/a2a`（`enabled`、`name`、`description`、`defaultProjectId`、`projectIds`、`agentApiEnabled`），`GET/POST /api/settings/a2a/tokens`、`DELETE /api/settings/a2a/tokens/:id`（`/api/settings/agent-api/tokens` 是同一組 token 的別名）。

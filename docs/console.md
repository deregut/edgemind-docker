# 主控臺（多 Agent 管理）

主控臺把多個 Agent 集中在一個頁面管理：看每個 Agent 在做什麼、派發任務、讓 Agent 互相派工、把它們拉進群組一起討論，並在同一個收件匣批准所有待決的工具呼叫。側邊欄點「主控臺」進入。

## 概念

| 名詞 | 說明 |
|---|---|
| **Agent** | 一個有名稱、角色描述與圖示的工作者。**本機 Agent** 綁定這個部署裡的一個專案，執行時沿用該專案的專屬指示、預設模型、權限模式、啟用的工具／Skills／MCP、知識庫、記憶與檔案；也可以另外指定模型、權限模式與「額外角色指示」。 |
| **任務** | 指派給某個 Agent 的一段工作。任務在背景模式開一個新對話（標題 `[任務] …`）執行，完成時把**最後一則回覆**存為結果。 |
| **群組** | 你和數個 Agent 的群組對話。每個 Agent 在自己的私有執行緒裡回覆（保留它的工具、記憶與脈絡），回覆內容貼回群組。 |
| **批准收件匣** | 全部 Agent（以及一般對話）中等待批准的工具呼叫與 `ask_user` 提問。 |

建議做法：先為每個角色建立一個專案（例如「研究」專案啟用 web_search、知識庫；「寫作」專案寫好文風指示），再在主控臺建立對應的 Agent。

## 任務分發

- **手動派發**：任務分頁 →「派發任務」，選 Agent、填標題與完整自足的內容（Agent 看不到你其他的對話）。
- **相依任務**：勾選「等這些任務完成後再開始」，前置任務的結果會附在提示詞裡交給它；任一前置任務失敗或取消時，它會標成失敗。
- **同時執行數**：每個 Agent 預設一次只跑一個任務（可調 1–10），其餘排隊；優先序大的先跑。
- **取消／重試／刪除**：取消會停止執行中的 run；失敗或取消的任務可重試（建立一個新任務）。
- **Agent 互相派工**：主控臺有啟用中的 Agent 時，每個對話都會多出三個工具：
  - `agent_list`（讀取）：列出 Agent 名稱與角色。
  - `agent_delegate`（寫入，受權限模式管控）：一次派發最多 10 個任務，`after` 可指定同批中要先完成的任務。整批結束後，結果會以「【主控臺回報】」新訊息送回發起的對話，讓它接著整理回覆——所以派發後可以直接結束那一輪。
  - `agent_tasks`（讀取）：查詢這個對話派出去的任務狀態與結果。
  派工最多 3 層（任務再派任務再派任務），避免無限遞迴。

與既有的 `subagent` 工具不同：`subagent` 是同步、唯讀、同一個模型、最多 8 步；主控臺任務是非同步、持久化的，以目標 Agent 自己的完整設定執行，需要批准時會等待你批准。

## 群組對話

建立群組時選成員（順序即預設發言順序）、發言模式與「每則訊息最多幾次 Agent 發言」。

| 模式 | 你發訊息時誰回覆 |
|---|---|
| @點名 | 被 @ 的成員依出現順序回覆；沒有點名時全員依序回覆 |
| 輪流 | 全員依序回覆（被 @ 的排在最前面） |
| 主持人 | 由輔助模型（設定 → 記憶 的輔助模型，否則用全域預設模型）根據對話決定下一位，或判斷已回答完畢而結束 |

- Agent 在回覆中 `@其他成員` 會把對方加入佇列，讓它接手；回覆只有 `PASS` 時不貼到群組。
- 「每輪發言上限」計算的是一則你的訊息之後所有 Agent 的發言次數，防止 Agent 互相點名無限循環。
- 每位成員只會收到它上次發言後的新訊息（第一次最多最近 30 則），自己的歷史保留在它的私有執行緒中；訊息旁的「過程」連結可看它用了哪些工具。私有執行緒不會出現在側邊欄的對話清單。
- 本輪進行中再發訊息，會改以新訊息重新排定發言（正在回覆的 Agent 會先說完）；「停止」會結束本輪並停止正在回覆的 Agent。

## 遠端 Agent（A2A）

遠端 Agent 走開放標準 **A2A（Agent2Agent）協定**，不是 EdgeMind 專用介面：任何發布 Agent Card、支援 A2A 1.0 或 0.3（JSON-RPC 或 HTTP+JSON）的 agent 都能加進主控臺，另一個 EdgeMind 部署也是用同一個協定。用法和本機 Agent 一樣：派發任務、相依任務、加入群組、批准收件匣。

1. 取得對方的網址與憑證。對方是 EdgeMind：在對方的 設定 → A2A 開啟 A2A，產生一個 `em_…` token。其他 agent：依它的文件取得 token 或 API key（不需要認證的 agent 可留空）。
2. 主控臺 → Agent → 新增 Agent → 類型選「遠端」，協定選「自動」或「A2A」，填對方網址（網站網址或 Agent Card 網址皆可），按「讀取」看對方的名稱、協定版本、認證方式與 skills，填憑證、選 skill（選填）後儲存。
3. 儲存時會讀 Agent Card（`/.well-known/agent-card.json`，找不到再試網址根目錄與舊版的 `agent.json`），依卡片的順序選第一個我們支援的介面，再用一次不會產生任何副作用的 `GetTask` 驗證憑證。
4. 憑證以 AES-256-GCM 加密存放（AAD `agent:{id}:token`），介面只顯示前後幾碼；備份時與其他密鑰一樣以備份密碼重新加密。

細節：

- **認證**：依卡片的 `securitySchemes` 自動決定：HTTP Bearer、API Key（header 或 query）、OAuth／OpenID（貼上 access token，以 Bearer 送出，過期需更新）。mTLS 不支援。
- **任務**：一個主控臺任務就是一個 A2A task。主控臺送 `SendMessage` 時要求立即回傳（1.0 `returnImmediately: true`、0.3 `blocking: false`），再用 `GetTask` 輪詢；結果取自 artifacts，沒有就用狀態訊息或最後一則 agent 訊息。對方直接回 Message（不建 task）也可以。
- **群組**：每個遠端成員在群組中沿用同一個 `contextId`；對方不接受舊的 contextId 時會改開新的。
- **skill**：A2A 沒有標準的「指定 skill」欄位，主控臺把選的 skill 放在訊息 metadata 的 `skillId`（同時附 `skill`）；對方不認得就由它自己決定。
- **input-required／auth-required**：會出現在批准收件匣。對方是 EdgeMind（宣告了 approvals 擴充）時顯示成一般的工具批准，可「本次允許／一直允許／拒絕」；其他 agent 顯示成提問，回覆會以同一個 task 的訊息送回。
- **延遲**：主控臺沒有使用串流或推送通知，以輪詢更新：排程 tick 與開著的主控臺頁面都會推進，遠端任務的結束最多延遲到下一次 tick（Netlify 排程函式每 15 分鐘，頁面開著時約數秒）。
- **花費**：記在對方那邊，不計入這邊的 Agent 卡片。
- **網址**：必須是 `https://`（本機開發可用 `http://localhost`）。

這個部署本身也可以被其他 A2A 用戶端使用，見 [docs/a2a.md](a2a.md)。

### 兩種協定

遠端 Agent 可以用兩種協定連線，每個 Agent 各自記錄：

- **A2A**（建議）：任何 A2A agent，包括開啟了 A2A 的 EdgeMind。
- **EdgeMind Agent API**（舊版）：只適用於另一個 EdgeMind 部署（`/api/agent-api/v1`），對方不必開啟 A2A（Agent API 預設開啟）。可指定「對方的專案 ID」，遠端任務會在那個專案裡執行。

新增時協定選「自動」：先讀對方的 Agent Card，讀不到（例如對方沒開 A2A）再試 EdgeMind Agent API，記下偵測到的協定。升級前建立的遠端 Agent 都是 EdgeMind Agent API，會繼續走舊 API，不會自動改成 A2A；要改用 A2A，請在對方開啟 A2A 後編輯 Agent 把協定切換成「A2A」（切換時會重新驗證）。兩種協定用的是同一個 `em_…` token。

### EdgeMind Agent API（舊版）

所有請求帶 `Authorization: Bearer em_…`，不需要 Cookie 或 CSRF。對方在 設定 → A2A 關閉「啟用 EdgeMind Agent API」時一律回 404。

| 方法與路徑 | 說明 |
|---|---|
| `GET /api/agent-api/v1/info` | 版本與專案清單（驗證 token 用） |
| `POST /api/agent-api/v1/runs` | `{ prompt, title?, projectId?, conversationId? }` 開新對話或接續 API 對話，背景執行；對話仍在執行時回 409 |
| `GET /api/agent-api/v1/runs/:id` | `{ status, finalText, error, pendingApprovals }` |
| `POST /api/agent-api/v1/runs/:id/stop` | 停止 |
| `GET /api/agent-api/v1/approvals` | API 對話中等待批准的工具呼叫與提問 |
| `POST /api/agent-api/v1/runs/:id/approvals` | `{ toolCallId, decision }` 或 `{ toolCallId, answer }` |

安全範圍：只能存取 token 開啟的對話（`conversations.origin` 為 `agent-api` 或 `a2a`），無法讀取或插話到擁有者的其他對話。Token 管理：`GET/POST /api/settings/agent-api/tokens`、`DELETE /api/settings/agent-api/tokens/:id`（`/api/settings/a2a/tokens` 的別名）。主控臺代為回覆遠端項目：`POST /api/console/remote-approvals`；讀取 Agent Card 預覽：`POST /api/console/a2a/discover`。

## 批准與花費

- 任務與群組發言都在背景執行；遇到需要批准的工具時停在「等待批准」，總覽的批准收件匣可直接「本次允許／此對話一直允許／拒絕」或回答提問，執行會自動繼續。一般對話中的待批准項目也會列出，但需要到該對話處理。
- 想讓 Agent 完全無人值守，可把 Agent 的權限模式設為「全部權限」（受其步數／Token／花費上限保護）。
- 每次呼叫模型前都會檢查全域的每日／每月花費上限；總覽的 Agent 卡片顯示該 Agent 今天的花費（其任務與群組發言）。

## 運作方式（Serverless）

Serverless 沒有常駐程序，所以任務與群組都是資料庫裡可續跑的狀態機，由 `advance()` 推進：

1. 任何 run 結束時（完成或失敗）立即推進；
2. 每次排程 tick 走到資料庫時推進（有進行中的主控臺工作時，排程提示會讓 tick 一定連線資料庫）；
3. 主控臺頁面開著時，輪詢也會推進。

每一步都用短租約（`FOR UPDATE SKIP LOCKED`）領取資料列，多個請求同時推進也不會重複啟動任務或發言；某個請求中途死掉，只會延遲到租約過期。

## API

| 方法與路徑 | 說明 |
|---|---|
| `GET /api/console/overview` | Agent 卡片、批准收件匣、最近活動、統計 |
| `POST /api/console/advance` | 立即推進任務與群組 |
| `GET/POST /api/agents`、`PATCH/DELETE /api/agents/:id` | Agent 管理 |
| `GET /api/agent-tasks?status=&agentId=`、`POST /api/agent-tasks` | 任務清單／派發（`agentId`、`title`、`prompt`、`dependsOn`、`priority`） |
| `POST /api/agent-tasks/:id/cancel`、`/retry`、`DELETE /api/agent-tasks/:id` | 取消／重試／刪除 |
| `GET/POST /api/groups`、`GET/PATCH/DELETE /api/groups/:id` | 群組管理與狀態（訊息、本輪佇列） |
| `POST /api/groups/:id/messages`、`POST /api/groups/:id/stop` | 發訊息／停止本輪 |

批准沿用既有的 `POST /api/runs/:id/approvals` 與 `/answers`。

## 備份

Agent（含加密的遠端憑證與讀到的 Agent Card 摘要）、任務、群組、群組訊息與各 Agent 的群組執行緒對應都包含在備份中；進行中的群組輪次（`group_turns`）屬於執行狀態，不備份。A2A 存取 token 只存雜湊，不備份，還原後請重新產生（A2A 伺服器設定會一併還原）。

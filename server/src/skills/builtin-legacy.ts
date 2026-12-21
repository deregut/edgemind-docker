/**
 * The zh-TW texts of the built-in skills as shipped before they became English-only (docs/i18n.md → Skills).
 * Databases seeded by those versions still hold these exact texts (rows and S3 files are never rewritten); at read
 * time `englishBuiltin*` in ./builtin.ts serves the English version instead whenever a stored file / description is
 * byte-identical to one of these. Never edit them: they must stay exactly what was installed.
 */
export const LEGACY_ZH_E2B_SKILL_MD = `---
name: e2b-sandbox
description: 在 E2B 雲端沙盒（完整 Linux + Python/JS/Bash，可上網、可 pip install）執行程式碼或指令。需要真正的 Python 環境、背景模式下要跑 Python、或 code_run 的限制不夠用時使用。透過 http_request + 密鑰 E2B_API_KEY 呼叫 E2B REST API。
---

# E2B 雲端沙盒

用 \`http_request\` 呼叫 E2B 的 REST API：建立沙盒 → 執行程式／指令 → 上傳／下載檔案 → **一定要刪除沙盒**。
完整端點與回應格式見 \`references/api.md\`（英文，可用 skill_load 指定 path 讀取）。

## 前置條件（請使用者在「設定 → 密鑰」完成）
- 新增密鑰 \`E2B_API_KEY\`（E2B Console → API Keys 取得），允許網域填 \`api.e2b.app\`（只有建立／刪除沙盒會用到 API Key；
  執行程式與上傳／下載檔案走 \`sandbox.e2b.app\`，用的是建立沙盒時拿到的 envdAccessToken，不需要密鑰）。
- 判斷方式只看系統提示的「密鑰」段落：
  - 列出 E2B_API_KEY 且寫「已設定，可以使用」並包含 api.e2b.app → 密鑰已就緒，直接照下面流程呼叫 http_request。你看不到真值是正常的，不要因此說「讀不到密鑰」。
  - 列出 E2B_API_KEY 但「尚未設定允許網域」或允許網域不含 api.e2b.app → 請使用者到「設定 → 密鑰」編輯它，允許網域填 \`api.e2b.app\`（或 \`*.e2b.app\`；只填 \`e2b.app\` 不包含子網域）。
  - 段落寫「目前無法使用 http_request」→ 照段落寫的原因與解法告訴使用者（例如唯讀（Plan）模式、專案停用了 http_request）。
  - 完全沒有 E2B_API_KEY → 請使用者新增。不要猜測原因（例如「同步中」），也不要要求使用者在對話中貼出金鑰。
- 密鑰不是環境變數：不要用 code_run 或 os.environ 讀取 E2B_API_KEY，也不要嘗試 E2B 的 Python SDK；一律用 http_request 搭配 \`{{secret:E2B_API_KEY}}\`。
- 費用：免費 Hobby 方案是**一次性** 100 美元額度、不需信用卡；額度用完帳號會被停用（不會自動扣款）。沙盒按執行秒數計費，所以用完立刻刪除。

## 流程
1. **建立沙盒**：\`POST https://api.e2b.app/v2/sandboxes\`，標頭 \`X-API-Key: {{secret:E2B_API_KEY}}\`，
   body \`{"templateID": "code-interpreter-v1", "timeout": 300}\`（timeout 是存活秒數，夠用就好）。
   使用者若指定了自訂模板（在對話、專案指示或記憶中，例如 \`code-interpreter-node26\`），templateID 改用該名稱。
   回應（201）記下 \`sandboxID\`、\`envdAccessToken\`、\`trafficAccessToken\`（可能是 null）、\`domain\`。
2. **執行程式碼**（code-interpreter，Jupyter 核心，狀態會保留在同一個沙盒）：
   \`POST https://sandbox.e2b.app/execute\`，標頭：
   - \`E2b-Sandbox-Id: <sandboxID>\`、\`E2b-Sandbox-Port: 49999\`
   - \`X-Access-Token: <envdAccessToken>\`；若 trafficAccessToken 不是 null 再加 \`E2B-Traffic-Access-Token: <trafficAccessToken>\`
   - body \`{"code": "print(1+1)", "language": "python"}\`；language 可用 \`python\`、\`js\`、\`ts\`、\`r\`、\`java\`、\`bash\`（跑 shell 指令用 bash）。
   回應是 NDJSON（每行一個 JSON）：\`stdout\` / \`stderr\`（text）、\`result\`（text、png、html…）、\`error\`（name、value、traceback）。
3. **上傳專案檔到沙盒**：\`POST https://sandbox.e2b.app/files?path=/home/user/data.csv\`，標頭同上但 \`E2b-Sandbox-Port: 49983\`、
   \`Content-Type: application/octet-stream\`，並用 http_request 的 \`bodyFromFile: "data.csv"\`（專案檔路徑）。
4. **下載沙盒檔案到專案**：\`GET https://sandbox.e2b.app/files?path=/home/user/out.png\`（Port 49983），用 \`saveResponseTo: "outputs/out.png"\`。
5. **刪除沙盒（必做）**：\`DELETE https://api.e2b.app/sandboxes/<sandboxID>\`，標頭 \`X-API-Key: {{secret:E2B_API_KEY}}\`，成功為 204。
   即使中途出錯也要刪除；忘記時沙盒會在 timeout 秒後自動結束，但期間持續計費。

## 需要新版 Node.js 時
預設映像的 Node 版本較舊。需要較新的 Node／npm（例如跑 Vite、Next.js、新語法或要求 Node ≥ 20 的套件）時：
1. 先用 bash 執行 \`node -v\` 看版本；已符合就直接用。
2. 不符合時，在同一個沙盒用 bash 安裝到家目錄（約 10～30 秒，不需要 sudo；\`V\` 是主版本號，預設用目前 LTS 26）：
   \`\`\`bash
   V=26; D=$HOME/.node; mkdir -p $D; A=$(uname -m | sed 's/x86_64/x64/;s/aarch64/arm64/'); F=$(curl -fsSL https://nodejs.org/dist/latest-v$V.x/SHASUMS256.txt | grep -o "node-v[0-9.]*-linux-$A.tar.gz" | head -1); curl -fsSL https://nodejs.org/dist/latest-v$V.x/$F | tar -xz -C $D --strip-components=1 && export PATH=$D/bin:$PATH && node -v && npm -v
   \`\`\`
3. 之後每次 bash 呼叫都以 \`export PATH=$HOME/.node/bin:$PATH;\` 開頭，再跑 \`node\`、\`npm\`、\`npx\`。用 bash 執行 Node 程式（\`node app.js\`），
   不要用 \`"language": "js"\`（那是沙盒內建的 JS 核心，不會用到新裝的 Node）。
4. 常常需要新版 Node 時，建議使用者建一個自訂模板，省去每次安裝：做法見 \`references/node-template.md\`。

## 注意
- 圖表不要讓 NDJSON 夾帶大張 base64 PNG（回應會被截斷）：在程式中 \`plt.savefig('/home/user/out.png')\`，再用步驟 4 下載。
- 長輸出：程式中寫到檔案再下載，或 http_request 加 \`saveResponseTo\` 把整個回應存成專案檔後用 file_read 分段讀。
- 沙盒可以上網、可 \`pip install\`（在 python 中用 \`!pip install 套件\` 或 bash 的 \`pip install\`）。
- envdAccessToken 只對這個沙盒有效、刪除後失效；E2B_API_KEY 的真值你看不到，也不要嘗試輸出它。
- 若 \`sandbox.e2b.app\` 路由失敗，可改用直連網址 \`https://49999-<sandboxID>.e2b.app/execute\`（檔案用 49983）。
`;

export const LEGACY_ZH_E2B_NODE_TEMPLATE_MD = `# 自訂 E2B 模板：預裝新版 Node.js

建一次模板，之後建立沙盒時把 templateID 換成模板名稱，Node 就已經是新版，不必每次安裝。
模板在 E2B 雲端建置，本機只需要 Node.js 18+，不需要 Docker。

## 1. 準備（在你自己的電腦）
\`\`\`bash
mkdir e2b-node-template && cd e2b-node-template
npm init -y && npm install e2b dotenv
echo "E2B_API_KEY=e2b_你的金鑰" > .env
\`\`\`

## 2. 建立 build.mjs
\`\`\`js
import "dotenv/config";
import { Template, defaultBuildLogger } from "e2b";

const NODE_MAJOR = 26; // 想要的 Node 主版本

const template = Template()
  .fromTemplate("code-interpreter-v1") // 保留 Python／Jupyter 等原本功能
  .runCmd(
    [
      \`F=$(curl -fsSL https://nodejs.org/dist/latest-v\${NODE_MAJOR}.x/SHASUMS256.txt | grep -o "node-v[0-9.]*-linux-x64.tar.gz" | head -1) && curl -fsSL https://nodejs.org/dist/latest-v\${NODE_MAJOR}.x/$F | tar -xz -C /usr/local --strip-components=1\`,
      "node -v && npm -v",
    ],
    { user: "root" },
  );

await Template.build(template, \`code-interpreter-node\${NODE_MAJOR}\`, {
  cpuCount: 2,
  memoryMB: 2048,
  onBuildLogs: defaultBuildLogger(),
});
\`\`\`

## 3. 建置
\`\`\`bash
node build.mjs
\`\`\`
看到建置成功與 node 版本號即可（幾分鐘）。

## 4. 在 EdgeMind 使用
在專案指示或對話中寫明：「E2B 沙盒一律使用模板 code-interpreter-node26」。
模型建立沙盒時就會用 \`{"templateID": "code-interpreter-node26", ...}\`，不需要編輯這個 Skill。
`;

export const LEGACY_ZH_RUNNER_SKILL_MD = `---
name: self-hosted-runner
description: 透過使用者自架的 Piston 或 Judge0 程式執行服務跑多種語言（C/C++/Java/Go/Rust/Python…）的程式碼，取得 stdout/stderr/結束碼。使用者已自架並在密鑰設定 PISTON_URL 或 JUDGE0_URL 時使用。
---

# 自架程式執行器（Piston / Judge0）

用 \`http_request\` 呼叫使用者**自己架設**的執行服務。公開的 emkc.org Piston API 自 2026-02-15 起改為白名單制，一般人無法使用，所以必須自架
（Piston：\`docker run ghcr.io/engineer-man/piston\`；Judge0：官方 docker-compose）。服務必須能從網際網路連到（內網位址會被 SSRF 防護封鎖）。

## 前置條件（「設定 → 密鑰」）
- Piston：密鑰 \`PISTON_URL\` = 基底網址（例如 \`https://piston.example.com\`，不含結尾斜線），允許網域填該主機；若前面有反向代理驗證，另存 \`PISTON_KEY\`。
- Judge0：密鑰 \`JUDGE0_URL\`（例如 \`https://judge0.example.com\`），允許網域填該主機；有設定 \`AUTHN_TOKEN\` 時另存 \`JUDGE0_KEY\`。
- 網址當密鑰存放時，請把 \`{{secret:PISTON_URL}}\` 放在 url 的最開頭（伺服器會原樣替換並檢查允許網域）。
- 系統提示「密鑰」段落沒有對應名稱時，先請使用者設定，不要猜網址。

## Piston（v2 API）
- 列出可用語言／版本：\`GET {{secret:PISTON_URL}}/api/v2/runtimes\` → \`[{"language","version","aliases":[...]}]\`
- 執行：\`POST {{secret:PISTON_URL}}/api/v2/execute\`，JSON body：
  \`\`\`json
  {"language": "python", "version": "*", "files": [{"name": "main.py", "content": "print(input())"}],
   "stdin": "hello", "args": [], "compile_timeout": 10000, "run_timeout": 3000,
   "compile_memory_limit": -1, "run_memory_limit": -1}
  \`\`\`
  \`version\` 可用 \`"*"\`（最新）或 runtimes 列出的版本；多個檔案時第一個是進入點。
  回應：\`{"language","version","run":{"stdout","stderr","output","code","signal"},"compile":{...}}\`（編譯型語言才有 compile）。
- 有代理驗證時加標頭，例如 \`Authorization: Bearer {{secret:PISTON_KEY}}\`（依你的代理設定）。

## Judge0（CE / 自架）
- 列出語言：\`GET {{secret:JUDGE0_URL}}/languages\` → \`[{"id","name"}]\`（常見：71 Python 3、63 JavaScript (Node.js)、54 C++ (GCC)、62 Java、60 Go、73 Rust；以實際列表為準）。
- 同步執行：\`POST {{secret:JUDGE0_URL}}/submissions?base64_encoded=false&wait=true\`，JSON body：
  \`{"source_code": "print(input())", "language_id": 71, "stdin": "hello", "cpu_time_limit": 5, "memory_limit": 128000}\`
  驗證：標頭 \`X-Auth-Token: {{secret:JUDGE0_KEY}}\`（Judge0 預設的驗證標頭名稱；自架時可能改過）。
  回應：\`{"stdout","stderr","compile_output","message","status":{"id","description"},"time","memory","token"}\`；status.id 3 = Accepted，6 = 編譯錯誤，5 = 逾時，11 = 執行錯誤。
- 伺服器停用 wait=true 時：先 \`POST /submissions?base64_encoded=false\` 取得 \`token\`，再 \`GET /submissions/{token}?base64_encoded=false\` 直到 status.id ≥ 3。
- 原始碼含非 UTF-8 或特殊字元時改用 \`base64_encoded=true\`（source_code / stdin 傳 base64，回應也是 base64）。

## 注意
- 回應最多顯示 20,000 字元；大量輸出請在程式內只印摘要，或用 http_request 的 \`saveResponseTo\` 存成專案檔。
- 不要把使用者的機密資料送到未知的執行服務；只用使用者自己設定的網址。
`;

export const LEGACY_ZH_VERCEL_SKILL_MD = `---
name: vercel-sandbox
description: 在 Vercel Sandbox（隔離的 Linux microVM，預設映像含 Node.js LTS 與 Python 3.14，可上網、可 npm/pip install）執行指令或程式。需要真正的 Linux／Node／Python 環境、或 code_run 的限制不夠用、而使用者有 Vercel 帳號時使用。透過 http_request + 密鑰 VERCEL_TOKEN／VERCEL_TEAM_ID／VERCEL_PROJECT_ID 呼叫 Vercel REST API；EdgeMind 部署在 Netlify、Cloudflare 或 Vercel 都能用。
---

# Vercel Sandbox

用 \`http_request\` 呼叫 Vercel REST API（\`https://api.vercel.com\`）：建立沙盒 → 執行指令 → 讀寫檔案 → **一定要刪除沙盒**。
完整端點與回應格式見 \`references/api.md\`（英文，可用 skill_load 指定 path 讀取）。

## 前置條件（請使用者在「設定 → 密鑰」完成，三個的允許網域都填 \`api.vercel.com\`）
- \`VERCEL_TOKEN\`：Vercel → Account Settings → Tokens 建立，Scope 選沙盒所在的團隊（Hobby 個人帳號也有自己的團隊）。
- \`VERCEL_TEAM_ID\`：Team Settings → General 的 Team ID（\`team_\` 開頭）。
- \`VERCEL_PROJECT_ID\`：任一 Vercel 專案的 Project Settings → General 的 Project ID（\`prj_\` 開頭）；沙盒會掛在這個專案下計費與列出，用 EdgeMind 自己的專案或另建空專案都可以。
- 就算 EdgeMind 部署在 Vercel，平台自動提供的 OIDC 權杖也到不了 Skill；一律用上面三個密鑰。
- 判斷方式只看系統提示的「密鑰」段落：
  - 三個都列出且寫「已設定，可以使用」並包含 api.vercel.com → 直接照下面流程呼叫 http_request。你看不到真值是正常的，不要因此說「讀不到密鑰」。
  - 有列出但「尚未設定允許網域」或不含 api.vercel.com → 請使用者到「設定 → 密鑰」編輯，允許網域填 \`api.vercel.com\`（只填 \`vercel.com\` 不包含子網域）。
  - 段落寫「目前無法使用 http_request」→ 照段落寫的原因與解法告訴使用者（例如唯讀（Plan）模式、專案停用了 http_request）。
  - 缺少任何一個 → 請使用者新增缺的那個。不要猜測原因，也不要要求使用者在對話中貼出權杖。
- 密鑰不是環境變數：不要用 code_run 讀取，也不要嘗試 \`@vercel/sandbox\` SDK 或 Vercel CLI；一律用 http_request 搭配 \`{{secret:...}}\`。
- 費用：Hobby 方案每月免費額度（5 小時 Active CPU、420 GB-hours 記憶體、5,000 次建立），用完會暫停建立沙盒、**不會扣款**；單次 session 最長 45 分鐘。Pro 方案從每月 20 美元額度扣，超過按用量計費。記憶體按存活時間計費，所以用完立刻刪除。

## 每個請求都要帶
- 標頭 \`Authorization: Bearer {{secret:VERCEL_TOKEN}}\`
- 查詢參數 \`teamId={{secret:VERCEL_TEAM_ID}}\`（用 http_request 的 \`query\`）

## 流程
1. **建立沙盒**：\`POST https://api.vercel.com/v3/sandboxes\`，body：
   \`{"projectId": "{{secret:VERCEL_PROJECT_ID}}", "name": "edgemind-<隨機 6 碼>", "persistent": false, "timeout": 600000, "resources": {"vcpus": 2}}\`
   - \`timeout\` 單位是**毫秒**（600000 = 10 分鐘），夠用就好；\`persistent: false\` 讓它停止時不留快照（快照另外計費）。
   - 不帶 \`image\` 就是預設 universal 映像（Node.js LTS、Python 3.14、git 與常用工具）。
   - 回應記下 \`sandbox.name\`（刪除用）與 \`session.id\`（之後的 \`<sessionId>\`）；工作目錄是 \`session.cwd\`（通常 \`/vercel/sandbox\`）。
2. **執行指令**：\`POST https://api.vercel.com/v2/sandboxes/sessions/<sessionId>/cmd\`，http_request 設 \`timeoutSec: 60\`，body：
   \`{"command": "bash", "args": ["-lc", "python3 -c 'print(1+1)'"], "wait": true, "logs": true, "timeout": 55000}\`
   - 一律用 \`bash -lc "<整段指令>"\`，管線、重導、\`&&\` 才會生效；\`timeout\` 是指令上限（毫秒）。
   - 回應是 NDJSON（每行一個 JSON）：第一行 \`{"command":{"id",...,"exitCode":null}}\`，中間 \`{"stream":"stdout"|"stderr","data":"..."}\`，最後一行 \`{"command":{...,"exitCode":0}}\`。exitCode 不是 0 就是失敗，看 stderr。
   - 要 root（例如安裝系統套件）時 body 加 \`"sudo": true\`。\`pip install\`、\`npm install\` 不需要。
3. **寫檔到沙盒**：
   - 文字檔（程式碼、設定）：用步驟 2 的 bash heredoc，例如 args \`["-lc", "cat > main.py <<'EOF'\\nprint('hi')\\nEOF"]\`。
   - 專案裡的 \`.tar.gz\` 壓縮檔：\`POST https://api.vercel.com/v2/sandboxes/sessions/<sessionId>/fs/write\`，標頭加 \`Content-Type: application/gzip\`（可再加 \`x-cwd: /vercel/sandbox/目錄\`），用 \`bodyFromFile: "檔案.tar.gz"\`，會解壓到工作目錄。這個端點只收 tar.gz。
   - 其他二進位檔：讓沙盒自己 \`curl -L -o 檔名 <公開網址>\` 下載。
4. **下載沙盒檔案到專案**：\`POST https://api.vercel.com/v2/sandboxes/sessions/<sessionId>/fs/read\`，body \`{"path": "/vercel/sandbox/out.png"}\`，用 \`saveResponseTo: "outputs/out.png"\`（上限 10 MB）。
5. **刪除沙盒（必做）**：\`DELETE https://api.vercel.com/v2/sandboxes/<sandbox.name>\`，query 帶 \`teamId\`、\`projectId={{secret:VERCEL_PROJECT_ID}}\`、\`deleteOrphanSnapshots=true\`，成功為 200。
   即使中途出錯也要刪除；忘記時沙盒會在 timeout 後自動停止，但期間持續計費。

## 超過 60 秒的指令
http_request 最多等 60 秒。較久的工作（安裝大型套件、建置、測試）改成：
1. 先延長沙盒存活：\`POST .../sessions/<sessionId>/extend-timeout\` body \`{"duration": 600000}\`（毫秒）。
2. 背景執行並把輸出寫到檔案：body \`{"command": "bash", "args": ["-lc", "npm ci > /tmp/job.log 2>&1"], "timeout": 1800000}\`（**不帶 wait**），回應的 \`command.id\` 記為 \`<cmdId>\`。
3. 等待完成：\`GET .../sessions/<sessionId>/cmd/<cmdId>\`，query 加 \`wait=true\`，\`timeoutSec: 60\`；逾時就再呼叫一次，直到回應的 \`command.exitCode\` 不是 null。
4. 看輸出：用步驟 2 執行 \`tail -n 100 /tmp/job.log\`，或用步驟 4 下載整個 log。

## 注意
- 長輸出：指令中寫到檔案再下載，或 http_request 加 \`saveResponseTo\` 把整個回應存成專案檔後用 file_read 分段讀。
- 圖表等二進位結果不要印到 stdout：存成檔案再用步驟 4 下載。
- 同一個 session 內檔案與已安裝的套件會保留，多個步驟共用一個沙盒，全部做完再刪除。
- 回應中的 Team ID、Project ID 會被遮罩成 *** 是正常的；權杖的真值你看不到，也不要嘗試輸出它。
- 401／403：權杖錯誤、過期或 Scope 不是該團隊；404：sessionId 或沙盒名稱錯誤、或沙盒已停止；429：超過頻率限制，稍等再試。
`;


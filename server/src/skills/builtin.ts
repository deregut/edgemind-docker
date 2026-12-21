/**
 * Bundled skills (M11a), installed into the M8 skill store on first use (source "builtin"). The user can disable,
 * edit (source becomes "editor" → never overwritten again) or delete them (remembered, not re-installed).
 * A version bump re-installs a skill only while it is still untouched (source "builtin").
 *
 * Built-in skills are English only, whatever the UI language (docs/i18n.md → Skills). Databases seeded before that
 * still hold the zh-TW texts (./builtin-legacy.ts); rows and files are never rewritten, but a stored description or
 * file that is byte-identical to the old shipped zh-TW text is served in English (`servedSkill`, `servedSkillFile`).
 */
import type { Database } from "../db/client";
import { getSetting, setSetting } from "../lib/settings";
import { parseSkillMd } from "./frontmatter";
import { SKILL_MD, SkillStore, type SkillRow } from "./store";
import { LEGACY_ZH_E2B_NODE_TEMPLATE_MD, LEGACY_ZH_E2B_SKILL_MD, LEGACY_ZH_RUNNER_SKILL_MD, LEGACY_ZH_VERCEL_SKILL_MD } from "./builtin-legacy";

interface BuiltinSkill {
  name: string;
  version: number;
  files: Record<string, string>;
}

const E2B_SKILL_MD = `---
name: e2b-sandbox
description: Run code or commands in an E2B cloud sandbox (full Linux + Python/JS/Bash, internet access, pip install). Use it when you need a real Python environment, need to run Python in background mode, or the limits of code_run aren't enough. Calls the E2B REST API via http_request + the secret E2B_API_KEY.
---

# E2B Cloud Sandbox

Call the E2B REST API with \`http_request\`: create a sandbox → run code / commands → upload / download files → **always delete the sandbox**.
For the full endpoints and response formats see \`references/api.md\` (read it with skill_load and a path).

## Prerequisites (the user sets these up in "Settings → Secrets")
- Add the secret \`E2B_API_KEY\` (from E2B Console → API Keys) with the allowed domain \`api.e2b.app\` (only creating / deleting sandboxes uses the API key;
  running code and uploading / downloading files go through \`sandbox.e2b.app\` with the envdAccessToken returned when the sandbox is created, so no secret is needed there).
- Decide only from the "Secrets" section of the system prompt:
  - E2B_API_KEY is listed as set up and ready to use, and it can be sent to api.e2b.app → the secret is ready; call http_request as described below. Not seeing the real value is normal; don't say you "can't read the secret" because of it.
  - E2B_API_KEY is listed but no allowed domains are set yet, or its allowed domains don't include api.e2b.app → ask the user to edit it in "Settings → Secrets" and set the allowed domain to \`api.e2b.app\` (or \`*.e2b.app\`; plain \`e2b.app\` does not cover subdomains).
  - The section says http_request can't be used right now → tell the user the reason and the fix the section gives (for example read-only (Plan) mode, or http_request disabled for the project).
  - There is no E2B_API_KEY at all → ask the user to add it. Don't guess a reason (such as "still syncing"), and don't ask the user to paste the key into the conversation.
- Secrets are not environment variables: don't read E2B_API_KEY with code_run or os.environ, and don't try the E2B Python SDK; always use http_request with \`{{secret:E2B_API_KEY}}\`.
- Cost: the free Hobby plan is a **one-time** $100 credit with no credit card; when the credit runs out the account is blocked (nothing is charged automatically). Sandboxes are billed per second of runtime, so delete them as soon as you're done.

## Workflow
1. **Create a sandbox**: \`POST https://api.e2b.app/v2/sandboxes\` with header \`X-API-Key: {{secret:E2B_API_KEY}}\`,
   body \`{"templateID": "code-interpreter-v1", "timeout": 300}\` (timeout is the lifetime in seconds; keep it just long enough).
   If the user named a custom template (in the conversation, the project instructions or memory, e.g. \`code-interpreter-node26\`), use that name as templateID.
   From the response (201) keep \`sandboxID\`, \`envdAccessToken\`, \`trafficAccessToken\` (may be null) and \`domain\`.
2. **Run code** (code-interpreter, a Jupyter kernel; state persists within the same sandbox):
   \`POST https://sandbox.e2b.app/execute\` with headers:
   - \`E2b-Sandbox-Id: <sandboxID>\`, \`E2b-Sandbox-Port: 49999\`
   - \`X-Access-Token: <envdAccessToken>\`; if trafficAccessToken is not null, also \`E2B-Traffic-Access-Token: <trafficAccessToken>\`
   - body \`{"code": "print(1+1)", "language": "python"}\`; language can be \`python\`, \`js\`, \`ts\`, \`r\`, \`java\` or \`bash\` (use bash for shell commands).
   The response is NDJSON (one JSON object per line): \`stdout\` / \`stderr\` (text), \`result\` (text, png, html…), \`error\` (name, value, traceback).
3. **Upload a project file to the sandbox**: \`POST https://sandbox.e2b.app/files?path=/home/user/data.csv\`, same headers but \`E2b-Sandbox-Port: 49983\` and
   \`Content-Type: application/octet-stream\`, using http_request's \`bodyFromFile: "data.csv"\` (the project file path).
4. **Download a sandbox file into the project**: \`GET https://sandbox.e2b.app/files?path=/home/user/out.png\` (port 49983) with \`saveResponseTo: "outputs/out.png"\`.
5. **Delete the sandbox (required)**: \`DELETE https://api.e2b.app/sandboxes/<sandboxID>\` with header \`X-API-Key: {{secret:E2B_API_KEY}}\`; success is 204.
   Delete it even if something failed midway; a forgotten sandbox ends on its own after the timeout, but it keeps billing until then.

## When you need a newer Node.js
The default image ships an older Node. When you need a newer Node / npm (for example to run Vite or Next.js, newer syntax, or packages that require Node ≥ 20):
1. First run \`node -v\` with bash; if the version is good enough, just use it.
2. Otherwise install it into the home directory in the same sandbox with bash (about 10–30 seconds, no sudo needed; \`V\` is the major version, by default the current LTS 26):
   \`\`\`bash
   V=26; D=$HOME/.node; mkdir -p $D; A=$(uname -m | sed 's/x86_64/x64/;s/aarch64/arm64/'); F=$(curl -fsSL https://nodejs.org/dist/latest-v$V.x/SHASUMS256.txt | grep -o "node-v[0-9.]*-linux-$A.tar.gz" | head -1); curl -fsSL https://nodejs.org/dist/latest-v$V.x/$F | tar -xz -C $D --strip-components=1 && export PATH=$D/bin:$PATH && node -v && npm -v
   \`\`\`
3. Start every later bash call with \`export PATH=$HOME/.node/bin:$PATH;\` before running \`node\`, \`npm\` or \`npx\`. Run Node programs with bash (\`node app.js\`),
   not with \`"language": "js"\` (that is the sandbox's built-in JS kernel, which doesn't use the newly installed Node).
4. If the user often needs a newer Node, suggest building a custom template so it doesn't have to be installed every time: see \`references/node-template.md\`.

## Notes
- Don't let charts come back as large base64 PNGs inside the NDJSON (the response gets truncated): call \`plt.savefig('/home/user/out.png')\` in the code and download it with step 4.
- Long output: write it to a file in the code and download it, or add \`saveResponseTo\` to http_request to save the whole response as a project file and read it in chunks with file_read.
- The sandbox has internet access and can \`pip install\` (\`!pip install package\` in python, or \`pip install\` in bash).
- The envdAccessToken is valid only for this sandbox and stops working once it is deleted; you can't see the real value of E2B_API_KEY, and don't try to print it.
- If routing through \`sandbox.e2b.app\` fails, use the direct URL \`https://49999-<sandboxID>.e2b.app/execute\` instead (49983 for files).
`;

const E2B_API_MD = `# E2B REST API reference (verified against e2b.dev/docs/api-reference, 2026-11)

All calls go through EdgeMind's \`http_request\` tool. Only the platform API key is a vault secret
(\`{{secret:E2B_API_KEY}}\`, allowed domain \`api.e2b.app\`); per-sandbox tokens come back in the create response.

## Platform API — https://api.e2b.app (auth header \`X-API-Key\`)

### Create sandbox — \`POST /v2/sandboxes\`
Body (NewSandboxV2): \`templateID\` (required; \`code-interpreter-v1\` = Python/JS/R/Java/Bash Jupyter image, \`base\` = plain Linux),
\`timeout\` (seconds to live, default 300), optional \`envVars\` (object), \`metadata\` (object of strings),
\`allow_internet_access\` (bool), \`autoPause\` (bool, default false).
Optional header \`Idempotency-Key\` (lowercase a-z0-9-, ≤255) for safe retries.
201 response (Sandbox): \`sandboxID\`, \`templateID\`, \`envdVersion\`, \`envdAccessToken\`, \`trafficAccessToken\` (nullable),
\`domain\` (nullable). Errors: \`{"code": 4xx, "message": "...", "error_code": "..."}\` (e.g. 401 missing key, 403 blocked team, 429 rate limit).
(Deprecated v1: \`POST /sandboxes\` with the same core fields.)

### Other platform endpoints
- \`GET /v2/sandboxes\` — list running sandboxes (find leftovers to kill).
- \`GET /sandboxes/{sandboxID}\` — details (also returns \`envdAccessToken\`).
- \`POST /sandboxes/{sandboxID}/timeout\` body \`{"timeout": <seconds>}\` — extend / shorten life.
- \`DELETE /sandboxes/{sandboxID}\` — kill; **204** on success. Always call it when done.

## Sandbox traffic — https://sandbox.e2b.app (routing headers)
Every request: \`E2b-Sandbox-Id: <sandboxID>\`, \`E2b-Sandbox-Port: <port>\`, \`X-Access-Token: <envdAccessToken>\`
(plus \`E2B-Traffic-Access-Token: <trafficAccessToken>\` when it is not null).
Direct-host alternative: \`https://<port>-<sandboxID>.<domain or e2b.app>\` with the same token headers.

### Run code (code-interpreter, port 49999) — \`POST /execute\`
JSON body: \`{"code": "...", "language": "python" | "js" | "ts" | "r" | "java" | "bash", "env_vars": {...}, "context_id": "..."}\`
(\`language\` and \`context_id\` are mutually exclusive; omit both for the default Python context).
Response: NDJSON stream, one object per line:
- \`{"type":"stdout","text":"..."}\` / \`{"type":"stderr","text":"..."}\`
- \`{"type":"result","text":"...","png":"<base64>","html":"...","is_main_result":true,...}\`
- \`{"type":"error","name":"ValueError","value":"...","traceback":"..."}\`
- \`{"type":"number_of_executions","execution_count":N}\`
Contexts: \`POST /contexts\` body \`{"language":"python","cwd":"/home/user"}\` → \`{"id": ...}\`; \`DELETE /contexts/{id}\`; \`POST /contexts/{id}/restart\`.

### Files (envd, port 49983)
- Upload: \`POST /files?path=/home/user/file.csv\` with body \`application/octet-stream\` (raw bytes) or \`multipart/form-data\` (field \`file\`).
  Parent directories are created; existing files are overwritten. 200 → \`[{"name","path","type"}]\` (may be served as text/plain JSON).
  Relative paths resolve against the user's home (\`/home/user\`).
- Download: \`GET /files?path=/home/user/out.png\` → raw bytes (supports \`Range\`).
- Commands run through the Connect-RPC \`/process.Process/Start\` endpoint, which needs binary framing (not usable with
  http_request) — run shell commands via \`/execute\` with \`"language": "bash"\` instead.

## Billing (e2b.dev/pricing, 2026-11)
Hobby: free, one-time $100 usage credit, no credit card, sessions up to 1 hour, 10 concurrent sandboxes (check the
pricing page for current limits). When the credit is used up the account is blocked and API calls are rejected — nothing is charged automatically.
`;

const E2B_NODE_TEMPLATE_MD = `# Custom E2B template: preinstalled newer Node.js

Build the template once; afterwards use the template name as templateID when creating a sandbox, and Node is already the newer version, with no install each time.
The template is built in the E2B cloud; locally you only need Node.js 18+, no Docker.

## 1. Set up (on your own computer)
\`\`\`bash
mkdir e2b-node-template && cd e2b-node-template
npm init -y && npm install e2b dotenv
echo "E2B_API_KEY=e2b_your_key" > .env
\`\`\`

## 2. Create build.mjs
\`\`\`js
import "dotenv/config";
import { Template, defaultBuildLogger } from "e2b";

const NODE_MAJOR = 26; // the Node major version you want

const template = Template()
  .fromTemplate("code-interpreter-v1") // keep Python / Jupyter and the rest of the original features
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

## 3. Build
\`\`\`bash
node build.mjs
\`\`\`
Wait until you see the build succeed and the node version printed (a few minutes).

## 4. Use it in EdgeMind
State it in the project instructions or the conversation: "Always use the template code-interpreter-node26 for E2B sandboxes."
The model will then create sandboxes with \`{"templateID": "code-interpreter-node26", ...}\`; there's no need to edit this skill.
`;

const RUNNER_SKILL_MD = `---
name: self-hosted-runner
description: Run code in many languages (C/C++/Java/Go/Rust/Python…) through the user's self-hosted Piston or Judge0 code execution service and get stdout/stderr/exit code. Use it when the user has self-hosted one and set PISTON_URL or JUDGE0_URL in secrets.
---

# Self-hosted code runner (Piston / Judge0)

Call the execution service the user **hosts themselves** with \`http_request\`. Since 2026-02-15 the public emkc.org Piston API is allowlist-only and not available to the general public, so it must be self-hosted
(Piston: \`docker run ghcr.io/engineer-man/piston\`; Judge0: the official docker-compose). The service must be reachable from the internet (private network addresses are blocked by the SSRF protection).

## Prerequisites ("Settings → Secrets")
- Piston: secret \`PISTON_URL\` = the base URL (e.g. \`https://piston.example.com\`, no trailing slash), with that host as the allowed domain; if a reverse proxy in front of it requires auth, also store \`PISTON_KEY\`.
- Judge0: secret \`JUDGE0_URL\` (e.g. \`https://judge0.example.com\`), with that host as the allowed domain; if \`AUTHN_TOKEN\` is configured, also store \`JUDGE0_KEY\`.
- When the URL is stored as a secret, put \`{{secret:PISTON_URL}}\` at the very start of the url (the server substitutes it as is and checks the allowed domains).
- If the "Secrets" section of the system prompt has no matching name, ask the user to set it up first; don't guess the URL.

## Piston (v2 API)
- List available languages / versions: \`GET {{secret:PISTON_URL}}/api/v2/runtimes\` → \`[{"language","version","aliases":[...]}]\`
- Run: \`POST {{secret:PISTON_URL}}/api/v2/execute\` with JSON body:
  \`\`\`json
  {"language": "python", "version": "*", "files": [{"name": "main.py", "content": "print(input())"}],
   "stdin": "hello", "args": [], "compile_timeout": 10000, "run_timeout": 3000,
   "compile_memory_limit": -1, "run_memory_limit": -1}
  \`\`\`
  \`version\` can be \`"*"\` (latest) or a version listed by runtimes; with several files the first one is the entry point.
  Response: \`{"language","version","run":{"stdout","stderr","output","code","signal"},"compile":{...}}\` (compile only for compiled languages).
- When the proxy requires auth, add a header, e.g. \`Authorization: Bearer {{secret:PISTON_KEY}}\` (depending on your proxy setup).

## Judge0 (CE / self-hosted)
- List languages: \`GET {{secret:JUDGE0_URL}}/languages\` → \`[{"id","name"}]\` (common: 71 Python 3, 63 JavaScript (Node.js), 54 C++ (GCC), 62 Java, 60 Go, 73 Rust; go by the actual list).
- Synchronous run: \`POST {{secret:JUDGE0_URL}}/submissions?base64_encoded=false&wait=true\` with JSON body:
  \`{"source_code": "print(input())", "language_id": 71, "stdin": "hello", "cpu_time_limit": 5, "memory_limit": 128000}\`
  Auth: header \`X-Auth-Token: {{secret:JUDGE0_KEY}}\` (Judge0's default auth header name; a self-hosted setup may have changed it).
  Response: \`{"stdout","stderr","compile_output","message","status":{"id","description"},"time","memory","token"}\`; status.id 3 = Accepted, 6 = compilation error, 5 = time limit exceeded, 11 = runtime error.
- If the server has wait=true disabled: first \`POST /submissions?base64_encoded=false\` to get a \`token\`, then \`GET /submissions/{token}?base64_encoded=false\` until status.id ≥ 3.
- If the source code contains non-UTF-8 or special characters, use \`base64_encoded=true\` instead (send source_code / stdin as base64; the response is base64 too).

## Notes
- Responses show at most 20,000 characters; for large output print only a summary in the program, or save it as a project file with http_request's \`saveResponseTo\`.
- Don't send the user's confidential data to unknown execution services; only use the URL the user configured.
`;

const VERCEL_SKILL_MD = `---
name: vercel-sandbox
description: Run commands or code in Vercel Sandbox (isolated Linux microVM with Node.js LTS, Python 3.14, internet, npm/pip install) when you need a real Linux/Node/Python environment beyond code_run and the user has a Vercel account. Uses http_request + secrets VERCEL_TOKEN, VERCEL_TEAM_ID, VERCEL_PROJECT_ID.
---

# Vercel Sandbox

Call the Vercel REST API (\`https://api.vercel.com\`) with \`http_request\`: create a sandbox → run commands → read / write files → **always delete the sandbox**.
For the full endpoints and response formats see \`references/api.md\` (read it with skill_load and a path).

## Prerequisites (the user sets these up in "Settings → Secrets"; all three use the allowed domain \`api.vercel.com\`)
- \`VERCEL_TOKEN\`: create it under Vercel → Account Settings → Tokens, with the Scope set to the team the sandboxes belong to (a Hobby personal account has its own team too).
- \`VERCEL_TEAM_ID\`: the Team ID under Team Settings → General (starts with \`team_\`).
- \`VERCEL_PROJECT_ID\`: the Project ID under Project Settings → General of any Vercel project (starts with \`prj_\`); sandboxes are billed and listed under this project, so EdgeMind's own project or a new empty project both work.
- Even when EdgeMind is deployed on Vercel, the OIDC token the platform provides doesn't reach skills; always use the three secrets above.
- Decide only from the "Secrets" section of the system prompt:
  - All three are listed as set up and ready to use, and they can be sent to api.vercel.com → call http_request as described below. Not seeing the real values is normal; don't say you "can't read the secret" because of it.
  - They are listed but no allowed domains are set yet, or their allowed domains don't include api.vercel.com → ask the user to edit them in "Settings → Secrets" and set the allowed domain to \`api.vercel.com\` (plain \`vercel.com\` does not cover subdomains).
  - The section says http_request can't be used right now → tell the user the reason and the fix the section gives (for example read-only (Plan) mode, or http_request disabled for the project).
  - Any of them is missing → ask the user to add the missing one. Don't guess a reason, and don't ask the user to paste the token into the conversation.
- Secrets are not environment variables: don't read them with code_run, and don't try the \`@vercel/sandbox\` SDK or the Vercel CLI; always use http_request with \`{{secret:...}}\`.
- Cost: the Hobby plan has a free monthly allotment (5 hours of Active CPU, 420 GB-hours of memory, 5,000 creations); once it is used up, sandbox creation pauses and **nothing is charged**; a single session lasts at most 45 minutes. On the Pro plan usage draws from the $20 monthly credit and is billed by usage beyond it. Memory is billed for as long as the sandbox is alive, so delete it as soon as you're done.

## Send with every request
- Header \`Authorization: Bearer {{secret:VERCEL_TOKEN}}\`
- Query parameter \`teamId={{secret:VERCEL_TEAM_ID}}\` (use http_request's \`query\`)

## Workflow
1. **Create a sandbox**: \`POST https://api.vercel.com/v3/sandboxes\` with body:
   \`{"projectId": "{{secret:VERCEL_PROJECT_ID}}", "name": "edgemind-<6 random characters>", "persistent": false, "timeout": 600000, "resources": {"vcpus": 2}}\`
   - \`timeout\` is in **milliseconds** (600000 = 10 minutes); keep it just long enough. \`persistent: false\` keeps no snapshot when it stops (snapshots are billed separately).
   - Without \`image\` you get the default universal image (Node.js LTS, Python 3.14, git and common tools).
   - From the response keep \`sandbox.name\` (for deleting) and \`session.id\` (the \`<sessionId>\` below); the working directory is \`session.cwd\` (usually \`/vercel/sandbox\`).
2. **Run a command**: \`POST https://api.vercel.com/v2/sandboxes/sessions/<sessionId>/cmd\` with http_request \`timeoutSec: 60\` and body:
   \`{"command": "bash", "args": ["-lc", "python3 -c 'print(1+1)'"], "wait": true, "logs": true, "timeout": 55000}\`
   - Always use \`bash -lc "<the whole command>"\` so pipes, redirects and \`&&\` work; \`timeout\` is the command's limit (milliseconds).
   - The response is NDJSON (one JSON object per line): first \`{"command":{"id",...,"exitCode":null}}\`, then \`{"stream":"stdout"|"stderr","data":"..."}\`, and finally \`{"command":{...,"exitCode":0}}\`. Any exitCode other than 0 is a failure; check stderr.
   - When you need root (e.g. to install system packages), add \`"sudo": true\` to the body. \`pip install\` and \`npm install\` don't need it.
3. **Write files to the sandbox**:
   - Text files (code, config): use a bash heredoc via step 2, e.g. args \`["-lc", "cat > main.py <<'EOF'\\nprint('hi')\\nEOF"]\`.
   - A \`.tar.gz\` archive in the project: \`POST https://api.vercel.com/v2/sandboxes/sessions/<sessionId>/fs/write\` with header \`Content-Type: application/gzip\` (optionally \`x-cwd: /vercel/sandbox/dir\`), using \`bodyFromFile: "file.tar.gz"\`; it is extracted into the working directory. This endpoint only accepts tar.gz.
   - Other binary files: have the sandbox download them itself with \`curl -L -o filename <public URL>\`.
4. **Download a sandbox file into the project**: \`POST https://api.vercel.com/v2/sandboxes/sessions/<sessionId>/fs/read\` with body \`{"path": "/vercel/sandbox/out.png"}\` and \`saveResponseTo: "outputs/out.png"\` (10 MB limit).
5. **Delete the sandbox (required)**: \`DELETE https://api.vercel.com/v2/sandboxes/<sandbox.name>\` with query \`teamId\`, \`projectId={{secret:VERCEL_PROJECT_ID}}\` and \`deleteOrphanSnapshots=true\`; success is 200.
   Delete it even if something failed midway; a forgotten sandbox stops on its own after the timeout, but it keeps billing until then.

## Commands longer than 60 seconds
http_request waits at most 60 seconds. For longer jobs (installing large packages, builds, tests) do this instead:
1. First extend the sandbox's lifetime: \`POST .../sessions/<sessionId>/extend-timeout\` with body \`{"duration": 600000}\` (milliseconds).
2. Run it in the background with the output written to a file: body \`{"command": "bash", "args": ["-lc", "npm ci > /tmp/job.log 2>&1"], "timeout": 1800000}\` (**without wait**); keep the response's \`command.id\` as \`<cmdId>\`.
3. Wait for it to finish: \`GET .../sessions/<sessionId>/cmd/<cmdId>\` with query \`wait=true\` and \`timeoutSec: 60\`; if it times out, call it again until the response's \`command.exitCode\` is not null.
4. Check the output: run \`tail -n 100 /tmp/job.log\` via step 2, or download the whole log via step 4.

## Notes
- Long output: write it to a file in the command and download it, or add \`saveResponseTo\` to http_request to save the whole response as a project file and read it in chunks with file_read.
- Don't print binary results such as charts to stdout: save them as files and download them with step 4.
- Files and installed packages persist within the same session; use one sandbox for several steps and delete it when everything is done.
- The Team ID and Project ID being masked as *** in responses is normal; you can't see the token's real value, and don't try to print it.
- 401 / 403: the token is wrong, expired, or its Scope isn't that team; 404: wrong sessionId or sandbox name, or the sandbox has already stopped; 429: rate limited, wait a moment and retry.
`;

const VERCEL_API_MD = `# Vercel Sandbox REST API reference (verified against vercel.com/openapi.json and @vercel/sandbox, 2026-11)

All calls go through EdgeMind's \`http_request\` tool to \`https://api.vercel.com\` with
\`Authorization: Bearer {{secret:VERCEL_TOKEN}}\` and query \`teamId={{secret:VERCEL_TEAM_ID}}\` on every request.
The three vault secrets (VERCEL_TOKEN, VERCEL_TEAM_ID, VERCEL_PROJECT_ID) are all allowed only for \`api.vercel.com\`.
Errors: JSON \`{"error": {"code": "...", "message": "..."}}\` with 400/401/403/404/410/422/429.

## Create sandbox — \`POST /v3/sandboxes\` (the endpoint the official SDK uses; \`/v4/sandboxes\` also exists)
Body: \`projectId\` (project ID or slug; required with an access token), \`name\` (unique per project, URL-safe),
\`persistent\` (default true = auto-snapshot on stop; send false for throwaway sandboxes), \`timeout\` (ms, default 300000),
\`resources\` (\`{"vcpus": 1|2|4…}\`, 2 GB RAM per vCPU; Hobby max 4 vCPU), \`image\` (default universal: Node.js LTS + Python 3.14),
\`env\` (object), \`ports\` (array, up to 15, exposed via \`routes[].url\`), \`region\` (default iad1; e.g. fra1, cdg1, hnd1, sin1),
\`source\` (\`{"type":"git","url":...,"depth":1}\` | \`{"type":"tarball","url":...}\` | \`{"type":"snapshot","snapshotId":...}\`),
\`networkPolicy\` (\`{"mode":"allow-all"}\` default, or restricted allow lists), \`tags\` (≤5).
200 response: \`{"sandbox": {"name", "status", "currentSessionId", "cwd", "timeout", ...}, "session": {"id", "status", "cwd", "timeout", "runtime", ...}, "routes": [{"port","subdomain","url"}]}\`.
Use \`session.id\` for every \`/v2/sandboxes/sessions/{sessionId}/...\` call.

## Commands
- \`POST /v2/sandboxes/sessions/{sessionId}/cmd\` body \`{"command": "bash", "args": ["-lc", "..."], "cwd"?, "env"?, "sudo"?, "wait"?, "logs"?, "timeout"? (ms, ≤5 h, SIGKILL after)}\`.
  - Without \`wait\`: returns at once \`{"command": {"id", "name", "args", "cwd", "sessionId", "startedAt", "exitCode": null}}\`.
  - With \`"wait": true, "logs": true\`: \`application/x-ndjson\` stream — first \`{"command": {...exitCode: null}}\`, then
    \`{"stream": "stdout"|"stderr", "data": "<text>"}\` lines, then \`{"command": {...,"exitCode": N, "durationMs"}}\`.
    A stream failure is \`{"stream": "error", "data": {"code", "message"}}\`. (Do not send the CBOR Accept header.)
- \`GET /v2/sandboxes/sessions/{sessionId}/cmd/{cmdId}?wait=true\` — blocks until the command finishes, returns \`{"command": {..., "exitCode"}}\`.
  Without \`wait\`, \`exitCode\` stays null unless some request already waited.
- \`GET /v2/sandboxes/sessions/{sessionId}/cmd/{cmdId}/logs\` — NDJSON log stream (\`{"stream","data"}\`) until the command ends.
- \`GET /v2/sandboxes/sessions/{sessionId}/cmd\` — list commands; \`POST .../cmd/{cmdId}/kill\` — kill one.

## Files
- \`POST /v2/sandboxes/sessions/{sessionId}/fs/read\` body \`{"path": "...", "cwd"?}\` → raw bytes (\`application/octet-stream\`). Use \`saveResponseTo\`.
- \`POST /v2/sandboxes/sessions/{sessionId}/fs/write\` — body must be a gzipped tarball, \`Content-Type: application/gzip\`;
  extracted into the session cwd or the directory in header \`x-cwd\`. 200 → \`{}\`.
- \`POST /v2/sandboxes/sessions/{sessionId}/fs/mkdir\` body \`{"path": "..."}\`.

## Lifecycle
- \`POST /v2/sandboxes/sessions/{sessionId}/extend-timeout\` body \`{"duration": <ms ≥ 1000>}\`.
- \`POST /v2/sandboxes/sessions/{sessionId}/stop\` — stop the session (cannot be restarted).
- \`DELETE /v2/sandboxes/{name}?projectId=...&deleteOrphanSnapshots=true\` — stop and delete the named sandbox. Always call it when done.
- \`GET /v2/sandboxes?project=<projectId>\` — list sandboxes (find leftovers); \`GET /v2/sandboxes/{name}?projectId=...\` — details.

## Billing and limits (vercel.com/docs/sandbox/pricing, 2026-11)
Hobby (free monthly allotment): 5 h Active CPU, 420 GB-hours provisioned memory, 5,000 creations, 20 GB data transfer,
45-minute max session, 10 concurrent sandboxes. Over the allotment, sandbox creation pauses — nothing is charged.
Pro: usage draws from the $20/month credit, then $0.128 per Active-CPU hour and $0.0212 per GB-hour (iad1), 24 h max session.
Memory is billed for the whole time the sandbox is alive (1-minute minimum), so delete sandboxes promptly.
`;

export const BUILTIN_SKILLS: BuiltinSkill[] = [
  { name: "e2b-sandbox", version: 3, files: { [SKILL_MD]: E2B_SKILL_MD, "references/api.md": E2B_API_MD, "references/node-template.md": E2B_NODE_TEMPLATE_MD } },
  { name: "self-hosted-runner", version: 1, files: { [SKILL_MD]: RUNNER_SKILL_MD } },
  { name: "vercel-sandbox", version: 1, files: { [SKILL_MD]: VERCEL_SKILL_MD, "references/api.md": VERCEL_API_MD } },
];

type SeedState = Record<string, { version: number; removed?: boolean }>;
const SETTING = "builtin_skills";
const done = new WeakMap<Database, Promise<void>>();
const failedAt = new WeakMap<Database, number>();

/** Install / upgrade bundled skills once per isolate and database (needs S3). Errors are swallowed (retried next time). */
export function ensureBuiltinSkills(store: SkillStore): Promise<void> {
  const db = store.database;
  let p = done.get(db);
  if (!p) {
    if (Date.now() - (failedAt.get(db) ?? 0) < 60_000) return Promise.resolve(); // storage down: retry in a minute
    p = seed(store).catch((e) => {
      done.delete(db);
      failedAt.set(db, Date.now());
      console.error("[edgemind] builtin skills install failed:", (e as Error).message);
    });
    done.set(db, p);
  }
  return p;
}

async function seed(store: SkillStore) {
  const state: SeedState = { ...((await getSetting<SeedState>(store.database, SETTING)) ?? {}) };
  let changed = false;
  const enc = new TextEncoder();
  for (const b of BUILTIN_SKILLS) {
    const st = state[b.name];
    if (st?.removed) continue;
    const row = await store.byName(b.name);
    const folder = new Map(Object.entries(b.files).map(([k, v]) => [k, enc.encode(v)]));
    if (!row) {
      if (st) {
        state[b.name] = { ...st, removed: true }; // installed before and deleted by the user: respect that
      } else {
        await store.saveFolder(folder, { source: "builtin", strict: true });
        state[b.name] = { version: b.version };
      }
      changed = true;
    } else if (row.source === "builtin" && (st?.version ?? 0) < b.version) {
      await store.saveFolder(folder, { source: "builtin", strict: true, replaceId: row.id });
      state[b.name] = { version: b.version };
      changed = true;
    } else if (!st) {
      state[b.name] = { version: b.version }; // a user skill with the same name already exists: leave it alone
      changed = true;
    }
  }
  if (changed) await setSetting(store.database, SETTING, state);
}

/** Forget the per-isolate memo (tests). */
export function resetBuiltinSkillsMemo(db: Database) {
  done.delete(db);
  failedAt.delete(db);
}

// ---------------- old zh-TW rows → English at read time ----------------

const enc = new TextEncoder();
const dec = new TextDecoder();

/** Per built-in skill: path → [old shipped zh-TW text, current English text]. */
const LEGACY: Record<string, Record<string, [string, string]>> = {
  "e2b-sandbox": { [SKILL_MD]: [LEGACY_ZH_E2B_SKILL_MD, E2B_SKILL_MD], "references/node-template.md": [LEGACY_ZH_E2B_NODE_TEMPLATE_MD, E2B_NODE_TEMPLATE_MD] },
  "self-hosted-runner": { [SKILL_MD]: [LEGACY_ZH_RUNNER_SKILL_MD, RUNNER_SKILL_MD] },
  "vercel-sandbox": { [SKILL_MD]: [LEGACY_ZH_VERCEL_SKILL_MD, VERCEL_SKILL_MD] },
};

const descriptionOf = (md: string) => String(parseSkillMd(md).frontmatter.description ?? "").trim();
let legacyDescriptions: Map<string, [string, string]> | null = null;
/** Built-in skill name → [old zh-TW description (as stored in `skills.description`), English description]. */
function descriptions(): Map<string, [string, string]> {
  legacyDescriptions ??= new Map(Object.entries(LEGACY).map(([name, files]) => [name, [descriptionOf(files[SKILL_MD][0]), descriptionOf(files[SKILL_MD][1])]]));
  return legacyDescriptions;
}

/** The English description when `description` is exactly the old shipped zh-TW one of built-in `name`; else as is. */
export function englishBuiltinDescription(name: string, description: string): string {
  const d = descriptions().get(name);
  return d && d[0] === description ? d[1] : description;
}

/** The English text when `text` is exactly the old shipped zh-TW text of `path` in built-in `name`; else as is. */
export function englishBuiltinText(name: string, path: string, text: string): string {
  const pair = LEGACY[name]?.[path];
  return pair && pair[0] === text ? pair[1] : text;
}

/** A skill row as served (API, model): an untouched old zh-TW built-in description shown in English. Never written back. */
export function servedSkill(r: SkillRow): SkillRow {
  const description = englishBuiltinDescription(r.name, r.description);
  if (description === r.description) return r;
  const fm = r.frontmatter ?? {};
  return { ...r, description, frontmatter: typeof fm.description === "string" && fm.description.trim() === r.description ? { ...fm, description } : fm };
}

/** File bytes as served: an untouched old zh-TW built-in file (SKILL.md, references) returned in English. */
export function servedSkillFile(r: Pick<SkillRow, "name">, path: string, bytes: Uint8Array): Uint8Array {
  const pair = LEGACY[r.name]?.[path];
  if (!pair || bytes.byteLength !== enc.encode(pair[0]).byteLength) return bytes;
  return dec.decode(bytes) === pair[0] ? enc.encode(pair[1]) : bytes;
}

# EdgeMind

English ｜ [正體中文](README.zh-TW.md)

> **About this repository**: `edgemind-docker` is derived from [scupro/edgemind](https://github.com/scupro/edgemind) (MIT), last synced with upstream commit [`dfd6651`](https://github.com/scupro/edgemind/commit/dfd6651) (originally forked at `34804f0`). On top of upstream's long-running Node server it adds a Hugging Face Docker Space target: a root `Dockerfile` (port 7860, python / pandoc / ffmpeg / chromium), server-side `local_exec` (python / node / bash) and stdio MCP servers. See [docs/deploy-huggingface.md](docs/deploy-huggingface.md) (正體中文).

EdgeMind is a **single-user, self-hosted, serverless** AI agent workspace that feels like Claude or ChatGPT: chat, projects, files, knowledge bases, memory, Skills, MCP, web search, code execution and scheduled tasks, all in one web app. Every model and search provider is configurable in the UI, and API keys are encrypted and stored in your own database.

- **Primary target: Netlify** (Functions + Background Functions + Scheduled Functions)
- **Also deploys to Cloudflare Pages** (same code, mounted through a platform adapter)
- **Also deploys to Vercel** (Build Output API + Fluid compute; no Vercel AI SDK, no AI Gateway), see [docs/deploy-vercel.md](docs/deploy-vercel.md)
- **Or runs as a long-lived Node server** (orkestr.eu, pxxl.app, Docker, any VPS), see [docs/deploy-node.md](docs/deploy-node.md); Hugging Face Docker Space: [docs/deploy-huggingface.md](docs/deploy-huggingface.md)
- **Data: Neon Postgres (with pgvector) + any S3-compatible object storage** (Neon Object Storage, Cloudflare R2, Backblaze B2, MinIO, AWS S3…)
- **UI: English (default) or 正體中文**, light / dark / system theme, installable as a PWA

## Contents

- [Features](#features)
- [Architecture](#architecture)
- [Tech stack](#tech-stack)
- [UI tour](#ui-tour)
- [Quick start (local development)](#quick-start-local-development)
- [Deploy](#deploy)
- [Project layout](#project-layout)
- [Security](#security)
- [Documentation](#documentation)

## Features

### Chat

- Streaming Markdown (syntax highlighting, KaTeX math, Mermaid diagrams), collapsible reasoning, tool-call cards (risk level, arguments and results).
- Switch model and reasoning effort per conversation; regenerate, edit an earlier message to branch, switch branches, copy, export as Markdown / JSON.
- Attachments: small images and text are inlined; other files go straight to object storage and are handed to the model (images to vision models, PDFs to models that accept them).
- **Background mode**: long tasks run in a background function and keep going after you close the tab; when you come back the UI resumes from the step log.
- In foreground mode each request runs for about 50 seconds, then checkpoints and continues seamlessly, so serverless time limits don't cut a run short.
- Auto titles, full-text search (CJK included), pin, archive, move into / out of a project.

### Projects

- A project keeps its own conversations: clicking a project in the sidebar continues its latest conversation (or opens the project page when it has none), and expanding it lists all of them, newest first. Starting a new conversation inside a project is an explicit "New conversation in project". The sidebar's "Recent" list only shows conversations outside any project.
- Move an existing conversation in with "Move to project…" in its menu or "Add existing conversation" on the project page, and out again with "Remove from project".
- Per-project instructions (system prompt), default model and default permission mode.
- Project file space: browser-direct uploads to S3 (multipart for large files), with the old version kept on every overwrite or delete, restorable.
- Per-project knowledge bases and memory, plus the tools, Skills and MCP servers the project may use.

### Agent and tools

- Agent loop: parallel tool calls, a step cap, every step persisted to the database (survives disconnects; a pending approval can wait until tomorrow).
- **Permissions**: five modes (Read-only / Plan, Normal, Auto-edit, Full access, Custom), set globally, per project or per conversation; each prompt offers "Allow once / Always allow in this conversation / Deny"; every tool call goes to an audit log.
- Built-in tools (tool definitions are always sent to the model in English, whatever the UI language):

| Tool | What it does | Default risk |
|---|---|---|
| `web_search` | Tavily / Serper / SearXNG / Jina / Google PSE with automatic fallback by priority; results are always length-capped | Read |
| `web_fetch` | Readability to Markdown, chunked reading, SSRF protection, Jina Reader fallback | Read |
| `file_list` / `file_read` / `file_search` | Read project files | Read |
| `file_write` / `file_edit` / `file_delete` | Write project files (versions kept) | Write |
| `kb_search` | Hybrid knowledge-base search with numbered citations | Read |
| `memory_search` / `memory_save` / `memory_update` / `memory_delete` | Long-term memory | Read / Write |
| `skill_load` / `skill_write` | Read or create a Skill | Read / Write |
| `code_run` | JavaScript (server-side QuickJS-WASM) or Python (in-browser Pyodide) | Dangerous |
| `http_request` | Any HTTP API; `{{secret:NAME}}` is filled in server-side | Dangerous |
| `image_generate` | Image generation (OpenAI-compatible, Gemini, Workers AI), saved to the project | Write |
| `subagent` | Dispatch a read-only sub-agent with an isolated context | Read |
| `todo` / `ask_user` | The model's own to-do list; ask you a question mid-run | Read |

### Knowledge base (RAG)

- Global or per project; each knowledge base is bound to one embedding provider + model + dimension, with optional reranking (Jina / Cohere / Voyage).
- Parsing and chunking happen **in the browser**: txt, md, code, csv, json, html, PDF (pdfjs-dist), DOCX (mammoth); the server only embeds in batches.
- Vector (pgvector HNSW) + full-text (app-side CJK bigram tsvector) fused with RRF; switching models rebuilds the index in the background in resumable batches.

### Memory and context

- Three memory scopes: global / project / conversation; top-K semantic recall every turn; after a conversation an auxiliary model extracts memories (obvious secrets are filtered out).
- Long conversations are summarized automatically once they pass a share of the context window, or on demand.

### Skills

- Compatible with the Agent Skills format (a folder + `SKILL.md` with YAML front matter), stored in object storage.
- Progressive disclosure: the system prompt carries only names and descriptions; the model loads the full text and files with `skill_load` when it needs them.
- Upload a zip, edit online (file tree), import from a GitHub URL, export as zip; the model can create Skills itself when permissions allow.
- Built-in Skills (English for every UI language): `e2b-sandbox` (E2B cloud sandbox), `vercel-sandbox` (Vercel Sandbox), `self-hosted-runner` (self-hosted Piston / Judge0).

### MCP

- Remote MCP servers: Streamable HTTP and legacy HTTP+SSE; auth: none, Bearer, custom headers, OAuth 2.1 (dynamic registration, PKCE, automatic token refresh).
- Tool lists sync automatically; enable / disable individual tools and adjust their risk; projects can limit which servers they use.

### Console (multi-agent)

- Manage several agents in one place, each bound to a project and inheriting its instructions, model, tools, knowledge base and memory: status cards, today's spend, recent activity.
- **Task dispatch**: dispatch by hand, or let agents delegate to each other with `agent_delegate`, with dependencies, priorities and per-agent concurrency; when a batch finishes, the results are reported back to the conversation that started it.
- **Group chats**: @mention, round-robin or moderator mode; agents can @ each other to hand over, with a per-round turn cap against loops.
- **Approvals inbox**: pending tool approvals and questions from every agent in one place.
- **Remote agents (A2A)**: connect any agent that speaks the open A2A protocol (1.0 / 0.3), other EdgeMind deployments included; the older EdgeMind Agent API is still supported (A2A is recommended). See [docs/console.md](docs/console.md).
- **A2A server**: turn it on under Settings → A2A and this deployment becomes a standard A2A agent any A2A client can send tasks to. The older EdgeMind Agent API (`/api/agent-api/v1`) stays on by default and can be turned off on the same page. See [docs/a2a.md](docs/a2a.md).

### Schedules, usage and more

- **Scheduled tasks**: once / interval / daily / weekly / cron, with IANA time zones and DST; claimed with leases so nothing runs twice; tools that need approval wait for you.
- **Usage dashboard**: tokens (cached and reasoning included) and cost by date, model, conversation, project and kind; daily / monthly spend caps with an 80% warning, checked before every model call.
- **Secrets vault**: encrypted API keys bound to allowed domains, filled in server-side only when `http_request` sends; the model never sees the real value.
- **Backup and restore**: one-click full backup (settings, conversations and branches, files and versions, knowledge bases, memory, Skills, MCP, schedules, secrets; optional Markdown of every conversation). Keys are encrypted with a backup passphrase, so a backup restores onto a deployment with a different `ENCRYPTION_KEY`. Paged, so serverless size and time limits don't apply. See [docs/backup.md](docs/backup.md).
- **PWA**: install to the desktop or a phone's home screen; shows the app shell when offline.
- **Interface language**: English by default; switch to 正體中文 under Settings → Appearance → Language (stored per browser and as a deployment setting for server-generated text). Adding a language is one dictionary per side; see [docs/i18n.md](docs/i18n.md).

## Architecture

```
Browser (React SPA)
  │  ├─ PDF / DOCX parsing, knowledge-base chunking and Python (Pyodide) run in the browser
  │  └─ files upload directly with presigned URLs ────────────┐
  │                                                            ▼
  ├─ SSE streaming / polling ──► /api/*  Hono app        S3-compatible object storage
  │                              (Netlify Functions,     (project files, KB sources,
  │                               Cloudflare Pages        Skills, attachments)
  │                               Functions, Vercel
  │                               Functions or Node)
  │                              │
  │                              ├─ Agent loop: build context → call model → permission gate → run tools → write run_steps
  │                              ├─ Neon Postgres + pgvector (data, vectors, full text, memory, run log, settings)
  │                              ├─ LLM providers (OpenAI-compatible / Anthropic Messages / Gemini)
  │                              ├─ Search, embedding, rerank and image providers
  │                              └─ Remote MCP servers
  │
  └─ Background work: Netlify Background Function (15 min) / chained waitUntil on Cloudflare and Vercel
     Schedule triggers: Netlify Scheduled Function / Cloudflare cron Worker, Vercel Cron or any external cron service
```

**Long tasks**: serverless functions have time limits (60 s for synchronous Netlify Functions). Each agent-loop segment has a budget of about 50 seconds (longer on Vercel and Node); when it runs out, the state is written to the database and a `continue` event is sent, and the browser requests the next segment. In background mode the background function re-triggers itself when time is nearly up. Every model step and tool batch is protected by a lease, so two requests never run it at once.

**Configuration split**: only the database, object storage and two keys come from environment variables (see [`.env.example`](.env.example)); everything else (providers, models, MCP, Skills, permissions, memory, schedules…) is set in the web UI and stored encrypted in the database.

## Tech stack

| Layer | Choice | Why |
|---|---|---|
| Frontend | React + Vite + TypeScript + Tailwind + shadcn/ui | Static output every platform can host; Markdown, Mermaid, PDF parsing and other large modules load lazily |
| Backend | Hono | The same routes run on Netlify Functions, Cloudflare Pages Functions, Vercel Functions and Node |
| LLM layer | **Own adapters on native `fetch`; no Vercel AI SDK** | Three protocols cover every provider: OpenAI Chat Completions / Responses compatible, Anthropic Messages, Gemini generateContent; full control of reasoning-signature round trips (thinking signatures, thoughtSignature), stream events, retries and key masking; small, few dependencies, edge-compatible |
| MCP | Own native-fetch client (no official SDK) | Small, edge-compatible, sessions reusable across requests; serverless can't run stdio, so only remote MCP |
| Database | Neon + `@neondatabase/serverless` (HTTP) + Drizzle ORM | Edge-compatible; migrations are embedded and run on startup |
| Vectors / full text | pgvector (partial HNSW index per dimension) + Postgres tsvector | No separate vector database; CJK text is split into bigrams in the app, so Neon needs no extra extension |
| Object storage | `aws4fetch` (SigV4) | Light, edge-compatible, presigned direct uploads and multipart |
| Code execution | QuickJS (`quickjs-emscripten`) + Pyodide | Safe server-side JavaScript (no network, time and memory limits); Python runs in the browser and costs the server nothing |
| Scheduler | Own cron / time-zone parser | No dependencies, DST-aware; paired with each platform's native trigger |
| Auth | One owner password (PBKDF2) + JWT HttpOnly cookie | Single user: no sign-up, no multi-user |
| Encryption | AES-256-GCM (WebCrypto) with `ENCRYPTION_KEY` as the master key | API keys, secrets and MCP credentials are never stored in plain text |
| i18n | Own tiny `t()` (web) and message catalog (server) | No runtime dependency; choosing zh-TW gives byte-identical output to before |
| Tests | Vitest + real Postgres 17 + pgvector | Every provider's HTTP is tested against mock servers |

## UI tour

- **Sidebar**: new conversation, search (with snippets), projects (expandable, showing their conversations), pinned / recent conversations outside projects, archived conversations, Console, Schedules, Usage, Settings, Install app.
- **Chat**: model and reasoning-effort picker, permission-mode picker (Full access shows a clear warning), background-mode switch, approval cards, question cards, in-browser Python cards, tool cards, branch switcher, export, compress earlier messages.
- **Project**: conversations (newest first, continue the latest, add an existing one, remove from project), settings (instructions, default model, permissions, tool filter), files, knowledge bases, Skills, MCP, memory.
- **Settings**: providers, agent and permissions, knowledge bases, Skills, MCP, memory, secrets, storage, backup and restore, A2A, account security, appearance (theme and language). Every item is explained in [docs/configuration.md](docs/configuration.md).
- **Schedules**: task list, run now, run history, triggers (token and last trigger).
- **Usage**: spend caps, daily chart, breakdown by model / kind / conversation / project.

## Quick start (local development)

Requirements: Node.js 20+ (22 recommended), Postgres 16/17 + pgvector, and an S3-compatible bucket (MinIO locally, or an R2 / Neon bucket).

```bash
git clone <your repository URL> edgemind && cd edgemind
npm install

# 1. Database: on Debian/Ubuntu the bundled script starts a local Postgres 17 + pgvector on port 54329
sudo apt-get install -y postgresql-17 postgresql-17-pgvector
./scripts/test-db.sh
#   or just use a Neon connection string

# 2. Environment
cp .env.example .env
#   fill in DATABASE_URL (local: postgres://postgres@127.0.0.1:54329/postgres), S3_*,
#   ENCRYPTION_KEY (openssl rand -base64 32) and JWT_SECRET (openssl rand -base64 48)

# 3. Start the API (:8787) and the frontend (Vite, proxies /api)
set -a; . ./.env; set +a
npm run dev:api          # terminal A
npm run dev              # terminal B, open the URL Vite prints (default http://localhost:5173)
```

On first load the tables are created automatically and you're asked to set a sign-in password (at least 10 characters). Then add your first LLM provider under **Settings → Providers**, tick its models, test the connection and start chatting.

With MinIO locally, set `S3_ENDPOINT` to `http://127.0.0.1:9000` and `S3_REGION` to `us-east-1`, and create the bucket first.

Common commands:

```bash
npm test             # all tests (run ./scripts/test-db.sh first)
npm run typecheck    # shared + server + web type checks
npm run build        # embed migrations → build the web app → bundle the Netlify / Cloudflare functions and smoke-test them
npm run build:vercel # web build + Vercel Build Output (.vercel/output) and its smoke test
npm run check:i18n   # list Chinese text left in web/src outside the locale files
npm run db:generate  # after editing server/src/db/schema.ts: generate and embed a migration
```

## Deploy

| Platform | Guide | Notes |
|---|---|---|
| **Netlify** (primary) | [docs/deploy-netlify.md](docs/deploy-netlify.md) | Built-in background and scheduled functions; nothing extra to set up |
| **Vercel** | [docs/deploy-vercel.md](docs/deploy-vercel.md) | Up to 300 s per request on Hobby; scheduled tasks need an external trigger on Hobby |
| **Cloudflare Pages** | [docs/deploy-cloudflare.md](docs/deploy-cloudflare.md) | Mind the free plan's 10 ms CPU / 50 subrequests per request |
| **Long-running Node server** | [docs/deploy-node.md](docs/deploy-node.md) | orkestr.eu, pxxl.app, Docker, VPS; no 60 s cap, built-in scheduler |

After deploying, go through [docs/verification-checklist.md](docs/verification-checklist.md).

> ⚠️ **Open the site and set the password right after the first deploy.** Until a password is set, whoever opens the site first can finish setup and take full control.

## Project layout

```
web/                 Frontend SPA (React + Vite), PWA (public/manifest*.webmanifest, sw.js)
  src/i18n/          t(), locale dictionaries (zh-TW, en) and translations of server text
server/              Hono API
  src/agent/         Agent loop, permissions, context assembly
  src/llm/           LLM adapters for three protocols (native fetch)
  src/tools/         Built-in tools (search, web, files, code, HTTP, images, sub-agents…)
  src/rag/           Knowledge-base indexing and hybrid search
  src/mcp/           MCP client and OAuth
  src/skills/        Skill storage, import, built-in Skills
  src/memory/        Automatic memory and conversation compression
  src/scheduler/     Cron parsing and scheduled runs
  src/usage/         Usage stats and spend caps
  src/i18n/          Server message catalogs and model-facing prompts (zh-TW, en)
  src/platform/      Netlify / Cloudflare / Vercel / Node platform adapters
  src/db/            Drizzle schema and embedded migrations
  test/              Vitest tests (real Postgres)
shared/              Types, provider catalog and chunker shared by web and server
netlify/functions/   Netlify entries: api.ts, agent-background.ts, cron-tick.ts
functions/[[path]].ts  Cloudflare Pages entry
vercel/api.ts        Vercel function entry (bundled by scripts/build-vercel.mjs)
node/server.ts       Long-running Node server entry
cron-worker/         Optional Cloudflare Worker that triggers scheduled tasks
scripts/             Build, smoke tests, i18n check, local test database
docs/                Deployment and configuration guides
```

## Security

- One owner password: PBKDF2-SHA256 (100,000 iterations); sign-in is an HttpOnly + SameSite=Strict JWT cookie tied to a session row, revocable on sign-out; changing the password signs out every other device.
- CSRF: double-submit token (`X-CSRF-Token` header) + Origin check; sign-in rate limit (5 failures from one IP within 15 minutes pauses it).
- API keys, secrets and MCP credentials: AES-256-GCM with the row ID as AAD; the API only returns masked previews.
- `web_fetch` / `http_request`: http(s) only, resolved over DNS-over-HTTPS with private / reserved addresses blocked, re-checked on every redirect, refused when resolution fails.
- Tool output is treated as untrusted; dangerous tools always pass the permission gate; Full access mode can cap steps, tokens and spend.
- `http_request` secrets are sent only to their allowed domains and masked in responses, errors, run logs and the audit log.

## Documentation

Most guides are written in 正體中文; [docs/deploy-vercel.md](docs/deploy-vercel.md) is in English with a 正體中文 version, and [docs/i18n.md](docs/i18n.md) has an English summary.

| Document | Contents |
|---|---|
| [docs/deploy-netlify.md](docs/deploy-netlify.md) | Netlify: Neon, object storage and CORS, environment variables, build settings, background and scheduled functions, first setup |
| [docs/deploy-vercel.md](docs/deploy-vercel.md) | Vercel: project import, environment and build-time variables, function region, background runs, scheduled tasks, Deployment Protection, troubleshooting ([正體中文](docs/deploy-vercel.zh-TW.md)) |
| [docs/deploy-cloudflare.md](docs/deploy-cloudflare.md) | Cloudflare Pages: build settings, wasm module, free-plan limits, schedule triggers |
| [docs/deploy-node.md](docs/deploy-node.md) | Long-running Node: orkestr.eu, pxxl.app, Docker, built-in scheduler, environment variables |
| [docs/configuration.md](docs/configuration.md) | Every setting in the web UI |
| [docs/backup.md](docs/backup.md) | Backup and restore: contents, key encryption, merge / replace, file format, serverless limits |
| [docs/console.md](docs/console.md) | Console: agents, task dispatch and delegation, group chats, approvals inbox, internals and API |
| [docs/a2a.md](docs/a2a.md) | A2A server and remote agents |
| [docs/verification-checklist.md](docs/verification-checklist.md) | Post-deploy checklist |
| [docs/i18n.md](docs/i18n.md) | Interface language: switching, dictionaries and `t()`, server catalogs, model prompts, adding a language |

Released under the [MIT License](LICENSE).

# Deploy to Vercel

English ｜ [正體中文](deploy-vercel.zh-TW.md)

EdgeMind deploys to Vercel **without the Vercel AI SDK and without Vercel AI Gateway**: model keys are set in the UI as usual, stored encrypted in Neon, and the server calls each provider directly through its own `fetch` adapters.

The build uses the [Build Output API v3](https://vercel.com/docs/build-output-api): `scripts/build-vercel.mjs` copies the web app to `.vercel/output/static` and bundles `vercel/api.ts` with esbuild into one Node.js function that serves every `/api/*` path, SSE streaming included. The whole setup takes about 15 minutes.

## What you need

| Item | Used for | Free tier works |
|---|---|---|
| The EdgeMind repository on GitHub (or GitLab / Bitbucket) | Vercel builds from it | ✅ |
| A Vercel account | Hosts the static app and the function | ✅ (Hobby) |
| A Neon account | Postgres + pgvector | ✅ |
| An S3-compatible bucket | Files, knowledge-base sources, Skills, attachments | ✅ (Neon Object Storage 5 GB, R2 10 GB, etc.) |

Order: **database → object storage → generate keys → import the project and set environment variables → deploy → set the password right away → add providers**.

### What changes compared with Netlify

| | Netlify | Vercel (Hobby) | Vercel (Pro) |
|---|---|---|---|
| Time per request | 60 s | up to 300 s | up to 800 s (set `EDGEMIND_MAX_DURATION`) |
| Background mode | 15-minute Background Function | chained self-requests with `waitUntil` (about 4 minutes each) | same, longer segments |
| Scheduled tasks | built in (every 15 minutes) | external trigger (Vercel Cron only runs once a day on Hobby) | Vercel Cron or external trigger |
| Request / response body | 6 MB | 4.5 MB | 4.5 MB |

Uploads go straight from the browser to S3 and backups are paged, so the body limit doesn't affect normal use.

---

## 1. Create the Neon database

Follow [deploy-netlify.md § 1](deploy-netlify.md#1-建立-neon-postgres) (正體中文); the steps are the same. The only difference is the region:

- New Vercel projects run functions in **Washington, D.C. (`iad1`)**. Pick the Neon region **AWS US East (N. Virginia) (`aws-us-east-1`)** for the lowest latency; it also supports Neon Object Storage.
- If your database is elsewhere, move the function next to it (see [Function region](#function-region)).

Copy the connection string from **Connect** in the Neon console; it is your `DATABASE_URL`. pgvector is enabled automatically by the first migration.

## 2. Create the object storage bucket

Same as [deploy-netlify.md § 2](deploy-netlify.md#2-建立物件儲存-bucket) (正體中文). The bucket must allow your site's origin for CORS, because the browser uploads directly with presigned URLs. EdgeMind sets CORS itself on the first upload when the key has `PutBucketCors`; otherwise **Settings → Storage** shows the rules to add by hand. Remember to include every domain you use (`*.vercel.app` and your custom domain).

## 3. Generate the two keys

```bash
openssl rand -base64 32   # → ENCRYPTION_KEY (32 bytes)
openssl rand -base64 48   # → JWT_SECRET (at least 32 characters)
```

Without openssl:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
node -e "console.log(require('crypto').randomBytes(48).toString('base64'))"
```

- `ENCRYPTION_KEY` encrypts every API key, secret and MCP credential in the database. **Don't change it after deploying**, or the stored values can't be decrypted and must be entered again. Keep a safe copy. If you also deploy to Netlify or Cloudflare against the same database, use the **same** `ENCRYPTION_KEY` there.
- `JWT_SECRET` signs sign-in cookies and internal HMAC tokens (background runs, schedule triggers). Changing it signs everyone out. It may differ between platforms.

## 4. Import the project

1. Vercel → **Add New… → Project**, import the EdgeMind repository.
2. Build settings. `vercel.json` already sets the install and build commands, so leave the overrides off:

   | Field | Value |
   |---|---|
   | Framework Preset | **Other** |
   | Root Directory | `./` (the repository root; don't pick `server` or `web`) |
   | Install Command | from `vercel.json`: `npm ci` |
   | Build Command | from `vercel.json`: `npm run build:vercel` |
   | Output Directory | leave empty (the build writes `.vercel/output` itself) |

   > ⚠️ EdgeMind uses npm workspaces. If Vercel suggests a subfolder as the root, change it back to the repository root: the root build handles shared, server and web in one go.

3. Expand **Environment Variables** and add:

   | Variable | Example / notes |
   |---|---|
   | `DATABASE_URL` | Neon connection string |
   | `S3_ENDPOINT` | Storage endpoint (without the bucket) |
   | `S3_REGION` | `auto`, `us-east-1`… |
   | `S3_BUCKET` | `edgemind` |
   | `S3_ACCESS_KEY_ID` | Access key ID |
   | `S3_SECRET_ACCESS_KEY` | Secret access key |
   | `S3_FORCE_PATH_STYLE` | Optional, default `true` |
   | `ENCRYPTION_KEY` | Output of `openssl rand -base64 32` |
   | `JWT_SECRET` | Output of `openssl rand -base64 48` |

   - Apply them to **Production** (and **Preview** if you deploy previews; ideally point previews at a separate Neon branch).
   - Mark the keys as **Sensitive** if you like.
   - Everything else (LLMs, search, embeddings, MCP…) is configured in the web UI after deploying; **no** environment variables are needed for it.
   - The optional build-time variables are listed under [Build-time variables](#build-time-variables).

4. Click **Deploy**. The build takes about 2–4 minutes: embed migrations, build the web app, bundle the function, then a smoke test that loads the bundle and checks `/api/status`. The build log ends with a line like `vercel output: .vercel/output (maxDuration 300s, no Vercel Cron)`.

5. Check **Settings → Functions**: **Fluid compute** should be on (the default for new projects). The 300-second limit on Hobby assumes it.

### What gets deployed

| Item | What it does |
|---|---|
| Static files | The SPA from `web/dist`; `/assets/*` cached for a year, `sw.js` not cached; any other path falls back to `index.html` |
| Function `api` (Node.js 22, streaming) | Every `/api/*` request and `/.well-known/agent-card.json` (A2A); chat streams over SSE; background runs and knowledge-base reindexing chain through it |
| Vercel Cron (optional) | Only when `VERCEL_CRON_SCHEDULE` is set at build time; calls `/api/cron/vercel` |

Security headers (`X-Content-Type-Options`, `Referrer-Policy`, `X-Frame-Options`) match the Netlify deploy.

---

## 5. Set the sign-in password right away (important)

> ⚠️ **Open the site as soon as the deploy finishes.** Until a password is set, whoever opens the site first can finish setup and get full control, including your API keys and data.

1. Open `https://your-project.vercel.app`.
   - If an environment variable is missing or malformed you'll see a page listing the problems. Fix them, then **Deployments → ⋯ → Redeploy**: environment changes only apply to new deployments.
2. The first load creates the tables (migrations) and then shows the password screen. Use at least 10 characters.
3. Change it later under **Settings → Account security** (doing so signs out every other device).

Forgot the password? Run this in the Neon SQL Editor, then **immediately** open the site and set a new one (all data is kept):

```sql
DELETE FROM sessions;
DELETE FROM users;
```

## 6. First setup

1. **Settings → Providers → Add**: type "LLM", pick a preset (OpenAI, Anthropic, Gemini, OpenRouter…), enter the API key → **Test connection** → save.
2. In the provider's ⋯ menu choose **Models** and tick the models you want (adjust the vision / tools / reasoning flags if needed).
3. **Settings → Agent and permissions**: choose the default model.
4. (Recommended) add a search provider so `web_search` works.
5. Optional: **Settings → Appearance → Language** switches the UI to 正體中文.
6. Start a new conversation.

Every setting is explained in [configuration.md](configuration.md); go through [verification-checklist.md](verification-checklist.md) after deploying (both 正體中文).

---

## Build-time variables

These are read by `scripts/build-vercel.mjs` during the build, so set them in **Settings → Environment Variables** and **redeploy** after changing them.

| Variable | Notes |
|---|---|
| `EDGEMIND_MAX_DURATION` | The function's `maxDuration` in seconds. Default `300` (the Hobby maximum with Fluid compute); minimum `60`. Pro and Enterprise allow up to `800`. Streaming segments and background drives keep a 30–80 second margin for saving the step log and handing over. |
| `EDGEMIND_FUNCTION_REGION` | One region code such as `iad1`, `sfo1`, `fra1`, `sin1`, `hnd1`. Put the function next to your Neon database. Unset = the project's default region. |
| `VERCEL_CRON_SCHEDULE` | For example `*/15 * * * *`. Adds a Vercel Cron job that calls `/api/cron/vercel`. Needs `CRON_SECRET` too. On Hobby any schedule more frequent than once a day **fails the deployment**, so leave it unset there. |
| `CRON_SECRET` | Runtime variable used with `VERCEL_CRON_SCHEDULE`: any long random string. Vercel sends it as `Authorization: Bearer …`; without it `/api/cron/vercel` answers 401. |

## Function region

Every database query crosses the network, so the distance between the function and Neon matters more than anything else for speed. Either:

- set `EDGEMIND_FUNCTION_REGION` (for example `fra1` for a Neon project in `aws-eu-central-1`, `sin1` for `aws-ap-southeast-1`), or
- leave it unset and change **Settings → Functions → Function Regions** in the dashboard.

Hobby allows a single region. After deploying, the deployment summary shows which region the function runs in.

## Long runs and background mode

- **Foreground chat**: each streaming segment runs until its budget (about 220 seconds with the default 300 s `maxDuration`), then checkpoints and sends `continue`; the browser starts the next segment automatically. A model step that is still running at the hard deadline finishes in background mode instead of being redone.
- **Background mode** (the "Background" switch next to the input): Vercel has no 15-minute Background Function, so EdgeMind uses the same approach as Cloudflare. It sends a signed self-request to `/api/internal/runs/:id/drive`, which answers 202 right away and keeps working inside `waitUntil` for one segment (about 4 minutes), then chains the next request until the run ends. Closing the tab doesn't stop it.
- Knowledge-base reindexing after an embedding-model change runs the same way.
- Python (`code_run` with Python) needs the browser, so it returns an error in background mode and suggests JavaScript or the `e2b-sandbox` / `vercel-sandbox` Skill instead.

### Preview deployments and Deployment Protection

If **Deployment Protection** covers your preview deployments, the self-requests above are blocked on preview URLs and background runs stay at "waiting". Turn on **Settings → Deployment Protection → Protection Bypass for Automation**; Vercel then provides `VERCEL_AUTOMATION_BYPASS_SECRET` to the function, and EdgeMind sends it on every self-request. Production domains aren't affected.

## Scheduled tasks

EdgeMind's scheduled tasks need something to call its dispatcher every few minutes.

### Hobby: an external trigger (recommended)

Vercel Cron only runs once a day on Hobby, which is too coarse. Use one of:

- the Cloudflare Worker in [`cron-worker/`](../cron-worker/README.md) (free), or
- an external service such as cron-job.org,

to call every 5–15 minutes:

```
POST https://your-domain/api/cron/tick
Authorization: Bearer <token from the Schedules page>
```

Generate the token on EdgeMind's **Schedules** page (it is stored encrypted and can be regenerated). A check with nothing due only reads a hint file in object storage and doesn't wake Neon, so a short interval is fine.

### Pro: Vercel Cron

1. Add `CRON_SECRET` (a long random string) and `VERCEL_CRON_SCHEDULE` (for example `*/5 * * * *`) under **Settings → Environment Variables**.
2. Redeploy. The cron job appears under **Settings → Cron Jobs** and only runs on the production deployment.
3. The **Schedules** page shows `vercel-cron` as the last trigger.

Several triggers at once never run a task twice: every due task is claimed with a lease. Missed slots aren't replayed.

> Vercel now calls Cron Jobs a legacy feature and plans to migrate them to its newer Schedules product. EdgeMind uses the Build Output `crons` entry, which keeps working; the external trigger doesn't depend on either.

## Custom domain

After adding a domain under **Settings → Domains**:

- Object-storage CORS must include the new origin. EdgeMind adds it on the first upload from that domain when the key allows; services where you set CORS by hand (such as R2 object tokens) need it added manually.
- The MCP OAuth callback becomes `https://new-domain/api/mcp/oauth/callback`; update it where an MCP server registered the old one, or authorize again.
- External cron triggers must call the new domain (or keep the `vercel.app` one).

## Updating

Pushing to the connected branch redeploys automatically. New database migrations run on the first request to the new version.

## Local check and prebuilt deploys

```bash
npm run build:vercel            # builds .vercel/output and runs the smoke test
npx vercel deploy --prebuilt    # optional: upload the local build instead of building on Vercel
```

`.vercel/output` is git-ignored.

## Troubleshooting

| Symptom | Likely cause |
|---|---|
| Build fails with `Missing script: "build:vercel"` or can't find `web/dist` | The Root Directory points at a subfolder. Set it back to the repository root and redeploy |
| The site shows the "environment variables" error page | A variable is missing or malformed (for example `ENCRYPTION_KEY` isn't 32 bytes). Fix it and **redeploy** |
| `/api/*` returns the HTML page | The build didn't produce `.vercel/output`, usually because a Framework Preset or Output Directory override replaced the Build Output. Use Preset **Other** with no overrides |
| 504 `FUNCTION_INVOCATION_TIMEOUT` | `EDGEMIND_MAX_DURATION` is higher than your plan allows, or Fluid compute is off. Use `300` on Hobby and turn Fluid compute on |
| Background mode stays at "waiting" on a preview URL | Deployment Protection blocks the self-request; turn on Protection Bypass for Automation |
| Deployment fails with "Hobby accounts are limited to daily cron jobs" | `VERCEL_CRON_SCHEDULE` is set on Hobby. Remove it and use an external trigger |
| `/api/cron/vercel` returns 401 in the logs | `CRON_SECRET` isn't set, or it changed without a redeploy |
| Scheduled tasks never run | No trigger is calling `/api/cron/tick`, or the token is wrong. Check "Last trigger" on the Schedules page |
| Uploads stall at 0% or the last part of a large upload fails | Bucket CORS doesn't include the current origin, or doesn't expose `ETag` |
| Everything is slow | The function region is far from the Neon region; see [Function region](#function-region) |

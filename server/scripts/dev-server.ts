// Local dev API on :8787 (Vite proxies /api here). Uses node-postgres for a local DB,
// or the Neon driver when DATABASE_URL points at Neon.
import { serve } from "@hono/node-server";
import { createApp } from "../src/app";
import { createNeonDatabase, type Database } from "../src/db/client";
import { createPgDatabase } from "../src/db/node-pg";
import { ENV_KEYS, OPTIONAL_ENV_KEYS } from "../src/env";
import { useNodeQuickJS } from "../src/sandbox/quickjs-node";
import { neonConfig } from "@neondatabase/serverless";

useNodeQuickJS();

const env = Object.fromEntries([...ENV_KEYS, ...OPTIONAL_ENV_KEYS].map((k) => [k, process.env[k]]));

const localDatabase = (url: string): Database => createPgDatabase(url, { max: 10 });

// DEV_DB_DRIVER=neon: use the production driver (neon-http) even for a local DB, through a local Neon HTTP endpoint
// (e2e/support/neon-http-proxy.mjs, NEON_FETCH_ENDPOINT) — reproduces what Netlify / Cloudflare actually run.
if (process.env.NEON_FETCH_ENDPOINT) neonConfig.fetchEndpoint = process.env.NEON_FETCH_ENDPOINT;
const useNeon = (url: string) => process.env.DEV_DB_DRIVER === "neon" || /neon\.tech/.test(url);

let local: Database | undefined;
const app = createApp({
  getDatabase: (e) => (useNeon(e.DATABASE_URL) ? createNeonDatabase(e.DATABASE_URL) : (local ??= localDatabase(e.DATABASE_URL))),
  platform: { name: "node" },
});

serve({ fetch: (req) => app.fetch(req, env), port: 8787 }, (i) => console.log(`EdgeMind API on http://127.0.0.1:${i.port}`));

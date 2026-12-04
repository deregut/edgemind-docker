// EdgeMind 排程觸發器（Cloudflare Worker，免費方案即可）
// 定時呼叫 EdgeMind 的 /api/cron/tick。用於沒有內建排程的部署：Cloudflare Pages、Vercel Hobby，
// 以及會在閒置時休眠的 Hugging Face Space（定時請求同時負責把 Space 叫醒）。
// 部署：見 cron-worker/README.md。EDGEMIND_URL、CRON_TOKEN、HF_TOKEN 是這個 Worker 自己的變數（不是 EdgeMind 的環境變數）。
//   EDGEMIND_URL  EdgeMind 網址，例如 https://your-edgemind.pages.dev 或 https://<帳號>-<space>.hf.space
//   CRON_TOKEN    EdgeMind「排程」頁產生的 token（secret）
//   HF_TOKEN      選填：私人（private）Hugging Face Space 才需要的 HF Access Token（secret）。
//                 設定後 HF token 放在 Authorization 標頭，CRON_TOKEN 改放在 ?token= 查詢參數。
export default {
  async scheduled(_event, env, ctx) {
    ctx.waitUntil(tick(env));
  },
  // 手動測試：瀏覽 Worker 網址不會觸發（避免被任何人呼叫），只回報設定是否完整
  async fetch(_req, env) {
    return new Response(env.EDGEMIND_URL && env.CRON_TOKEN ? "ok" : "missing EDGEMIND_URL / CRON_TOKEN", { status: 200 });
  },
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function tick(env) {
  const base = `${String(env.EDGEMIND_URL).replace(/\/$/, "")}/api/cron/tick`;
  const headers = { "x-edgemind-cron-source": "cloudflare-worker" };
  let url = base;
  if (env.HF_TOKEN) {
    headers.authorization = `Bearer ${env.HF_TOKEN}`;
    url = `${base}?token=${encodeURIComponent(env.CRON_TOKEN)}`;
  } else {
    headers.authorization = `Bearer ${env.CRON_TOKEN}`;
  }
  // A sleeping Space answers with a startup page / 5xx while the container boots: retry a few times.
  const tries = Number(env.WAKE_RETRIES ?? 4);
  for (let i = 0; i < tries; i++) {
    let res;
    try {
      res = await fetch(url, { method: "POST", headers });
    } catch (e) {
      console.log("edgemind tick failed", String(e));
      await sleep(20_000);
      continue;
    }
    const text = await res.text();
    const json = (res.headers.get("content-type") ?? "").includes("application/json");
    console.log("edgemind tick", res.status, text.slice(0, 300));
    if (json && res.status < 500) return;
    if (i < tries - 1) await sleep(20_000);
  }
}

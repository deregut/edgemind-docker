/**
 * A fixed chat scenario whose wire requests to the (mock) model are compared across versions: system prompt sections
 * (project instructions, Skills, secrets, plan-mode notice), every built-in tool's description / schema, tool results
 * and error texts (todo, file tools, unknown tool, bad arguments, http_request with a missing secret, get_time).
 * prompt-identity.test.ts runs it; the zh-TW capture must equal the snapshot taken from `main`.
 * Only uses APIs that exist in every version, so the same file runs against older trees.
 */
import { expect } from "vitest";
import { callsReply, textReply, type Harness } from "./harness";

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
const ISO = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z/g;

/** Volatile values (ids, timestamps) replaced so captures from different runs / trees compare equal. */
export function normalize(v: unknown): unknown {
  return JSON.parse(JSON.stringify(v).replace(UUID, "<uuid>").replace(ISO, "<iso>"));
}

/** Text the user / project typed in the scenario (never translated). */
export const USER_TEXT = ["請幫我整理專案檔案", "專案指示：回答要精簡。", "提示專案", "第二個問題"];

export async function runScenario(h: Harness): Promise<unknown[]> {
  const c = h.client();
  const p = await c.post("/projects", { name: USER_TEXT[2], instructions: USER_TEXT[1] });
  expect(p.status).toBe(201);
  expect((await c.post("/secrets", { name: "MY_API_KEY", value: "secret-value-123", allowedDomains: ["api.example.com"] })).status).toBe(201);
  expect((await c.post("/secrets", { name: "NO_DOMAIN_KEY", value: "secret-value-456" })).status).toBe(201);
  h.llmBodies.length = 0;
  h.script.push(
    callsReply([
      { id: "c1", name: "todo", args: { items: [{ content: "整理", status: "pending" }] } },
      { id: "c2", name: "file_read", args: { path: "missing.md" } },
      { id: "c3", name: "no_such_tool", args: {} },
      { id: "c4", name: "get_time", args: { tz: "Not/AZone" } },
      { id: "c5", name: "file_edit", args: { path: "a.md", old_string: "", new_string: "x" } },
    ]),
    callsReply([{ id: "c6", name: "http_request", args: { url: "https://api.example.com/x?k={{secret:MISSING_KEY}}" } }]),
    textReply("好的"),
  );
  const r1 = await h.chat({ content: USER_TEXT[0], projectId: p.body.id, permissionMode: "full" });
  expect(r1.status).toBe(200);
  // plan mode: the "# 密鑰" section carries the http_request-unavailable notice; only read tools are offered
  h.script.push(textReply("了解"));
  const r2 = await h.chat({ content: USER_TEXT[3], projectId: p.body.id, permissionMode: "plan" });
  expect(r2.status).toBe(200);
  return normalize(h.llmBodies) as unknown[];
}

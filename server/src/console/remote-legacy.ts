/**
 * Remote agents over the legacy EdgeMind Agent API (/api/agent-api/v1, routes/agent-api.ts on the other deployment),
 * with a Bearer token. Used for remote agents whose remote_protocol is 'edgemind' (every remote agent saved before A2A,
 * and new ones whose peer has no A2A); A2A agents go through ./remote.ts. The token is stored AES-GCM encrypted
 * (AAD `agent:{id}:token`). Remote runs have no completion callback here, so their state is polled by the
 * orchestrator's passes (cron ticks, console page polling).
 */
import type { InboxItemDTO, RunStatus } from "../../../shared/src/index";
import type { AppDeps, Ctx } from "../context";
import { BadInput } from "../lib/errors";
import { decryptSecret } from "../lib/crypto";
import type { AgentRow, Runner, RunState } from "./runners";
import { lmsg, LocalizedError, Msg, tr } from "../i18n";

const TIMEOUT_MS = 20_000;
export const tokenAad = (agentId: string) => `agent:${agentId}:token`;

/** https://host[/base] (http only for localhost, for development); no credentials, query or fragment. */
export function normalizeRemoteUrl(raw: unknown): string {
  if (typeof raw !== "string" || !raw.trim()) throw new BadInput(lmsg("console.enterTheRemoteUrl"));
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    throw new BadInput(lmsg("console.theRemoteUrlIsMalformed"));
  }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
  if (u.protocol !== "https:" && !(u.protocol === "http:" && local)) throw new BadInput(lmsg("console.theRemoteUrlMustBe"));
  if (u.username || u.password) throw new BadInput(lmsg("console.theRemoteUrlCantContain"));
  const path = u.pathname.replace(/\/+$/, "").replace(/\/api$/, "");
  return `${u.protocol}//${u.host}${path}`;
}

export class RemoteError extends LocalizedError {
  constructor(public status: number, message: string | Msg) {
    super(message);
  }
}

export interface LegacyInfo { app?: string; version?: string; apiVersion?: number; projects?: { id: string; name: string }[] }

export function legacyRemoteClient(deps: AppDeps) {
  const f = deps.fetch ?? ((...a: Parameters<typeof fetch>) => fetch(...a));

  async function token(c: Ctx, agent: AgentRow): Promise<string> {
    if (!agent.remoteTokenEnc) throw new LocalizedError(lmsg("console.remoteAgentHasNoToken", { name: agent.name }));
    return decryptSecret(agent.remoteTokenEnc, c.get("encKey"), tokenAad(agent.id));
  }

  async function call<T>(base: string, tok: string, method: string, path: string, body?: unknown): Promise<T> {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), TIMEOUT_MS);
    try {
      const res = await f(`${base}/api/agent-api/v1${path}`, {
        method, signal: ctl.signal,
        headers: { authorization: `Bearer ${tok}`, accept: "application/json", ...(body !== undefined ? { "content-type": "application/json" } : {}) },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      const text = await res.text();
      let data: any;
      try {
        data = text ? JSON.parse(text) : undefined;
      } catch {
        data = undefined;
      }
      if (!res.ok) throw new RemoteError(res.status, data?.message ?? lmsg("console.theRemoteRespondedHttp", { status: res.status }));
      return data as T;
    } catch (e) {
      if (e instanceof RemoteError) throw e;
      throw new RemoteError(0, (e as Error).name === "AbortError" ? lmsg("console.theRemoteTimedOut") : lmsg("console.cantReachTheRemote", { e }));
    } finally {
      clearTimeout(timer);
    }
  }

  const agentCall = async <T>(c: Ctx, agent: AgentRow, method: string, path: string, body?: unknown) =>
    call<T>(agent.remoteUrl ?? "", await token(c, agent), method, path, body);

  /** GET /info: checks reachability and the token; an EdgeMind answers { app: "EdgeMind", apiVersion: 1, projects }. */
  async function info(base: string, tok: string): Promise<LegacyInfo> {
    const r = await call<LegacyInfo>(base, tok, "GET", "/info");
    if (!r || typeof r !== "object" || !Array.isArray(r.projects)) throw new RemoteError(0, lmsg("console.theOtherSideIsntAn"));
    return r;
  }

  const runner: Runner = {
    async start(c, agent, a) {
      try {
        const r = await agentCall<{ runId: string; conversationId: string }>(c, agent, "POST", "/runs", {
          prompt: a.prompt, title: a.title, ...(a.conversationId ? { conversationId: a.conversationId } : { projectId: agent.remoteProjectId || undefined }),
        });
        return r;
      } catch (e) {
        if (e instanceof RemoteError && e.status === 409) return { busy: true };
        throw e;
      }
    },
    async state(c, agent, runId): Promise<RunState> {
      try {
        const r = await agentCall<{ status: RunStatus; finalText: string | null; error: string | null; pendingApprovals: number }>(c, agent, "GET", `/runs/${encodeURIComponent(runId)}`);
        return { status: r.status, finalText: r.finalText, error: r.error, pendingApprovals: r.pendingApprovals ?? 0 };
      } catch (e) {
        if (e instanceof RemoteError && e.status === 404) return { status: "missing", finalText: null, error: tr(c, "console.theRemoteCantFindThis"), pendingApprovals: 0 };
        throw e;
      }
    },
    async stop(c, agent, runId) {
      await agentCall(c, agent, "POST", `/runs/${encodeURIComponent(runId)}/stop`, {}).catch(() => {});
    },
  };

  /** Pending approvals / questions of the agent's runs on the other deployment. */
  async function inbox(c: Ctx, a: AgentRow): Promise<InboxItemDTO[]> {
    try {
      const r = await agentCall<{ approvals: any[] }>(c, a, "GET", "/approvals");
      return r.approvals.map((x): InboxItemDTO => ({
        id: `${a.id}:${x.id}`, runId: x.runId, conversationId: x.conversationId, conversationTitle: x.conversationTitle ?? null, toolCallId: x.toolCallId,
        toolName: x.toolName, args: x.args, kind: x.kind, risk: "remote", createdAt: x.createdAt, agentId: a.id, source: "task", remote: true,
      }));
    } catch {
      return [];
    }
  }

  /** Decide an approval (or answer a question) of a run on the other deployment. */
  async function decide(c: Ctx, a: AgentRow, runId: string, toolCallId: string, v: { answer?: string; decision?: string }) {
    const payload = v.answer ? { toolCallId, answer: v.answer } : { toolCallId, decision: v.decision };
    return agentCall(c, a, "POST", `/runs/${encodeURIComponent(runId)}/approvals`, payload);
  }

  return { runner, call, agentCall, token, info, inbox, decide };
}

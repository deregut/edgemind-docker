/**
 * A2A client: talks to any agent that publishes an Agent Card, whatever built it.
 *
 * Discovery reads the card (the URL given, or /.well-known/agent-card.json under it), picks the first interface it
 * declares that we speak (JSON-RPC or HTTP+JSON, A2A 1.0 or 0.3; the card's own order is the preference, §8.3.2), and
 * reads how to authenticate (HTTP bearer, API key in a header or the query, or an OAuth / OpenID access token sent as a
 * bearer). Calls never block: SendMessage asks to return at once and the task is polled with GetTask.
 */
import {
  A2AError, ERR, message03, normSendResult, normTask, type A2AVersion, type Binding, type Message, type SendResult, type Task,
} from "./protocol";
import { lmsg, MsgList, tz, type Msg } from "../i18n";

export type Fetch = (input: string, init?: RequestInit) => Promise<Response>;
export interface A2AInterface { url: string; binding: Binding; version: A2AVersion; tenant?: string }
export interface A2AAuth { type: "none" | "bearer" | "apiKey"; name?: string; in?: "header" | "query" }
export interface CardSummary {
  name: string;
  description: string;
  version: string;
  provider: string | null;
  skills: { id: string; name: string; description: string }[];
  streaming: boolean;
  extensions: string[];
}
export interface Discovery { cardUrl: string; card: Record<string, unknown>; summary: CardSummary; iface: A2AInterface; auth: A2AAuth; authNote: string | null }

const TIMEOUT_MS = 20_000;
const CARD_TIMEOUT_MS = 10_000;

/** https URL (http only for localhost, for development); no credentials or fragment. */
export function normalizeAgentUrl(raw: unknown, what: string | Msg = lmsg("a2a.url")): string {
  if (typeof raw !== "string" || !raw.trim()) throw new A2AError(ERR.invalidParams, lmsg("a2a.enterThe", { what }));
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    throw new A2AError(ERR.invalidParams, lmsg("a2a.theIsMalformed", { what }));
  }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
  if (u.protocol !== "https:" && !(u.protocol === "http:" && local)) throw new A2AError(ERR.invalidParams, lmsg("a2a.theMustBeHttps", { what }));
  if (u.username || u.password) throw new A2AError(ERR.invalidParams, lmsg("a2a.theMustNotContainA", { what }));
  u.hash = "";
  const s = u.toString();
  return u.search ? s : s.replace(/\/+$/, "");
}

async function fetchWithTimeout(f: Fetch, url: string, init: RequestInit, ms: number): Promise<Response> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), ms);
  try {
    return await f(url, { ...init, signal: ctl.signal });
  } catch (e) {
    throw new A2AError(0, (e as Error).name === "AbortError" ? lmsg("a2a.connectionTimedOut") : lmsg("common.couldntConnect", { e }));
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------- discovery

function cardCandidates(url: string): string[] {
  const u = new URL(url);
  if (/\.json$/i.test(u.pathname)) return [url];
  const base = url.replace(/\/+$/, "");
  const out = [`${base}/.well-known/agent-card.json`];
  if (u.pathname !== "/" && u.pathname !== "") out.push(`${u.origin}/.well-known/agent-card.json`);
  out.push(`${base}/.well-known/agent.json`); // A2A ≤ 0.2
  if (u.pathname !== "/" && u.pathname !== "") out.push(`${u.origin}/.well-known/agent.json`);
  return [...new Set(out)];
}

const normBinding = (b: unknown): Binding | null => {
  const s = typeof b === "string" ? b.toUpperCase().replace(/[-_\s]/g, "") : "";
  if (s === "JSONRPC") return "JSONRPC";
  if (s === "HTTP+JSON" || s === "HTTPJSON" || s === "REST") return "HTTP+JSON";
  return null;
};
const normVersion = (v: unknown): A2AVersion | null => {
  if (typeof v !== "string") return null;
  const s = v.trim();
  if (/^1\.0(\.|$)/.test(s)) return "1.0";
  if (/^0\.3(\.|$)/.test(s)) return "0.3";
  if (/^0\.2(\.|$)/.test(s)) return "0.3"; // 0.2.x uses the 0.3 wire format (message/send, kind discriminators)
  return null;
};

/** The first interface of the card we speak, in the card's order. */
export function chooseInterface(card: any): A2AInterface {
  const declared: { url: unknown; binding: unknown; version: unknown; tenant?: unknown }[] = [];
  if (Array.isArray(card?.supportedInterfaces)) {
    for (const i of card.supportedInterfaces) declared.push({ url: i?.url, binding: i?.protocolBinding, version: i?.protocolVersion, tenant: i?.tenant });
  }
  if (typeof card?.url === "string") {
    // v0.3 card: main url + preferredTransport (default JSON-RPC), then additionalInterfaces
    const v = typeof card.protocolVersion === "string" ? card.protocolVersion : "0.3";
    declared.push({ url: card.url, binding: card.preferredTransport ?? "JSONRPC", version: v });
    for (const i of Array.isArray(card.additionalInterfaces) ? card.additionalInterfaces : []) declared.push({ url: i?.url, binding: i?.transport, version: v });
  }
  for (const d of declared) {
    const binding = normBinding(d.binding);
    const version = normVersion(d.version);
    if (!binding || !version || typeof d.url !== "string") continue;
    let url: string;
    try {
      url = normalizeAgentUrl(d.url, lmsg("a2a.agentEndpoint"));
    } catch {
      continue;
    }
    return { url, binding, version, ...(typeof d.tenant === "string" && d.tenant ? { tenant: d.tenant } : {}) };
  }
  const seen = declared.map((d) => `${String(d.binding)} ${String(d.version)}`).join("、") || lmsg("a2a.noInterfacesDeclared");
  throw new A2AError(ERR.unsupported, lmsg("a2a.thisAgentHasNoInterface", { seen }));
}

/** How the card asks clients to authenticate. */
export function chooseAuth(card: any): { auth: A2AAuth; note: string | null } {
  const schemes = card?.securitySchemes && typeof card.securitySchemes === "object" ? (card.securitySchemes as Record<string, any>) : {};
  // which schemes are required: v1.0 securityRequirements [{ schemes: { name: { list } } }], v0.3 security [{ name: [] }]
  const required: string[] = [];
  for (const r of Array.isArray(card?.securityRequirements) ? card.securityRequirements : []) required.push(...Object.keys(r?.schemes ?? {}));
  for (const r of Array.isArray(card?.security) ? card.security : []) required.push(...Object.keys(r ?? {}));
  const names = required.length ? [...new Set(required)] : Object.keys(schemes);
  if (!names.length) return { auth: { type: "none" }, note: null };
  let fallback: { auth: A2AAuth; note: string | null } | null = null;
  for (const n of names) {
    const s = schemes[n] ?? {};
    const http = s.httpAuthSecurityScheme ?? (s.type === "http" ? s : null);
    if (http && /^bearer$/i.test(String(http.scheme ?? ""))) return { auth: { type: "bearer" }, note: null };
    const key = s.apiKeySecurityScheme ?? (s.type === "apiKey" ? s : null);
    if (key && typeof key.name === "string") {
      const where = String(key.location ?? key.in ?? "header").toLowerCase();
      if (where === "header" || where === "query") return { auth: { type: "apiKey", name: key.name, in: where }, note: null };
    }
    if ((s.oauth2SecurityScheme || s.type === "oauth2" || s.openIdConnectSecurityScheme || s.type === "openIdConnect") && !fallback) {
      fallback = { auth: { type: "bearer" }, note: tz("a2a.theAgentUsesOauthOpenid") };
    }
  }
  if (fallback) return fallback;
  throw new A2AError(ERR.unsupported, lmsg("a2a.theAuthenticationTheAgentRequires", { names: names.join("、") }));
}

function summarize(card: any): CardSummary {
  return {
    name: String(card?.name ?? "").slice(0, 120) || "A2A Agent",
    description: String(card?.description ?? "").slice(0, 1000),
    version: String(card?.version ?? ""),
    provider: typeof card?.provider?.organization === "string" ? card.provider.organization : null,
    skills: (Array.isArray(card?.skills) ? card.skills : []).slice(0, 50).flatMap((s: any) => (typeof s?.id === "string" ? [{ id: s.id, name: String(s.name ?? s.id), description: String(s.description ?? "").slice(0, 300) }] : [])),
    streaming: card?.capabilities?.streaming === true,
    extensions: (Array.isArray(card?.capabilities?.extensions) ? card.capabilities.extensions : []).flatMap((e: any) => (typeof e?.uri === "string" ? [e.uri] : [])),
  };
}

export async function discover(f: Fetch, rawUrl: string, credential?: string | null): Promise<Discovery> {
  const url = normalizeAgentUrl(rawUrl, lmsg("common.agentUrl"));
  const tried: (string | Msg)[] = [];
  for (const cardUrl of cardCandidates(url)) {
    let res = await fetchWithTimeout(f, cardUrl, { headers: { accept: "application/json" } }, CARD_TIMEOUT_MS).catch((e) => {
      tried.push(`${cardUrl}：${(e as Error).message}`);
      return null;
    });
    // a card is normally public; some agents still want the credential for it
    if (res && (res.status === 401 || res.status === 403) && credential) {
      res = await fetchWithTimeout(f, cardUrl, { headers: { accept: "application/json", authorization: `Bearer ${credential}` } }, CARD_TIMEOUT_MS).catch(() => null);
    }
    if (!res) continue;
    if (!res.ok) {
      tried.push(`${cardUrl}：HTTP ${res.status}`);
      continue;
    }
    const card = await res.json().catch(() => null);
    if (!card || typeof card !== "object" || typeof (card as any).name !== "string") {
      tried.push(lmsg("a2a.notAnAgentCard", { cardUrl }));
      continue;
    }
    const iface = chooseInterface(card);
    const { auth, note } = chooseAuth(card);
    return { cardUrl, card: card as Record<string, unknown>, summary: summarize(card), iface, auth, authNote: note };
  }
  throw new A2AError(ERR.invalidParams, lmsg("a2a.agentCardNotFound", { tried: new MsgList(tried, "；") }));
}

// ---------------------------------------------------------------- calls

export interface SendOptions {
  text: string;
  /** Data parts sent with the text (structured answers). */
  data?: unknown[];
  contextId?: string | null;
  taskId?: string | null;
  skill?: string | null;
}

export class A2AClient {
  constructor(private f: Fetch, private iface: A2AInterface, private auth: A2AAuth, private credential: string | null) {}

  private headers(json: boolean): Record<string, string> {
    const h: Record<string, string> = {
      accept: this.iface.binding === "HTTP+JSON" ? "application/a2a+json, application/json" : "application/json",
      "a2a-version": this.iface.version,
    };
    if (json) h["content-type"] = this.iface.binding === "HTTP+JSON" && this.iface.version === "1.0" ? "application/a2a+json" : "application/json";
    if (this.credential && this.auth.type === "bearer") h.authorization = `Bearer ${this.credential}`;
    if (this.credential && this.auth.type === "apiKey" && this.auth.in !== "query" && this.auth.name) h[this.auth.name.toLowerCase()] = this.credential;
    return h;
  }

  private withQueryKey(url: string): string {
    if (!(this.credential && this.auth.type === "apiKey" && this.auth.in === "query" && this.auth.name)) return url;
    const u = new URL(url);
    u.searchParams.set(this.auth.name, this.credential);
    return u.toString();
  }

  private async http(method: string, url: string, body?: unknown): Promise<any> {
    const res = await fetchWithTimeout(this.f, this.withQueryKey(url), { method, headers: this.headers(body !== undefined), body: body !== undefined ? JSON.stringify(body) : undefined }, TIMEOUT_MS);
    const text = await res.text();
    let data: any;
    try {
      data = text ? JSON.parse(text) : undefined;
    } catch {
      data = undefined;
    }
    if (res.status === 401 || res.status === 403) throw new A2AError(res.status, lmsg("a2a.theAgentRejectedTheCredentials", { status: res.status, error: data?.error?.message ?? data?.message ?? lmsg("a2a.tokenInvalidOrNoPermission") }));
    return { res, data };
  }

  private async rpc(method: string, params: unknown): Promise<any> {
    const { res, data } = await this.http("POST", this.iface.url, { jsonrpc: "2.0", id: crypto.randomUUID(), method, params });
    if (data?.error) throw new A2AError(Number(data.error.code) || ERR.internal, data.error.message != null ? String(data.error.message) : lmsg("a2a.theAgentReturnedAnError"));
    if (!res.ok) throw new A2AError(ERR.internal, lmsg("a2a.theAgentRespondedWithHttp", { status: res.status }));
    if (!data || !("result" in data)) throw new A2AError(ERR.invalidAgentResponse, lmsg("a2a.theAgentsResponseIsntA"));
    return data.result;
  }

  private restPath(p: string): string {
    const base = this.iface.url.replace(/\/+$/, "");
    if (this.iface.version === "0.3") return `${base}/v1${p}`;
    return `${base}${this.iface.tenant ? `/${encodeURIComponent(this.iface.tenant)}` : ""}${p}`;
  }

  private async rest(method: string, p: string, body?: unknown): Promise<any> {
    const { res, data } = await this.http(method, this.restPath(p), body);
    if (!res.ok) {
      const reason: string | undefined = (data?.error?.details ?? []).find((d: any) => typeof d?.reason === "string")?.reason;
      const byReason: Record<string, number> = {
        TASK_NOT_FOUND: ERR.taskNotFound, TASK_NOT_CANCELABLE: ERR.taskNotCancelable, UNSUPPORTED_OPERATION: ERR.unsupported,
        CONTENT_TYPE_NOT_SUPPORTED: ERR.contentType, VERSION_NOT_SUPPORTED: ERR.versionNotSupported, PUSH_NOTIFICATION_NOT_SUPPORTED: ERR.pushNotSupported,
      };
      const code = (reason && byReason[reason]) || (res.status === 404 ? ERR.taskNotFound : res.status === 409 ? ERR.unsupported : res.status >= 500 ? ERR.internal : ERR.invalidParams);
      throw new A2AError(code, (data?.error?.message ?? data?.message ?? data?.detail) != null ? String(data?.error?.message ?? data?.message ?? data?.detail) : lmsg("a2a.theAgentRespondedWithHttp", { status: res.status }));
    }
    return data;
  }

  /** SendMessage, asking the agent to return at once. */
  async send(o: SendOptions): Promise<SendResult> {
    const msg: Message = {
      messageId: crypto.randomUUID(), role: "ROLE_USER",
      parts: [{ text: o.text }, ...(o.data ?? []).map((d) => ({ data: d, mediaType: "application/json" }))],
      ...(o.contextId ? { contextId: o.contextId } : {}), ...(o.taskId ? { taskId: o.taskId } : {}),
      // A2A has no standard field for picking a skill; these are the two keys in use
      ...(o.skill ? { metadata: { skillId: o.skill, skill: o.skill } } : {}),
    };
    const accepted = ["text/plain", "application/json"];
    if (this.iface.version === "1.0") {
      const params = { ...(this.iface.tenant ? { tenant: this.iface.tenant } : {}), message: msg, configuration: { acceptedOutputModes: accepted, returnImmediately: true } };
      return normSendResult(this.iface.binding === "JSONRPC" ? await this.rpc("SendMessage", params) : await this.rest("POST", "/message:send", params));
    }
    const params = { message: message03(msg), configuration: { acceptedOutputModes: accepted, blocking: false } };
    return normSendResult(this.iface.binding === "JSONRPC" ? await this.rpc("message/send", params) : await this.rest("POST", "/message:send", params));
  }

  async getTask(id: string, historyLength = 2): Promise<Task> {
    if (this.iface.binding === "JSONRPC") {
      const params = { ...(this.iface.version === "1.0" && this.iface.tenant ? { tenant: this.iface.tenant } : {}), id, historyLength };
      return normTask(await this.rpc(this.iface.version === "1.0" ? "GetTask" : "tasks/get", params));
    }
    return normTask(await this.rest("GET", `/tasks/${encodeURIComponent(id)}?historyLength=${historyLength}`));
  }

  async cancelTask(id: string): Promise<Task> {
    if (this.iface.binding === "JSONRPC") {
      const params = { ...(this.iface.version === "1.0" && this.iface.tenant ? { tenant: this.iface.tenant } : {}), id };
      return normTask(await this.rpc(this.iface.version === "1.0" ? "CancelTask" : "tasks/cancel", params));
    }
    return normTask(await this.rest("POST", `/tasks/${encodeURIComponent(id)}:cancel`, {}));
  }

  /**
   * Checks the credential without side effects: GetTask on an id that cannot exist must come back TaskNotFound (or
   * another protocol error), never an authentication failure.
   */
  async verify(): Promise<void> {
    try {
      await this.getTask(`edgemind-probe-${crypto.randomUUID()}`, 0);
    } catch (e) {
      if (e instanceof A2AError && e.code <= -32000 && e.code >= -32768) return; // a JSON-RPC / A2A error: we got through
      throw e;
    }
  }
}

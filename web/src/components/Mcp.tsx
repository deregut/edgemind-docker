import { useCallback, useEffect, useState } from "react";
import { ChevronDown, ChevronRight, KeyRound, Loader2, LogOut, Pencil, Plug, Plus, RefreshCw, Trash2 } from "lucide-react";
import { toast } from "sonner";
import {
  RISK_LABELS, RISK_LEVELS, type McpAuthType, type McpServerDTO, type McpServerInput, type McpSyncResponse, type McpToolDTO, type McpTransportKind, type ProjectDTO, type RiskLevel,
} from "@edgemind/shared";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { Switch } from "@/components/ui/switch";
import { ConfirmDialog } from "@/components/PromptDialog";
import { RiskBadge } from "@/components/chat/Parts";
import { api } from "@/lib/api";
import { useWorkspace } from "@/lib/workspace";
import { usePlatformFeatures } from "@/lib/platform";
import { t, translateText } from "@/i18n";

const TRANSPORT_LABEL: Record<McpTransportKind, string> = { streamable_http: "Streamable HTTP", sse: "SSE", stdio: "stdio" };

const AUTH_LABEL: Record<McpAuthType, string> = { none: t("mcp.none"), bearer: "Bearer Token", headers: t("mcp.customHeaders"), oauth: "OAuth 2.1" };
const STATUS: Record<McpServerDTO["authStatus"], { label: string; variant: "success" | "destructive" | "outline" | "secondary" }> = {
  none: { label: t("mcp.noAuthNeeded"), variant: "outline" },
  configured: { label: t("mcp.credentialsSet"), variant: "secondary" },
  needs_auth: { label: t("mcp.needsAuthorization"), variant: "destructive" },
  authorized: { label: t("mcp.authorized"), variant: "success" },
};

async function startOAuth(id: string) {
  const r = await api<{ authorizeUrl: string }>(`/mcp/servers/${id}/oauth/start`, { method: "POST" });
  window.location.href = r.authorizeUrl;
}

/** Settings → MCP: remote (and, on the Node / Docker platform, stdio) MCP servers, auth, tool discovery, per-tool enable + risk level. */
export function McpSection() {
  const ws = useWorkspace();
  const features = usePlatformFeatures();
  const [servers, setServers] = useState<McpServerDTO[] | null>(null);
  const [editing, setEditing] = useState<McpServerDTO | "new" | null>(null);
  const [deleting, setDeleting] = useState<McpServerDTO | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const load = useCallback(async () => setServers(await api<McpServerDTO[]>("/mcp/servers")), []);
  useEffect(() => {
    load().catch((e) => toast.error((e as Error).message));
  }, [load]);

  async function sync(s: McpServerDTO) {
    setBusy(s.id);
    try {
      const r = await api<McpSyncResponse>(`/mcp/servers/${s.id}/sync`, { method: "POST" });
      if (r.error) toast.error(r.needsAuth ? t("mcp.authorizationRequired", { error: translateText(r.error) }) : translateText(r.error));
      else toast.success(t("mcp.syncedTools", { toolsCount: r.tools.length, v: r.added ? t("mcp.added", { added: r.added }) : "", v2: r.removed ? t("mcp.removed", { removed: r.removed }) : "" }));
      await load();
      await ws.refreshMeta();
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setBusy(null);
    }
  }

  async function patch(s: McpServerDTO, body: McpServerInput) {
    try {
      await api(`/mcp/servers/${s.id}`, { method: "PATCH", body });
      await load();
      await ws.refreshMeta();
    } catch (e) {
      toast.error((e as Error).message);
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2"><Plug className="size-4" /> {t("common.mcpServers")}</CardTitle>
        <CardDescription>
          {features.stdioMcp ? t("mcp.connectRemoteOrStdioMcpServers") : t("mcp.connectRemoteMcpServersStreamable")}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        <Button size="sm" onClick={() => setEditing("new")}><Plus /> {t("mcp.addMcpServer")}</Button>
        {!servers ? (
          <Loader2 className="size-4 animate-spin text-muted-foreground" />
        ) : !servers.length ? (
          <p className="rounded-md border border-dashed p-6 text-center text-sm text-muted-foreground">{t("mcp.noMcpServersYet")}</p>
        ) : (
          <div className="divide-y rounded-md border">
            {servers.map((s) => (
              <div key={s.id} className="p-3">
                <div className="flex items-start gap-3">
                  <Switch checked={s.enabled} onCheckedChange={(v) => patch(s, { enabled: v })} aria-label={t("common.enabled")} />
                  <button className="min-w-0 flex-1 text-left" onClick={() => setOpen(open === s.id ? null : s.id)}>
                    <div className="flex flex-wrap items-center gap-2">
                      {open === s.id ? <ChevronDown className="size-4" /> : <ChevronRight className="size-4" />}
                      <span className="font-medium">{s.name}</span>
                      <Badge variant={STATUS[s.authStatus].variant}>{STATUS[s.authStatus].label}</Badge>
                      <span className="text-xs text-muted-foreground">{t("mcp.toolsEnabled", { enabledToolCount: s.enabledToolCount, toolCount: s.toolCount })}</span>
                    </div>
                    <div className="truncate pl-6 font-mono text-xs text-muted-foreground">
                      {s.transport === "stdio" && s.stdio ? [s.stdio.command, ...s.stdio.args].join(" ") : s.url} · {TRANSPORT_LABEL[s.transport] ?? s.transport} · mcp__{s.toolPrefix}__…
                    </div>
                    {s.lastError && <div className="pl-6 text-xs text-destructive">{translateText(s.lastError)}</div>}
                  </button>
                  <div className="flex shrink-0 gap-1">
                    {s.authType === "oauth" && (s.authStatus === "authorized" ? (
                      <Button size="icon" variant="ghost" title={t("mcp.signOutClearToken")} onClick={async () => { await api(`/mcp/servers/${s.id}/oauth/logout`, { method: "POST" }); await load(); }}><LogOut /></Button>
                    ) : (
                      <Button size="sm" variant="outline" onClick={() => startOAuth(s.id).catch((e) => toast.error((e as Error).message))}><KeyRound /> {t("mcp.authorize")}</Button>
                    ))}
                    <Button size="icon" variant="ghost" title={t("mcp.syncTools")} disabled={busy === s.id} onClick={() => sync(s)}>
                      {busy === s.id ? <Loader2 className="animate-spin" /> : <RefreshCw />}
                    </Button>
                    <Button size="icon" variant="ghost" title={t("common.edit")} onClick={() => setEditing(s)}><Pencil /></Button>
                    <Button size="icon" variant="ghost" title={t("common.delete")} onClick={() => setDeleting(s)}><Trash2 /></Button>
                  </div>
                </div>
                {open === s.id && <ServerTools server={s} onChanged={() => { load(); ws.refreshMeta(); }} />}
              </div>
            ))}
          </div>
        )}
      </CardContent>
      {editing && <ServerDialog server={editing === "new" ? null : editing} stdioOk={features.stdioMcp} onClose={() => setEditing(null)} onSaved={async () => { await load(); await ws.refreshMeta(); }} />}
      <ConfirmDialog open={!!deleting} onOpenChange={(v) => !v && setDeleting(null)} title={t("mcp.deleteMcpServer", { v: deleting?.name })}
        description={t("mcp.itsToolSettingsAndSaved")} destructive confirmLabel={t("common.delete")}
        onConfirm={async () => {
          await api(`/mcp/servers/${deleting!.id}`, { method: "DELETE" });
          setDeleting(null);
          await load();
          await ws.refreshMeta();
        }} />
    </Card>
  );
}

function ServerTools({ server, onChanged }: { server: McpServerDTO; onChanged(): void }) {
  const [tools, setTools] = useState<McpToolDTO[] | null>(null);
  const [show, setShow] = useState<string | null>(null);
  useEffect(() => {
    api<McpToolDTO[]>(`/mcp/servers/${server.id}/tools`).then(setTools).catch((e) => toast.error((e as Error).message));
  }, [server.id, server.lastSyncedAt]);

  async function patch(t: McpToolDTO, body: { enabled?: boolean; riskLevel?: RiskLevel }) {
    try {
      const r = await api<McpToolDTO>(`/mcp/tools/${t.id}`, { method: "PATCH", body });
      setTools((ts) => ts?.map((x) => (x.id === r.id ? r : x)) ?? null);
      onChanged();
    } catch (e) {
      toast.error((e as Error).message);
    }
  }

  if (!tools) return <Loader2 className="ml-6 mt-2 size-4 animate-spin text-muted-foreground" />;
  return (
    <div className="mt-3 space-y-2 pl-6">
      {server.instructions && <p className="whitespace-pre-wrap rounded bg-muted/50 p-2 text-xs text-muted-foreground">{server.instructions}</p>}
      {!tools.length ? (
        <p className="text-xs text-muted-foreground">{t("mcp.noTools")}{server.authStatus === "needs_auth" ? t("mcp.finishAuthorizationFirstThenSync") : t("mcp.pressSyncAtTheTop")}</p>
      ) : (
        <>
          <div className="flex gap-2 text-xs">
            <Button size="sm" variant="ghost" onClick={async () => { for (const t of tools) if (!t.enabled) await patch(t, { enabled: true }); }}>{t("mcp.enableAll")}</Button>
            <Button size="sm" variant="ghost" onClick={async () => { for (const t of tools) if (t.enabled) await patch(t, { enabled: false }); }}>{t("mcp.disableAll")}</Button>
          </div>
          <div className="divide-y rounded-md border">
            {tools.map((tool) => (
              <div key={tool.id} className="flex items-start gap-3 p-2 text-sm">
                <input type="checkbox" className="mt-1" checked={tool.enabled} onChange={(e) => patch(tool, { enabled: e.target.checked })} />
                <div className="min-w-0 flex-1">
                  <button className="flex items-center gap-2 text-left" onClick={() => setShow(show === tool.id ? null : tool.id)}>
                    <span className="font-mono text-[13px]">{tool.name}</span>
                    {tool.title && tool.title !== tool.name && <span className="text-xs text-muted-foreground">{tool.title}</span>}
                    <RiskBadge risk={tool.riskLevel} />
                  </button>
                  {tool.description && <div className="line-clamp-2 text-xs text-muted-foreground">{tool.description}</div>}
                  {show === tool.id && (
                    <pre className="mt-1 max-h-60 overflow-auto rounded bg-muted p-2 text-[11px]">{JSON.stringify({ qualifiedName: tool.qualifiedName, annotations: tool.annotations, inputSchema: tool.inputSchema }, null, 2)}</pre>
                  )}
                </div>
                <NativeSelect className="h-8 w-32 shrink-0 text-xs" value={tool.riskLevel} onChange={(e) => patch(tool, { riskLevel: e.target.value as RiskLevel })} title={t("mcp.riskLevelDecidesWhetherThe")}>
                  {RISK_LEVELS.map((r) => <option key={r} value={r}>{translateText(RISK_LABELS[r])}</option>)}
                </NativeSelect>
              </div>
            ))}
          </div>
          <p className="text-[11px] text-muted-foreground">{t("mcp.defaultRiskIsInferredFrom")}</p>
        </>
      )}
    </div>
  );
}

function ServerDialog({ server, stdioOk, onClose, onSaved }: { server: McpServerDTO | null; stdioOk: boolean; onClose(): void; onSaved(): Promise<void> }) {
  const [name, setName] = useState(server?.name ?? "");
  const [url, setUrl] = useState(server?.transport === "stdio" ? "" : server?.url ?? "");
  const [command, setCommand] = useState(server?.stdio?.command ?? "");
  const [argsText, setArgsText] = useState(server?.stdio?.args.join("\n") ?? "");
  const [envRows, setEnvRows] = useState<{ k: string; v: string }[]>(server?.envNames.length ? server.envNames.map((k) => ({ k, v: "" })) : [{ k: "", v: "" }]);
  const [transport, setTransport] = useState<McpTransportKind>(server?.transport ?? "streamable_http");
  const [authType, setAuthType] = useState<McpAuthType>(server?.authType ?? "none");
  const [bearer, setBearer] = useState("");
  const [headers, setHeaders] = useState<{ k: string; v: string }[]>(server?.headerNames.map((k) => ({ k, v: "" })) ?? [{ k: "", v: "" }]);
  const [clientId, setClientId] = useState(server?.oauthClientId ?? "");
  const [clientSecret, setClientSecret] = useState("");
  const [scope, setScope] = useState(server?.oauthScope ?? "");
  const [busy, setBusy] = useState(false);

  const stdio = transport === "stdio";

  async function save() {
    const body: McpServerInput = stdio ? { name: name.trim(), transport } : { name: name.trim(), url: url.trim(), transport, authType };
    if (stdio) {
      body.command = command.trim();
      body.args = argsText.split("\n").map((a) => a.trim()).filter(Boolean);
      const filled = envRows.filter((h) => h.k.trim());
      const known = server?.envNames ?? [];
      // editing: untouched values keep the stored env; changing any value replaces the whole set
      if (server && filled.some((h) => h.v) && filled.some((h) => !h.v)) return toast.error(t("mcp.whenChangingEnvReEnter"));
      if (!server || filled.some((h) => h.v) || filled.length !== known.length) body.env = Object.fromEntries(filled.map((h) => [h.k.trim(), h.v]));
    }
    if (!stdio && authType === "bearer" && bearer.trim()) body.bearer = bearer.trim();
    if (!stdio && authType === "headers") {
      const filled = headers.filter((h) => h.k.trim());
      // editing: untouched values keep the stored headers; changing any value replaces the whole set
      if (server && filled.some((h) => h.v) && filled.some((h) => !h.v)) return toast.error(t("mcp.whenChangingHeadersReEnter"));
      if (!server || filled.some((h) => h.v) || filled.length !== server.headerNames.length) body.headers = Object.fromEntries(filled.map((h) => [h.k.trim(), h.v]));
    }
    if (!stdio && authType === "oauth") {
      body.oauthClientId = clientId.trim() || null;
      if (clientSecret.trim()) body.oauthClientSecret = clientSecret.trim();
      body.oauthScope = scope.trim() || null;
    }
    setBusy(true);
    try {
      if (server) {
        await api(`/mcp/servers/${server.id}`, { method: "PATCH", body });
        await api<McpSyncResponse>(`/mcp/servers/${server.id}/sync`, { method: "POST" }).catch(() => {});
        toast.success(t("common.saved"));
      } else {
        const r = await api<McpSyncResponse>("/mcp/servers", { method: "POST", body });
        if (r.needsAuth && !stdio && authType === "oauth") {
          toast.message(t("mcp.addedContinuingToAuthorization"));
          await onSaved();
          await startOAuth(r.server.id);
          return;
        }
        if (r.error) toast.error(t("mcp.addedButTheConnectionFailed", { error: translateText(r.error) }));
        else toast.success(t("mcp.addedAndFetchedTools", { toolsCount: r.tools.length }));
      }
      await onSaved();
      onClose();
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open onOpenChange={(v) => !v && onClose()}>
      <DialogContent className="max-h-[90vh] max-w-lg overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{server ? t("mcp.editMcpServer") : t("mcp.addMcpServer")}</DialogTitle>
          <DialogDescription>{t("mcp.credentialsAreStoredEncryptedAnd")}</DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <div className="space-y-1.5"><Label>{t("common.name")}</Label><Input value={name} onChange={(e) => setName(e.target.value)} placeholder="GitHub" /></div>
          {!stdio && <div className="space-y-1.5"><Label>{t("mcp.url")}</Label><Input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://example.com/mcp" /></div>}
          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <Label>{t("mcp.transport")}</Label>
              <NativeSelect value={transport} onChange={(e) => setTransport(e.target.value as McpTransportKind)}>
                <option value="streamable_http">Streamable HTTP</option>
                <option value="sse">{t("mcp.sseLegacy")}</option>
                {(stdioOk || server?.transport === "stdio") && <option value="stdio">{t("mcp.stdioLocalCommand")}</option>}
              </NativeSelect>
            </div>
            {!stdio && <div className="space-y-1.5">
              <Label>{t("mcp.authentication")}</Label>
              <NativeSelect value={authType} onChange={(e) => setAuthType(e.target.value as McpAuthType)}>
                {(Object.keys(AUTH_LABEL) as McpAuthType[]).map((a) => <option key={a} value={a}>{AUTH_LABEL[a]}</option>)}
              </NativeSelect>
            </div>}
          </div>
          {stdio && (
            <div className="space-y-3 rounded-md border p-3">
              <p className="text-xs text-muted-foreground">{t("mcp.stdioExplanation")}</p>
              {!stdioOk && <p className="text-xs text-destructive">{t("mcp.stdioUnavailableOnThisPlatform")}</p>}
              <div className="space-y-1.5"><Label>{t("mcp.command")}</Label><Input value={command} onChange={(e) => setCommand(e.target.value)} placeholder="npx" className="font-mono" /></div>
              <div className="space-y-1.5">
                <Label>{t("mcp.argumentsOnePerLine")}</Label>
                <textarea className="min-h-20 w-full rounded-md border bg-transparent px-3 py-2 font-mono text-sm" value={argsText} onChange={(e) => setArgsText(e.target.value)} placeholder={"-y\n@modelcontextprotocol/server-filesystem\n/home/user/data"} />
              </div>
              <div className="space-y-1.5">
                <Label>{t("mcp.environmentVariablesOptional")}</Label>
                {envRows.map((h, i) => (
                  <div key={i} className="flex gap-2">
                    <Input value={h.k} onChange={(e) => setEnvRows(envRows.map((x, j) => (j === i ? { ...x, k: e.target.value } : x)))} placeholder="API_KEY" className="font-mono" />
                    <Input type="password" value={h.v} onChange={(e) => setEnvRows(envRows.map((x, j) => (j === i ? { ...x, v: e.target.value } : x)))} placeholder={server ? t("mcp.leaveEmptyToKeep") : t("mcp.value")} autoComplete="off" />
                    <Button size="icon" variant="ghost" onClick={() => setEnvRows(envRows.filter((_, j) => j !== i))}><Trash2 /></Button>
                  </div>
                ))}
                <Button size="sm" variant="ghost" onClick={() => setEnvRows([...envRows, { k: "", v: "" }])}><Plus /> {t("mcp.addEnvironmentVariable")}</Button>
              </div>
            </div>
          )}
          {!stdio && authType === "bearer" && (
            <div className="space-y-1.5"><Label>Bearer Token</Label><Input type="password" value={bearer} onChange={(e) => setBearer(e.target.value)} placeholder={server?.authStatus === "configured" ? t("mcp.setLeaveEmptyToKeep") : ""} autoComplete="off" /></div>
          )}
          {!stdio && authType === "headers" && (
            <div className="space-y-1.5">
              <Label>{t("mcp.customHeaders")}</Label>
              {headers.map((h, i) => (
                <div key={i} className="flex gap-2">
                  <Input value={h.k} onChange={(e) => setHeaders(headers.map((x, j) => (j === i ? { ...x, k: e.target.value } : x)))} placeholder="X-Api-Key" />
                  <Input type="password" value={h.v} onChange={(e) => setHeaders(headers.map((x, j) => (j === i ? { ...x, v: e.target.value } : x)))} placeholder={server ? t("mcp.leaveEmptyToKeep") : t("common.value")} autoComplete="off" />
                  <Button size="icon" variant="ghost" onClick={() => setHeaders(headers.filter((_, j) => j !== i))}><Trash2 /></Button>
                </div>
              ))}
              <Button size="sm" variant="ghost" onClick={() => setHeaders([...headers, { k: "", v: "" }])}><Plus /> {t("mcp.addHeader")}</Button>
            </div>
          )}
          {!stdio && authType === "oauth" && (
            <div className="space-y-3 rounded-md border p-3">
              <p className="text-xs text-muted-foreground">
                {t("mcp.discoversTheAuthorizationServerPer")}
                <code className="ml-1 break-all">{`${window.location.origin}/api/mcp/oauth/callback`}</code>
              </p>
              <div className="space-y-1.5"><Label>{t("mcp.clientIdOptional")}</Label><Input value={clientId} onChange={(e) => setClientId(e.target.value)} /></div>
              <div className="space-y-1.5"><Label>{t("mcp.clientSecretOptional")}</Label><Input type="password" value={clientSecret} onChange={(e) => setClientSecret(e.target.value)} autoComplete="off" /></div>
              <div className="space-y-1.5"><Label>{t("mcp.scopeOptional")}</Label><Input value={scope} onChange={(e) => setScope(e.target.value)} placeholder={t("mcp.spaceSeparated")} /></div>
            </div>
          )}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>{t("common.cancel")}</Button>
          <Button disabled={busy || !name.trim() || (stdio ? !command.trim() : !url.trim())} onClick={save}>{busy && <Loader2 className="animate-spin" />} {server ? t("common.save") : t("common.add")}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Project → MCP: which servers this project's conversations may use (null = every enabled server). */
export function ProjectMcp({ p, onSaved }: { p: ProjectDTO; onSaved(p: ProjectDTO): void }) {
  const ws = useWorkspace();
  const [servers, setServers] = useState<McpServerDTO[] | null>(null);
  useEffect(() => {
    api<McpServerDTO[]>("/mcp/servers").then(setServers).catch((e) => toast.error((e as Error).message));
  }, []);
  const all = p.enabledMcpServers === null;
  const enabled = new Set(p.enabledMcpServers ?? servers?.map((s) => s.id) ?? []);
  async function save(enabledMcpServers: string[] | null) {
    try {
      onSaved(await api<ProjectDTO>(`/projects/${p.id}`, { method: "PATCH", body: { enabledMcpServers } }));
      await ws.refreshProjects();
    } catch (e) {
      toast.error((e as Error).message);
    }
  }
  return (
    <Card>
      <CardHeader>
        <CardTitle>{t("mcp.enabledMcpServers")}</CardTitle>
        <CardDescription>{t("mcp.onlyToolsFromTheChecked")}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        <label className="flex items-center gap-3 text-sm font-medium">
          <Switch checked={all} onCheckedChange={(v) => save(v ? null : (servers ?? []).map((s) => s.id))} />
          {t("mcp.enableAllMcpServersIncluding")}
        </label>
        {!servers ? (
          <Loader2 className="size-4 animate-spin text-muted-foreground" />
        ) : !servers.length ? (
          <p className="text-sm text-muted-foreground">{t("mcp.noMcpServersYet")}</p>
        ) : (
          <div className="divide-y rounded-md border">
            {servers.map((s) => (
              <label key={s.id} className="flex items-center gap-3 p-3 text-sm">
                <input type="checkbox" disabled={all} checked={all || enabled.has(s.id)}
                  onChange={(e) => {
                    const next = new Set(enabled);
                    if (e.target.checked) next.add(s.id);
                    else next.delete(s.id);
                    save([...next]);
                  }} />
                <span className="font-medium">{s.name}</span>
                <span className="text-xs text-muted-foreground">{t("mcp.tools", { enabledToolCount: s.enabledToolCount })}</span>
                {!s.enabled && <Badge variant="outline">{t("common.disabled")}</Badge>}
              </label>
            ))}
          </div>
        )}
      </CardContent>
    </Card>
  );
}

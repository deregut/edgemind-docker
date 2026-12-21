import { useCallback, useEffect, useState } from "react";
import { Copy, KeyRound, Loader2, Network, Plus, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { Switch } from "@/components/ui/switch";
import { api } from "@/lib/api";
import { useWorkspace } from "@/lib/workspace";
import { getLocale, t } from "@/i18n";
import { storedText } from "../../i18n/stored";

interface TokenDTO { id: string; name: string; preview: string; lastUsedAt: string | null; createdAt: string }
interface A2ASettingsDTO {
  enabled: boolean; name: string; description: string; defaultProjectId: string | null; projectIds: string[] | null; agentApiEnabled: boolean;
  endpoints: { rpc: string; rest: string; card: string; agentApi: string };
}
const fmt = (iso: string | null) => (iso ? new Date(iso).toLocaleString(getLocale(), { hour12: false }) : t("a2a.never"));
const copy = (s: string) => navigator.clipboard.writeText(s).then(() => toast.success(t("common.copied")));

/** 設定 → A2A: this deployment as an A2A agent (any A2A client, another EdgeMind's 主控臺 included). */
export function A2ASection() {
  const { projects } = useWorkspace();
  const [s, setS] = useState<A2ASettingsDTO | null>(null);
  const [tokens, setTokens] = useState<TokenDTO[] | null>(null);
  const [name, setName] = useState("");
  const [fresh, setFresh] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => {
    api<A2ASettingsDTO>("/settings/a2a").then(setS).catch((e) => toast.error(e.message));
    api<{ tokens: TokenDTO[] }>("/settings/a2a/tokens").then((r) => setTokens(r.tokens)).catch((e) => toast.error(e.message));
  }, []);
  useEffect(() => { load(); }, [load]);
  async function save(patch: Partial<A2ASettingsDTO>) {
    try { setS(await api<A2ASettingsDTO>("/settings/a2a", { method: "PUT", body: patch })); } catch (e) { toast.error((e as Error).message); }
  }
  async function create() {
    setBusy(true);
    try {
      const r = await api<TokenDTO & { token: string }>("/settings/a2a/tokens", { method: "POST", body: { name } });
      setFresh(r.token);
      setName("");
      load();
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  async function revoke(token: TokenDTO) {
    if (!window.confirm(t("a2a.revokeClientsUsingItWill", { name: storedText(token.name, "tokenName") }))) return;
    try { await api(`/settings/a2a/tokens/${token.id}`, { method: "DELETE" }); load(); } catch (e) { toast.error((e as Error).message); }
  }
  if (!s) return <Loader2 className="h-4 w-4 animate-spin" />;
  const exposed = s.projectIds;
  return (
    <div className="space-y-4">
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2"><Network className="h-4 w-4" /> {t("a2a.a2aServer")}</CardTitle>
          <CardDescription>
            {t("a2a.whenEnabledThisDeploymentIs")}
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          <label className="flex items-center gap-2 text-sm"><Switch checked={s.enabled} onCheckedChange={(v) => save({ enabled: v })} aria-label={t("a2a.enableA2a")} /> {t("a2a.enableA2a")}</label>
          <div className="grid gap-2 sm:grid-cols-2">
            <div className="space-y-1"><Label>{t("a2a.agentName")}</Label><Input defaultValue={s.name} maxLength={80} onBlur={(e) => e.target.value !== s.name && save({ name: e.target.value })} /></div>
            <div className="space-y-1"><Label>{t("a2a.projectUsedWhenNoSkill")}</Label>
              <NativeSelect value={s.defaultProjectId ?? ""} onChange={(e) => save({ defaultProjectId: e.target.value || null })}>
                <option value="">{t("a2a.noProject")}</option>
                {projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
              </NativeSelect></div>
          </div>
          <div className="space-y-1"><Label>{t("a2a.descriptionShownOnTheAgent")}</Label><Input defaultValue={s.description} maxLength={500} onBlur={(e) => e.target.value !== s.description && save({ description: e.target.value })} /></div>
          <div className="space-y-1">
            <Label>{t("a2a.projectsExposedAsSkills")}</Label>
            <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={exposed === null} onChange={(e) => save({ projectIds: e.target.checked ? null : projects.map((p) => p.id) })} /> {t("a2a.allProjects")}</label>
            {exposed !== null && (
              <div className="flex flex-wrap gap-3 text-sm">
                {projects.map((p) => (
                  <label key={p.id} className="flex items-center gap-1">
                    <input type="checkbox" checked={exposed.includes(p.id)} onChange={(e) => save({ projectIds: e.target.checked ? [...exposed, p.id] : exposed.filter((x) => x !== p.id) })} /> {p.name}
                  </label>
                ))}
              </div>
            )}
          </div>
          <div className="space-y-1 text-sm">
            <Label>{t("a2a.urlsToShare")}</Label>
            {[["Agent Card", s.endpoints.card], [t("a2a.jsonRpc"), s.endpoints.rpc], [t("a2a.httpJson"), s.endpoints.rest]].map(([k, v]) => (
              <div key={k} className="flex items-center gap-2"><span className="w-40 shrink-0 text-muted-foreground">{k}</span><code className="truncate text-xs">{v}</code>
                <Button size="icon" variant="ghost" aria-label={t("a2a.copy", { k })} onClick={() => copy(v)}><Copy /></Button></div>
            ))}
            <p className="text-xs text-muted-foreground">{t("a2a.theOtherSideUsuallyOnly")}</p>
          </div>
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2"><Network className="h-4 w-4" /> {t("a2a.edgemindAgentApiLegacy")}</CardTitle>
          <CardDescription>
            {t("a2a.theLegacyEdgemindOnlyProtocol")}
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          <label className="flex items-center gap-2 text-sm"><Switch checked={s.agentApiEnabled} onCheckedChange={(v) => save({ agentApiEnabled: v })} aria-label={t("a2a.enableEdgemindAgentApi")} /> {t("a2a.enableEdgemindAgentApi")}</label>
          <div className="flex items-center gap-2 text-sm"><span className="w-40 shrink-0 text-muted-foreground">Agent API</span><code className="truncate text-xs">{s.endpoints.agentApi}</code>
            <Button size="icon" variant="ghost" aria-label={t("a2a.copyAgentApi")} onClick={() => copy(s.endpoints.agentApi)}><Copy /></Button></div>
          <p className="text-xs text-muted-foreground">{t("a2a.inTheOtherConsoleEnter")}</p>
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2"><KeyRound className="h-4 w-4" /> {t("a2a.accessTokens")}</CardTitle>
          <CardDescription>{t("a2a.oneTokenPerClientOnly")}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          {fresh && (
            <div className="space-y-2 rounded-md border border-amber-500 p-3 text-sm">
              <div className="font-medium">{t("a2a.newTokenShownOnlyThis")}</div>
              <div className="flex gap-2">
                <Input readOnly value={fresh} className="font-mono text-xs" onFocus={(e) => e.target.select()} />
                <Button size="sm" variant="outline" onClick={() => copy(fresh)}><Copy /> {t("common.copy")}</Button>
              </div>
              <Button size="sm" variant="ghost" onClick={() => setFresh(null)}>{t("a2a.iveSavedIt")}</Button>
            </div>
          )}
          <div className="flex gap-2">
            <Input value={name} onChange={(e) => setName(e.target.value)} placeholder={t("a2a.purposeEGHomeConsole")} maxLength={60} />
            <Button onClick={create} disabled={busy}>{busy ? <Loader2 className="animate-spin" /> : <Plus />} {t("common.generateToken")}</Button>
          </div>
          {!tokens ? <Loader2 className="h-4 w-4 animate-spin" /> : !tokens.length ? <p className="text-sm text-muted-foreground">{t("a2a.noTokensYet")}</p> : (
            <ul className="divide-y rounded-md border">
              {tokens.map((token) => (
                <li key={token.id} className="flex items-center gap-3 p-3 text-sm">
                  <div className="min-w-0 flex-1">
                    <div className="font-medium">{storedText(token.name, "tokenName")} <span className="font-mono text-xs text-muted-foreground">{token.preview}</span></div>
                    <div className="text-xs text-muted-foreground">{t("a2a.createdLastUsed", { v: fmt(token.createdAt), v2: fmt(token.lastUsedAt) })}</div>
                  </div>
                  <Button size="icon" variant="ghost" className="text-destructive" aria-label={t("a2a.revoke")} onClick={() => revoke(token)}><Trash2 /></Button>
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>
    </div>
  );
}

import { useCallback, useEffect, useState, type FormEvent } from "react";
import { Boxes, KeyRound, Languages, Loader2, MoreHorizontal, Pencil, PlugZap, Plus, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { PROVIDER_TYPES, PROVIDER_TYPE_LABELS, getKindSpec, type ProviderDTO, type ProviderType, type TestResult } from "@edgemind/shared";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { SkillsSection } from "@/components/Skills";
import { McpSection } from "@/components/Mcp";
import { MemorySection } from "@/components/Memory";
import { useSearchParams } from "react-router-dom";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { KnowledgeBase } from "@/components/KnowledgeBase";
import { ThemeToggle } from "@/components/ThemeToggle";
import { api, saveDeploymentLocale } from "@/lib/api";
import { useWorkspace } from "@/lib/workspace";
import { ProviderDialog } from "./ProviderDialog";
import { ModelsDialog } from "./ModelsDialog";
import { AgentSettingsSection } from "./AgentSettings";
import { StorageSection } from "./StorageSettings";
import { SecretsSection } from "./SecretsSettings";
import { BackupSection } from "./BackupSettings";
import { A2ASection } from "./A2ASettings";
import { LOCALES, getLocale, isLocale, setLocale, t, translateText } from "@/i18n";
import { NativeSelect } from "@/components/ui/native-select";

const TYPE_HELP: Record<ProviderType, string> = {
  llm: t("settings.supportsThreeProtocolsOpenaiCompatible"),
  search: t("settings.configureSeveralSearchServicesAs"),
  embedding: t("settings.theEmbeddingModelUsedBy"),
  rerank: t("settings.optionalReranksKnowledgeBaseSearch"),
  image: t("settings.optionalImageGeneration"),
};

export function SettingsPage() {
  const [params, setParams] = useSearchParams();
  const raw = params.get("tab") ?? "providers";
  const tab = raw === "agent-api" ? "a2a" : raw; // the Agent API settings now live in the A2A tab
  useEffect(() => {
    const o = params.get("oauth");
    if (!o) return;
    if (o === "ok") toast.success(t("settings.mcpAuthorizationComplete"));
    else toast.error(t("settings.mcpAuthorizationFailed", { v: params.get("message") ?? t("settings.unknownError") }));
    setParams({ tab: "mcp" }, { replace: true });
  }, [params, setParams]);
  return (
    <div className="mx-auto max-w-4xl space-y-6 p-4 md:p-8">
      <h1 className="text-2xl font-semibold">{t("common.settings")}</h1>
      <Tabs value={tab} onValueChange={(v) => setParams({ tab: v }, { replace: true })}>
        <TabsList>
          <TabsTrigger value="providers">{t("common.providers")}</TabsTrigger>
          <TabsTrigger value="agent">{t("settings.agentPermissions")}</TabsTrigger>
          <TabsTrigger value="kb">{t("common.knowledgeBase")}</TabsTrigger>
          <TabsTrigger value="skills">Skills</TabsTrigger>
          <TabsTrigger value="mcp">MCP</TabsTrigger>
          <TabsTrigger value="memory">{t("common.memory")}</TabsTrigger>
          <TabsTrigger value="secrets">{t("common.secrets")}</TabsTrigger>
          <TabsTrigger value="storage">{t("settings.storage")}</TabsTrigger>
          <TabsTrigger value="a2a">{t("settings.a2aTab")}</TabsTrigger>
          <TabsTrigger value="backup">{t("settings.backupRestore")}</TabsTrigger>
          <TabsTrigger value="security">{t("settings.security")}</TabsTrigger>
          <TabsTrigger value="appearance">{t("settings.appearance")}</TabsTrigger>
        </TabsList>
        <TabsContent value="providers"><ProvidersSection /></TabsContent>
        <TabsContent value="agent"><AgentSettingsSection /></TabsContent>
        <TabsContent value="kb"><KnowledgeBase projectId={null} /></TabsContent>
        <TabsContent value="skills"><SkillsSection /></TabsContent>
        <TabsContent value="mcp"><McpSection /></TabsContent>
        <TabsContent value="memory"><MemorySection /></TabsContent>
        <TabsContent value="secrets"><SecretsSection /></TabsContent>
        <TabsContent value="storage"><StorageSection /></TabsContent>
        <TabsContent value="a2a"><A2ASection /></TabsContent>
        <TabsContent value="backup"><BackupSection /></TabsContent>
        <TabsContent value="security"><SecuritySection /></TabsContent>
        <TabsContent value="appearance" className="space-y-6">
          <Card>
            <CardHeader><CardTitle>{t("common.theme")}</CardTitle><CardDescription>{t("settings.chooseLightDarkOrFollow")}</CardDescription></CardHeader>
            <CardContent><ThemeToggle variant="segmented" /></CardContent>
          </Card>
          <LanguageCard />
        </TabsContent>
      </Tabs>
    </div>
  );
}

/** Interface language. Saved in this browser (localStorage); switching reloads the page. */
function LanguageCard() {
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2"><Languages className="h-4 w-4" />{t("settings.language")}</CardTitle>
        <CardDescription>{t("settings.languageDescription")}</CardDescription>
      </CardHeader>
      <CardContent>
        <NativeSelect className="w-56" aria-label="Language" value={getLocale()} onChange={(e) => {
          const v = e.target.value;
          if (isLocale(v) && v !== getLocale()) void saveDeploymentLocale(v).then(() => setLocale(v));
        }}>
          {LOCALES.map((l) => <option key={l.id} value={l.id}>{l.label}</option>)}
        </NativeSelect>
      </CardContent>
    </Card>
  );
}

function ProvidersSection() {
  const ws = useWorkspace();
  const [type, setType] = useState<ProviderType>("llm");
  const [items, setItems] = useState<ProviderDTO[] | null>(null);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [editing, setEditing] = useState<ProviderDTO | null>(null);
  const [modelsFor, setModelsFor] = useState<ProviderDTO | null>(null);
  const [testing, setTesting] = useState<string | null>(null);

  const load = useCallback(async () => {
    setItems(null);
    try {
      setItems(await api<ProviderDTO[]>(`/providers?type=${type}`));
    } catch (e) {
      toast.error((e as Error).message);
      setItems([]);
    }
  }, [type]);

  useEffect(() => { load(); }, [load]);

  async function toggle(p: ProviderDTO, enabled: boolean) {
    try {
      await api(`/providers/${p.id}`, { method: "PATCH", body: { enabled } });
      setItems((xs) => xs?.map((x) => (x.id === p.id ? { ...x, enabled } : x)) ?? null);
      ws.refreshMeta().catch(() => {});
    } catch (e) {
      toast.error((e as Error).message);
    }
  }

  async function test(p: ProviderDTO) {
    setTesting(p.id);
    try {
      const r = await api<TestResult>(`/providers/${p.id}/test`, { method: "POST", body: {} });
      (r.ok ? toast.success : toast.error)(t("common.labelValue", { label: p.name, value: translateText(r.message) }));
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setTesting(null);
    }
  }

  async function remove(p: ProviderDTO) {
    if (!confirm(t("settings.deleteItsSavedModelSettings", { name: p.name }))) return;
    try {
      await api(`/providers/${p.id}`, { method: "DELETE" });
      toast.success(t("common.deleted"));
      load();
      ws.refreshMeta().catch(() => {});
    } catch (e) {
      toast.error((e as Error).message);
    }
  }

  return (
    <div className="space-y-4">
      <Tabs value={type} onValueChange={(v) => setType(v as ProviderType)}>
        <TabsList>
          {PROVIDER_TYPES.map((t) => <TabsTrigger key={t} value={t}>{translateText(PROVIDER_TYPE_LABELS[t])}</TabsTrigger>)}
        </TabsList>
      </Tabs>
      <div className="flex items-start justify-between gap-4">
        <p className="text-sm text-muted-foreground">{TYPE_HELP[type]}</p>
        <Button onClick={() => { setEditing(null); setDialogOpen(true); }}><Plus /> {t("common.add")}</Button>
      </div>

      {items === null ? (
        <div className="flex justify-center p-8"><Loader2 className="h-5 w-5 animate-spin text-muted-foreground" /></div>
      ) : items.length === 0 ? (
        <Card className="border-dashed">
          <CardContent className="p-8 text-center text-sm text-muted-foreground">{t("settings.noProvidersYet", { v: translateText(PROVIDER_TYPE_LABELS[type]) })}</CardContent>
        </Card>
      ) : (
        <div className="space-y-2">
          {items.map((p) => (
            <Card key={p.id} className={p.enabled ? "" : "opacity-60"}>
              <CardContent className="flex flex-wrap items-center gap-3 p-4">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium">{p.name}</span>
                    <Badge variant="secondary">{translateText(getKindSpec(p.type, p.kind)?.label) ?? p.kind}</Badge>
                    <Badge variant="outline">{t("settings.priority", { priority: p.priority })}</Badge>
                  </div>
                  <div className="mt-1 flex flex-wrap gap-x-3 text-xs text-muted-foreground">
                    <span className="truncate">{p.baseUrl}</span>
                    <span className="flex items-center gap-1"><KeyRound className="h-3 w-3" />{p.hasApiKey ? p.apiKeyPreview : t("settings.noKey")}</span>
                  </div>
                </div>
                <Button variant="outline" size="sm" onClick={() => test(p)} disabled={testing === p.id}>
                  {testing === p.id ? <Loader2 className="animate-spin" /> : <PlugZap />} {t("settings.test")}
                </Button>
                <Switch checked={p.enabled} onCheckedChange={(v) => toggle(p, v)} aria-label={t("common.enabled")} />
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button variant="ghost" size="icon" aria-label={t("settings.more")}><MoreHorizontal /></Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end">
                    {(p.type === "llm" || p.type === "embedding" || p.type === "image" || p.type === "rerank") && (
                      <DropdownMenuItem onSelect={() => setModelsFor(p)}><Boxes /> {t("settings.models")}</DropdownMenuItem>
                    )}
                    <DropdownMenuItem onSelect={() => { setEditing(p); setDialogOpen(true); }}><Pencil /> {t("common.edit")}</DropdownMenuItem>
                    <DropdownMenuItem className="text-destructive" onSelect={() => remove(p)}><Trash2 /> {t("common.delete")}</DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              </CardContent>
            </Card>
          ))}
        </div>
      )}

      <ProviderDialog type={type} open={dialogOpen} onOpenChange={setDialogOpen} editing={editing} onSaved={() => { load(); ws.refreshMeta().catch(() => {}); }} />
      <ModelsDialog provider={modelsFor} onOpenChange={(o) => !o && setModelsFor(null)} />
    </div>
  );
}

function SecuritySection() {
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [confirmPw, setConfirmPw] = useState("");
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (next.length < 10) return toast.error(t("settings.theNewPasswordNeedsAt"));
    if (next !== confirmPw) return toast.error(t("settings.theNewPasswordsDontMatch"));
    setBusy(true);
    try {
      await api("/auth/password", { method: "POST", body: { currentPassword: current, newPassword: next } });
      toast.success(t("settings.passwordUpdatedAllOtherDevices"));
      setCurrent(""); setNext(""); setConfirmPw("");
    } catch (err) {
      toast.error((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card>
      <CardHeader><CardTitle>{t("settings.changePassword")}</CardTitle><CardDescription>{t("settings.afterTheChangeEverySigned")}</CardDescription></CardHeader>
      <CardContent>
        <form onSubmit={submit} className="max-w-sm space-y-3">
          <div className="space-y-1.5"><Label htmlFor="cur">{t("settings.currentPassword")}</Label><Input id="cur" type="password" autoComplete="current-password" value={current} onChange={(e) => setCurrent(e.target.value)} /></div>
          <div className="space-y-1.5"><Label htmlFor="new">{t("settings.newPassword")}</Label><Input id="new" type="password" autoComplete="new-password" value={next} onChange={(e) => setNext(e.target.value)} /></div>
          <div className="space-y-1.5"><Label htmlFor="new2">{t("settings.confirmNewPassword")}</Label><Input id="new2" type="password" autoComplete="new-password" value={confirmPw} onChange={(e) => setConfirmPw(e.target.value)} /></div>
          <Button type="submit" disabled={busy || !current || !next}>{busy && <Loader2 className="animate-spin" />} {t("settings.updatePassword")}</Button>
        </form>
      </CardContent>
    </Card>
  );
}

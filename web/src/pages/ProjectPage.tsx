import { useEffect, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { FolderInput, FolderMinus, Loader2, MessageSquare, MessageSquarePlus, Pin, Play, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { PERMISSION_MODES, PERMISSION_MODE_LABELS, type ConversationDTO, type PermissionMode, type ProjectDTO } from "@edgemind/shared";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { Switch } from "@/components/ui/switch";
import { ProjectSkills } from "@/components/Skills";
import { ProjectMcp } from "@/components/Mcp";
import { MemoryList } from "@/components/Memory";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { KnowledgeBase } from "@/components/KnowledgeBase";
import { ConfirmDialog } from "@/components/PromptDialog";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { RiskBadge } from "@/components/chat/Parts";
import { FileManager } from "@/components/FileManager";
import { api } from "@/lib/api";
import { modelLabel, useWorkspace } from "@/lib/workspace";
import { getLocale, t, translateText } from "@/i18n";
import { storedText } from "../i18n/stored";

export function ProjectPage() {
  const [search, setSearch] = useSearchParams();
  const tab = search.get("tab") ?? "chats";
  const { id } = useParams();
  const navigate = useNavigate();
  const ws = useWorkspace();
  const [p, setP] = useState<ProjectDTO | null>(null);
  const [convs, setConvs] = useState<ConversationDTO[] | null>(null);
  const [del, setDel] = useState(false);
  const [adding, setAdding] = useState(false);
  const [listError, setListError] = useState<string | null>(null);

  useEffect(() => {
    if (!id) return;
    setP(null);
    setConvs(null);
    api<ProjectDTO>(`/projects/${id}`).then(setP).catch((e) => { toast.error(e.message); navigate("/"); });
  }, [id, navigate]);

  // This project's conversations, newest first (re-read whenever the sidebar list changes: moves, new chats, titles).
  useEffect(() => {
    if (!id) return;
    api<ConversationDTO[]>(`/conversations?projectId=${id}&limit=500`)
      .then((r) => {
        setConvs([...r].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)));
        setListError(null);
      })
      .catch((e) => {
        setConvs([]);
        setListError((e as Error).message);
      });
  }, [id, ws.conversations]);

  async function moveOut(c: ConversationDTO) {
    try {
      await ws.patchConversation(c.id, { projectId: null });
      await Promise.all([ws.refreshConversations(), ws.refreshProjects()]);
      toast.success(t("common.removedFromProject"));
    } catch (e) {
      toast.error((e as Error).message);
    }
  }

  if (!p) return <div className="flex justify-center p-10"><Loader2 className="h-6 w-6 animate-spin text-muted-foreground" /></div>;

  return (
    <div className="mx-auto max-w-4xl space-y-6 p-4 md:p-8">
      <div className="flex flex-wrap items-center gap-3">
        <div className="mr-auto min-w-0">
          <h1 className="truncate text-2xl font-semibold">{p.name}</h1>
          {p.description && <p className="text-sm text-muted-foreground">{p.description}</p>}
        </div>
        {convs?.[0] && (
          <Button variant="outline" onClick={() => navigate(`/c/${convs[0].id}`)} title={convs[0].title ?? undefined}><Play /> {t("project.continueLatestConversation")}</Button>
        )}
        <Button onClick={() => navigate(`/?project=${p.id}`)}><MessageSquarePlus /> {t("common.newChatInProject")}</Button>
      </div>
      <Tabs value={tab} onValueChange={(v) => setSearch(v === "chats" ? {} : { tab: v }, { replace: true })}>
        <TabsList>
          <TabsTrigger value="chats">{t("common.conversations")}</TabsTrigger>
          <TabsTrigger value="settings">{t("common.settings")}</TabsTrigger>
          <TabsTrigger value="tools">{t("common.tools")}</TabsTrigger>
          <TabsTrigger value="skills">Skills</TabsTrigger>
          <TabsTrigger value="mcp">MCP</TabsTrigger>
          <TabsTrigger value="memory">{t("common.memory")}</TabsTrigger>
          <TabsTrigger value="files">{t("common.files")}</TabsTrigger>
          <TabsTrigger value="kb">{t("common.knowledgeBase")}</TabsTrigger>
        </TabsList>
        <TabsContent value="chats">
          <Card>
            <CardHeader className="flex flex-row items-center justify-between gap-2 space-y-0 p-4">
              <CardDescription>{t("project.thisProjectsConversationsNewestFirst")}</CardDescription>
              <Button size="sm" variant="outline" onClick={() => setAdding(true)}><FolderInput /> {t("project.addExistingConversations")}</Button>
            </CardHeader>
            <CardContent className="divide-y border-t p-0" data-testid="project-conversations">
              {convs === null && <div className="p-4 text-sm text-muted-foreground">{t("common.loading")}</div>}
              {listError && <div role="alert" className="p-4 text-sm text-destructive">{t("project.couldntLoadTheProjectsConversations", { listError })}</div>}
              {convs?.length === 0 && !listError && (
                <div className="p-4 text-sm text-muted-foreground">{t("project.thisProjectHasNoConversations")}</div>
              )}
              {convs?.map((c, i) => (
                <div key={c.id} className="group flex items-center gap-2 px-4 py-3 text-sm hover:bg-accent">
                  <Link to={`/c/${c.id}`} className="flex min-w-0 flex-1 items-center gap-2">
                    {c.pinned ? <Pin className="h-3.5 w-3.5 shrink-0 text-muted-foreground" /> : <MessageSquare className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />}
                    <span className="truncate">{storedText(c.title) || t("common.untitledConversation")}</span>
                    {i === 0 && <span className="shrink-0 rounded bg-muted px-1.5 text-[11px] text-muted-foreground">{t("project.latest")}</span>}
                    <span className="ml-auto shrink-0 text-xs text-muted-foreground">{new Date(c.updatedAt).toLocaleString(getLocale())}</span>
                  </Link>
                  <Button variant="ghost" size="icon" className="h-7 w-7 shrink-0 opacity-60 group-hover:opacity-100" title={t("common.removeFromProject")} aria-label={t("project.removeFromTheProject", { v: c.title || t("common.untitledConversation") })} onClick={() => moveOut(c)}>
                    <FolderMinus />
                  </Button>
                </div>
              ))}
            </CardContent>
          </Card>
          <AddConversationsDialog open={adding} onOpenChange={setAdding} project={p} />
        </TabsContent>
        <TabsContent value="settings"><ProjectSettings p={p} onSaved={setP} onDelete={() => setDel(true)} /></TabsContent>
        <TabsContent value="tools"><ProjectTools p={p} onSaved={setP} /></TabsContent>
        <TabsContent value="skills"><ProjectSkills p={p} onSaved={setP} /></TabsContent>
        <TabsContent value="mcp"><ProjectMcp p={p} onSaved={setP} /></TabsContent>
        <TabsContent value="memory"><MemoryList projectId={p.id} /></TabsContent>
        <TabsContent value="files"><FileManager projectId={p.id} /></TabsContent>
        <TabsContent value="kb"><KnowledgeBase projectId={p.id} /></TabsContent>
      </Tabs>
      <ConfirmDialog open={del} onOpenChange={setDel} title={t("project.deleteProject")} destructive confirmLabel={t("common.delete")}
        description={t("project.theProjectsSettingsAndFiles")}
        onConfirm={async () => {
          await api(`/projects/${p.id}`, { method: "DELETE" });
          await Promise.all([ws.refreshProjects(), ws.refreshConversations()]);
          navigate("/");
        }} />
    </div>
  );
}

/** Pick conversations outside every project (newest first, searchable) and move them into `project`. */
function AddConversationsDialog({ open, onOpenChange, project }: { open: boolean; onOpenChange(v: boolean): void; project: ProjectDTO }) {
  const ws = useWorkspace();
  const [list, setList] = useState<ConversationDTO[] | null>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [filter, setFilter] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!open) return;
    setPicked(new Set());
    setFilter("");
    setList(null);
    api<ConversationDTO[]>("/conversations?projectId=none&limit=500")
      .then((r) => setList([...r].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))))
      .catch((e) => { toast.error((e as Error).message); setList([]); });
  }, [open]);
  const shown = (list ?? []).filter((c) => !filter.trim() || (c.title ?? "").toLowerCase().includes(filter.trim().toLowerCase()));

  async function move() {
    setBusy(true);
    try {
      for (const id of picked) await api(`/conversations/${id}`, { method: "PATCH", body: { projectId: project.id } });
      await Promise.all([ws.refreshConversations(), ws.refreshProjects()]);
      toast.success(t("project.movedConversationsTo", { size: picked.size, name: project.name }));
      onOpenChange(false);
    } catch (e) {
      toast.error(t("project.moveFailed", { message: (e as Error).message }));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90dvh] max-w-lg overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{t("project.addExistingConversationsTo", { name: project.name })}</DialogTitle>
          <DialogDescription>{t("project.onlyConversationsOutsideAnyProject")}</DialogDescription>
        </DialogHeader>
        <Input value={filter} onChange={(e) => setFilter(e.target.value)} placeholder={t("project.filterByTitle")} aria-label={t("project.filterConversations")} />
        <div className="max-h-80 divide-y overflow-y-auto rounded-md border">
          {list === null && <div className="p-3 text-sm text-muted-foreground">{t("common.loading")}</div>}
          {list?.length === 0 && <div className="p-3 text-sm text-muted-foreground">{t("project.noConversationsOutsideProjects")}</div>}
          {shown.map((c) => (
            <label key={c.id} className="flex cursor-pointer items-center gap-3 px-3 py-2 text-sm hover:bg-accent">
              <input type="checkbox" checked={picked.has(c.id)} onChange={(e) => setPicked((cur) => { const n = new Set(cur); if (e.target.checked) n.add(c.id); else n.delete(c.id); return n; })} />
              <span className="min-w-0 flex-1 truncate">{storedText(c.title) || t("common.untitledConversation")}</span>
              <span className="shrink-0 text-xs text-muted-foreground">{new Date(c.updatedAt).toLocaleDateString(getLocale())}</span>
            </label>
          ))}
        </div>
        <DialogFooter>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>{t("common.cancel")}</Button>
          <Button onClick={move} disabled={busy || !picked.size}>{busy && <Loader2 className="animate-spin" />} {t("project.moveInConversations", { v: picked.size || "" })}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function ProjectSettings({ p, onSaved, onDelete }: { p: ProjectDTO; onSaved(p: ProjectDTO): void; onDelete(): void }) {
  const ws = useWorkspace();
  const [name, setName] = useState(p.name);
  const [description, setDescription] = useState(p.description ?? "");
  const [instructions, setInstructions] = useState(p.instructions ?? "");
  const [model, setModel] = useState(p.defaultModelId ?? "");
  const [mode, setMode] = useState<string>(p.permissionMode ?? "");
  const [busy, setBusy] = useState(false);

  async function save() {
    setBusy(true);
    try {
      const r = await api<ProjectDTO>(`/projects/${p.id}`, {
        method: "PATCH",
        body: { name, description: description || null, instructions: instructions || null, defaultModelId: model || null, permissionMode: (mode || null) as PermissionMode | null },
      });
      onSaved(r);
      await ws.refreshProjects();
      toast.success(t("common.saved"));
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card>
      <CardHeader><CardTitle>{t("project.projectSettings")}</CardTitle><CardDescription>{t("project.projectInstructionsAreAddedTo")}</CardDescription></CardHeader>
      <CardContent className="space-y-4">
        <div className="space-y-1.5"><Label>{t("common.name")}</Label><Input value={name} onChange={(e) => setName(e.target.value)} /></div>
        <div className="space-y-1.5"><Label>{t("project.description")}</Label><Input value={description} onChange={(e) => setDescription(e.target.value)} placeholder={t("project.optional")} /></div>
        <div className="space-y-1.5">
          <Label>{t("project.projectInstructionsSystemPrompt")}</Label>
          <textarea value={instructions} onChange={(e) => setInstructions(e.target.value)} rows={8}
            className="w-full rounded-md border bg-background px-3 py-2 text-sm" placeholder={t("project.eGYouAreThis")} />
        </div>
        <div className="grid gap-4 sm:grid-cols-2">
          <div className="space-y-1.5">
            <Label>{t("common.defaultModel")}</Label>
            <NativeSelect value={model} onChange={(e) => setModel(e.target.value)}>
              <option value="">{t("project.useGlobalDefault")}</option>
              {ws.models.map((m) => <option key={m.id} value={m.id}>{m.providerName} · {modelLabel(m)}</option>)}
            </NativeSelect>
          </div>
          <div className="space-y-1.5">
            <Label>{t("project.defaultPermissionMode")}</Label>
            <NativeSelect value={mode} onChange={(e) => setMode(e.target.value)}>
              <option value="">{t("project.inheritGlobalSetting")}</option>
              {PERMISSION_MODES.map((m) => <option key={m} value={m}>{translateText(PERMISSION_MODE_LABELS[m])}</option>)}
            </NativeSelect>
          </div>
        </div>
        <div className="flex justify-between">
          <Button variant="outline" className="text-destructive" onClick={onDelete}><Trash2 /> {t("project.deleteProject2")}</Button>
          <Button onClick={save} disabled={busy || !name.trim()}>{t("common.save")}</Button>
        </div>
      </CardContent>
    </Card>
  );
}

function ProjectTools({ p, onSaved }: { p: ProjectDTO; onSaved(p: ProjectDTO): void }) {
  const ws = useWorkspace();
  const all = p.enabledTools === null;
  const enabled = new Set(p.enabledTools ?? ws.tools.map((t) => t.name));
  const httpOff = !all && ws.tools.some((t) => t.name === "http_request") && !enabled.has("http_request");

  async function save(enabledTools: string[] | null) {
    try {
      onSaved(await api<ProjectDTO>(`/projects/${p.id}`, { method: "PATCH", body: { enabledTools } }));
      await ws.refreshProjects();
    } catch (e) {
      toast.error((e as Error).message);
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>{t("project.enabledTools")}</CardTitle>
        <CardDescription>{t("project.toolsThatArentEnabledArent")}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        <label className="flex items-center gap-3 text-sm font-medium">
          {/* Turning "all" off snapshots the current tool list: never save it before the list has loaded (would disable every tool). */}
          <Switch checked={all} disabled={!ws.tools.length} onCheckedChange={(v) => save(v ? null : ws.tools.map((t) => t.name))} />
          {t("project.enableAllToolsIncludingOnes")}
        </label>
        {!all && <p className="text-xs text-muted-foreground">{t("project.onlyTheCheckedToolsAre")}</p>}
        {httpOff && (
          <p className="rounded-md border border-amber-500/40 bg-amber-500/10 p-2 text-xs">
            {t("project.httpRequestIsntEnabledThis")}
          </p>
        )}
        <div className="divide-y rounded-md border">
          {ws.tools.map((t) => (
            <label key={t.name} className="flex items-start gap-3 p-3 text-sm">
              <input type="checkbox" className="mt-1" disabled={all} checked={all || enabled.has(t.name)}
                onChange={(e) => {
                  const next = new Set(enabled);
                  if (e.target.checked) next.add(t.name);
                  else next.delete(t.name);
                  save([...next]);
                }} />
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2"><span className="font-mono text-[13px]">{t.name}</span><RiskBadge risk={t.risk} /></div>
                <div className="text-xs text-muted-foreground">{t.description}</div>
              </div>
            </label>
          ))}
        </div>
      </CardContent>
    </Card>
  );
}

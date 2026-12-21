import { useCallback, useEffect, useState } from "react";
import { Brain, Check, Loader2, Pencil, Plus, RefreshCw, Search, Trash2, X } from "lucide-react";
import { toast } from "sonner";
import type { MemoryDTO, MemoryScope, MemorySettingsDTO, ProviderDTO } from "@edgemind/shared";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { Switch } from "@/components/ui/switch";
import { ConfirmDialog } from "@/components/PromptDialog";
import { api } from "@/lib/api";
import { useWorkspace } from "@/lib/workspace";
import { getLocale, t } from "@/i18n";

const SCOPE_LABEL: Record<MemoryScope, string> = { global: t("memory.global"), project: t("common.project"), conversation: t("memory.conversation") };
const SOURCE_LABEL: Record<MemoryDTO["source"], string> = { tool: t("memory.savedByModel"), auto: t("memory.autoExtracted"), user: t("memory.addedManually") };

/** Settings → 記憶: behaviour switches + the global memory list. */
export function MemorySection() {
  return (
    <div className="space-y-6">
      <MemorySettingsCard />
      <MemoryList projectId={null} />
    </div>
  );
}

function MemorySettingsCard() {
  const ws = useWorkspace();
  const [s, setS] = useState<MemorySettingsDTO | null>(null);
  const [embModels, setEmbModels] = useState<{ id: string; label: string }[]>([]);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api<MemorySettingsDTO>("/settings/memory").then(setS).catch((e) => toast.error((e as Error).message));
    (async () => {
      const provs = (await api<ProviderDTO[]>("/providers?type=embedding")).filter((p) => p.enabled);
      const out: { id: string; label: string }[] = [];
      for (const p of provs) for (const m of await api<{ id: string; modelId: string }[]>(`/providers/${p.id}/models`)) out.push({ id: m.id, label: `${p.name} · ${m.modelId}` });
      setEmbModels(out);
    })().catch(() => {});
  }, []);

  async function save(next: MemorySettingsDTO) {
    setS(next);
    try {
      setS(await api<MemorySettingsDTO>("/settings/memory", { method: "PUT", body: next }));
    } catch (e) {
      toast.error((e as Error).message);
    }
  }

  async function reembed() {
    setBusy(true);
    try {
      let total = 0;
      for (let i = 0; i < 100; i++) {
        const r = await api<{ done: number; remaining: number; model: string }>("/memories/reembed", { method: "POST" });
        total += r.done;
        if (!r.remaining || !r.done) break;
      }
      toast.success(t("memory.reEmbeddedMemories", { total }));
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  if (!s) return <Loader2 className="size-4 animate-spin text-muted-foreground" />;
  const c = s.compaction;
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2"><Brain className="size-4" /> {t("memory.memoryAndConversationCompaction")}</CardTitle>
        <CardDescription>{t("memory.autoRecallPutsTheMost")}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-5">
        <div className="grid gap-4 sm:grid-cols-2">
          <label className="flex items-center gap-3 text-sm"><Switch checked={s.autoRecall} onCheckedChange={(v) => save({ ...s, autoRecall: v })} /> {t("memory.autoRecallRelevantMemories")}</label>
          <label className="flex items-center gap-3 text-sm"><Switch checked={s.autoExtract} onCheckedChange={(v) => save({ ...s, autoExtract: v })} /> {t("memory.autoExtractNewMemories")}</label>
          <div className="space-y-1.5">
            <Label>{t("memory.memoriesRecalledPerTurn")}</Label>
            <Input type="number" min={1} max={20} value={s.recallK} onChange={(e) => setS({ ...s, recallK: Number(e.target.value) })} onBlur={() => save(s)} />
          </div>
          <div className="space-y-1.5">
            <Label>{t("memory.similarityThreshold01Vector")}</Label>
            <Input type="number" min={0} max={1} step={0.05} value={s.minScore} onChange={(e) => setS({ ...s, minScore: Number(e.target.value) })} onBlur={() => save(s)} />
          </div>
          <div className="space-y-1.5">
            <Label>{t("memory.helperModelMemoryExtractionCompaction")}</Label>
            <NativeSelect value={s.helperModelId ?? ""} onChange={(e) => save({ ...s, helperModelId: e.target.value || null })}>
              <option value="">{t("memory.useTheConversationsOwnModel")}</option>
              {ws.models.map((m) => <option key={m.id} value={m.id}>{m.providerName} · {m.displayName ?? m.modelId}</option>)}
            </NativeSelect>
          </div>
          <div className="space-y-1.5">
            <Label>{t("memory.embeddingModelForMemories")}</Label>
            <div className="flex gap-2">
              <NativeSelect value={s.embeddingModelId ?? ""} onChange={(e) => save({ ...s, embeddingModelId: e.target.value || null })}>
                <option value="">{t("memory.firstEnabledEmbeddingProvider")}</option>
                {embModels.map((m) => <option key={m.id} value={m.id}>{m.label}</option>)}
              </NativeSelect>
              <Button variant="outline" size="icon" title={t("memory.reEmbedOlderMemoriesWith")} disabled={busy} onClick={reembed}>
                {busy ? <Loader2 className="animate-spin" /> : <RefreshCw />}
              </Button>
            </div>
          </div>
        </div>
        <div className="space-y-3 rounded-md border p-3">
          <label className="flex items-center gap-3 text-sm font-medium"><Switch checked={c.enabled} onCheckedChange={(v) => save({ ...s, compaction: { ...c, enabled: v } })} /> {t("memory.compactLongConversationsAutomatically")}</label>
          <p className="text-xs text-muted-foreground">{t("memory.whenThePromptPassesThe")}</p>
          <div className="grid gap-3 sm:grid-cols-3">
            <div className="space-y-1.5">
              <Label>{t("memory.triggerThresholdRatio")}</Label>
              <Input type="number" min={0.3} max={0.95} step={0.05} value={c.threshold} onChange={(e) => setS({ ...s, compaction: { ...c, threshold: Number(e.target.value) } })} onBlur={() => save(s)} />
            </div>
            <div className="space-y-1.5">
              <Label>{t("memory.keepMostRecentRatio")}</Label>
              <Input type="number" min={0.05} max={0.6} step={0.05} value={c.keepRecentRatio} onChange={(e) => setS({ ...s, compaction: { ...c, keepRecentRatio: Number(e.target.value) } })} onBlur={() => save(s)} />
            </div>
            <div className="space-y-1.5">
              <Label>{t("memory.defaultContextLengthTokens")}</Label>
              <Input type="number" min={4000} step={1000} value={c.defaultContextTokens} onChange={(e) => setS({ ...s, compaction: { ...c, defaultContextTokens: Number(e.target.value) } })} onBlur={() => save(s)} />
            </div>
          </div>
        </div>
      </CardContent>
    </Card>
  );
}

/** Memory list: global page (projectId = null → every scope, filterable) or one project's memories. */
export function MemoryList({ projectId }: { projectId: string | null }) {
  const [items, setItems] = useState<MemoryDTO[] | null>(null);
  const [total, setTotal] = useState(0);
  const [q, setQ] = useState("");
  const [scope, setScope] = useState<"" | MemoryScope>(projectId ? "project" : "");
  const [source, setSource] = useState("");
  const [editing, setEditing] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [adding, setAdding] = useState(false);
  const [newText, setNewText] = useState("");
  const [newScope, setNewScope] = useState<MemoryScope>(projectId ? "project" : "global");
  const [clearAll, setClearAll] = useState(false);
  const [limit, setLimit] = useState(50);

  const query = useCallback(() => {
    const p = new URLSearchParams({ limit: String(limit) });
    if (q.trim()) p.set("q", q.trim());
    if (scope) p.set("scope", scope);
    if (source) p.set("source", source);
    if (projectId) p.set("projectId", projectId);
    return p.toString();
  }, [q, scope, source, projectId, limit]);

  const load = useCallback(async () => {
    const r = await api<{ items: MemoryDTO[]; total: number }>(`/memories?${query()}`);
    setItems(r.items);
    setTotal(r.total);
  }, [query]);
  useEffect(() => {
    const t = setTimeout(() => load().catch((e) => toast.error((e as Error).message)), 200);
    return () => clearTimeout(t);
  }, [load]);

  async function add() {
    try {
      await api("/memories", { method: "POST", body: { content: newText, scope: newScope, ...(newScope === "project" ? { projectId } : {}) } });
      setNewText("");
      setAdding(false);
      await load();
    } catch (e) {
      toast.error((e as Error).message);
    }
  }

  async function saveEdit(m: MemoryDTO) {
    try {
      await api(`/memories/${m.id}`, { method: "PATCH", body: { content: draft } });
      setEditing(null);
      await load();
    } catch (e) {
      toast.error((e as Error).message);
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>{projectId ? t("memory.projectMemories") : t("memory.allMemories")}</CardTitle>
        <CardDescription>{projectId ? t("memory.recalledOnlyInThisProjects") : t("memory.globalMemoriesAreRecalledIn")}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative min-w-48 flex-1">
            <Search className="absolute left-2.5 top-2.5 size-4 text-muted-foreground" />
            <Input className="pl-8" value={q} onChange={(e) => setQ(e.target.value)} placeholder={t("memory.searchMemories")} />
          </div>
          {!projectId && (
            <NativeSelect className="w-auto" value={scope} onChange={(e) => setScope(e.target.value as "" | MemoryScope)}>
              <option value="">{t("memory.allScopes")}</option>
              {(Object.keys(SCOPE_LABEL) as MemoryScope[]).map((k) => <option key={k} value={k}>{SCOPE_LABEL[k]}</option>)}
            </NativeSelect>
          )}
          <NativeSelect className="w-auto" value={source} onChange={(e) => setSource(e.target.value)}>
            <option value="">{t("memory.allSources")}</option>
            {Object.entries(SOURCE_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
          </NativeSelect>
          <Button size="sm" onClick={() => setAdding(!adding)}><Plus /> {t("common.add")}</Button>
          {total > 0 && <Button size="sm" variant="ghost" className="text-destructive" onClick={() => setClearAll(true)}><Trash2 /> {t("memory.deleteAll")}</Button>}
        </div>

        {adding && (
          <div className="space-y-2 rounded-md border p-3">
            <textarea value={newText} onChange={(e) => setNewText(e.target.value)} rows={2} className="w-full rounded-md border bg-background px-3 py-2 text-sm" placeholder={t("memory.eGIUsePnpm")} />
            <div className="flex items-center gap-2">
              {!projectId && (
                <NativeSelect className="w-auto" value={newScope} onChange={(e) => setNewScope(e.target.value as MemoryScope)}>
                  <option value="global">{t("memory.global")}</option>
                </NativeSelect>
              )}
              {projectId && (
                <NativeSelect className="w-auto" value={newScope} onChange={(e) => setNewScope(e.target.value as MemoryScope)}>
                  <option value="project">{t("memory.thisProject")}</option>
                  <option value="global">{t("memory.global")}</option>
                </NativeSelect>
              )}
              <Button size="sm" disabled={!newText.trim()} onClick={add}>{t("common.save")}</Button>
            </div>
          </div>
        )}

        {!items ? (
          <Loader2 className="size-4 animate-spin text-muted-foreground" />
        ) : !items.length ? (
          <p className="rounded-md border border-dashed p-6 text-center text-sm text-muted-foreground">{t("memory.noMatchingMemories")}</p>
        ) : (
          <div className="divide-y rounded-md border">
            {items.map((m) => (
              <div key={m.id} className="flex items-start gap-3 p-3 text-sm">
                <div className="min-w-0 flex-1 space-y-1">
                  {editing === m.id ? (
                    <textarea value={draft} onChange={(e) => setDraft(e.target.value)} rows={3} autoFocus className="w-full rounded-md border bg-background px-3 py-2 text-sm" />
                  ) : (
                    <p className="whitespace-pre-wrap break-words">{m.content}</p>
                  )}
                  <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                    <Badge variant="outline">{SCOPE_LABEL[m.scope]}</Badge>
                    <span>{SOURCE_LABEL[m.source]}</span>
                    <span>{new Date(m.updatedAt).toLocaleString(getLocale())}</span>
                    {!m.embeddingModel && <span title={t("memory.notEmbeddedCanOnlyBe")}>{t("memory.keywordOnly")}</span>}
                  </div>
                </div>
                <div className="flex shrink-0 gap-1">
                  {editing === m.id ? (
                    <>
                      <Button size="icon" variant="ghost" title={t("common.save")} disabled={!draft.trim()} onClick={() => saveEdit(m)}><Check /></Button>
                      <Button size="icon" variant="ghost" title={t("common.cancel")} onClick={() => setEditing(null)}><X /></Button>
                    </>
                  ) : (
                    <>
                      <Button size="icon" variant="ghost" title={t("common.edit")} onClick={() => { setEditing(m.id); setDraft(m.content); }}><Pencil /></Button>
                      <Button size="icon" variant="ghost" title={t("common.delete")} onClick={async () => { await api(`/memories/${m.id}`, { method: "DELETE" }); await load(); }}><Trash2 /></Button>
                    </>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
        {items && total > items.length && <Button variant="ghost" size="sm" onClick={() => setLimit(limit + 50)}>{t("memory.showMoreTotal", { total })}</Button>}
      </CardContent>
      <ConfirmDialog open={clearAll} onOpenChange={setClearAll} title={projectId ? t("memory.deleteAllMemoriesOfThis") : scope ? t("memory.deleteAllMemories", { v: SCOPE_LABEL[scope] }) : t("memory.deleteAllMemories2")}
        description={t("memory.thisCantBeUndone")} destructive confirmLabel={t("memory.deleteAll")}
        onConfirm={async () => {
          const r = await api<{ deleted: number }>("/memories/bulk-delete", { method: "POST", body: { all: true, ...(scope ? { scope } : {}), ...(projectId ? { projectId } : {}) } });
          toast.success(t("memory.deletedMemories", { deleted: r.deleted }));
          setClearAll(false);
          await load();
        }} />
    </Card>
  );
}

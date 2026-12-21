import { useEffect, useMemo, useState } from "react";
import { Link, useLocation, useNavigate, useParams } from "react-router-dom";
import { LayoutDashboard, AlertTriangle, Archive, ArchiveRestore, BarChart3, BookOpen, CalendarClock, ChevronDown, ChevronRight, Download, FileText, FolderInput, FolderMinus, FolderOpen, FolderPlus, LogOut, MessageSquarePlus, MoreHorizontal, Pencil, Pin, PinOff, Plus, Search, Settings, SlidersHorizontal, Trash2, X } from "lucide-react";
import { toast } from "sonner";
import type { ConversationDTO, ProjectDTO, SpendStatus } from "@edgemind/shared";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { NativeSelect } from "@/components/ui/native-select";
import { ThemeToggle } from "@/components/ThemeToggle";
import { ConfirmDialog, PromptDialog } from "@/components/PromptDialog";
import { api } from "@/lib/api";
import { useInstallPrompt } from "@/lib/pwa";
import { useWorkspace } from "@/lib/workspace";
import { cn } from "@/lib/utils";
import { t } from "@/i18n";
import { storedText } from "../i18n/stored";

export function Sidebar({ onLogout, onNavigate }: { onLogout(): void; onNavigate?(): void }) {
  const ws = useWorkspace();
  const navigate = useNavigate();
  const { id: activeId } = useParams();
  const [q, setQ] = useState("");
  const [results, setResults] = useState<ConversationDTO[] | null>(null);
  const [showArchived, setShowArchived] = useState(false);
  const [archived, setArchived] = useState<ConversationDTO[]>([]);
  const [newProject, setNewProject] = useState(false);

  useEffect(() => {
    if (!q.trim()) return setResults(null);
    const t = setTimeout(() => {
      api<ConversationDTO[]>(`/conversations?archived=all&q=${encodeURIComponent(q.trim())}`).then(setResults).catch(() => setResults([]));
    }, 250);
    return () => clearTimeout(t);
  }, [q]);

  useEffect(() => {
    if (showArchived) api<ConversationDTO[]>("/conversations?archived=1").then(setArchived).catch(() => {});
  }, [showArchived, ws.conversations]);

  // Project conversations live under their project; 最近對話 / 已釘選 show only conversations outside every project.
  const loose = useMemo(() => ws.conversations.filter((c) => !c.projectId), [ws.conversations]);
  const pinned = useMemo(() => loose.filter((c) => c.pinned), [loose]);
  const recent = useMemo(() => loose.filter((c) => !c.pinned), [loose]);
  const byProject = useMemo(() => {
    const m = new Map<string, ConversationDTO[]>();
    for (const c of ws.conversations) if (c.projectId) (m.get(c.projectId) ?? m.set(c.projectId, []).get(c.projectId)!).push(c);
    for (const list of m.values()) list.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)); // newest first
    return m;
  }, [ws.conversations]);

  const [expanded, setExpanded] = useState<Set<string>>(() => {
    try {
      return new Set(JSON.parse(localStorage.getItem("em:expandedProjects") ?? "[]"));
    } catch {
      return new Set();
    }
  });
  const setOpen = (id: string, open: boolean) =>
    setExpanded((cur) => {
      if (cur.has(id) === open) return cur;
      const n = new Set(cur);
      if (open) n.add(id);
      else n.delete(id);
      localStorage.setItem("em:expandedProjects", JSON.stringify([...n]));
      return n;
    });
  // The open conversation's project (or the open project page) is always expanded, so its chat is visible in place.
  const { pathname } = useLocation();
  const activeProject = ws.conversations.find((c) => c.id === activeId)?.projectId ?? (/^\/p\/([0-9a-f-]{36})/.exec(pathname)?.[1] ?? null);
  useEffect(() => {
    // a conversation just moved into a project: show it there
    const onMoved = (e: Event) => setOpen((e as CustomEvent<string>).detail, true);
    window.addEventListener("em:expand-project", onMoved);
    return () => window.removeEventListener("em:expand-project", onMoved);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => {
    if (activeProject) setOpen(activeProject, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeProject]);

  /** Opening a project continues its most recent conversation; a project without conversations opens its page. */
  function openProject(p: ProjectDTO) {
    setOpen(p.id, true);
    const latest = byProject.get(p.id)?.[0];
    navigate(latest ? `/c/${latest.id}` : `/p/${p.id}`);
    onNavigate?.();
  }

  async function logout() {
    await api("/auth/logout", { method: "POST" }).catch(() => {});
    onLogout();
  }

  const item = (c: ConversationDTO) => <ConversationItem key={c.id} c={c} active={c.id === activeId} onNavigate={onNavigate} />;

  return (
    <div className="flex h-full flex-col gap-2 p-3">
      <div className="flex items-center justify-between px-1">
        <Link to="/" onClick={onNavigate} className="flex items-center gap-2 font-semibold">
          <img src="/favicon.svg" alt="" className="h-6 w-6" /> EdgeMind
        </Link>
        <Button size="icon" variant="ghost" title={t("common.newChat")} aria-label={t("common.newChat")} onClick={() => { navigate("/"); onNavigate?.(); }}>
          <Plus />
        </Button>
      </div>
      <div className="relative">
        <Search className="absolute left-2.5 top-2.5 h-4 w-4 text-muted-foreground" />
        <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder={t("sidebar.searchConversations")} className="pl-8 pr-8" />
        {q && (
          <button className="absolute right-2 top-2.5 text-muted-foreground" onClick={() => setQ("")} aria-label={t("sidebar.clearSearch")}>
            <X className="h-4 w-4" />
          </button>
        )}
      </div>

      <div className="-mx-1 min-h-0 flex-1 overflow-y-auto px-1">
        {results ? (
          <Section title={t("sidebar.searchResults", { resultsCount: results.length })}>
            {results.map((c) => (
              <Link key={c.id} to={`/c/${c.id}`} onClick={onNavigate} className="block rounded-md px-2 py-1.5 text-sm hover:bg-accent">
                <div className="truncate font-medium">{storedText(c.title) || t("common.untitledConversation")}</div>
                {c.snippet && <div className="line-clamp-2 text-xs text-muted-foreground">{c.snippet}</div>}
              </Link>
            ))}
            {!results.length && <p className="px-2 py-1 text-xs text-muted-foreground">{t("sidebar.noMatchingConversations")}</p>}
          </Section>
        ) : (
          <>
            <Section
              title={t("common.projects")}
              action={<button className="text-muted-foreground hover:text-foreground" title={t("sidebar.newProject")} aria-label={t("sidebar.newProject")} onClick={() => setNewProject(true)}><FolderPlus className="h-4 w-4" /></button>}
            >
              {ws.projects.map((p) => (
                <ProjectItem key={p.id} p={p} convs={byProject.get(p.id) ?? []} open={expanded.has(p.id)} activeId={activeId}
                  pageActive={pathname === `/p/${p.id}`} onToggle={() => setOpen(p.id, !expanded.has(p.id))} onOpen={() => openProject(p)} onNavigate={onNavigate} />
              ))}
              {!ws.projects.length && <p className="px-2 py-1 text-xs text-muted-foreground">{t("sidebar.noProjectsYet")}</p>}
            </Section>
            {pinned.length > 0 && <Section title={t("sidebar.pinned")}>{pinned.map(item)}</Section>}
            <Section title={t("sidebar.recent")}>
              {recent.map(item)}
              {!recent.length && <p className="px-2 py-1 text-xs text-muted-foreground">{t("sidebar.noConversationsYet")}</p>}
            </Section>
            <button className="mt-2 px-2 text-xs text-muted-foreground hover:text-foreground" onClick={() => setShowArchived((v) => !v)}>
              {showArchived ? t("sidebar.hideArchived") : t("sidebar.showArchived")}
            </button>
            {showArchived && <Section title={t("sidebar.archived")}>{archived.map(item)}{!archived.length && <p className="px-2 py-1 text-xs text-muted-foreground">{t("sidebar.noArchivedConversations")}</p>}</Section>}
          </>
        )}
      </div>

      <div className="border-t pt-2">
        <Button asChild variant="ghost" size="sm" className="w-full justify-start">
          <Link to="/console" onClick={onNavigate}><LayoutDashboard /> {t("common.console")}</Link>
        </Button>
        <Button asChild variant="ghost" size="sm" className="w-full justify-start">
          <Link to="/schedules" onClick={onNavigate}><CalendarClock /> {t("common.schedules")}</Link>
        </Button>
        <Button asChild variant="ghost" size="sm" className="w-full justify-start">
          <Link to="/usage" onClick={onNavigate}><BarChart3 /> {t("common.usage")}</Link>
        </Button>
        <InstallButton />
        <SpendNotice onNavigate={onNavigate} />
      </div>
      <div className="flex items-center gap-1 pt-1">
        <Button asChild variant="ghost" size="sm" className="flex-1 justify-start">
          <Link to="/settings" onClick={onNavigate}><Settings /> {t("common.settings")}</Link>
        </Button>
        <ThemeToggle />
        <Button variant="ghost" size="icon" onClick={logout} title={t("sidebar.signOut")} aria-label={t("sidebar.signOut")}><LogOut /></Button>
      </div>

      <PromptDialog
        open={newProject}
        onOpenChange={setNewProject}
        title={t("sidebar.newProject")}
        placeholder={t("sidebar.projectName")}
        confirmLabel={t("common.create")}
        onSubmit={async (name) => {
          const p = await api<{ id: string }>("/projects", { method: "POST", body: { name } });
          await ws.refreshProjects();
          navigate(`/p/${p.id}`);
          onNavigate?.();
        }}
      />
    </div>
  );
}

/**
 * A project in the sidebar: click = continue its most recent conversation (or its page when it has none); the chevron
 * expands its conversations (newest first) with an explicit 「在專案中新對話」 and a link to the project page.
 */
function ProjectItem({ p, convs, open, activeId, pageActive, onToggle, onOpen, onNavigate }: {
  p: ProjectDTO; convs: ConversationDTO[]; open: boolean; activeId?: string; pageActive: boolean; onToggle(): void; onOpen(): void; onNavigate?(): void;
}) {
  const navigate = useNavigate();
  const [all, setAll] = useState(false);
  const shown = all ? convs : convs.slice(0, 8);
  const inProject = convs.some((c) => c.id === activeId);
  return (
    <div data-testid="sidebar-project" data-project-id={p.id}>
      <div className={cn("group flex items-center rounded-md hover:bg-accent", (pageActive || (inProject && !open)) && "bg-accent")}>
        <button className="rounded p-1 pl-1.5 text-muted-foreground hover:text-foreground" onClick={onToggle} aria-label={open ? t("sidebar.collapse", { name: p.name }) : t("sidebar.expand", { name: p.name })} aria-expanded={open}>
          {open ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
        </button>
        <button className="flex min-w-0 flex-1 items-center gap-2 py-1.5 pr-1 text-left text-sm" onClick={onOpen} title={convs.length ? t("sidebar.continue", { v: storedText(convs[0].title) || t("common.untitledConversation") }) : t("sidebar.openProject")}>
          <FolderOpen className="h-4 w-4 shrink-0 text-muted-foreground" />
          <span className={cn("truncate", pageActive && "font-medium")}>{p.name}</span>
        </button>
        <span className="text-xs text-muted-foreground">{convs.length || ""}</span>
        <Link to={`/p/${p.id}`} onClick={onNavigate} className="mr-1 rounded p-1 text-muted-foreground hover:text-foreground" title={t("sidebar.projectHomeConversationsFilesKnowledge")} aria-label={t("sidebar.projectHome", { name: p.name })}>
          <SlidersHorizontal className="h-3.5 w-3.5" />
        </Link>
      </div>
      {open && (
        <div className="ml-4 space-y-0.5 border-l pl-1.5">
          <button className="flex w-full items-center gap-1.5 rounded-md px-2 py-1 text-xs text-muted-foreground hover:bg-accent hover:text-foreground"
            onClick={() => { navigate(`/?project=${p.id}`); onNavigate?.(); }}>
            <MessageSquarePlus className="h-3.5 w-3.5" /> {t("common.newChatInProject")}
          </button>
          <div className="flex gap-1">
            <Link to={`/p/${p.id}?tab=files`} onClick={onNavigate} className="flex flex-1 items-center gap-1.5 rounded-md px-2 py-1 text-xs text-muted-foreground hover:bg-accent hover:text-foreground">
              <FileText className="h-3.5 w-3.5" /> {t("common.files")}
            </Link>
            <Link to={`/p/${p.id}?tab=kb`} onClick={onNavigate} className="flex flex-1 items-center gap-1.5 rounded-md px-2 py-1 text-xs text-muted-foreground hover:bg-accent hover:text-foreground">
              <BookOpen className="h-3.5 w-3.5" /> {t("common.knowledgeBase")}
            </Link>
          </div>
          {shown.map((c) => <ConversationItem key={c.id} c={c} active={c.id === activeId} onNavigate={onNavigate} />)}
          {convs.length > 8 && (
            <button className="px-2 py-0.5 text-xs text-muted-foreground hover:text-foreground" onClick={() => setAll((v) => !v)}>{all ? t("sidebar.showLess") : t("sidebar.showAllConversations", { convsCount: convs.length })}</button>
          )}
          {!convs.length && <p className="px-2 py-1 text-xs text-muted-foreground">{t("sidebar.noConversationsYetMoveExisting")}</p>}
        </div>
      )}
    </div>
  );
}

function Section({ title, action, children }: { title: string; action?: React.ReactNode; children: React.ReactNode }) {
  return (
    <div className="mt-3" data-section={title}>
      <div className="mb-1 flex items-center justify-between px-2 text-xs font-medium uppercase tracking-wide text-muted-foreground">
        <span>{title}</span>
        {action}
      </div>
      <div className="space-y-0.5">{children}</div>
    </div>
  );
}

function ConversationItem({ c, active, onNavigate }: { c: ConversationDTO; active: boolean; onNavigate?(): void }) {
  const ws = useWorkspace();
  const navigate = useNavigate();
  const [rename, setRename] = useState(false);
  const [del, setDel] = useState(false);
  const [move, setMove] = useState(false);
  const [target, setTarget] = useState<string>(c.projectId ?? "");

  const act = async (fn: () => Promise<unknown>, ok?: string) => {
    try {
      await fn();
      await ws.refreshConversations();
      await ws.refreshProjects();
      if (ok) toast.success(ok);
    } catch (e) {
      toast.error((e as Error).message);
    }
  };

  return (
    <div className={cn("group flex items-center rounded-md hover:bg-accent", active && "bg-accent")}>
      <Link to={`/c/${c.id}`} onClick={onNavigate} className="flex min-w-0 flex-1 items-center gap-1.5 px-2 py-1.5 text-sm">
        {c.pinned && <Pin className="h-3 w-3 shrink-0 text-muted-foreground" />}
        <span className={cn("truncate", active && "font-medium")}>{storedText(c.title) || t("common.untitledConversation")}</span>
      </Link>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button className="mr-1 rounded p-1 text-muted-foreground opacity-0 hover:text-foreground focus:opacity-100 group-hover:opacity-100" aria-label={t("sidebar.conversationOptions")}>
            <MoreHorizontal className="h-4 w-4" />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuItem onSelect={() => setRename(true)}><Pencil /> {t("sidebar.rename")}</DropdownMenuItem>
          <DropdownMenuItem onSelect={() => act(() => ws.patchConversation(c.id, { pinned: !c.pinned }))}>
            {c.pinned ? <><PinOff /> {t("sidebar.unpin")}</> : <><Pin /> {t("sidebar.pin")}</>}
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={() => { setTarget(c.projectId ?? ""); setMove(true); }}><FolderInput /> {c.projectId ? t("sidebar.moveToAnotherProject") : t("sidebar.moveToProject")}</DropdownMenuItem>
          {c.projectId && (
            <DropdownMenuItem onSelect={() => act(() => ws.patchConversation(c.id, { projectId: null }), t("common.removedFromProject"))}><FolderMinus /> {t("common.removeFromProject")}</DropdownMenuItem>
          )}
          <DropdownMenuItem onSelect={() => act(() => ws.patchConversation(c.id, { archived: !c.archived }), c.archived ? t("sidebar.unarchived") : t("sidebar.archived"))}>
            {c.archived ? <><ArchiveRestore /> {t("sidebar.unarchive")}</> : <><Archive /> {t("sidebar.archive")}</>}
          </DropdownMenuItem>
          <DropdownMenuItem className="text-destructive" onSelect={() => setDel(true)}><Trash2 /> {t("common.delete")}</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>

      <PromptDialog open={rename} onOpenChange={setRename} title={t("sidebar.renameConversation")} initial={c.title ?? ""} confirmLabel={t("common.save")}
        onSubmit={(title) => act(() => ws.patchConversation(c.id, { title }))} />
      <ConfirmDialog open={del} onOpenChange={setDel} title={t("sidebar.deleteConversation")} description={t("sidebar.allMessagesInThisConversation")} confirmLabel={t("common.delete")} destructive
        onConfirm={() => act(async () => {
          await api(`/conversations/${c.id}`, { method: "DELETE" });
          if (active) navigate("/");
        }, t("common.deleted"))} />
      <Dialog open={move} onOpenChange={setMove}>
        <DialogContent>
          <DialogHeader><DialogTitle>{t("sidebar.moveToProject2")}</DialogTitle></DialogHeader>
          <p className="text-sm text-muted-foreground">{t("sidebar.moveDescription", { title: storedText(c.title) || t("common.untitledConversation") })}</p>
          <NativeSelect value={target} onChange={(e) => setTarget(e.target.value)} aria-label={t("sidebar.targetProject")}>
            <option value="">{t("sidebar.noProject")}</option>
            {ws.projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </NativeSelect>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setMove(false)}>{t("common.cancel")}</Button>
            <Button onClick={() => act(async () => {
              await ws.patchConversation(c.id, { projectId: target || null });
              setMove(false);
              if (target) window.dispatchEvent(new CustomEvent("em:expand-project", { detail: target }));
            }, target ? t("sidebar.movedToProject") : t("common.removedFromProject"))}>{t("sidebar.move")}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

/** Spend-cap warning (≥ warn ratio) or block, polled every 5 minutes. */
function SpendNotice({ onNavigate }: { onNavigate?: () => void }) {
  const [s, setS] = useState<SpendStatus | null>(null);
  useEffect(() => {
    const load = () => api<SpendStatus>("/usage/status").then(setS).catch(() => {});
    load();
    const t = setInterval(load, 5 * 60_000);
    return () => clearInterval(t);
  }, []);
  if (!s?.message) return null;
  const blocked = s.daily === "blocked" || s.monthly === "blocked";
  return (
    <Link to="/usage" onClick={onNavigate} className={`mx-2 mt-1 flex items-start gap-1.5 rounded-md border px-2 py-1.5 text-xs ${blocked ? "border-destructive text-destructive" : "border-amber-500 text-amber-700 dark:text-amber-400"}`}>
      <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" /> <span>{s.message}</span>
    </Link>
  );
}

/** 「安裝 App」: shown only while the browser offers PWA installation. */
function InstallButton() {
  const { canInstall, install } = useInstallPrompt();
  if (!canInstall) return null;
  return (
    <Button variant="ghost" size="sm" className="w-full justify-start" onClick={install}>
      <Download /> {t("sidebar.installApp")}
    </Button>
  );
}

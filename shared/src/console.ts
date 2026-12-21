/** Multi-agent console (主控臺) DTOs: agents, dispatched tasks, group chats, the approvals inbox. */

export type AgentKind = "local" | "remote";
export type AgentTaskStatus = "queued" | "running" | "waiting_approval" | "done" | "failed" | "cancelled";
export const AGENT_TASK_TERMINAL: AgentTaskStatus[] = ["done", "failed", "cancelled"];
export type GroupMode = "mention" | "round_robin" | "moderator";
export const GROUP_MODE_LABELS: Record<GroupMode, string> = {
  mention: "@點名（沒點名則全員依序回覆）",
  round_robin: "輪流（每位成員依序回覆）",
  moderator: "主持人（由輔助模型決定下一位）",
};

export interface AgentDTO {
  id: string;
  name: string;
  description: string;
  avatar: string;
  kind: AgentKind;
  projectId: string | null;
  instructions: string;
  modelId: string | null;
  permissionMode: string | null;
  maxConcurrent: number;
  tags: string[];
  enabled: boolean;
  /** Remote agents only: the URL given (Agent Card or base URL), the stored credential's preview. */
  remoteUrl?: string | null;
  remoteTokenPreview?: string | null;
  /** How the remote agent is reached: A2A, or the legacy EdgeMind Agent API (/api/agent-api/v1). */
  remoteProtocol?: "a2a" | "edgemind" | null;
  /** EdgeMind Agent API only: the project on the other deployment its runs go to (null = none). */
  remoteProjectId?: string | null;
  /** A2A agents only: what the card says, the interface chosen, how to authenticate. */
  a2aCard?: { name: string; description: string; version: string; provider: string | null; skills: { id: string; name: string; description: string }[]; cardUrl?: string } | null;
  a2aInterface?: { url: string; binding: "JSONRPC" | "HTTP+JSON"; version: "1.0" | "0.3"; tenant?: string } | null;
  remoteAuthType?: "none" | "bearer" | "apiKey" | null;
  /** Skill asked for (sent as message metadata); null = the agent's default. */
  a2aSkill?: string | null;
  createdAt: string;
  updatedAt: string;
}

/** Live state for the console's agent cards. */
export interface AgentStatusDTO extends AgentDTO {
  /** idle | busy (a task or group turn running) | waiting_approval */
  state: "idle" | "busy" | "waiting_approval";
  runningTasks: number;
  queuedTasks: number;
  pendingApprovals: number;
  /** Today's spend (USD, local tasks and group turns of this agent), by the usage log. */
  costToday: number;
  lastActivityAt: string | null;
}

export interface AgentTaskDTO {
  id: string;
  title: string;
  prompt: string;
  agentId: string;
  status: AgentTaskStatus;
  priority: number;
  dependsOn: string[];
  parentTaskId: string | null;
  origin: "user" | "agent";
  createdByConversationId: string | null;
  notifyParent: boolean;
  runId: string | null;
  conversationId: string | null;
  /** Remote agents: where to look on the other deployment. */
  remoteRunId?: string | null;
  remoteConversationId?: string | null;
  result: string | null;
  error: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  createdAt: string;
}

export interface GroupChatDTO {
  id: string;
  title: string;
  memberIds: string[];
  mode: GroupMode;
  maxTurns: number;
  archived: boolean;
  createdAt: string;
  updatedAt: string;
  /** Agent answering right now (null when the group is idle). */
  speakingAgentId?: string | null;
  active?: boolean;
}

export interface GroupMessageDTO {
  id: string;
  senderType: "user" | "agent" | "system";
  agentId: string | null;
  text: string;
  runId: string | null;
  conversationId: string | null;
  createdAt: string;
}

export interface GroupStateDTO {
  group: GroupChatDTO;
  messages: GroupMessageDTO[];
  turn: { id: string; status: string; queue: string[]; turnsUsed: number; maxTurns: number; currentAgentId: string | null; currentRunId: string | null; error: string | null } | null;
}

/** One pending tool approval / question anywhere in the deployment (local runs). */
export interface InboxItemDTO {
  id: string;
  runId: string;
  conversationId: string;
  conversationTitle: string | null;
  toolCallId: string;
  toolName: string;
  args: unknown;
  kind: "approval" | "question" | "client";
  risk: string;
  createdAt: string;
  /** The console agent this run belongs to, when it is one. */
  agentId: string | null;
  /** Where the run came from: a dispatched task, a group turn, or an ordinary chat. */
  source: "task" | "group" | "chat";
  /** Remote agents: the run waits on the other agent (A2A input-required, or an approval on the other EdgeMind), decided through /console/remote-approvals. */
  remote?: boolean;
}

export interface ConsoleOverviewDTO {
  agents: AgentStatusDTO[];
  inbox: InboxItemDTO[];
  /** Recent task / group events, newest first. */
  activity: { at: string; agentId: string | null; kind: "task" | "group"; text: string; link: string | null }[];
  counts: { queued: number; running: number; waitingApproval: number; doneToday: number; failedToday: number };
}

import { BOT_LABEL } from "../shared/bot";
import { CHANNEL_LABEL } from "../shared/channels";
import { MAIN_CHAT_LABEL, ROUTINE_LABEL } from "../shared/chat";
import { ASKED_BY_LABEL } from "../shared/handoff";
import { permissionSubject } from "../shared/rules";
import { isInPlaceWorker, WORKER_LABEL, workerOrigin } from "../shared/workers";
import { describeRequest, redactCredentials } from "./approval-log";
import type { PaseoApi } from "./paseo";
import type { WorkerReports } from "./workers";

// The approval requests waiting in a bot's own sessions. Paseo's
// list_pending_permissions only lists the caller's child sessions (by
// paseo.parent-agent-id), and the plugin's sessions are tied to their bot by
// paseo-bots.* labels instead, so a bot sees none of its own there.

export type BotSessionKind = "main" | "channel" | "routine" | "chat" | "worker" | "in_place_worker" | "asked_bot" | "session";

export interface BotPermission {
  sessionId: string;
  sessionTitle: string;
  sessionKind: BotSessionKind;
  requestId: string;
  tool: string;
  summary: string;
  description: string | null;
}

interface PendingRequest {
  id: string;
  name?: string;
  kind?: string;
  title?: string;
  description?: string;
  input?: unknown;
  detail?: unknown;
}

interface Agent {
  id: string;
  title?: string | null;
  cwd: string;
  archivedAt?: string | null;
  labels?: Record<string, string> | null;
  metadata?: Record<string, unknown> | null;
  pendingPermissions?: readonly PendingRequest[] | null;
}

const TEXT_CHARS = 200;
const LIST_LIMIT = 200;

function cut(text: string): string {
  const line = redactCredentials(text).replace(/\s+/g, " ").trim();
  return line.length > TEXT_CHARS ? `${line.slice(0, TEXT_CHARS - 1)}…` : line;
}

/** How the session belongs to the bot; null if it doesn't. */
function kindFor(agent: Agent, botId: string, watched: ReadonlySet<string>): BotSessionKind | null {
  const labels = agent.labels ?? {};
  if (labels[WORKER_LABEL] === botId) return isInPlaceWorker(workerOrigin(agent.metadata)) ? "in_place_worker" : "worker";
  if (labels[BOT_LABEL] === botId) {
    if (labels[MAIN_CHAT_LABEL] === "true") return "main";
    if (labels[CHANNEL_LABEL]) return "channel";
    if (labels[ROUTINE_LABEL]) return "routine";
    return "chat";
  }
  if (labels[ASKED_BY_LABEL] === botId) return "asked_bot";
  if (watched.has(agent.id)) return "session";
  return null;
}

function describe(request: PendingRequest, cwd: string): Pick<BotPermission, "tool" | "summary" | "description"> {
  const subject = permissionSubject(request, cwd);
  const description = request.description?.trim() || request.title?.trim() || "";
  if (subject) {
    const { tool, summary } = describeRequest(request, subject);
    return { tool, summary: cut(summary), description: description ? cut(description) : null };
  }
  // Plans, questions and mode switches: their text is what they ask.
  return { tool: request.name || request.kind || "unknown", summary: cut(description || request.kind || ""), description: null };
}

/**
 * Every pending permission request in the bot's own sessions: its chats (main,
 * channel, routine, background), its workers, chats it asked of other bots, and
 * sessions it continued. Sessions of other bots never appear.
 */
export async function listBotPermissions(paseo: PaseoApi, botId: string, reports: WorkerReports | null): Promise<BotPermission[]> {
  const byLabel = (label: string) =>
    paseo.agents.list({
      filter: { labels: { [label]: botId }, includeArchived: false, includeBackground: true },
      sort: [{ key: "updated_at", direction: "desc" }],
      page: { limit: LIST_LIMIT },
    });
  const [own, workers, asked, watches] = await Promise.all([byLabel(BOT_LABEL), byLabel(WORKER_LABEL), byLabel(ASKED_BY_LABEL), reports?.listWatches(botId).catch(() => []) ?? []]);
  const agents = new Map<string, Agent>();
  for (const page of [own, workers, asked]) for (const { agent } of page.entries) agents.set(agent.id, agent as Agent);
  await Promise.all(
    watches.map(async ({ agentId }) => {
      if (agents.has(agentId)) return;
      const agent = (await paseo.agents.ref(agentId).refresh().catch(() => null))?.agent;
      if (agent) agents.set(agent.id, agent as Agent);
    }),
  );
  const watched = new Set(watches.map(({ agentId }) => agentId));
  const found: BotPermission[] = [];
  for (const agent of agents.values()) {
    if (agent.archivedAt || !agent.pendingPermissions?.length) continue;
    // The label filter is Paseo's; this check keeps another bot's session out whatever it returned.
    const sessionKind = kindFor(agent, botId, watched);
    if (!sessionKind) continue;
    const sessionTitle = cut(agent.title?.trim() || "Untitled session");
    for (const request of agent.pendingPermissions) {
      found.push({ sessionId: agent.id, sessionTitle, sessionKind, requestId: request.id, ...describe(request, agent.cwd) });
    }
  }
  return found;
}

const KIND_NAMES: Record<BotSessionKind, string> = {
  main: "main chat",
  channel: "channel chat",
  routine: "routine chat",
  chat: "bot chat",
  worker: "worker",
  in_place_worker: "in-place worker",
  asked_bot: "chat asked of another bot",
  session: "continued session",
};

export function formatBotPermissions(permissions: readonly BotPermission[]): string {
  if (!permissions.length) return "No approval requests are waiting in your chats, workers or sessions.";
  return permissions
    .map((entry) => {
      const line = `- ${entry.sessionTitle} (${KIND_NAMES[entry.sessionKind]}, session id ${entry.sessionId}) | ${entry.tool}: ${entry.summary || "(no details)"} | request id ${entry.requestId}`;
      return entry.description && entry.description !== entry.summary ? `${line}\n  ${entry.description}` : line;
    })
    .join("\n");
}

import { z } from "zod";
import { redactSecrets } from "../../shared/activity";
import { BOT_LABEL } from "../../shared/bot";
import { relativeTime } from "../../shared/sidebar";
import { listProjects } from "../projects";
import type { WorkerReports } from "../workers";
import { defineTool } from "./mcp";

// One entry point for the person: the bot finds the project a request is about,
// and keeps work in the sessions already going instead of opening new ones.

let reports: WorkerReports | null = null;

export function setSessionReports(next: WorkerReports | null): void {
  reports = next;
}

export const listProjectsTool = defineTool({
  name: "list_projects",
  description:
    "The user's projects on this host, as Paseo knows them: name, path, current and base branch, how to run its checks, and its open sessions (title, status, id, last activity), most recently active first. Use it to work out which project a request is about and whether a session for it is already going.",
  input: z.object({ name: z.string().max(100).optional().describe("Only projects whose name or path contains this.") }),
  available: ({ bot }) => !bot.hostId,
  async run({ name }, { host }) {
    const wanted = name?.trim().toLowerCase();
    const projects = (await listProjects(host.requirePaseo())).filter((project) => !wanted || project.name.toLowerCase().includes(wanted) || project.path.toLowerCase().includes(wanted));
    if (!projects.length) return wanted ? `No project matches "${name}".` : "No projects yet. A folder becomes a project once it's opened in Paseo.";
    return projects.map((project) => {
      const head = `## ${project.name} — ${project.path}`;
      const git = project.git ? `branch ${project.branch ?? "?"}${project.baseBranch ? `, base ${project.baseBranch}` : ""}` : "not a git repository";
      const checks = project.checks.length ? `checks: ${project.checks.join(", ")}` : "checks: unknown";
      const sessions = project.sessions.length
        ? project.sessions.map((session) => `  - ${redactSecrets(session.title)} | ${session.status}${session.waiting ? ", waiting for approval" : ""} | ${relativeTime(session.updatedAt)} ago | id ${session.id}`).join("\n")
        : "  (no open sessions)";
      return `${head}\n${git}; ${checks}; last active ${project.lastActiveAt ? `${relativeTime(project.lastActiveAt)} ago` : "never"}\nsessions:\n${sessions}`;
    }).join("\n\n");
  },
});

export const continueSessionTool = defineTool({
  name: "continue_session",
  description:
    "Send the next request to a session that's already working on this, instead of starting a new one. The session must be idle. Its result comes back to this chat when its next turn ends. Use list_projects or session_overview to find the session id.",
  input: z.object({ session_id: z.string().min(1).max(200), message: z.string().min(1).max(20_000) }),
  available: ({ bot }) => !bot.hostId,
  async run({ session_id, message }, { bot, agentId, host }) {
    if (!reports) throw new Error("Bots is still starting. Try again shortly.");
    const paseo = host.requirePaseo();
    const agent = (await paseo.agents.ref(session_id).refresh().catch(() => null))?.agent;
    if (!agent || agent.archivedAt) throw new Error("That session doesn't exist or is archived.");
    if (agent.labels?.[BOT_LABEL]) throw new Error("That's a bot chat. Use ask_bot to work with another bot.");
    if (agent.status === "running" || agent.status === "initializing") throw new Error("That session is still working. Its result will show up in session updates; send this after it finishes.");
    if (agent.pendingPermissions?.length) throw new Error("That session is waiting for the user's approval in Paseo. Tell the user instead of sending more.");
    await reports.watch(session_id, { botId: bot.id, chatId: agentId, branch: "（已有会话）", repo: agent.cwd });
    await paseo.agents.ref(session_id).send(message);
    return `Sent to "${agent.title?.trim() || session_id}". Its result will come to this chat when the turn ends.`;
  },
});

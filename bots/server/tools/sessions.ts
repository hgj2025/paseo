import { z } from "zod";
import { redactSecrets } from "../../shared/activity";
import { BOT_LABEL } from "../../shared/bot";
import { defineTool } from "./mcp";

// Paseo's own list_agents shows the caller's folder by default, which for a
// bot is its own hidden folder. This lists the person's sessions on the host.

const MAX_SESSIONS = 100;

export const sessionOverview = defineTool({
  name: "session_overview",
  description:
    "List the user's Paseo sessions on this host (not bot chats), most recently active first: title, status, whether it waits for permission, folder, last activity and id. Use Paseo's tools with the id to read or act on one.",
  input: z.object({
    folder: z.string().max(4_096).optional().describe("Only sessions in this folder or below (absolute path)."),
    status: z.enum(["any", "running", "idle", "needs_attention"]).optional().describe("needs_attention: waiting for permission or stopped with an error."),
    limit: z.number().int().min(1).max(MAX_SESSIONS).optional(),
  }),
  async run({ folder, status = "any", limit = 40 }, { host }) {
    const paseo = host.requirePaseo();
    const page = await paseo.agents.list({ filter: { includeArchived: false }, sort: [{ key: "updated_at", direction: "desc" }], page: { limit: 200 } });
    const base = folder?.replace(/[\\/]+$/, "");
    const rows = page.entries
      .map(({ agent }) => agent)
      .filter((agent) => !agent.labels?.[BOT_LABEL])
      .filter((agent) => !base || agent.cwd === base || agent.cwd.startsWith(`${base}/`))
      .filter((agent) => {
        const waiting = Boolean(agent.pendingPermissions?.length);
        if (status === "running") return agent.status === "running" || agent.status === "initializing";
        if (status === "idle") return agent.status === "idle" && !waiting;
        if (status === "needs_attention") return waiting || agent.status === "error";
        return true;
      })
      .slice(0, limit);
    if (!rows.length) return "No matching sessions.";
    return rows
      .map((agent) => {
        const waiting = agent.pendingPermissions?.length ? `, waiting for permission (${agent.pendingPermissions.length})` : "";
        const title = redactSecrets(agent.title?.trim() || "Untitled session");
        return `- ${title} | ${agent.status}${waiting} | ${agent.provider} | ${agent.cwd} | updated ${agent.updatedAt} | id ${agent.id}`;
      })
      .join("\n");
  },
});

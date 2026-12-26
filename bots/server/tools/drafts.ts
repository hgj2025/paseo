import { z } from "zod";
import { CHANNEL_LABEL } from "../../shared/channels";
import type { ChannelService } from "../channels";
import { defineTool } from "./mcp";

// Answers to people who wrote to the bot's user go through drafts: the user
// approves them unless the routing rule they fall under allows sending.

let service: ChannelService | null = null;

export function setDraftService(next: ChannelService | null): void {
  service = next;
}

export const draftReplyTool = defineTool({
  name: "draft_reply",
  description:
    "Draft an answer to a message another person sent your user, by the #ref in its header. Your user approves it before it's sent, unless the routing rule you name allows sending. Call it again with the same #ref to revise a draft that hasn't been sent.",
  input: z.object({
    ref: z.string().min(1).max(70).describe("The #ref from the message header."),
    text: z.string().min(1).max(8_000).describe("The answer, written as your user would send it."),
    route: z.string().max(60).optional().describe("The routing rule this falls under, if any."),
  }),
  async available({ agentId, host }) {
    return Boolean((await host.chatOf(agentId))?.labels[CHANNEL_LABEL]);
  },
  async run({ ref, text, route }, { agentId }) {
    if (!service) throw new Error("Channels aren't running. Try again shortly.");
    const draft = await service.draftReply(agentId, ref, text, route ?? null);
    if (draft.state === "sent") return `Sent to ${draft.to}${draft.auto ? " (the rule allows sending)" : ""}.`;
    if (draft.state === "failed") return `Couldn't send to ${draft.to}: ${draft.error ?? "unknown error"}. It's kept as a draft.`;
    return `Drafted for ${draft.to}; it waits for your user's approval in Bots.`;
  },
});

function formatTimestamp(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export const searchChannelMessagesTool = defineTool({
  name: "search_channel_messages",
  description:
    "Search messages stored from this bot's connected channels (such as Feishu inbox/outbox) by sender, chat name, or keywords. Always prefer this read-only tool over running shell commands on channel inbox files.",
  input: z.object({
    query: z.string().max(300).optional().describe("Space-separated keywords to match (all must appear, case-insensitive)."),
    sender: z.string().max(100).optional().describe("Filter by sender name or ID (substring match, e.g. 张三)."),
    chat: z.string().max(100).optional().describe("Filter by chat or group name (substring match)."),
    since_hours: z.number().min(1).max(720).optional().describe("Look back this many hours (default 72, max 720)."),
    limit: z.number().int().min(1).max(100).optional().describe("Maximum messages to return (default 30, newest matched)."),
    include_outbox: z.boolean().optional().describe("Also include replies sent by this bot (default false)."),
  }),
  async available({ bot }) {
    return service ? service.hasChannels(bot.id) : false;
  },
  async run({ query, sender, chat, since_hours, limit, include_outbox }, { bot }) {
    if (!service) throw new Error("Channels aren't running. Try again shortly.");
    const rows = await service.searchMessages(bot.id, {
      query,
      sender,
      chat,
      sinceHours: since_hours ?? 72,
      limit: limit ?? 30,
      includeOutbox: include_outbox ?? false,
    });
    if (!rows.length) return "No matching channel messages found in that window.";
    const lines = rows.map((row) => {
      const body = row.text.replace(/\s+/g, " ").trim().slice(0, 600);
      const where = row.chat && row.chat !== row.sender ? `${row.sender} · ${row.chat}` : row.sender;
      return `[${formatTimestamp(row.at)}] (${row.direction === "out" ? "已发" : where} · #${row.ref}) ${body}`;
    });
    return `Found ${rows.length} message(s):\n${lines.join("\n")}`;
  },
});

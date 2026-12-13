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

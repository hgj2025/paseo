import { redactSecrets } from "../shared/activity";
import { BOT_LABEL, type Bot } from "../shared/bot";
import { MAIN_CHAT_LABEL } from "../shared/chat";
import { handoverText } from "../shared/coordination";
import type { Stewardship } from "../shared/stewardship";
import type { PaseoApi } from "./paseo";
import { listManagedSessions, type WorkerReports } from "./workers";

const TAIL = 200;

/** What the next main chat needs from the one it replaces. Throws rather than start one that forgot the conversation. */
export async function readHandover(paseo: PaseoApi, bot: Pick<Bot, "id" | "name">, chatId: string, bots: readonly Bot[], stewardships: readonly Stewardship[], reports: WorkerReports): Promise<string | null> {
  const ref = paseo.agents.ref(chatId);
  const agent = (await ref.refresh())?.agent;
  if (agent?.labels?.[BOT_LABEL] !== bot.id || agent.labels?.[MAIN_CHAT_LABEL] !== "true") throw new Error("That isn't this bot's main chat.");
  const [page, sessions] = await Promise.all([
    ref.timeline.refetch({ direction: "tail", projection: "projected", limit: TAIL }),
    listManagedSessions(paseo, bot, bots, stewardships, reports),
  ]);
  const text = handoverText({
    chatId,
    items: (page?.entries ?? []).map((entry) => entry.item as { type: string; text?: unknown }),
    sessions: sessions.slice(0, 20).map((session) => `- ${session.title} | ${session.waitingForPermission ? "waiting for the user's approval" : session.status} | id ${session.id}`),
  });
  return text === null ? null : redactSecrets(text);
}

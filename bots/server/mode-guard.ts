import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { BOT_LABEL } from "../shared/bot";
import { MAIN_CHAT_LABEL } from "../shared/chat";
import type { BotsHost } from "./host";
import type { PaseoApi } from "./paseo";

// A bot chat's live mode can be switched after it starts: the Paseo app applies
// the mode it remembers for a provider when a chat is opened, on any device. A
// bot set to ask before acting must keep asking, so its chats are put back.
// The plugin SDK can't change a mode, so this uses Paseo's own CLI.

const ASKING = new Set(["default", "plan"]);
const run = promisify(execFile);

export type SetMode = (agentId: string, modeId: string) => Promise<void>;

const cliSetMode: SetMode = async (agentId, modeId) => {
  await run("paseo", ["agent", "mode", agentId, modeId], { timeout: 30_000, env: process.env });
};

/** Puts bot chats switched to a mode that doesn't ask back on their bot's mode; returns the chats it restored. */
export async function restoreBotModes(host: BotsHost, paseo: PaseoApi, setMode: SetMode = cliSetMode): Promise<string[]> {
  const page = await paseo.agents.list({ filter: { includeArchived: false, includeBackground: true }, page: { limit: 200 } });
  const restored: string[] = [];
  for (const { agent } of page.entries) {
    const botId = agent.labels?.[BOT_LABEL];
    const current = agent.currentModeId;
    if (!botId || !current || ASKING.has(current)) continue;
    // The owner's direct main chat (主对话) never receives external channel or stewardship input;
    // respect the mode the user chose for it instead of snapping it back to Always Ask.
    if (agent.labels?.[MAIN_CHAT_LABEL] === "true") continue;
    const bot = await host.bot(botId);
    const wanted = bot?.modeId;
    if (!wanted || !ASKING.has(wanted)) continue;
    try {
      await setMode(agent.id, wanted);
      restored.push(agent.title?.trim() || agent.id);
    } catch (error) {
      console.error(`paseo-bots: couldn't put ${agent.id} back on mode ${wanted}`, error);
    }
  }
  return restored;
}

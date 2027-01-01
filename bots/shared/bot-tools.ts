// The plugin's own tools, served to every local bot chat as the MCP server
// "bots": other bots, past chats, the setup, and proposals (skills, routines,
// setup changes, app connections) the user confirms in the chat.

export const TOOLS_MCP_NAME = "bots";

const BOT_TOOL_NAMES = ["list_bots", "ask_bot", "check_chat", "search_chats", "search_channel_messages", "get_setup", "propose_skill", "propose_routine", "propose_changes", "connect_app", "show_card", "list_routines", "run_routine", "cancel_routine_run", "session_overview", "start_worker", "list_workers", "check_worker", "message_worker", "list_bot_permissions", "draft_reply", "session_stats", "list_projects", "continue_session", "plan_work", "update_work", "work_step", "list_work"] as const;
export type BotToolName = (typeof BOT_TOOL_NAMES)[number];

/**
 * Tools that only read or only propose something the user confirms, so they
 * run without a permission prompt. Asking another bot is left to the bot's
 * "Contact other bots" setting.
 */
export const QUIET_TOOLS: readonly BotToolName[] = ["list_bots", "check_chat", "search_chats", "search_channel_messages", "get_setup", "propose_skill", "propose_routine", "propose_changes", "connect_app", "show_card", "list_routines", "session_overview", "list_workers", "check_worker", "list_bot_permissions", "draft_reply", "session_stats", "list_projects", "plan_work", "update_work", "work_step", "list_work"];

/**
 * The bot tool a timeline tool call is, whatever the provider calls it:
 * Claude `mcp__bots__ask_bot`, Codex `bots.ask_bot`, others `bots_ask_bot`.
 */
export function botToolName(name: string): BotToolName | null {
  const match = /^(?:mcp__)?bots(?:__|\.|_)([a-z_]+)$/.exec(name.trim());
  const tool = match?.[1];
  return tool && (BOT_TOOL_NAMES as readonly string[]).includes(tool) ? (tool as BotToolName) : null;
}

/** Providers that accept exact MCP tool grants (Paseo refuses the chat for others). */
export function supportsToolGrants(provider: string): boolean {
  // glm providers here are Claude Code with another model (extends: claude), so they take the same grants.
  return /^(claude|glm|codex|opencode)(\b|$)/.test(provider);
}

/** The prompt section for the plugin's own tools, given to chats that get them (bots on the plugin's host). */
export function botToolsPrompt(canAsk: boolean, hasRoutines: boolean): string {
  const others = canAsk ? ", and list_bots to see the other bots, ask_bot to ask one for help (pass chat_id to continue its conversation), and check_chat to read its progress" : "";
  const routines = hasRoutines ? "; run_routine starts an existing routine and cancel_routine_run stops its active run when the user asks. Keep the same run request key when retrying" : "";
  return `Your own tools come from the MCP server "bots". Use propose_routine for your own recurring or webhook-started work (rather than Paseo schedules) and propose_skill to keep a way of working for next time. Use list_routines for your schedules and run history${routines}. When the user asks you to set up or change bots, teams, skills, MCP servers or defaults, read get_setup and put all the changes in one propose_changes call. The user confirms proposals on a card in the chat. Use show_card to present an editable draft, an action to confirm, choices, or a short form. Finish your turn after showing a card; the user's answer arrives in this chat. Cards must not request passwords or secrets. Use search_chats to look through your past chats and daily log, search_channel_messages to search incoming channel/Feishu messages by sender, chat or keyword (use it instead of running shell commands on inbox files), session_overview to see the user's Paseo sessions on this host${others}. For changes to code, use start_worker: it works in a fresh git worktree, pushes its own branch, opens a pull request and reports back here; follow up with check_worker and message_worker rather than editing repositories yourself. To see which approval requests are waiting in your own chats, background chats and workers, use list_bot_permissions; Paseo's list_pending_permissions only lists sessions created as your children, so it shows none of these. Only the user answers them, in Paseo.`;
}

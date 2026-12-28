import { PASEO_MCP_NAME } from "./paseo-tools";
import { paseoTool } from "./person-only";

// A model can lose the thread inside one reply and call every tool it was
// told about, over and over, with made-up arguments. Three layers against it:
// a coordinating chat isn't offered tools it has no use for, the ones that
// control other sessions wait for the person, and a turn that asks for far
// more than any real one is stopped.

/** Different tools one turn may ask for. Real turns stay under ten; a runaway one passes this within seconds. */
export const TURN_MAX_TOOLS = 20;
/** Requests one main-chat turn may make; it hands long work to workers. */
export const MAIN_TURN_MAX_REQUESTS = 60;

/** Paseo tools that change other sessions, workspaces, terminals or schedules. Workers and routines cover the real uses. */
const PASEO_CONTROL_TOOLS = [
  "archive_agent", "cancel_agent", "create_agent", "kill_agent", "respond_to_permission", "send_agent_prompt", "set_agent_mode", "update_agent",
  "subscribe_agent", "unsubscribe_agent", "subscribe_change_request", "unsubscribe_change_request",
  "archive_workspace", "create_workspace", "rename_workspace", "update_workspace", "start_workspace_script", "stop_workspace_script",
  "create_terminal", "kill_terminal", "send_terminal_keys",
  "create_schedule", "delete_schedule", "pause_schedule", "resume_schedule", "run_schedule_once", "update_schedule", "create_heartbeat", "delete_heartbeat",
];
/** Paseo tools that only read, about things a coordinating chat doesn't manage. */
const PASEO_UNUSED_READS = [
  "capture_terminal", "inspect_provider", "inspect_schedule", "inspect_workspace", "list_agent_subscriptions", "list_models", "list_pending_permissions",
  "list_profiles", "list_schedules", "list_terminals", "list_workspace_scripts", "schedule_logs",
];
/** Paseo's browser: a worker does the clicking, so its snapshots don't fill the main chat. */
const PASEO_BROWSER = ["back", "click", "close_tab", "drag", "evaluate", "fill", "forward", "hover", "keypress", "list_hosts", "list_tabs", "logs", "navigate", "new_tab", "reload", "resize", "screenshot", "scroll", "select", "snapshot", "type", "upload", "wait"].map((tool) => `browser_${tool}`);
/** Claude Code's own ways to schedule, loop and orchestrate, which would run beside the bot's. */
const CLAUDE_UNUSED = ["CronCreate", "CronDelete", "CronList", "EnterWorktree", "ExitWorktree", "Monitor", "NotebookEdit", "ScheduleWakeup", "Workflow"];

/**
 * Provider options that keep needless tools out of a coordinating chat. Only
 * providers that are Claude Code underneath take them; the others still have
 * the two later layers.
 */
export function mainChatOptions(provider: string): { disallowedTools: string[] } | undefined {
  if (!/^(claude|glm)(\b|$)/.test(provider)) return undefined;
  return { disallowedTools: [...[...PASEO_CONTROL_TOOLS, ...PASEO_UNUSED_READS, ...PASEO_BROWSER].map((tool) => `mcp__${PASEO_MCP_NAME}__${tool}`), ...CLAUDE_UNUSED] };
}

interface ToolRequest {
  name?: string;
  mcp?: { server?: string; tool?: string };
}

/** Whether a request would control another session, workspace, terminal or schedule through Paseo. */
export function controlsPaseo(request: ToolRequest): boolean {
  const tool = paseoTool(request);
  return tool !== null && PASEO_CONTROL_TOOLS.includes(tool);
}

/** Counts what each chat asks for in its current turn. */
export class TurnMeter {
  private readonly turns = new Map<string, { requests: number; tools: Set<string>; stopped: boolean }>();

  /** "stop" once, when the turn has gone too far; "stopped" for whatever it still asks after that. */
  note(chatId: string, request: ToolRequest, mainChat: boolean): "ok" | "stop" | "stopped" {
    const turn = this.turns.get(chatId) ?? { requests: 0, tools: new Set<string>(), stopped: false };
    this.turns.set(chatId, turn);
    if (turn.stopped) return "stopped";
    turn.requests += 1;
    turn.tools.add(request.name ?? "");
    const tooMany = mainChat && turn.requests > MAIN_TURN_MAX_REQUESTS;
    if (!tooMany && turn.tools.size <= TURN_MAX_TOOLS) return "ok";
    turn.stopped = true;
    return "stop";
  }

  turnEnded(chatId: string): void { this.turns.delete(chatId); }
}

export const RUNAWAY_REFUSED = "This turn was stopped because it asked for far more tools than a real task needs. Don't repeat those calls. Wait for the user.";

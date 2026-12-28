import { runsFreely } from "./coordination";
import { PASEO_MCP_NAME } from "./paseo-tools";
import type { PermissionSubject } from "./rules";

// Requests that are the person's to answer although they can be taken back:
// they'd lift another session's approvals, or act in a browser as the person.
// This keeps a cooperative bot, or a confused one, in bounds; it isn't a sandbox.

interface ToolRequest {
  name?: string;
  mcp?: { server?: string; tool?: string };
  input?: unknown;
}

/** The Paseo tool a request calls, or null. */
export function paseoTool(request: ToolRequest): string | null {
  if (request.mcp?.server === PASEO_MCP_NAME) return request.mcp.tool ?? null;
  return new RegExp(`^(?:mcp__)?${PASEO_MCP_NAME}(?:__|\\.|_)(\\w+)$`).exec(request.name ?? "")?.[1] ?? null;
}

/** Every value of a mode field in a tool's input. */
function modes(value: unknown, depth = 0): string[] {
  if (depth > 4 || !value || typeof value !== "object") return [];
  return Object.entries(value).flatMap(([key, entry]) => (typeof entry === "string" ? (/^(mode|modeId|sessionMode)$/.test(key) ? [entry] : []) : modes(entry, depth + 1)));
}

/** Answers approvals, changes how much a session asks, or types into a terminal no rule looks at. */
const LIFTS_APPROVALS = new Set(["respond_to_permission", "set_agent_mode", "send_terminal_keys"]);
/** Run a script in, or hand a local file to, a page that may be signed in. */
const BROWSER_ACTS = new Set(["browser_evaluate", "browser_upload"]);

export function personOnly(request: ToolRequest): boolean {
  const tool = paseoTool(request);
  if (!tool) return false;
  if (LIFTS_APPROVALS.has(tool) || BROWSER_ACTS.has(tool)) return true;
  const wanted = modes(request.input);
  return wanted.some(runsFreely) || (wanted.length > 0 && (tool === "update_agent" || tool === "send_agent_prompt"));
}

/** Command-line browsers that work with the person's own sign-ins. Their help isn't an action. */
const SIGNED_IN_BROWSER = /(^|[\s;&|(/])(ego-browser|agent-browser|browser-use)\s+(?!(skill|help|--help|-h|--version)\b)\S/;

/** Whether a command drives a signed-in browser: its script hides what it does there, so the person agrees once per chat. */
export function drivesSignedInBrowser(subject: PermissionSubject): boolean {
  return subject.kind === "command" && SIGNED_IN_BROWSER.test(subject.command);
}

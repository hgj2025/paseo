import { appendFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { redactSecrets } from "../shared/activity";
import { CHANNEL_LABEL } from "../shared/channels";
import { MAIN_CHAT_LABEL, ROUTINE_LABEL } from "../shared/chat";
import { ASKED_BY_LABEL } from "../shared/handoff";
import type { PermissionSubject } from "../shared/rules";
import { pluginDataPath } from "./bot-home";
import { type ScriptRead, scriptsReadFor } from "./script-files";

// One JSON line per permission decision about a bot's session, in
// approvals/YYYY-MM-DD.jsonl under the plugin's data folder (the local date;
// each line's time is local too, with its offset): what the hook
// answered, what it left to the person, and what the person then said. A
// write that fails is logged and dropped; it never holds up the answer.

const SUMMARY_CHARS = 300;
/** Requests left to the person, kept until answered so the answer can be logged with what was asked. */
const PENDING_MAX = 500;

export type SessionKind = "main" | "worker" | "routine" | "channel" | "handoff" | "chat";
export type ApprovalDecision = "allow" | "deny" | "ask";

export interface ApprovalEntry {
  time: string;
  botId: string;
  agentId: string;
  session: SessionKind;
  tool: string;
  summary: string;
  decision: ApprovalDecision;
  decided_by: string;
  reason: string | null;
  requestId?: string;
  /** Local scripts the command runs, as they were when judged; the agent reads them again when it runs. */
  scripts?: ScriptRead[];
  /** For a request left to the person: deleting outside the workspace, writing outside it (ASK_OUTSIDE_WRITES), a release, or a command that hides what it runs. */
  category?: "credential" | "delete" | "write" | "release" | "unclear";
  /** The reviewer model's verdict on an `unclear` request: what it answered or why it wasn't asked. */
  ai?: AiLogField;
}

export interface AiLogField {
  model: string;
  /** "allow" and "ask" are its answers; "error" a failure (timeout, bad answer); "skipped" that it wasn't asked. */
  verdict: "allow" | "ask" | "error" | "skipped";
  reason: string;
  ms: number;
  risks?: string[];
  cached?: boolean;
}

export function sessionKind(labels: Record<string, string> | null): SessionKind {
  if (!labels) return "worker";
  if (labels[MAIN_CHAT_LABEL] === "true") return "main";
  if (labels[ROUTINE_LABEL]) return "routine";
  if (labels[CHANNEL_LABEL]) return "channel";
  if (labels[ASKED_BY_LABEL]) return "handoff";
  return "chat";
}

/** What a credential looks like in a command line, beyond the token shapes redactSecrets knows. Log only: the person still sees requests in full. */
const CREDENTIALS: readonly [RegExp, string][] = [
  // https://user:token@host
  [/(:\/\/[^\s/:@]+:)[^\s/@]+@/g, "$1[redacted]@"],
  // Authorization: token x, X-Api-Key: x, PRIVATE-TOKEN: x
  [/(\bAuthorization\s*:\s*)(?:(Bearer|Basic|token|Bot|Digest|ApiKey)\s+)?[^\s'",]+/gi, "$1$2 [redacted]"],
  [/(\b[\w-]*(?:api[-_]?key|token|secret|password)[\w-]*\s*:\s*)[^\s'",{}]+/gi, "$1[redacted]"],
  // curl -u user:pass
  [/(\s(?:-u|--user)(?:\s+|=)?(['"]?)[^\s:'"]+:)[^\s'"]+/g, "$1[redacted]"],
  // sshpass -p pass, mysql -ppass
  [/(\bsshpass\b[^\n;|&]*?\s-p\s*)("[^"]*"|'[^']*'|[^\s;|&]+)/g, "$1[redacted]"],
  [/(\b(?:mysql|mariadb|mysqldump|mysqladmin)\b[^\n;|&]*?\s(?:-p|--password=))("[^"]*"|'[^']*'|[^\s;|&]+)/g, "$1[redacted]"],
  // --password x, --api-key=x
  [/(--[\w-]*(?:password|passwd|token|secret|api-?key)[\w-]*(?:=|\s+))("[^"]*"|'[^']*'|[^\s;|&]+)/gi, "$1[redacted]"],
  // PGPASSWORD=x, OPENAI_API_KEY=x, "password": "x"
  [/(\b\w*(?:PASS|PASSWORD|PASSWD|TOKEN|SECRET|KEY)\w*=)("[^"]*"|'[^']*'|\S+)/gi, "$1[redacted]"],
  [/("[\w-]*(?:password|passwd|token|secret|api_?key)[\w-]*"\s*:\s*)"[^"]*"/gi, '$1"[redacted]"'],
];

/** A command or tool input with credentials taken out, for the log. */
export function redactCredentials(text: string): string {
  let redacted = redactSecrets(text);
  for (const [pattern, replacement] of CREDENTIALS) redacted = redacted.replace(pattern, replacement);
  return redacted.replace(/: {2}\[redacted\]/g, ": [redacted]");
}

/** Local time with its offset, so the file a line lands in matches the time on the line. */
function localTime(now: Date): { day: string; time: string } {
  const pad = (value: number, size = 2) => String(value).padStart(size, "0");
  const day = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  const offset = -now.getTimezoneOffset();
  const zone = `${offset >= 0 ? "+" : "-"}${pad(Math.floor(Math.abs(offset) / 60))}:${pad(Math.abs(offset) % 60)}`;
  return { day, time: `${day}T${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}.${pad(now.getMilliseconds(), 3)}${zone}` };
}

function cut(text: string): string {
  const line = redactCredentials(text).replace(/\s+/g, " ").trim();
  return line.length > SUMMARY_CHARS ? `${line.slice(0, SUMMARY_CHARS - 1)}…` : line;
}

/** The tool and a short, redacted account of what it would do. */
export function describeRequest(request: { name?: string }, subject: PermissionSubject | null): { tool: string; summary: string } {
  if (subject?.kind === "command") return { tool: request.name || "shell", summary: cut(subject.command) };
  const tool = subject?.tool ?? request.name ?? "unknown";
  const input = subject?.input && typeof subject.input === "object" ? (subject.input as Record<string, unknown>) : {};
  const path = [input.file_path, input.notebook_path, input.path, input.url].find((value): value is string => typeof value === "string");
  let summary = path ?? "";
  if (!summary) {
    try { summary = JSON.stringify(subject?.input ?? null) ?? ""; } catch { summary = ""; }
  }
  return { tool, summary: cut(summary) };
}

/** The scripts a command was judged by, for its log line. */
export function scriptsField(subject: PermissionSubject | null): { scripts?: ScriptRead[] } {
  if (subject?.kind !== "command") return {};
  const scripts = scriptsReadFor(subject.command, subject.cwd);
  return scripts.length ? { scripts } : {};
}

type Pending = Omit<ApprovalEntry, "time" | "decision" | "decided_by" | "reason" | "category" | "ai">;

export class ApprovalLog {
  private readonly pending = new Map<string, Pending>();
  private queue: Promise<void> = Promise.resolve();

  constructor(private readonly options: { dir?: () => string; now?: () => Date } = {}) {}

  private dir(): string {
    return this.options.dir?.() ?? join(pluginDataPath(), "approvals");
  }

  /** Appends a line in the background. Never throws, never waits. */
  record(entry: Omit<ApprovalEntry, "time">): void {
    try {
      const now = this.options.now?.() ?? new Date();
      const { day, time } = localTime(now);
      const line = `${JSON.stringify({ time, ...entry })}\n`;
      const dir = this.dir();
      if (entry.decision === "ask" && entry.requestId) {
        const { decision: _decision, decided_by: _by, reason: _reason, category: _category, ai: _ai, ...pending } = entry;
        this.pending.set(entry.requestId, pending);
        if (this.pending.size > PENDING_MAX) this.pending.delete(this.pending.keys().next().value!);
      }
      this.queue = this.queue
        .then(async () => {
          await mkdir(dir, { recursive: true });
          await appendFile(join(dir, `${day}.jsonl`), line);
        })
        .catch((error: unknown) => console.error("paseo-bots: couldn't write the approval log", error));
    } catch (error) {
      console.error("paseo-bots: couldn't write the approval log", error);
    }
  }

  /**
   * Logs how a request the hook left open was answered. The daemon reports
   * resolutions without saying who answered; requests the hook answered never
   * come back here, so this is the person, or a cancel that denied what was pending.
   */
  answered(requestId: string, resolution: { behavior: string; message?: string }): void {
    const asked = this.pending.get(requestId);
    if (!asked) return;
    this.pending.delete(requestId);
    this.record({
      ...asked,
      decision: resolution.behavior === "allow" ? "allow" : "deny",
      decided_by: "person",
      reason: resolution.message ? cut(resolution.message) : null,
    });
  }

  /** Resolves once pending writes are done; for tests. */
  flushed(): Promise<void> {
    return this.queue;
  }
}

import { appendFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { redactSecrets } from "../shared/activity";
import { CHANNEL_LABEL } from "../shared/channels";
import { MAIN_CHAT_LABEL, ROUTINE_LABEL } from "../shared/chat";
import { ASKED_BY_LABEL } from "../shared/handoff";
import type { PermissionSubject } from "../shared/rules";
import { pluginDataPath } from "./bot-home";

// One JSON line per permission decision about a bot's session, in
// approvals/YYYY-MM-DD.jsonl under the plugin's data folder: what the hook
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
}

export function sessionKind(labels: Record<string, string> | null): SessionKind {
  if (!labels) return "worker";
  if (labels[MAIN_CHAT_LABEL] === "true") return "main";
  if (labels[ROUTINE_LABEL]) return "routine";
  if (labels[CHANNEL_LABEL]) return "channel";
  if (labels[ASKED_BY_LABEL]) return "handoff";
  return "chat";
}

function cut(text: string): string {
  const line = redactSecrets(text).replace(/\s+/g, " ").trim();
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

type Pending = Omit<ApprovalEntry, "time" | "decision" | "decided_by" | "reason">;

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
      const line = `${JSON.stringify({ time: now.toISOString(), ...entry })}\n`;
      const day = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
      const dir = this.dir();
      if (entry.decision === "ask" && entry.requestId) {
        const { decision: _decision, decided_by: _by, reason: _reason, ...pending } = entry;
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

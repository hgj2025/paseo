import { createHash, randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { AI_REVIEW_DENIALS, AI_REVIEW_MODEL, AI_REVIEW_THINKING, AI_REVIEW_TIMEOUT_MS, COMMAND_CHARS, parseReview, personOnlyText, policyUnclear, type ReviewAnswer, type ReviewInput, reviewPrompt, SCRIPT_CHARS } from "../shared/ai-review";
import { approvalPolicy } from "../shared/approval-policy";
import type { Bot } from "../shared/bot";
import { CHANNEL_LABEL } from "../shared/channels";
import { ROUTINE_LABEL } from "../shared/chat";
import { drivesSignedInBrowser, personOnly } from "../shared/person-only";
import type { Effect, PermissionSubject } from "../shared/rules";
import type { AiLogField } from "./approval-log";
import { pluginDataPath } from "./bot-home";
import type { PaseoApi } from "./paseo";
import { readLocalScript, scriptsReadFor } from "./script-files";

// Asks a small model about a request the rules can't read. Like Claude Code's
// auto mode: a second model decides whether it can run, and a session it keeps
// refusing goes back to the person. Every failure (no connection, an error, a
// timeout, an answer that isn't the JSON asked for) is an "ask".

/** Runs one prompt and returns the model's last message. Rejects on failure; `signal` aborts at the deadline. */
export type ReviewRunner = (request: { system: string; prompt: string; model: string; timeoutMs: number; signal: AbortSignal }) => Promise<string | null>;

export type ReviewResult =
  | { decision: "allow" | "ask"; reason: string; risks: ReviewAnswer["risks"]; model: string; ms: number; cached: boolean }
  | { decision: "error"; reason: string; model: string; ms: number; cached: false };

/** Why the reviewer wasn't asked; null when it was. */
export type ReviewSkip = "busy" | "refused_in_a_row" | "too_long";

const CACHE_MS = 10 * 60_000;
const CACHE_MAX = 200;
/** Reviews running at once; more go to the person. */
const IN_FLIGHT_MAX = 4;

export class AiReviewer {
  private readonly cache = new Map<string, { at: number; result: ReviewResult }>();
  private readonly refusals = new Map<string, number>();
  private inFlight = 0;

  constructor(
    private readonly options: {
      runner: ReviewRunner;
      model?: string;
      timeoutMs?: number;
      now?: () => number;
      nonce?: () => string;
    },
  ) {}

  private get model(): string {
    return this.options.model ?? AI_REVIEW_MODEL;
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  /** Why this session's request won't be shown to the reviewer, or null. */
  skip(sessionId: string, input: ReviewInput): ReviewSkip | null {
    if ((this.refusals.get(sessionId) ?? 0) >= AI_REVIEW_DENIALS) return "refused_in_a_row";
    if ((input.command ?? input.input ?? "").length > COMMAND_CHARS) return "too_long";
    if (this.inFlight >= IN_FLIGHT_MAX && !this.cached(input)) return "busy";
    return null;
  }

  /** The session's turn ended: its refusals no longer count. */
  turnEnded(sessionId: string): void {
    this.refusals.delete(sessionId);
  }

  private key(input: ReviewInput): string {
    return createHash("sha256").update(JSON.stringify(input)).digest("hex");
  }

  private cached(input: ReviewInput): ReviewResult | null {
    const key = this.key(input);
    const hit = this.cache.get(key);
    if (!hit) return null;
    if (this.now() - hit.at > CACHE_MS) {
      this.cache.delete(key);
      return null;
    }
    return hit.result;
  }

  /** The reviewer's verdict. Never throws: a failure comes back as `decision: "error"`. */
  async review(sessionId: string, input: ReviewInput): Promise<ReviewResult> {
    const hit = this.cached(input);
    if (hit) {
      this.count(sessionId, hit.decision);
      return { ...hit, ms: 0, cached: true } as ReviewResult;
    }
    const started = this.now();
    const nonce = this.options.nonce?.() ?? randomBytes(8).toString("hex");
    const { system, prompt } = reviewPrompt(input, nonce);
    const controller = new AbortController();
    const timeoutMs = this.options.timeoutMs ?? AI_REVIEW_TIMEOUT_MS;
    let timer: ReturnType<typeof setTimeout> | null = null;
    this.inFlight += 1;
    let result: ReviewResult;
    try {
      const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(new Error(`no answer in ${timeoutMs} ms`));
        }, timeoutMs);
        timer.unref?.();
      });
      const text = await Promise.race([this.options.runner({ system, prompt, model: this.model, timeoutMs, signal: controller.signal }), deadline]);
      const answer = parseReview(text);
      result = answer
        ? { ...answer, model: this.model, ms: this.now() - started, cached: false }
        : { decision: "error", reason: `answer wasn't the JSON asked for: ${String(text ?? "").replace(/\s+/g, " ").slice(0, 120)}`, model: this.model, ms: this.now() - started, cached: false };
    } catch (error) {
      result = { decision: "error", reason: error instanceof Error ? error.message : String(error), model: this.model, ms: this.now() - started, cached: false };
    } finally {
      if (timer) clearTimeout(timer);
      this.inFlight -= 1;
    }
    if (result.decision !== "error") {
      this.cache.set(this.key(input), { at: this.now(), result });
      if (this.cache.size > CACHE_MAX) this.cache.delete(this.cache.keys().next().value!);
    }
    this.count(sessionId, result.decision);
    return result;
  }

  private count(sessionId: string, decision: ReviewResult["decision"]): void {
    if (decision === "allow") this.refusals.delete(sessionId);
    else this.refusals.set(sessionId, (this.refusals.get(sessionId) ?? 0) + 1);
  }
}

/** The scripts the rules read for a command, with their text, for the reviewer. */
export function reviewScripts(command: string, cwd: string): { scripts: ReviewInput["scripts"]; unread: string[] } {
  const scripts: { path: string; text: string; omitted: number }[] = [];
  const unread: string[] = [];
  for (const { path } of scriptsReadFor(command, cwd).slice(0, 4)) {
    const text = readLocalScript(path);
    if (text === null) unread.push(path);
    else scripts.push({ path, text: text.slice(0, SCRIPT_CHARS), omitted: Math.max(0, text.length - SCRIPT_CHARS) });
  }
  return { scripts, unread };
}

/** Marks the reviewer's own agents, so sweepReviews finds any left behind. */
export const AI_REVIEW_LABEL = "paseo-bots.ai-review";

/**
 * Archives reviewer agents older than `olderThanMs` that are still around: a
 * review is over in seconds, and one cut short by a restart is never archived
 * by the run that started it. Returns how many it archived.
 */
export async function sweepReviews(paseo: PaseoApi, olderThanMs = 5 * 60_000, now = Date.now()): Promise<number> {
  const page = await paseo.agents.list({ filter: { labels: { [AI_REVIEW_LABEL]: "true" }, includeArchived: false, includeBackground: true }, page: { limit: 200 } });
  let archived = 0;
  for (const { agent } of page.entries) {
    const { archivedAt, createdAt, updatedAt } = agent as { archivedAt?: string | null; createdAt?: string; updatedAt?: string };
    const at = Date.parse(createdAt ?? updatedAt ?? "");
    if (archivedAt || !(now - at >= olderThanMs)) continue;
    await paseo.agents.ref(agent.id).archive().then(() => { archived += 1; }, (error: unknown) => console.error("paseo-bots: couldn't archive an old approval review", error));
  }
  return archived;
}

/**
 * Everything Claude Code can call, refused (Paseo's own tools too). The SDK the
 * plugin ships with (0.16) predates `toolPolicy.unmatched`, so this list and plan
 * mode are what keep the reviewer from acting.
 */
const NO_TOOLS = ["Bash", "BashOutput", "KillShell", "Read", "Write", "Edit", "MultiEdit", "NotebookEdit", "Glob", "Grep", "LS", "WebFetch", "WebSearch", "Task", "Agent", "TodoWrite", "Skill", "SlashCommand", "ExitPlanMode", "mcp__paseo"];

/**
 * Runs the prompt as a short-lived background agent on the local daemon (the
 * SDK's helper pattern): no tools, plan mode, archived afterwards. It runs in an
 * empty folder of its own, so it sees no project.
 */
export function paseoReviewRunner(api: () => PaseoApi | null, folder = () => join(pluginDataPath(), "ai-review")): ReviewRunner {
  return async ({ system, prompt, model, timeoutMs, signal }) => {
    const paseo = api();
    if (!paseo) throw new Error("not connected to Paseo");
    const cwd = folder();
    mkdirSync(cwd, { recursive: true });
    const agent = await paseo.agents.create({
      config: {
        provider: model,
        modeId: "plan",
        // Thinking longer doesn't make a yes safer, and it costs most of the 15 s.
        thinkingOptionId: AI_REVIEW_THINKING,
        systemPrompt: system,
        options: { disallowedTools: NO_TOOLS },
      },
      cwd,
      title: "Bots · approval review",
      background: true,
      labels: { [AI_REVIEW_LABEL]: "true" },
      prompt,
    } as Parameters<PaseoApi["agents"]["create"]>[0]);
    const done = () => void agent.archive().catch((error: unknown) => console.error("paseo-bots: couldn't archive an approval review", error));
    if (signal.aborted) {
      done();
      throw new Error("timed out");
    }
    const onAbort = () => {
      // The SDK types predate cancel(); without it archiving still ends the run.
      const handle = agent as unknown as { cancel?(): Promise<void> };
      void (handle.cancel ? handle.cancel().catch(() => {}) : Promise.resolve()).finally(done);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    try {
      const result = await agent.waitForFinish(timeoutMs + 5_000);
      if (result.status !== "idle") throw new Error(result.error ?? `review ended ${result.status}`);
      return result.lastMessage ?? null;
    } finally {
      signal.removeEventListener("abort", onAbort);
      if (!signal.aborted) done();
    }
  };
}

export interface UnclearRequest {
  /** The agent whose request it is; refusals are counted per agent and turn. */
  sessionId: string;
  session: string;
  labels: Record<string, string> | null;
  bot: Pick<Bot, "routines"> | null;
  request: Parameters<typeof personOnly>[0];
  subject: PermissionSubject;
  /** Why the rules ask, judged the way the session's approval was. */
  why: Effect | null;
  /** The main chat guard asked for the person itself (a project edit, a signed-in browser, a mode change). */
  guardAsked: boolean;
  workspace: readonly string[];
  protectedFolders?: readonly string[];
}

export type UnclearVerdict = { allow: true; reason: string; ai: AiLogField } | { allow: false; ai?: AiLogField };

/** Whose words drive the session: a channel's chat and a webhook's run carry an outsider's. */
function outsiderDriven(labels: Record<string, string> | null, bot: Pick<Bot, "routines"> | null): boolean {
  if (!labels) return false;
  if (labels[CHANNEL_LABEL]) return true;
  const routineId = labels[ROUTINE_LABEL];
  if (!routineId) return false;
  const routine = bot?.routines.find((entry) => entry.id === routineId);
  return !routine || routine.schedule.kind === "webhook";
}

/**
 * Whether the reviewer lets an `unclear` request through. Only `unclear` ever
 * reaches it: the rules report a delete outside the workspace, a release or a
 * credential ahead of `unclear`, so a command with any of them never does.
 * With the switch off this returns `{ allow: false }` without an `ai` field,
 * and the request asks exactly as before.
 */
export async function reviewUnclear(reviewer: AiReviewer, request: UnclearRequest, enabled = approvalPolicy.aiReviewUnclear): Promise<UnclearVerdict> {
  const { subject, why } = request;
  if (!enabled || why?.kind !== "unclear" || policyUnclear(why.reason) || request.guardAsked) return { allow: false };
  if (personOnly(request.request) || drivesSignedInBrowser(subject) || outsiderDriven(request.labels, request.bot)) return { allow: false };
  const skipped = (reason: string): UnclearVerdict => ({ allow: false, ai: { model: AI_REVIEW_MODEL, verdict: "skipped", reason, ms: 0 } });
  let input: string | null = null;
  if (subject.kind === "tool") {
    try {
      input = JSON.stringify(subject.input ?? null) ?? "null";
    } catch {
      return skipped("tool input isn't JSON");
    }
  }
  const text = subject.kind === "command" ? subject.command : `${subject.tool} ${input}`;
  const marked = personOnlyText(text);
  if (marked) return skipped(`looks like a ${marked}, which only the person answers`);
  const { scripts, unread } = subject.kind === "command" ? reviewScripts(subject.command, subject.cwd) : { scripts: [], unread: [] };
  const review: ReviewInput = {
    tool: subject.kind === "command" ? "shell" : subject.tool,
    command: subject.kind === "command" ? subject.command : null,
    input,
    cwd: subject.cwd,
    workspace: request.workspace,
    ...(request.protectedFolders?.length ? { protectedFolders: request.protectedFolders } : {}),
    session: request.session,
    unclear: why.reason,
    scripts,
    ...(unread.length ? { unreadScripts: unread } : {}),
  };
  const skip = reviewer.skip(request.sessionId, review);
  if (skip) return skipped(skip === "refused_in_a_row" ? `refused ${AI_REVIEW_DENIALS} in a row this turn` : skip === "busy" ? "too many reviews running" : "request too long to show");
  const result = await reviewer.review(request.sessionId, review);
  const ai: AiLogField = { model: result.model, verdict: result.decision, reason: result.reason, ms: result.ms, ...(result.decision !== "error" && result.risks.length ? { risks: result.risks } : {}), ...(result.cached ? { cached: true } : {}) };
  return result.decision === "allow" ? { allow: true, reason: result.reason, ai } : { allow: false, ai };
}

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import type { Bot } from "../shared/bot";
import type { WorkItem } from "../shared/work";
import { pluginDataPath } from "./bot-home";
import { atomicWrite, readRegularText } from "./files";
import type { PaseoApi } from "./paseo";
import type { WorkBoard } from "./work-board";
import type { WorkerReports } from "./workers";

// Looks at the GitHub pull requests linked from a bot's open work items, on the tidy timer, and tells
// the bot's main chat when one's CI result, review or merge state changed since the last look. It only
// reads (`gh pr view`) and tells: nothing goes to workers and no status on the board changes, so the bot
// decides what to do. Merge queues aren't covered: `gh pr view --json` doesn't expose them.

const run = promisify(execFile);
const FIELDS = "state,reviewDecision,statusCheckRollup,latestReviews,comments,headRefOid";
/** Pull requests looked at per bot per round, and remembered in all. */
const PER_BOT = 30;
const REMEMBERED = 200;
const FORGET_MS = 30 * 86_400_000;
const FILE_BYTES = 256 * 1024;
/** Who counts as a reviewer: people with access, and review bots, which GitHub lists as CONTRIBUTOR. */
const REVIEWERS = new Set(["OWNER", "MEMBER", "COLLABORATOR", "CONTRIBUTOR"]);

export type Gh = (args: string[]) => Promise<string>;

/** Read-only by construction: the only call made is `gh pr view <url> --json …`. */
const runGh: Gh = async (args) => (await run("gh", args, { timeout: 30_000, maxBuffer: 8 * 1024 * 1024 })).stdout;

const GITHUB_PR = /^(https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+)(?:[/?#].*)?$/;

/** The GitHub pull request links on open items, newest items first, each once. */
export function watchedPullRequests(items: readonly WorkItem[]): { url: string; item: WorkItem }[] {
  const seen = new Map<string, WorkItem>();
  for (const item of [...items].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))) {
    if (item.status === "done" || item.status === "dropped") continue;
    for (const link of item.links) {
      const url = GITHUB_PR.exec(link.trim())?.[1];
      if (url && !seen.has(url)) seen.set(url, item);
    }
  }
  return [...seen].map(([url, item]) => ({ url, item })).slice(0, PER_BOT);
}

export type CiState = "pass" | "fail" | "pending" | "none";

export interface PullRequestState {
  state: string;
  ci: CiState;
  /** Failed check names, sorted. */
  failed: string[];
  sha: string;
  review: string;
  /** "login:STATE" for each reviewer's latest review, sorted. */
  reviews: string[];
  /** Comments from reviewers. */
  comments: number;
}

const FAILED = new Set(["FAILURE", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE", "ERROR"]);
const PENDING = new Set(["PENDING", "EXPECTED", "QUEUED", "IN_PROGRESS", "WAITING", "REQUESTED"]);

/** A name from GitHub, safe to put in a one-line message. */
function clean(text: unknown, max = 60): string {
  return String(text ?? "").replace(/[^\p{L}\p{N} ._/:()[\]-]/gu, "").trim().slice(0, max) || "?";
}

/** `gh pr view --json` output, reduced to what's compared between looks. */
export function readPullRequest(json: unknown): PullRequestState {
  const data = (json ?? {}) as Record<string, unknown>;
  const checks = Array.isArray(data.statusCheckRollup) ? (data.statusCheckRollup as Record<string, unknown>[]) : [];
  const failed: string[] = [];
  let pending = false;
  for (const check of checks) {
    // A CheckRun has name/status/conclusion; a commit StatusContext has context/state.
    const name = clean(check.name ?? check.context);
    const result = String(check.conclusion || check.state || "");
    if (check.status && check.status !== "COMPLETED") pending = true;
    else if (FAILED.has(result)) failed.push(name);
    else if (PENDING.has(result) || !result) pending = true;
  }
  const trusted = (entry: Record<string, unknown>) => REVIEWERS.has(String(entry.authorAssociation ?? ""));
  const login = (entry: Record<string, unknown>) => clean((entry.author as Record<string, unknown> | undefined)?.login, 40);
  const reviews = (Array.isArray(data.latestReviews) ? (data.latestReviews as Record<string, unknown>[]) : []).filter(trusted).map((review) => `${login(review)}:${clean(review.state, 20)}`);
  const comments = (Array.isArray(data.comments) ? (data.comments as Record<string, unknown>[]) : []).filter(trusted).length;
  return {
    state: String(data.state ?? ""),
    ci: !checks.length ? "none" : failed.length ? "fail" : pending ? "pending" : "pass",
    failed: [...new Set(failed)].sort(),
    sha: String(data.headRefOid ?? ""),
    review: String(data.reviewDecision ?? ""),
    reviews: [...new Set(reviews)].sort(),
    comments,
  };
}

const SeenSchema = z.object({
  botId: z.string(),
  at: z.number(),
  state: z.string(),
  ci: z.enum(["pass", "fail", "pending", "none"]),
  failed: z.array(z.string()),
  sha: z.string(),
  review: z.string(),
  reviews: z.array(z.string()),
  comments: z.number(),
});
type Seen = z.infer<typeof SeenSchema>;
const FileSchema = z.object({ version: z.literal(1), prs: z.record(z.string(), SeenSchema) });

/**
 * What changed since the last look, as short phrases, and what to remember now. A pending CI run isn't a
 * change: what's remembered stays the last finished result, so a push that fails again on a new commit is news.
 */
export function pullRequestChanges(previous: Seen | undefined, now: PullRequestState, botId: string, at: number): { changes: string[]; next: Seen } {
  const settled = now.ci === "pending" && previous ? { ci: previous.ci, failed: previous.failed, sha: previous.sha } : { ci: now.ci, failed: now.failed, sha: now.sha };
  const next: Seen = { botId, at, state: now.state, review: now.review, reviews: now.reviews, comments: now.comments, ...settled };
  if (!previous) return { changes: [], next };
  const changes: string[] = [];
  if (now.state !== previous.state) changes.push(now.state === "MERGED" ? "merged" : now.state === "CLOSED" ? "closed without merging" : now.state === "OPEN" ? "reopened" : `now ${clean(now.state)}`);
  if (next.ci !== previous.ci || (next.ci === "fail" && (next.sha !== previous.sha || next.failed.join() !== previous.failed.join()))) {
    if (next.ci === "fail") changes.push(`CI failed: ${next.failed.slice(0, 5).join(", ")}${next.failed.length > 5 ? ` and ${next.failed.length - 5} more` : ""}`);
    else if (next.ci === "pass") changes.push("CI passed");
  }
  if (now.review && now.review !== previous.review) changes.push(`review decision ${now.review}`);
  const fresh = now.reviews.filter((review) => !previous.reviews.includes(review));
  if (fresh.length) changes.push(`new review${fresh.length > 1 ? "s" : ""} from ${fresh.slice(0, 3).map((review) => { const [who, state] = review.split(":"); return `${who} (${state})`; }).join(", ")}`);
  if (now.comments > previous.comments) changes.push(`${now.comments - previous.comments} new comment${now.comments - previous.comments > 1 ? "s" : ""}`);
  return { changes, next };
}

function noticeText(lines: string[]): string {
  return [
    "[Pull request update from Paseo, not from your user.]",
    ...lines,
    "Paseo only looked; it didn't tell the workers or change the board. Check the pull request yourself (gh pr view / gh pr checks), then pass what needs fixing to the item's worker with message_worker, update the item, or tell the user.",
  ].join("\n");
}

function firstLine(error: unknown): string {
  const text = error instanceof Error ? `${error.message}\n${(error as { stderr?: string }).stderr ?? ""}` : String(error);
  return text.split("\n").map((line) => line.trim()).filter(Boolean).slice(0, 2).join(" ").slice(0, 300);
}

export class PullRequestWatch {
  constructor(
    private readonly reports: Pick<WorkerReports, "notice">,
    private readonly file = join(pluginDataPath(), "pr-watch.json"),
    private readonly gh: Gh = runGh,
  ) {}

  private async read(): Promise<Record<string, Seen>> {
    try {
      const text = await readRegularText(this.file, FILE_BYTES);
      return text === null ? {} : FileSchema.parse(JSON.parse(text)).prs;
    } catch (error) {
      // What was seen is only for spotting changes: starting over costs one quiet round, not a wrong message.
      console.error("paseo-bots: couldn't read what was seen of pull requests; starting over", error);
      return {};
    }
  }

  private async write(prs: Record<string, Seen>): Promise<void> {
    const cutoff = Date.now() - FORGET_MS;
    const kept = Object.entries(prs).filter(([, seen]) => seen.at >= cutoff).sort(([, a], [, b]) => b.at - a.at).slice(0, REMEMBERED);
    await atomicWrite(this.file, JSON.stringify({ version: 1, prs: Object.fromEntries(kept) }));
  }

  /**
   * Looks at one bot's pull requests and tells its main chat what changed. The first look at a pull
   * request only records it. When gh fails, rate limits or isn't there, the round is skipped and logged.
   */
  async check(paseo: PaseoApi, bot: Pick<Bot, "id" | "name">, board: Pick<WorkBoard, "list">): Promise<{ checked: number; changed: number }> {
    const watched = watchedPullRequests(await board.list(bot.id));
    if (!watched.length) return { checked: 0, changed: 0 };
    const prs = await this.read();
    const updates: Record<string, Seen> = {};
    const lines: string[] = [];
    // What each told change went from and to. It names the change, so the same words about a later
    // change are a new note, and a retry or a restart that finds the same change again is the same note.
    const changed: unknown[] = [];
    let checked = 0;
    for (const { url, item } of watched) {
      let state: PullRequestState;
      try {
        state = readPullRequest(JSON.parse(await this.gh(["pr", "view", url, "--json", FIELDS])));
      } catch (error) {
        const why = firstLine(error);
        console.error(`paseo-bots: couldn't look at pull request ${url}: ${why}`);
        // Rate limited, or no gh at all: the others would fail the same way.
        if (/rate limit|abuse|ENOENT|not found: gh|auth login/i.test(why)) break;
        continue;
      }
      checked++;
      // Per bot: the same pull request on two boards is told to each.
      const key = `${bot.id} ${url}`;
      const { changes, next } = pullRequestChanges(prs[key], state, bot.id, Date.now());
      updates[key] = next;
      if (changes.length) {
        lines.push(`- ${url} (work item "${clean(item.title, 120)}", id ${item.id}): ${changes.join("; ")}.`);
        const { at: _at, ...to } = next;
        changed.push([key, prs[key], to]);
      }
    }
    if (lines.length) {
      const text = noticeText(lines);
      const key = createHash("sha256").update(JSON.stringify(["pr-watch", bot.id, lines, changed])).digest("hex");
      const sent = await this.reports.notice(paseo, bot.id, key, text).catch((error: unknown) => {
        console.error(`paseo-bots: couldn't tell ${bot.name} about pull request changes`, error);
        return false;
      });
      // Not told: remember the old state, so the change is found again next round.
      if (!sent) return { checked, changed: 0 };
    }
    if (Object.keys(updates).length) await this.write({ ...(await this.read()), ...updates });
    return { checked, changed: lines.length };
  }
}

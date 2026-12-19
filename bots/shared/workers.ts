import { z } from "zod";

// A worker is a coding session a bot starts in a fresh git worktree: it does
// the change, verifies it, pushes its own branch and opens a pull request,
// and its result comes back to the bot chat that asked. Workers are ordinary
// Paseo sessions in their own workspaces, so the person can open one and
// finish the job in Paseo.

/** Label on a worker, carrying its bot's id (labels are fixed at creation, so lists can filter on it). */
export const WORKER_LABEL = "paseo-bots.worker";
/** Metadata on a worker: who asked. Lifecycle hooks carry metadata, not labels. */
export const WORKER_METADATA = "paseo-bots.worker";

export const WorkerOriginSchema = z.object({
  botId: z.string().min(1).max(200),
  chatId: z.string().min(1).max(200),
  branch: z.string().min(1).max(250),
  repo: z.string().min(1).max(4_096),
});
export type WorkerOrigin = z.infer<typeof WorkerOriginSchema>;

export function workerOrigin(metadata: Record<string, unknown> | null | undefined): WorkerOrigin | null {
  const parsed = WorkerOriginSchema.safeParse(metadata?.[WORKER_METADATA]);
  return parsed.success ? parsed.data : null;
}

/** The last pull or merge request URL in a text. */
export function pullRequestUrl(text: string): string | null {
  const matches = text.match(/https?:\/\/[^\s)>\]"'`]+\/(?:pull|pulls|merge_requests|-\/merge_requests)\/\d+/g);
  return matches?.at(-1) ?? null;
}

function slug(text: string, max: number): string {
  return text.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, max).replace(/-+$/g, "");
}

/** A branch name git accepts that can't be read as an option: no leading "-", no "..", "@{", spaces or control characters. */
export function validBranch(name: string): boolean {
  if (!name || name.length > 200 || name.startsWith("-") || name.startsWith("/") || name.endsWith("/") || name.endsWith(".") || name.endsWith(".lock")) return false;
  if (/[\s~^:?*[\\\p{Cc}]/u.test(name) || name.includes("..") || name.includes("@{") || name.includes("//")) return false;
  return name.split("/").every((part) => part && !part.startsWith("."));
}

/** "bots/scout/fix-safari-checkout-3f2a" when the bot doesn't name the branch. */
export function workerBranch(botName: string, task: string, suffix: string): string {
  const bot = slug(botName, 24) || "bot";
  const what = slug(task.split("\n")[0] ?? "", 40) || "task";
  return `bots/${bot}/${what}-${suffix}`;
}

const PROTECTED = /^(main|master|trunk|develop|release.*|prod.*)$/i;

export function protectedBranch(name: string): boolean {
  return PROTECTED.test(name);
}

/** The worker's first message: the task, then how to finish. */
export function workerPrompt(input: { botName: string; task: string; repo: string; branch: string }): string {
  return [
    input.task.trim(),
    "",
    "---",
    `You're a worker for the bot "${input.botName}". You're in a fresh git worktree of ${input.repo} on the branch ${input.branch}, separate from the user's own checkout.`,
    "When the work is done:",
    "1. Run the checks that matter for this change (tests, typecheck, lint) and fix what they find.",
    `2. Commit with a clear message and push only the branch ${input.branch} to its remote.`,
    "3. Open a pull request if a forge CLI is available (for example `gh pr create --fill`); otherwise say the branch is ready.",
    "4. End your reply with a short summary: what changed, how you verified it, and the pull request URL.",
    "Never push to main or any other branch, never force-push, and never merge. If you need a decision, ask it and stop.",
  ].join("\n");
}

/** The prompt for a worker that works in the project's own folder: look, run and report, without changing the person's checkout. */
export function inPlacePrompt(input: { botName: string; task: string; repo: string }): string {
  return [
    input.task.trim(),
    "",
    "---",
    `You're a worker for the bot "${input.botName}", working in ${input.repo}, the user's own checkout.`,
    "Investigate, run read-only commands and checks, and answer. Don't edit, commit, switch branches or push here; if the work needs code changes, say what they are so a branch can be started for them.",
    "End your reply with a short summary: what you found, the evidence (files and lines, command output), and what you'd do next.",
  ].join("\n");
}

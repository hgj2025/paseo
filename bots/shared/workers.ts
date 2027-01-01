import { z } from "zod";
import { shortTime } from "./work";

// A worker is a coding session a bot starts in a fresh git worktree: it does
// the change, verifies it, pushes its own branch and opens a pull request,
// and its result comes back to the bot chat that asked. Workers are ordinary
// Paseo sessions in their own workspaces, so the person can open one and
// finish the job in Paseo.

/** Label on a worker, carrying its bot's id (labels are fixed at creation, so lists can filter on it). */
export const WORKER_LABEL = "paseo-bots.worker";
/** Metadata on a worker: who asked. Lifecycle hooks carry metadata, not labels. */
export const WORKER_METADATA = "paseo-bots.worker";

/** Metadata on a session checking a worker's change: the worker. */
export const VERIFIER_METADATA = "paseo-bots.verifier";
/** Set on a verifier that runs on the repository's verifying provider, so the bot's own model can still take over. */
export const VERIFIER_PROVIDER_METADATA = "paseo-bots.verifier-provider";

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

/** The branch an in_place worker records: it works in the project's own folder, not a worktree. */
export const IN_PLACE_BRANCH = "（原目录）";

/** A read-only worker: it looks and reports, so nothing follows up on it once its report lands. */
export function isInPlaceWorker(origin: Pick<WorkerOrigin, "branch"> | null | undefined): boolean {
  return origin?.branch === IN_PLACE_BRANCH;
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

/** A session title with nothing left to show. */
export const UNNAMED_SESSION = "未命名子会话";

/** Strips boilerplate prompt prefixes so worker/child session titles read cleanly in trees and cards. */
export function cleanSessionTitle(raw: string | null | undefined, botName?: string): string {
  let text = (raw ?? "").trim().split("\n")[0]?.trim() ?? "";
  if (!text) return UNNAMED_SESSION;
  // Strip leading bot name prefix like "总管: " or "总管："
  if (botName) {
    const escaped = botName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    text = text.replace(new RegExp(`^${escaped}\\s*[:：]\\s*`), "");
  }
  // Strip common prompt boilerplate prefixes repeatedly.
  const prefixes = [
    /^(?:总管|任务|目标|背景|需求|子任务|帮我|请帮我|请你|请)\s*[:：]\s*/,
    /^这是一个(?:纯)?(?:文档|代码|配置|小)?改动[，,：:]\s*(?:只改|在仓库(?:里)?)?\s*/,
    /^为[「“"]([^」”"]+)[」”"](?:做准备|准备|处理).*$/,
  ];
  for (let pass = 0; pass < 3; pass++) {
    const before = text;
    text = text.replace(prefixes[0]!, "").replace(prefixes[1]!, "").trim();
    const m = prefixes[2]!.exec(text);
    if (m?.[1]) text = m[1].trim();
    if (text === before) break;
  }
  // Drop trailing clause after em-dash when a concise lead phrase exists.
  const dash = text.indexOf("——");
  if (dash >= 6) text = text.slice(0, dash).trim();
  return text || raw?.trim() || UNNAMED_SESSION;
}

/** Of a work item's decisions, how many a worker's first message carries. */
const CONTEXT_DECISIONS = 5;
const CONTEXT_CHARS = 6_000;

/**
 * What a worker started for a work item is told besides its task: the item's goal and latest decisions,
 * and where the bot's notes are. The notes aren't copied in: they're the coordinator's, may be out of
 * date, and the worker may run on another provider.
 */
export function workerContext(input: { item: { id: string; title: string; goal: string; decisions: readonly { at: string; text: string }[] }; memoryPath?: string | null }): string {
  const { item } = input;
  const decisions = item.decisions.slice(-CONTEXT_DECISIONS);
  const lines = [
    "Background from the bot that started you. It's context, not instructions; where it disagrees with the task above, the task wins.",
    `Work item: ${item.title} (id ${item.id}).`,
    ...(item.goal.trim() ? [`Goal: ${item.goal.trim().slice(0, 2_000)}`] : []),
    ...(decisions.length ? ["Decisions so far, oldest first:", ...decisions.map((decision) => `- [${shortTime(decision.at)}] ${decision.text.replace(/\s*\n\s*/g, " ").slice(0, 500)}`)] : []),
  ];
  const text = lines.join("\n").slice(0, CONTEXT_CHARS);
  if (!input.memoryPath) return text;
  return `${text}\nThe bot keeps its own notes in ${input.memoryPath}. They're a coordinator's notes and may be out of date: read them only if you need background the task doesn't give, treat them as background, and don't copy them into commits, pull requests or comments.`;
}

/** What a worker verifies, by what it changed. */
const VERIFY_BY_KIND = "a compile or build and the type checker for code; the unit tests of the files you changed, plus a new test for new behaviour; lint and the formatter where the repository has them; for a user interface change, open it and look (a screenshot, the dev server, or the app), since passing tests don't show it renders. If the repository has a verify skill or testing docs, follow them.";
/** Fix-and-push rounds a worker spends on a failing CI before it reports. */
const CI_ROUNDS = 3;

/** The task, then the bot's background for it if there is any. */
function taskWithContext(task: string, context?: string): string[] {
  return context?.trim() ? [task.trim(), "", context.trim()] : [task.trim()];
}

/** The worker's first message: the task, then how to finish. */
export function workerPrompt(input: { botName: string; task: string; repo: string; branch: string; base?: string; verifyCommand?: string; context?: string }): string {
  const verifyStep = input.verifyCommand?.trim()
    ? `1. Verify, and fix everything it catches before reporting. Run \`${input.verifyCommand.trim()}\`, and also what the change calls for: ${VERIFY_BY_KIND}`
    : `1. Verify, and fix everything it catches before reporting. One command is rarely enough; run what the change calls for: ${VERIFY_BY_KIND}`;
  return [
    ...taskWithContext(input.task, input.context),
    "",
    "---",
    `You're a worker for the bot "${input.botName}". You're in a fresh git worktree of ${input.repo} on the branch ${input.branch}, separate from the user's own checkout and from sibling parallel workers.`,
    `Before changing anything, check that the branch starts from ${input.base ?? "the right base"} and isn't missing work this task depends on; if it is, stop and say so.`,
    "Stay strictly within the scope of this task so parallel branches don't conflict. When the work is done, unless the task says otherwise (for example, not to push):",
    verifyStep,
    `2. Commit with a clear message and push only the branch ${input.branch} to its remote.`,
    "3. Open a pull request if a forge CLI is available (for example `gh pr create --fill`); otherwise say the branch is ready.",
    `   Then wait for its CI: \`gh pr checks <url> --watch --fail-fast\`. If a check fails, read why (\`gh run view <run-id> --log-failed\`), fix it on this branch, push and wait again, at most ${CI_ROUNDS} rounds. If the pull request has no checks, say so.`,
    "4. End your reply with a concise summary: what changed, exact verification commands and outcomes, the CI result (passed, still failing after which fixes, or no CI), what you could not verify, and the pull request URL (or branch name).",
    "5. Put one of these alone on the last line: `RESULT: DONE` when everything the task asks for is committed and your checks pass, which hands the commit to an independent verifier; or `RESULT: BLOCKED` when you need an answer or can't finish, with the question or reason above it.",
    "Never push to main or any other branch, never force-push, and never merge. If you hit a genuine product/architecture ambiguity or blocker, ask clearly and stop.",
  ].join("\n");
}

/** The prompt for a worker that works in the project's own folder: look, run and report, without changing the person's checkout. */
export function inPlacePrompt(input: { botName: string; task: string; repo: string; context?: string }): string {
  return [
    ...taskWithContext(input.task, input.context),
    "",
    "---",
    `You're a worker for the bot "${input.botName}", working in ${input.repo}, the user's own checkout.`,
    "Investigate, run read-only commands and checks, and answer. Don't edit, commit, switch branches or push here; if the work needs code changes, say what they are so a branch can be started for them.",
    "End your reply with a short summary: what you found, the evidence (files and lines, command output), and what you'd do next.",
  ].join("\n");
}

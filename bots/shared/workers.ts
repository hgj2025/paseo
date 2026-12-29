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

/** Strips boilerplate prompt prefixes so worker/child session titles read cleanly in trees and cards. */
export function cleanSessionTitle(raw: string | null | undefined, botName?: string): string {
  let text = (raw ?? "").trim().split("\n")[0]?.trim() ?? "";
  if (!text) return "未命名子会话";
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
  return text || raw?.trim() || "未命名子会话";
}

/** The worker's first message: the task, then how to finish. */
export function workerPrompt(input: { botName: string; task: string; repo: string; branch: string; base?: string; verifyCommand?: string }): string {
  const verifyStep = input.verifyCommand?.trim()
    ? `1. Run \`${input.verifyCommand.trim()}\` (and any other verification checks that matter for this change) and fix everything it catches before reporting.`
    : "1. Run the verification loop that matters for this change (build, typecheck, lint, targeted tests) and fix everything it catches before reporting.";
  return [
    input.task.trim(),
    "",
    "---",
    `You're a worker for the bot "${input.botName}". You're in a fresh git worktree of ${input.repo} on the branch ${input.branch}, separate from the user's own checkout and from sibling parallel workers.`,
    `Before changing anything, check that the branch starts from ${input.base ?? "the right base"} and isn't missing work this task depends on; if it is, stop and say so.`,
    "Stay strictly within the scope of this task so parallel branches don't conflict. When the work is done, unless the task says otherwise (for example, not to push):",
    verifyStep,
    `2. Commit with a clear message and push only the branch ${input.branch} to its remote.`,
    "3. Open a pull request if a forge CLI is available (for example `gh pr create --fill`); otherwise say the branch is ready.",
    "4. End your reply with a concise summary: what changed, exact verification commands and outcomes, what you could not verify, and the pull request URL (or branch name).",
    "Never push to main or any other branch, never force-push, and never merge. If you hit a genuine product/architecture ambiguity or blocker, ask clearly and stop.",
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

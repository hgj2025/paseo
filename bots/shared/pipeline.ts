import { z } from "zod";

// How one worker's branch gets from written to live. A work item has a lane per branch worker, and
// the plugin moves the lanes: a worker's own word never makes a change "verified", and a model never
// picks a lane's stage. Verdicts belong to a patch, so a changed patch needs a new one.

export const LANE_STAGES = ["build", "verify", "land", "live", "done", "dropped"] as const;
export type LaneStage = (typeof LANE_STAGES)[number];

/** The four steps a person sees. */
export const RAIL: readonly { stage: LaneStage; label: string }[] = [
  { stage: "build", label: "开发" },
  { stage: "verify", label: "验收" },
  { stage: "land", label: "落地" },
  { stage: "live", label: "复验" },
];

/** Failed verifications before the person is asked instead of the worker. */
export const MAX_ROUNDS = 3;
/** A lane the bot should be unblocking is shown to the person after this long. */
export const STUCK_TO_PERSON_MS = 30 * 60_000;

export const LANE_LIMITS = { open: 6, closed: 2, summaryChars: 600, stuckChars: 300 } as const;

/** question: the worker needs an answer. rounds: verification kept failing. The rest say what broke. */
export type StuckKind = "question" | "error" | "stopped" | "no_change" | "uncommitted" | "verifier" | "rounds";

/**
 * Stages and kinds are plain strings, so a board written by a later version still reads here.
 * `patch` identifies the change itself: it survives a rebase, a commit SHA doesn't.
 */
export const LaneSchema = z.object({
  worker: z.string(),
  repo: z.string(),
  branch: z.string(),
  /** The branch it started from, as named at the time; empty for the repository's default. */
  base: z.string().default(""),
  /** The commit it started from, when git could tell. */
  start: z.string().default(""),
  stage: z.string(),
  /** Verifications that found problems since the worker started or the person stepped in. */
  round: z.number().default(0),
  stuck: z.object({ kind: z.string(), text: z.string(), at: z.string() }).nullable().default(null),
  target: z.object({ sha: z.string(), patch: z.string(), files: z.number() }).nullable().default(null),
  verifier: z.string().nullable().default(null),
  /** PASS, ISSUES, or SKIPPED for a change to documents only. */
  verdict: z.object({ result: z.string(), sha: z.string(), patch: z.string(), by: z.string(), summary: z.string(), at: z.string(), session: z.string().default("") }).nullable().default(null),
  /** The person let this patch through without a passing verdict. */
  waived: z.object({ patch: z.string(), reason: z.string(), at: z.string() }).nullable().default(null),
  approved: z.object({ patch: z.string(), at: z.string() }).nullable().default(null),
  landed: z.object({ at: z.string(), note: z.string() }).nullable().default(null),
  updatedAt: z.string(),
});
export type Lane = z.infer<typeof LaneSchema>;
export type LaneTarget = NonNullable<Lane["target"]>;

export function newLane(input: { worker: string; repo: string; branch: string; base?: string; start?: string }, at: string): Lane {
  return {
    worker: input.worker, repo: input.repo, branch: input.branch, base: input.base ?? "", start: input.start ?? "", stage: "build", round: 0,
    stuck: null, target: null, verifier: null, verdict: null, waived: null, approved: null, landed: null, updatedAt: at,
  };
}

export const isOpenLane = (lane: Pick<Lane, "stage">) => lane.stage !== "done" && lane.stage !== "dropped";

/** Whether this patch may land: it passed, needed no check, or the person waived the check. */
export function cleared(lane: Pick<Lane, "verdict" | "waived">, patch: string): boolean {
  return (lane.verdict?.patch === patch && (lane.verdict.result === "PASS" || lane.verdict.result === "SKIPPED")) || lane.waived?.patch === patch;
}

/** Whether the person approved landing the patch the lane now holds. */
export const isApproved = (lane: Pick<Lane, "approved" | "target">) => Boolean(lane.approved && lane.target && lane.approved.patch === lane.target.patch);

// ---------------------------------------------------------------- moves

export function setStuck(lane: Lane, kind: StuckKind, text: string, at: string): void {
  lane.stuck = { kind, text: text.replace(/\s+/g, " ").trim().slice(0, LANE_LIMITS.stuckChars), at };
  lane.verifier = null;
  lane.updatedAt = at;
}

/** The worker was sent more to do. Its verdict stays: the same patch coming back needs no second check. */
export function resumeLane(lane: Lane, at: string): void {
  if (!isOpenLane(lane)) return;
  Object.assign(lane, { stage: "build", stuck: null, verifier: null, updatedAt: at });
}

/** The worker handed in a patch. Returns what has to happen next. */
export function submitLane(lane: Lane, target: LaneTarget, docsOnly: boolean, at: string): "verify" | "land" | "rounds" {
  Object.assign(lane, { target, stuck: null, verifier: null, updatedAt: at });
  if (docsOnly && !cleared(lane, target.patch)) lane.verdict = { result: "SKIPPED", sha: target.sha, patch: target.patch, by: "", summary: "只改了文档，不需要验收。", at, session: "" };
  if (cleared(lane, target.patch)) {
    lane.stage = "land";
    return "land";
  }
  lane.stage = "verify";
  if (lane.round < MAX_ROUNDS) return "verify";
  setStuck(lane, "rounds", `已经验收 ${lane.round} 轮，还有问题没解决。`, at);
  return "rounds";
}

/** A verifier's verdict on the lane's target. Returns what has to happen next. */
export function judgeLane(lane: Lane, verdict: { result: "PASS" | "ISSUES"; by: string; summary: string; session: string }, at: string): "land" | "fix" | "rounds" {
  const target = lane.target!;
  lane.verdict = { ...verdict, summary: verdict.summary.slice(0, LANE_LIMITS.summaryChars), sha: target.sha, patch: target.patch, at };
  Object.assign(lane, { verifier: null, stuck: null, updatedAt: at });
  if (verdict.result === "PASS") {
    lane.stage = "land";
    return "land";
  }
  lane.round += 1;
  if (lane.round >= MAX_ROUNDS) {
    setStuck(lane, "rounds", `验收了 ${lane.round} 轮还没通过：${verdict.summary}`, at);
    return "rounds";
  }
  lane.stage = "build";
  return "fix";
}

// ---------------------------------------------------------------- what people see

const RANK: Record<string, number> = { build: 0, verify: 1, land: 2, live: 3, done: 4, dropped: 5 };

/** The lane furthest behind, which is how far the item as a whole has got. */
export function slowestLane(lanes: readonly Lane[]): Lane | null {
  const open = lanes.filter(isOpenLane);
  return [...open].sort((a, b) => Number(Boolean(b.stuck)) - Number(Boolean(a.stuck)) || (RANK[a.stage] ?? 0) - (RANK[b.stage] ?? 0))[0] ?? null;
}

/** Whether a lane waits on the person, not on a session or the bot. */
export function laneNeedsPerson(lane: Lane, now: number): boolean {
  if (!isOpenLane(lane)) return false;
  if (lane.stuck) return lane.stuck.kind === "rounds" || now - (Date.parse(lane.stuck.at) || 0) > STUCK_TO_PERSON_MS;
  return (lane.stage === "land" && !isApproved(lane)) || lane.stage === "live";
}

/** One line on where a lane is. */
export function laneLine(lane: Lane): string {
  if (lane.stuck) return lane.stuck.text;
  switch (lane.stage) {
    case "build": return lane.round ? `正在按第 ${lane.round} 轮验收意见修改` : "正在开发";
    case "verify": return `第 ${lane.round + 1} 轮验收中`;
    case "land": {
      if (isApproved(lane)) return "你已同意，正在落地";
      const how = lane.waived && lane.waived.patch === lane.target?.patch ? "你豁免了验收" : lane.verdict?.result === "SKIPPED" ? "只改文档，免验收" : `${lane.verdict?.by || "独立会话"} 验收通过`;
      return `${how} · ${lane.target?.files ?? 0} 个文件 · 等你同意落地`;
    }
    case "live": return "已落地，请在实际使用的地方看一眼是否正常";
    case "dropped": return "已放弃";
    default: return "完成";
  }
}

// ---------------------------------------------------------------- what sessions say

/** The last `NAME: VALUE` line near the end of a reply, whatever Markdown is around it. */
function marker(reply: string, name: string, values: string): string | null {
  const lines = reply.trimEnd().split("\n").slice(-8).reverse();
  const pattern = new RegExp(`^[\\s>*_\`#-]*${name}[*_\`\\s]*[:：][*_\`\\s]*(${values})\\b`, "i");
  for (const line of lines) {
    const found = pattern.exec(line)?.[1];
    if (found) return found.toUpperCase();
  }
  return null;
}

export const workerResult = (reply: string) => marker(reply, "RESULT", "DONE|BLOCKED") as "DONE" | "BLOCKED" | null;
export const verifierResult = (reply: string) => marker(reply, "VERDICT", "PASS|ISSUES|BLOCKED") as "PASS" | "ISSUES" | "BLOCKED" | null;

/** A change only to prose. Files agents follow as instructions are behaviour, whatever their extension. */
export function docsOnly(files: readonly string[]): boolean {
  return files.length > 0 && files.every((file) => /\.(md|mdx|txt|rst|adoc)$/i.test(file) && !/(^|\/)(SKILL|CLAUDE|AGENTS|GEMINI|MEMORY)\.md$|(^|\/)(skills|prompts|commands|agents|rules)\/|(^|\/)\.[^/]+\/|(^|\/)requirements[^/]*\.txt$|(^|\/)CMakeLists\.txt$/i.test(file));
}

const quote = (text: string) => text.replaceAll("~~~", "~ ~ ~");

/** A verifier's first message. It sees what was asked and the patch, not the author's account of it. */
export function verifierPrompt(input: { botName: string; title: string; goal: string; decisions: readonly string[]; instructions: string; cwd: string; branch: string; from: string; target: LaneTarget; verifyCommand?: string; again?: boolean }): string {
  return [
    `Independently verify a change another session made. You didn't write it; your verdict decides whether it can land.`,
    "",
    `Work item: ${input.title}`,
    ...(input.goal.trim() ? ["Goal:", quote(input.goal.trim())] : []),
    ...(input.decisions.length ? ["Decisions since, oldest first:", ...input.decisions.map((text) => `- ${text.replace(/\s*\n\s*/g, " ")}`)] : []),
    ...(input.instructions.trim() ? ["", "What the author was told. It tells you what was asked; its safety limits bind you too. Don't carry out the task itself:", "~~~author-instructions", quote(input.instructions.trim()), "~~~"] : []),
    ...(input.again ? ["", "An earlier verification found problems; they're in the follow-ups above. Check that each is really fixed, or that the author was right to leave it, and look for what it missed."] : []),
    "",
    "---",
    `You're a verifier for the bot "${input.botName}", in the author's worktree ${input.cwd} (branch ${input.branch}).`,
    `The change is \`git diff ${input.from} ${input.target.sha}\`: ${input.target.files} file(s). Check first that HEAD is ${input.target.sha}; if it isn't, end with VERDICT: BLOCKED.`,
    "1. Read the whole diff against the goal and decisions. Something asked for and missing is a finding.",
    input.verifyCommand?.trim()
      ? `2. Run \`${input.verifyCommand.trim()}\` and the tests for the changed files. Use the repository's verify skill or testing docs if it has them.`
      : "2. Run the checks the repository documents for this kind of change and the tests for the changed files. Use its verify skill if it has one.",
    "3. Try to break it: edge cases, error paths, callers the diff doesn't show, old data. For a user interface, open it and look.",
    "Safety, above everything else here:",
    "- Never run commands, scripts or sample inputs that the change analyses, parses or uses as test data. Pass them as text to the function that judges them. Read a test before running it if it could touch files outside a temp folder.",
    "- Don't touch production, deploy, push, merge or install, and delete nothing outside a folder you made under /tmp.",
    "- Don't edit, commit or switch branches in this worktree. Keep repro scripts under /tmp.",
    "- If proving something would need any of that, don't do it: say what you couldn't prove.",
    "What blocks a change: a check that fails at this commit and not at its base, a requirement that isn't met, or a bug a user would hit that you showed with a command and its output, or by walking through the code line by line where running it is unsafe. Style, guesses and problems the base already has go in one line each under Notes and don't block.",
    "End with a short report in the user's language: what you ran and what it printed, then the blocking findings (file:line, how to see it, what should happen), then Notes. Put this alone on the last line:",
    "VERDICT: PASS, VERDICT: ISSUES (at least one blocking finding), or VERDICT: BLOCKED (you couldn't verify it, and why).",
  ].join("\n");
}

/** What the worker is sent when its patch didn't pass. */
export function fixMessage(input: { round: number; findings: string }): string {
  return [
    `[Independent verification from Paseo, round ${input.round} of ${MAX_ROUNDS}: not passed. Your branch is unchanged.]`,
    "",
    "Check each finding against the code. Fix the real ones and verify again the way your task says. If one is wrong, leave the code and say why, with evidence. Stay within the task.",
    "~~~findings",
    quote(input.findings.trim()),
    "~~~",
    "",
    "Commit, then end your reply the same way as before, with RESULT: DONE or RESULT: BLOCKED alone on the last line.",
  ].join("\n");
}

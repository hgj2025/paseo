import { z } from "zod";

// What one turn of a session cost and how it went: time, tokens, tool calls
// and their failures. Recorded for every session so a bot can see where time
// and tokens go and which tools keep failing, not just what a turn said.

export const TurnStatsSchema = z.object({
  agentId: z.string(),
  turnId: z.string().nullable(),
  title: z.string(),
  cwd: z.string(),
  provider: z.string(),
  isBot: z.boolean(),
  outcome: z.enum(["completed", "failed", "canceled"]),
  startedAt: z.number().nullable(),
  endedAt: z.number(),
  durationMs: z.number().nullable(),
  inputTokens: z.number().nullable(),
  cachedInputTokens: z.number().nullable(),
  outputTokens: z.number().nullable(),
  /**
   * This turn's cost: the provider reports a running session total, so it's the change since the last turn.
   * "unknown" when it can't be worked out, with the reason in costUnknownReason. Older rows have null.
   */
  costUsd: z.union([z.number(), z.literal("unknown")]).nullable(),
  costUnknownReason: z.string().optional(),
  /** The session's running total as reported, to work out the next turn's cost. */
  costTotalUsd: z.number().nullable().optional(),
  contextUsedTokens: z.number().nullable(),
  contextMaxTokens: z.number().nullable(),
  toolCalls: z.number(),
  /** Calls per tool name. */
  tools: z.record(z.string(), z.number()),
  failures: z.array(z.object({ tool: z.string(), error: z.string() })),
  error: z.string().nullable(),
  /** A background session: a routine run, a channel chat, a steward's desk. */
  background: z.boolean().optional(),
});
export type TurnStats = z.infer<typeof TurnStatsSchema>;

/** A turn's cost in dollars, or 0 when it isn't known. */
export function knownCost(stats: Pick<TurnStats, "costUsd">): number {
  return typeof stats.costUsd === "number" ? stats.costUsd : 0;
}

interface TimelineItem { type: string; name?: string; status?: string; error?: unknown }

function errorText(error: unknown): string {
  if (typeof error === "string") return error;
  if (error && typeof error === "object" && "message" in error && typeof (error as { message: unknown }).message === "string") return (error as { message: string }).message;
  try { return JSON.stringify(error); } catch { return String(error); }
}

/** Tool calls of one turn: how many, which, and which failed with what. */
export function toolSummary(items: readonly TimelineItem[]): Pick<TurnStats, "toolCalls" | "tools" | "failures"> {
  const tools: Record<string, number> = {};
  const failures: TurnStats["failures"] = [];
  let toolCalls = 0;
  for (const item of items) {
    if (item.type !== "tool_call" || item.status === "running") continue;
    const name = item.name || "tool";
    toolCalls++;
    tools[name] = (tools[name] ?? 0) + 1;
    if (item.status === "failed") failures.push({ tool: name, error: errorText(item.error).replace(/\s+/g, " ").slice(0, 300) });
  }
  return { toolCalls, tools, failures };
}

function compact(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 1_000) return `${Math.round(value / 1_000)}k`;
  return String(value);
}

export function duration(ms: number): string {
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m${seconds % 60 ? `${seconds % 60}s` : ""}`;
  return `${Math.floor(minutes / 60)}h${minutes % 60}m`;
}

/** One line for an update: "耗时 12m3s · tokens 输入 340k（缓存 300k）输出 12k · $1.20 · 上下文 78% · 工具 48 次，失败 3：Bash×2、Edit×1". */
export function statsLine(stats: TurnStats): string {
  const parts: string[] = [];
  if (stats.durationMs !== null) parts.push(`耗时 ${duration(stats.durationMs)}`);
  if (stats.inputTokens !== null || stats.outputTokens !== null) {
    const cached = stats.cachedInputTokens ? `（缓存 ${compact(stats.cachedInputTokens)}）` : "";
    parts.push(`tokens 输入 ${compact(stats.inputTokens ?? 0)}${cached} 输出 ${compact(stats.outputTokens ?? 0)}`);
  }
  if (knownCost(stats)) parts.push(`$${knownCost(stats).toFixed(2)}`);
  if (stats.contextUsedTokens && stats.contextMaxTokens) parts.push(`上下文 ${Math.round((stats.contextUsedTokens / stats.contextMaxTokens) * 100)}%`);
  if (stats.toolCalls) {
    const failed: Record<string, number> = {};
    for (const failure of stats.failures) failed[failure.tool] = (failed[failure.tool] ?? 0) + 1;
    const list = Object.entries(failed).map(([tool, count]) => `${tool}×${count}`).join("、");
    parts.push(`工具 ${stats.toolCalls} 次${stats.failures.length ? `，失败 ${stats.failures.length}：${list}` : ""}`);
  }
  return parts.join(" · ");
}

export interface StatsQuery { sinceMs: number; agentId?: string; includeBots?: boolean }

/** Totals per session over a period, worst first, plus the tools that fail most. */
export function aggregate(rows: readonly TurnStats[], query: StatsQuery): string {
  const picked = rows.filter((row) => row.endedAt >= query.sinceMs && (!query.agentId || row.agentId === query.agentId) && (query.includeBots || !row.isBot));
  if (!picked.length) return "No recorded turns in that period.";
  const sessions = new Map<string, { title: string; cwd: string; turns: number; failedTurns: number; ms: number; input: number; output: number; cost: number; tools: number; failures: number; slowest: number }>();
  const failing = new Map<string, { count: number; sample: string }>();
  for (const row of picked) {
    const entry = sessions.get(row.agentId) ?? { title: row.title, cwd: row.cwd, turns: 0, failedTurns: 0, ms: 0, input: 0, output: 0, cost: 0, tools: 0, failures: 0, slowest: 0 };
    entry.title = row.title;
    entry.turns++;
    if (row.outcome === "failed") entry.failedTurns++;
    entry.ms += row.durationMs ?? 0;
    entry.slowest = Math.max(entry.slowest, row.durationMs ?? 0);
    entry.input += row.inputTokens ?? 0;
    entry.output += row.outputTokens ?? 0;
    entry.cost += knownCost(row);
    entry.tools += row.toolCalls;
    entry.failures += row.failures.length;
    sessions.set(row.agentId, entry);
    for (const failure of row.failures) {
      const key = `${failure.tool}: ${failure.error.slice(0, 80)}`;
      const seen = failing.get(key) ?? { count: 0, sample: failure.error };
      seen.count++;
      failing.set(key, seen);
    }
  }
  const unknownCost = picked.filter((row) => row.costUsd === "unknown").length;
  const total = [...sessions.values()].reduce((sum, entry) => ({ ms: sum.ms + entry.ms, input: sum.input + entry.input, output: sum.output + entry.output, cost: sum.cost + entry.cost, turns: sum.turns + entry.turns, failures: sum.failures + entry.failures, tools: sum.tools + entry.tools }), { ms: 0, input: 0, output: 0, cost: 0, turns: 0, failures: 0, tools: 0 });
  const lines = [
    `Total: ${sessions.size} sessions, ${total.turns} turns, ${duration(total.ms)} running, tokens in ${compact(total.input)} out ${compact(total.output)}${total.cost ? `, $${total.cost.toFixed(2)}` : ""}${unknownCost ? ` (cost unknown for ${unknownCost} turns)` : ""}, ${total.tools} tool calls, ${total.failures} failed.`,
    "",
    "Sessions (most time first):",
  ];
  for (const [id, entry] of [...sessions.entries()].sort((a, b) => b[1].ms - a[1].ms).slice(0, 25)) {
    lines.push(`- ${entry.title} | ${entry.turns} turns${entry.failedTurns ? ` (${entry.failedTurns} failed)` : ""} | ${duration(entry.ms)}, slowest ${duration(entry.slowest)} | in ${compact(entry.input)} out ${compact(entry.output)}${entry.cost ? ` $${entry.cost.toFixed(2)}` : ""} | tools ${entry.tools}, failed ${entry.failures} | ${entry.cwd} | ${id}`);
  }
  const top = [...failing.entries()].sort((a, b) => b[1].count - a[1].count).slice(0, 10);
  if (top.length) {
    lines.push("", "Most frequent tool failures:");
    for (const [key, value] of top) lines.push(`- ×${value.count} ${key}`);
  }
  return lines.join("\n");
}

export interface DaySummary {
  sessions: number;
  turns: number;
  failedTurns: number;
  runningMs: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  toolCalls: number;
  toolFailures: number;
  slowest: { agentId: string; title: string; ms: number }[];
  topFailures: { tool: string; error: string; count: number }[];
}

/** The numbers a bot's home shows for a period, people's sessions only. */
export function summarize(rows: readonly TurnStats[], sinceMs: number): DaySummary {
  const picked = rows.filter((row) => row.endedAt >= sinceMs && !row.isBot);
  const perSession = new Map<string, { title: string; ms: number }>();
  const failures = new Map<string, { tool: string; error: string; count: number }>();
  const summary: DaySummary = { sessions: 0, turns: picked.length, failedTurns: 0, runningMs: 0, inputTokens: 0, outputTokens: 0, costUsd: 0, toolCalls: 0, toolFailures: 0, slowest: [], topFailures: [] };
  for (const row of picked) {
    if (row.outcome === "failed") summary.failedTurns++;
    summary.runningMs += row.durationMs ?? 0;
    summary.inputTokens += row.inputTokens ?? 0;
    summary.outputTokens += row.outputTokens ?? 0;
    summary.costUsd += knownCost(row);
    summary.toolCalls += row.toolCalls;
    summary.toolFailures += row.failures.length;
    const session = perSession.get(row.agentId) ?? { title: row.title, ms: 0 };
    session.title = row.title;
    session.ms += row.durationMs ?? 0;
    perSession.set(row.agentId, session);
    for (const failure of row.failures) {
      const key = `${failure.tool}\n${failure.error.slice(0, 80)}`;
      const seen = failures.get(key) ?? { tool: failure.tool, error: failure.error.slice(0, 160), count: 0 };
      seen.count++;
      failures.set(key, seen);
    }
  }
  summary.sessions = perSession.size;
  summary.slowest = [...perSession.entries()].map(([agentId, value]) => ({ agentId, title: value.title, ms: value.ms })).sort((a, b) => b.ms - a.ms).slice(0, 3);
  summary.topFailures = [...failures.values()].sort((a, b) => b.count - a.count).slice(0, 3);
  summary.costUsd = Math.round(summary.costUsd * 100) / 100;
  return summary;
}

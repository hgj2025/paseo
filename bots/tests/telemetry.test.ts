import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TurnTelemetry } from "../server/telemetry";
import { BOT_LABEL } from "../shared/bot";
import { aggregate, duration, statsLine, toolSummary } from "../shared/telemetry";

let temporary: string;
beforeAll(async () => { temporary = await mkdtemp(join(tmpdir(), "paseo-bots-telemetry-")); });
afterAll(async () => { await rm(temporary, { recursive: true, force: true }); });

const items = [
  { type: "tool_call", name: "Bash", status: "completed", error: null },
  { type: "tool_call", name: "Bash", status: "failed", error: { message: "exit 1:\n  npm ERR! missing script" } },
  { type: "tool_call", name: "Edit", status: "failed", error: "old_string not found" },
  { type: "tool_call", name: "Read", status: "running", error: null },
  { type: "assistant_message", text: "done" },
];

function fakePaseo(turnId: string, usage: Record<string, number>, labels: Record<string, string> = {}, extra: Record<string, unknown> = {}) {
  return { agents: { ref: () => ({
    refresh: async () => ({ agent: { title: "Fix login", provider: "claude", labels, lastUsage: usage, ...extra } }),
    timeline: { refetch: async () => ({ entries: [
      { turnId: "old", item: { type: "tool_call", name: "Grep", status: "failed", error: "old turn" } },
      ...items.map((item) => ({ turnId, item })),
    ] }) },
  }) } } as never;
}

describe("turn data", () => {
  it("counts finished tool calls and keeps each failure's tool and error", () => {
    expect(toolSummary(items)).toEqual({
      toolCalls: 3,
      tools: { Bash: 2, Edit: 1 },
      failures: [{ tool: "Bash", error: "exit 1: npm ERR! missing script" }, { tool: "Edit", error: "old_string not found" }],
    });
  });

  it("formats durations", () => {
    expect(duration(45_000)).toBe("45s");
    expect(duration(723_000)).toBe("12m3s");
    expect(duration(2 * 3_600_000 + 5 * 60_000)).toBe("2h5m");
  });

  it("measures a turn from its start to its end with its usage, only its own tool calls, and records it", async () => {
    let now = 1_000_000;
    const telemetry = new TurnTelemetry(join(temporary, "measure"), () => now);
    telemetry.onStart({ agent: { id: "a1", cwd: "/w" }, turnId: "t1" });
    now += 723_000;
    const stats = await telemetry.onEnd(
      { agent: { id: "a1", cwd: "/w" }, turnId: "t1", outcome: { kind: "completed" } },
      fakePaseo("t1", { inputTokens: 340_000, cachedInputTokens: 300_000, outputTokens: 12_000, totalCostUsd: 1.2, contextWindowUsedTokens: 156_000, contextWindowMaxTokens: 200_000 }),
    );
    expect(stats).toMatchObject({ durationMs: 723_000, inputTokens: 340_000, toolCalls: 3, isBot: false, title: "Fix login" });
    // The first turn seen of a session has no earlier total to subtract, so its cost is unknown, and says why.
    expect(stats).toMatchObject({ costUsd: "unknown", costTotalUsd: 1.2, costUnknownReason: expect.stringContaining("No earlier turn") });
    expect(statsLine(stats!)).toBe("耗时 12m3s · tokens 输入 340k（缓存 300k） 输出 12k · 上下文 78% · 工具 3 次，失败 2：Bash×1、Edit×1");
    expect(statsLine({ ...stats!, costUsd: 1.2 })).toContain("· $1.20 ·");
    expect(await telemetry.read(0)).toEqual([stats]);
  });

  it("records background sessions too, marks bot chats, and scrubs secrets from errors", async () => {
    const telemetry = new TurnTelemetry(join(temporary, "scrub"));
    // A bot's channel chat or routine run, on any provider.
    telemetry.onStart({ agent: { id: "bg", cwd: "/w", background: true }, turnId: "t" });
    const background = await telemetry.onEnd({ agent: { id: "bg", cwd: "/w", background: true, provider: "claude-ark" }, turnId: "t", outcome: { kind: "completed" } }, fakePaseo("t", {}, { [BOT_LABEL]: "lead" }, { provider: "claude-ark" }));
    expect(background).toMatchObject({ background: true, isBot: true, provider: "claude-ark", startedAt: expect.any(Number) });
    const stats = await telemetry.onEnd(
      { agent: { id: "b1", cwd: "/w" }, turnId: "t", outcome: { kind: "failed", error: { message: "auth failed token=sk-abcdefghijklmnopqrstuvwxyz123456" } } },
      fakePaseo("t", {}, { [BOT_LABEL]: "lead" }),
    );
    expect(stats).toMatchObject({ isBot: true, durationMs: null, outcome: "failed", costUsd: "unknown", costUnknownReason: "claude doesn't report a cost for this session." });
    expect(stats!.error).not.toContain("sk-abcdefghijklmnopqrstuvwxyz123456");
  });

  it("totals sessions, worst first, and the most frequent failures", () => {
    const base = { turnId: "t", cwd: "/w", provider: "claude", isBot: false, outcome: "completed" as const, startedAt: 0, cachedInputTokens: null, costUsd: null, contextUsedTokens: null, contextMaxTokens: null, error: null, tools: {} };
    const rows = [
      { ...base, agentId: "a", title: "A", endedAt: 10, durationMs: 60_000, inputTokens: 1000, outputTokens: 100, toolCalls: 4, failures: [{ tool: "Bash", error: "timeout" }] },
      { ...base, agentId: "b", title: "B", endedAt: 20, durationMs: 600_000, inputTokens: 5000, outputTokens: 500, toolCalls: 9, failures: [{ tool: "Bash", error: "timeout" }, { tool: "Edit", error: "no match" }] },
      { ...base, agentId: "c", title: "Bot", endedAt: 20, durationMs: 1, inputTokens: 1, outputTokens: 1, toolCalls: 0, failures: [], isBot: true },
      { ...base, agentId: "d", title: "Old", endedAt: 1, durationMs: 1, inputTokens: 1, outputTokens: 1, toolCalls: 0, failures: [] },
    ];
    const text = aggregate(rows, { sinceMs: 5 });
    expect(text).toContain("Total: 2 sessions, 2 turns, 11m running");
    expect(text.indexOf("- B |")).toBeLessThan(text.indexOf("- A |"));
    expect(text).toContain("- ×2 Bash: timeout");
    expect(text).not.toContain("Bot");
    expect(text).not.toContain("Old");
    expect(aggregate(rows, { sinceMs: 100 })).toBe("No recorded turns in that period.");
  });

  it("records each turn's own cost from the provider's running session total", async () => {
    const telemetry = new TurnTelemetry(join(temporary, "cost"));
    const end = (turnId: string, total: number) => telemetry.onEnd({ agent: { id: "a", cwd: "/w" }, turnId, outcome: { kind: "completed" } }, fakePaseo(turnId, { totalCostUsd: total }));
    expect((await end("t1", 80))!.costUsd).toBe("unknown");
    expect((await end("t2", 80.5))!.costUsd).toBe(0.5);
    // After a restart the previous total comes from the ledger.
    const restarted = new TurnTelemetry(join(temporary, "cost"));
    const next = await restarted.onEnd({ agent: { id: "a", cwd: "/w" }, turnId: "t3", outcome: { kind: "completed" } }, fakePaseo("t3", { totalCostUsd: 81.25 }));
    expect(next!.costUsd).toBe(0.75);
  });

  it("counts a new session's whole total as its first turn's cost", async () => {
    let now = Date.parse("2026-12-29T10:00:00Z");
    const telemetry = new TurnTelemetry(join(temporary, "first-turn"), () => now);
    telemetry.onStart({ agent: { id: "new", cwd: "/w" }, turnId: "t1" });
    now += 60_000;
    const first = await telemetry.onEnd({ agent: { id: "new", cwd: "/w" }, turnId: "t1", outcome: { kind: "completed" } }, fakePaseo("t1", { totalCostUsd: 2.5 }, {}, { createdAt: "2026-12-29T09:59:58Z" }));
    expect(first).toMatchObject({ costUsd: 2.5, costTotalUsd: 2.5 });
    expect(first!.costUnknownReason).toBeUndefined();
  });

  it("finds a turn's start when it ends under another id, or after a plugin reload", async () => {
    let now = Date.parse("2026-12-29T10:00:00Z");
    const directory = join(temporary, "start");
    const telemetry = new TurnTelemetry(directory, () => now);
    // ACP providers name the turn once it has run: it starts under one id and ends under another.
    telemetry.onStart({ agent: { id: "acp", cwd: "/w" }, turnId: "pending" });
    now += 30_000;
    const renamed = await telemetry.onEnd({ agent: { id: "acp", cwd: "/w" }, turnId: "acp:msg-1", outcome: { kind: "completed" } }, fakePaseo("acp:msg-1", {}));
    expect(renamed).toMatchObject({ durationMs: 30_000 });
    // After a reload nothing was seen starting: the person's last message stands in.
    const reloaded = new TurnTelemetry(directory, () => now);
    now += 90_000;
    const asked = new Date(now - 45_000).toISOString();
    expect(await reloaded.onEnd({ agent: { id: "acp", cwd: "/w" }, turnId: "acp:msg-2", outcome: { kind: "completed" } }, fakePaseo("acp:msg-2", {}, {}, { lastUserMessageAt: asked }))).toMatchObject({ durationMs: 45_000 });
    // A message from before the previous turn ended belongs to that turn, not this one.
    now += 60_000;
    expect(await reloaded.onEnd({ agent: { id: "acp", cwd: "/w" }, turnId: "acp:msg-3", outcome: { kind: "completed" } }, fakePaseo("acp:msg-3", {}, {}, { lastUserMessageAt: asked }))).toMatchObject({ startedAt: null });
  });

  it("totals known costs and says how many turns' cost isn't known", () => {
    const base = { turnId: "t", cwd: "/w", provider: "antigravity", isBot: false, outcome: "completed" as const, startedAt: 0, cachedInputTokens: null, contextUsedTokens: null, contextMaxTokens: null, error: null, tools: {}, inputTokens: 1, outputTokens: 1, toolCalls: 0, failures: [], durationMs: 1 };
    const rows = [
      { ...base, agentId: "a", title: "A", endedAt: 10, costUsd: 0.5 },
      { ...base, agentId: "a", title: "A", endedAt: 11, costUsd: "unknown" as const, costUnknownReason: "antigravity doesn't report a cost for this session." },
    ];
    expect(aggregate(rows, { sinceMs: 0 })).toContain("$0.50 (cost unknown for 1 turns)");
    expect(statsLine(rows[1]!)).not.toContain("$");
  });
});

describe("home summary", () => {
  it("totals people's sessions for the day, with the slowest sessions and most common failures", async () => {
    const { summarize } = await import("../shared/telemetry");
    const base = { turnId: "t", cwd: "/w", provider: "claude", isBot: false, outcome: "completed" as const, startedAt: 0, cachedInputTokens: null, contextUsedTokens: null, contextMaxTokens: null, error: null, tools: {} };
    const rows = [
      { ...base, agentId: "a", title: "A", endedAt: 10, durationMs: 60_000, inputTokens: 1000, outputTokens: 100, costUsd: 0.5, toolCalls: 4, failures: [{ tool: "Bash", error: "timeout" }] },
      { ...base, agentId: "b", title: "B", endedAt: 20, durationMs: 600_000, inputTokens: 5000, outputTokens: 500, costUsd: null, toolCalls: 9, failures: [{ tool: "Bash", error: "timeout" }], outcome: "failed" as const },
      { ...base, agentId: "c", title: "Bot", endedAt: 20, durationMs: 1, inputTokens: 1, outputTokens: 1, costUsd: 9, toolCalls: 0, failures: [], isBot: true },
      { ...base, agentId: "d", title: "Old", endedAt: 1, durationMs: 1, inputTokens: 1, outputTokens: 1, costUsd: null, toolCalls: 0, failures: [] },
    ];
    expect(summarize(rows, 5)).toEqual({
      sessions: 2, turns: 2, failedTurns: 1, runningMs: 660_000, inputTokens: 6000, outputTokens: 600, costUsd: 0.5, toolCalls: 13, toolFailures: 2,
      slowest: [{ agentId: "b", title: "B", ms: 600_000 }, { agentId: "a", title: "A", ms: 60_000 }],
      topFailures: [{ tool: "Bash", error: "timeout", count: 2 }],
    });
  });
});

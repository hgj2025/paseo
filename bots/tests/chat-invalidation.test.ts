import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatInvalidation, staleFor, type StaleLists } from "../client/chat-invalidation";
import { BOT_LABEL } from "../shared/bot";
import { MAIN_CHAT_LABEL } from "../shared/chat";
import { ASKED_BY_LABEL } from "../shared/handoff";
import { WORKER_LABEL } from "../shared/workers";

const plain = (stale: StaleLists) => ({ chats: [...stale.chats].sort(), managed: [...stale.managed].sort(), all: stale.all });

describe("chat list invalidation", () => {
  let refetches: ReturnType<typeof plain>[];
  let invalidation: ChatInvalidation;
  beforeEach(() => {
    vi.useFakeTimers();
    refetches = [];
    invalidation = new ChatInvalidation({ refetch: (stale) => refetches.push(plain(stale)), delayMs: 500, minGapMs: 3_000 });
  });
  afterEach(() => {
    invalidation.dispose();
    vi.useRealTimers();
  });

  const worker = (status: string, extra: Record<string, unknown> = {}) => ({ id: "w1", status, title: "fix", cwd: "/r", labels: { [WORKER_LABEL]: "scout" }, pendingPermissions: [], ...extra });

  it("refetches a burst of updates once, and only the lists of the bot they belong to", async () => {
    for (let i = 0; i < 20; i++) invalidation.upsert(worker(i % 2 ? "running" : "idle"), "t");
    invalidation.upsert({ id: "c1", status: "running", labels: { [BOT_LABEL]: "helper" } }, "t");
    await vi.advanceTimersByTimeAsync(500);
    expect(refetches).toEqual([{ chats: ["helper"], managed: ["scout"], all: true }]);
  });

  it("skips updates that only move what the lists don't show", async () => {
    invalidation.upsert(worker("running"), "t");
    await vi.advanceTimersByTimeAsync(500);
    // Same status, title, approvals and folder: a timestamp or usage tick.
    for (let i = 0; i < 50; i++) invalidation.upsert({ ...worker("running"), updatedAt: `2027-01-01T00:00:${i}Z` } as never, "t");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(refetches).toHaveLength(1);
  });

  it("refetches when a worker starts waiting for approval or finishes", async () => {
    invalidation.upsert(worker("running"), "t");
    await vi.advanceTimersByTimeAsync(500);
    invalidation.upsert(worker("running", { pendingPermissions: [{ name: "Bash" }] }), "t");
    await vi.advanceTimersByTimeAsync(3_000);
    invalidation.upsert(worker("idle"), "t");
    await vi.advanceTimersByTimeAsync(3_000);
    expect(refetches).toEqual([
      { chats: [], managed: ["scout"], all: true },
      { chats: [], managed: ["scout"], all: true },
      { chats: [], managed: ["scout"], all: true },
    ]);
  });

  it("keeps refetches at least the minimum gap apart under steady changes", async () => {
    const at: number[] = [];
    const timed = new ChatInvalidation({ refetch: () => at.push(Date.now()), delayMs: 500, minGapMs: 3_000 });
    const start = Date.now();
    for (let tick = 0; tick < 100; tick++) {
      timed.upsert(worker(tick % 2 ? "running" : "idle"), "t");
      await vi.advanceTimersByTimeAsync(200);
    }
    await vi.advanceTimersByTimeAsync(3_000);
    timed.dispose();
    const gaps = at.slice(1).map((time, index) => time - at[index]!);
    expect(at[0]! - start).toBe(500);
    expect(Math.min(...gaps)).toBeGreaterThanOrEqual(3_000);
    // 20s of changes: about one refetch per 3s rather than one per update.
    expect(at.length).toBeLessThanOrEqual(8);
  });

  it("marks a bot's sidebar summary when its main chat changes, and the asker's sessions for a delegated chat", async () => {
    invalidation.upsert({ id: "main", status: "running", labels: { [BOT_LABEL]: "scout", [MAIN_CHAT_LABEL]: "true" } }, "t");
    invalidation.upsert({ id: "asked", status: "idle", labels: { [BOT_LABEL]: "helper", [ASKED_BY_LABEL]: "scout" } }, "t");
    await vi.advanceTimersByTimeAsync(500);
    expect(refetches).toEqual([{ chats: ["helper", "scout"], managed: ["scout"], all: true }]);
  });

  it("ignores agents no bot list shows, and refetches everything for a removed agent it never saw", async () => {
    invalidation.upsert({ id: "other", status: "running" }, "t");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(refetches).toEqual([]);
    invalidation.remove("other");
    invalidation.remove("unknown");
    await vi.advanceTimersByTimeAsync(500);
    expect(refetches).toEqual([{ chats: ["*"], managed: ["*"], all: true }]);
  });

  it("matches list query keys by bot id", () => {
    expect(staleFor(new Set(["scout"]), ["paseo-bots", "managed-sessions", "srv", "scout"])).toBe(true);
    expect(staleFor(new Set(["scout"]), ["paseo-bots", "managed-sessions", "srv", "helper"])).toBe(false);
    expect(staleFor(new Set(["*"]), ["paseo-bots", "chats", "srv", "helper"])).toBe(true);
  });
});

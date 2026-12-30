import { mkdtemp, rm, mkdir, readFile, writeFile } from "node:fs/promises";
import * as fs from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Routine } from "../shared/bot";
import { upcomingRuns } from "../shared/routines";
import { fakeHost, makeBot } from "./helpers";

vi.mock("node:fs/promises", async (original) => {
  const actual = await original<typeof import("node:fs/promises")>();
  return { ...actual, rename: vi.fn(actual.rename) };
});

const local = (day: number, hour: number, minute = 0) => new Date(2026, 8, day, hour, minute);

function routine(patch: Partial<Routine> = {}): Routine {
  return { id: "rt-1", name: "Inbox check", prompt: "Check the inbox.", enabled: true, schedule: { kind: "cron", expression: "0 9 * * 1-5" }, resultsChatId: null, createdAt: local(1, 0).toISOString(), ...patch };
}

describe("routine schedules from chat", () => {
  it("reads each schedule type and explains what's wrong", async () => {
    const { scheduleFrom } = await import("../shared/routines");
    const now = local(27, 12);
    expect(scheduleFrom({ type: "daily", time: "08:30", weekdays: [5, 1, 1] }, now)).toEqual({ kind: "daily", time: "08:30", weekdays: [1, 5] });
    expect(scheduleFrom({ type: "cron", expression: " 0 9 * * 1-5 " }, now)).toEqual({ kind: "cron", expression: "0 9 * * 1-5" });
    expect(scheduleFrom({ type: "once", at: "2026-09-28 09:00" }, now)).toEqual({ kind: "once", at: local(28, 9).toISOString() });
    expect(scheduleFrom({ type: "interval", every_minutes: 30 }, now)).toEqual({ kind: "interval", minutes: 30 });
    expect(scheduleFrom({ type: "webhook" }, now)).toEqual({ kind: "webhook" });
    expect(() => scheduleFrom({ type: "once", at: "2026-09-01 09:00" }, now)).toThrow("already passed");
    expect(() => scheduleFrom({ type: "daily", time: "25:00" }, now)).toThrow('"HH:MM"');
    expect(() => scheduleFrom({ type: "cron", expression: "0 9 * *" }, now)).toThrow("5 fields");
    expect(() => scheduleFrom({ type: "interval" }, now)).toThrow("every_minutes");
  });

  it("lists the next runs", () => {
    // 2026-09-25 is a Friday.
    const now = local(25, 12);
    expect(upcomingRuns({ kind: "cron", expression: "0 9 * * 1-5" }, now, now, 3)).toEqual([local(28, 9), local(29, 9), local(30, 9)]);
    expect(upcomingRuns({ kind: "daily", time: "18:00", weekdays: [0, 1, 2, 3, 4, 5, 6] }, now, now, 2)).toEqual([local(25, 18), local(26, 18)]);
    expect(upcomingRuns({ kind: "interval", minutes: 60 }, local(25, 11, 30), now, 2)).toEqual([local(25, 12, 30), local(25, 13, 30)]);
    expect(upcomingRuns({ kind: "once", at: local(26, 9).toISOString() }, now, now, 3)).toEqual([local(26, 9)]);
    expect(upcomingRuns({ kind: "webhook" }, now, now, 3)).toEqual([]);
  });

  it("hands a webhook's body to the bot as marked data", async () => {
    const { runPrompt } = await import("../server/scheduler");
    const prompt = runPrompt(routine(), { body: '{"order": 42}', contentType: "application/json", receivedAt: "2026-09-27T10:00:00.000Z" });
    expect(prompt).toContain("Check the inbox.\n\n[UNTRUSTED WEBHOOK EVENT DATA]\nReceived: 2026-09-27T10:00:00.000Z\nContent type: application/json\n\n{\"order\": 42}\n[END WEBHOOK EVENT DATA]");
    expect(runPrompt(routine())).toBe("Check the inbox.");
  });
});

describe("the routine scheduler", () => {
  let home: string;
  beforeAll(async () => {
    const temporary = process.env.HS_TEMP || join(homedir(), "Temp");
    await mkdir(temporary, { recursive: true });
    home = await mkdtemp(join(temporary, "paseo-bots-scheduler-"));
    process.env.PASEO_HOME = home;
  });
  afterAll(async () => {
    delete process.env.PASEO_HOME;
    await rm(home, { recursive: true, force: true });
  });

  it("records runs, posts cards to the results chat, and finishes them when the chat's turn ends", async () => {
    const { Relay } = await import("../server/relay");
    const { RoutineScheduler } = await import("../server/scheduler");
    const hook = routine({ id: "rt-hook", name: "Orders", schedule: { kind: "webhook" }, resultsChatId: "results-chat" });
    // Created now, so the first tick has no missed run to record.
    const host = fakeHost([makeBot({ id: "bot-r", routines: [routine({ createdAt: new Date().toISOString() }), hook] })]);
    const appended: { agentId: string; item: { id: string; kind: string; data: { status: string; output: string | null } } }[] = [];
    const status = new Map<string, string>();
    host.attach({
      agents: {
        ref: (agentId: string) => ({
          refresh: async () => ({ agent: { status: status.get(agentId) ?? "idle", archivedAt: null } }),
          timeline: { append: async (item: never) => void appended.push({ agentId, item }) },
        }),
      },
    } as never);
    const relay = new Relay(host, []);
    const scheduler = new RoutineScheduler(host, relay, { autoStart: false });
    let started = 0;
    const prompts: string[] = [];
    (scheduler as unknown as { newChat: (...args: unknown[]) => Promise<string> }).newChat = async (_bot, _routine, prompt) => {
      prompts.push(prompt as string);
      return `run-chat-${++started}`;
    };
    try {
      const manual = await scheduler.runNow("bot-r", "rt-1");
      expect(manual.run).toMatchObject({ trigger: "manual", status: "running", agentId: "run-chat-1" });
      // No results chat: nothing is posted.
      expect(appended).toHaveLength(0);

      // While that run's chat is working, the next run is skipped.
      status.set("run-chat-1", "running");
      expect((await scheduler.runNow("bot-r", "rt-1")).run.status).toBe("skipped-busy");

      const { url } = await scheduler.webhookUrl("rt-hook");
      expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/hooks\/rt-hook\/[a-f0-9]{48}$/);
      expect((await fetch(url)).status).toBe(405);
      expect((await fetch(url.replace(/.{8}$/, "00000000"), { method: "POST" })).status).toBe(404);
      const call = await fetch(url, { method: "POST", headers: { "content-type": "text/plain" }, body: "order 42 shipped" });
      expect(call.status).toBe(202);
      expect(await call.json()).toEqual({ status: "running", chat: "run-chat-2" });
      expect(prompts[1]).toContain("order 42 shipped");
      expect(appended.at(-1)).toMatchObject({ agentId: "results-chat", item: { kind: "routine-run", data: { status: "running", output: null } } });

      // The run's turn ends: it's recorded and its card updated in place (same id).
      await scheduler.finished("rt-hook", "run-chat-2", { kind: "completed" }, "Shipped order 42 to Acme.");
      const last = appended.at(-1)!;
      expect(last.item.id).toBe(appended.at(-2)!.item.id);
      expect(last.item.data).toMatchObject({ status: "succeeded", output: "Shipped order 42 to Acme." });
      const { routines } = await scheduler.status();
      expect(routines["rt-hook"]!.runs.map((run) => [run.trigger, run.status])).toEqual([["webhook", "succeeded"]]);
      expect(routines["rt-1"]!.runs.map((run) => run.status)).toEqual(["running", "skipped-busy"]);

      // A rotated URL retires the old one.
      const { url: fresh } = await scheduler.webhookUrl("rt-hook", true);
      expect(fresh).not.toBe(url);
      expect((await fetch(url, { method: "POST" })).status).toBe(404);
    } finally {
      await scheduler.stop();
      relay.stop();
    }
  });

  async function fixture(id: string, agent: Record<string, unknown> = { status: "idle", archivedAt: null }) {
    const { Relay } = await import("../server/relay");
    const { RoutineScheduler } = await import("../server/scheduler");
    const host = fakeHost([makeBot({ id: "bot-r", routines: [routine({ id, createdAt: new Date().toISOString() })] })]);
    host.attach({ agents: { ref: () => ({ refresh: async () => ({ agent }) }) } } as never);
    const relay = new Relay(host, []);
    const scheduler = new RoutineScheduler(host, relay, { autoStart: false });
    const launch = scheduler as unknown as { newChat: (_bot: unknown, _routine: unknown, prompt: string, agentId: string) => Promise<string> };
    launch.newChat = async (_bot, _routine, _prompt, agentId) => agentId;
    return { host, scheduler, relay, launch, close: async () => { await scheduler.stop(); relay.stop(); } };
  }

  it("records a turn that finishes before agent creation returns", async () => {
    const f = await fixture("rt-fast");
    f.launch.newChat = async (_bot, _routine, _prompt, agentId) => {
      await f.scheduler.finished("rt-fast", agentId, { kind: "completed" }, "Already finished.");
      return agentId;
    };
    try {
      expect((await f.scheduler.runNow("bot-r", "rt-fast")).run).toMatchObject({ status: "succeeded", output: "Already finished." });
      expect((await f.scheduler.status()).routines["rt-fast"]?.runs).toHaveLength(1);
    } finally { await f.close(); }
  });

  it("prevents concurrent manual starts while the first agent is still being created", async () => {
    const f = await fixture("rt-concurrent");
    let release!: () => void;
    let began!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const entered = new Promise<void>((resolve) => { began = resolve; });
    let creates = 0;
    f.launch.newChat = async (_bot, _routine, _prompt, agentId) => { creates++; began(); await held; return agentId; };
    try {
      const first = f.scheduler.runNow("bot-r", "rt-concurrent");
      await entered;
      const second = await f.scheduler.runNow("bot-r", "rt-concurrent");
      expect(second.run.status).toBe("skipped-busy");
      release();
      expect((await first).run.status).toBe("running");
      expect(creates).toBe(1);
      expect((await f.scheduler.status()).routines["rt-concurrent"]?.lastRunAt).toBeNull();
    } finally { release(); await f.close(); }
  });

  it("does not overlap a run waiting for permission even when its agent reports idle", async () => {
    const f = await fixture("rt-permission", { status: "idle", archivedAt: null, pendingPermissions: [{ id: "approve" }] });
    try {
      await f.scheduler.runNow("bot-r", "rt-permission");
      expect((await f.scheduler.runNow("bot-r", "rt-permission")).run.status).toBe("skipped-busy");
    } finally { await f.close(); }
  });

  it("serializes webhook secrets, rotates them and retains every routine's URL", async () => {
    const f = await fixture("rt-secrets");
    try {
      const urls = await Promise.all(Array.from({ length: 12 }, () => f.scheduler.webhookUrl("rt-secrets")));
      expect(new Set(urls.map(({ url }) => url)).size).toBe(1);
      const others = await Promise.all([f.scheduler.webhookUrl("rt-secrets-a"), f.scheduler.webhookUrl("rt-secrets-b")]);
      expect(await f.scheduler.webhookUrl("rt-secrets-a")).toEqual(others[0]);
      expect(await f.scheduler.webhookUrl("rt-secrets-b")).toEqual(others[1]);
      expect((await f.scheduler.webhookUrl("rt-secrets", true)).url).not.toBe(urls[0]!.url);
      await expect(f.scheduler.webhookUrl("../escape")).rejects.toThrow("Invalid routine ID");
    } finally { await f.close(); }
  });

  it("surfaces creation errors and can run again after failure", async () => {
    const f = await fixture("rt-error");
    f.launch.newChat = async () => { throw new Error("Provider is unavailable"); };
    try {
      expect((await f.scheduler.runNow("bot-r", "rt-error")).run).toMatchObject({ status: "failed", error: "Provider is unavailable" });
      f.launch.newChat = async (_bot, _routine, _prompt, agentId) => agentId;
      expect((await f.scheduler.runNow("bot-r", "rt-error")).run.status).toBe("running");
    } finally { await f.close(); }
  });

  it("deduplicates manual requests across concurrent calls, completion, restart and trimmed history", async () => {
    const f = await fixture("rt-receipt");
    const launch = vi.fn(async (_bot: unknown, _routine: unknown, _prompt: string, agentId: string) => agentId);
    f.launch.newChat = launch;
    try {
      const runs = await Promise.all(Array.from({ length: 5 }, () => f.scheduler.runNow("bot-r", "rt-receipt", "same-request")));
      expect(new Set(runs.map(({ run }) => run.id)).size).toBe(1);
      expect(launch).toHaveBeenCalledTimes(1);
      const first = runs[0]!.run;
      await f.scheduler.finished("rt-receipt", first.agentId!, { kind: "completed" }, "Done once");
      expect((await f.scheduler.runNow("bot-r", "rt-receipt", "same-request")).run).toMatchObject({ id: first.id, status: "succeeded" });
      await f.scheduler.stop();
      const { RoutineScheduler } = await import("../server/scheduler");
      const restarted = new RoutineScheduler(f.host, f.relay, { autoStart: false });
      try {
        expect((await restarted.runNow("bot-r", "rt-receipt", "same-request")).run.id).toBe(first.id);
        const path = join(home, "plugin-data", "paseo-bots", "routines.json");
        const records = JSON.parse(await readFile(path, "utf8"));
        records["rt-receipt"].runs = [];
        await writeFile(path, JSON.stringify(records));
        await expect(restarted.runNow("bot-r", "rt-receipt", "same-request")).rejects.toThrow("already started run");
        expect((await restarted.status()).routines["rt-receipt"]!.runs).toEqual([]);
      } finally { await restarted.stop(); }
    } finally { await f.close(); }
  });

  async function cancelFixture(id: string, permission = false) {
    const agent = { status: permission ? "idle" : "running", archivedAt: null as string | null, labels: { "paseo-bots.bot": "bot-r", "paseo-bots.routine": id }, pendingPermissions: permission ? [{ id: "permission-1" }] : [] };
    const f = await fixture(id, agent);
    const reload = vi.fn(async () => { agent.status = "idle"; return { agent }; });
    const respondToPermission = vi.fn(async (_input: unknown) => { agent.pendingPermissions = []; agent.status = "idle"; });
    f.host.attach({ agents: { ref: () => ({ refresh: async () => ({ agent }), reload, respondToPermission }) } } as never);
    return { ...f, agent, reload, respondToPermission };
  }

  it("stops a running routine once through public reload and preserves the stopped outcome", async () => {
    const f = await cancelFixture("rt-cancel");
    try {
      const { run } = await f.scheduler.runNow("bot-r", "rt-cancel");
      const results = await Promise.all(Array.from({ length: 4 }, () => f.scheduler.cancelRun("bot-r", "rt-cancel", run.id)));
      expect(results.every((result) => result.run.status === "canceled" && result.sessionReopened)).toBe(true);
      expect(f.reload).toHaveBeenCalledTimes(1);
      expect(f.respondToPermission).not.toHaveBeenCalled();
      expect((await f.scheduler.cancelRun("bot-r", "rt-cancel", run.id)).run.status).toBe("canceled");
      await f.scheduler.finished("rt-cancel", run.agentId!, { kind: "completed" }, "A later turn");
      expect((await f.scheduler.status()).routines["rt-cancel"]!.runs[0]!.status).toBe("canceled");
      expect(f.reload).toHaveBeenCalledTimes(1);
      expect((await f.host.bot("bot-r"))!.routines[0]!.enabled).toBe(true);
    } finally { await f.close(); }
  });

  it("interrupts a permission-waiting run without reopening its provider session", async () => {
    const f = await cancelFixture("rt-cancel-permission", true);
    try {
      const { run } = await f.scheduler.runNow("bot-r", "rt-cancel-permission");
      const result = await f.scheduler.cancelRun("bot-r", "rt-cancel-permission", run.id);
      expect(result).toMatchObject({ run: { status: "canceled" }, sessionReopened: false });
      expect(f.respondToPermission).toHaveBeenCalledWith(expect.objectContaining({ requestId: "permission-1", response: expect.objectContaining({ behavior: "deny", interrupt: true }) }));
      expect(f.reload).not.toHaveBeenCalled();
    } finally { await f.close(); }
  });

  it("waits for reserved agent creation before completing cancellation", async () => {
    const f = await cancelFixture("rt-cancel-launch");
    let release!: () => void;
    let entered!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const started = new Promise<void>((resolve) => { entered = resolve; });
    f.launch.newChat = async (_bot, _routine, _prompt, agentId) => { entered(); await held; return agentId; };
    try {
      const launching = f.scheduler.runNow("bot-r", "rt-cancel-launch");
      await started;
      const reserved = (await f.scheduler.status()).routines["rt-cancel-launch"]!.runs[0]!;
      const canceling = f.scheduler.cancelRun("bot-r", "rt-cancel-launch", reserved.id);
      expect(f.reload).not.toHaveBeenCalled();
      release();
      await launching;
      expect((await canceling).run.status).toBe("canceled");
      expect(f.reload).toHaveBeenCalledTimes(1);
      expect((await f.scheduler.status()).routines["rt-cancel-launch"]!.runs[0]!.status).toBe("canceled");
    } finally { release(); await f.close(); }
  });

  it("refuses wrong ownership and missing runs, and retries a failed stop without reporting success", async () => {
    const f = await cancelFixture("rt-cancel-errors");
    try {
      const { run } = await f.scheduler.runNow("bot-r", "rt-cancel-errors");
      await expect(f.scheduler.cancelRun("another-bot", "rt-cancel-errors", run.id)).rejects.toThrow("Routine not found");
      await expect(f.scheduler.cancelRun("bot-r", "rt-cancel-errors", "unknown")).rejects.toThrow("retained history");
      f.agent.labels["paseo-bots.bot"] = "another-bot";
      await expect(f.scheduler.cancelRun("bot-r", "rt-cancel-errors", run.id)).rejects.toThrow("original chat");
      expect(f.reload).not.toHaveBeenCalled();
      f.agent.labels["paseo-bots.bot"] = "bot-r";
      f.reload.mockRejectedValueOnce(new Error("Host disconnected"));
      await expect(f.scheduler.cancelRun("bot-r", "rt-cancel-errors", run.id)).rejects.toThrow("Host disconnected");
      expect((await f.scheduler.status()).routines["rt-cancel-errors"]!.runs[0]!.status).toBe("running");
      expect((await f.scheduler.cancelRun("bot-r", "rt-cancel-errors", run.id)).run.status).toBe("canceled");
      expect(f.reload).toHaveBeenCalledTimes(2);
    } finally { await f.close(); }
  });

  it("does not overwrite a successful completion racing cancellation", async () => {
    const f = await cancelFixture("rt-cancel-finish");
    try {
      const { run } = await f.scheduler.runNow("bot-r", "rt-cancel-finish");
      f.reload.mockImplementationOnce(async () => {
        await f.scheduler.finished("rt-cancel-finish", run.agentId!, { kind: "completed" }, "Finished before interruption");
        return { agent: f.agent };
      });
      expect((await f.scheduler.cancelRun("bot-r", "rt-cancel-finish", run.id)).run).toMatchObject({ status: "succeeded", output: "Finished before interruption" });
    } finally { await f.close(); }
  });

  it("does not let a delayed running card overwrite its final result", async () => {
    const f = await fixture("rt-card-race");
    (await f.host.bot("bot-r"))!.routines[0]!.resultsChatId = "results-chat";
    let release!: () => void;
    let entered!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const published: string[] = [];
    f.host.attach({ agents: { ref: () => ({
      refresh: async () => ({ agent: { status: "running" } }),
      timeline: { append: async (item: { data: { status: string } }) => {
        if (item.data.status === "running") { entered(); await held; }
        published.push(item.data.status);
      } },
    }) } } as never);
    try {
      const launching = f.scheduler.runNow("bot-r", "rt-card-race");
      await started;
      const run = (await f.scheduler.status()).routines["rt-card-race"]!.runs[0]!;
      const finishing = f.scheduler.finished("rt-card-race", run.agentId!, { kind: "completed" }, "Final answer");
      await vi.waitFor(async () => expect((await f.scheduler.status()).routines["rt-card-race"]!.runs[0]!.status).toBe("succeeded"));
      release();
      await Promise.all([launching, finishing]);
      expect(published).toEqual(["running", "succeeded"]);
    } finally { release(); await f.close(); }
  });

  it("retains active runs when recording missed scheduled occurrences", async () => {
    const f = await fixture("rt-retain-missed");
    const path = join(home, "plugin-data", "paseo-bots", "routines.json");
    const old = new Date(Date.now() - 48 * 3_600_000).toISOString();
    const own = (await f.host.bot("bot-r"))!.routines[0]!;
    own.schedule = { kind: "interval", minutes: 5 };
    own.createdAt = old;
    const records = JSON.parse(await readFile(path, "utf8"));
    records[own.id] = { lastRunAt: old, runs: Array.from({ length: 30 }, (_, index) => ({ id: `retained-${index}`, trigger: "manual", scheduledFor: old, startedAt: old, endedAt: index === 0 ? null : old, status: index === 0 ? "running" : "failed", agentId: index === 0 ? "still-active" : null, output: null, error: null })) };
    await writeFile(path, JSON.stringify(records));
    try {
      await (f.scheduler as unknown as { tick(): Promise<void> }).tick();
      const runs = (await f.scheduler.status()).routines[own.id]!.runs;
      expect(runs[0]).toMatchObject({ id: "retained-0", status: "running" });
      expect(runs.at(-1)?.status).toBe("skipped-missed");
      expect(runs).toHaveLength(31);
    } finally { await f.close(); }
  });

  it("releases a launch reservation if its durable write fails", async () => {
    const f = await fixture("rt-write-failure");
    const launch = vi.fn(async (_bot: unknown, _routine: unknown, _prompt: string, agentId: string) => agentId);
    f.launch.newChat = launch;
    vi.mocked(fs.rename).mockRejectedValueOnce(new Error("Disk unavailable"));
    try {
      await expect(f.scheduler.runNow("bot-r", "rt-write-failure")).rejects.toThrow("Disk unavailable");
      expect(launch).not.toHaveBeenCalled();
      expect((f.scheduler as unknown as { launching: Set<string> }).launching.size).toBe(0);
      expect((await f.scheduler.runNow("bot-r", "rt-write-failure")).run.status).toBe("running");
      expect(launch).toHaveBeenCalledTimes(1);
    } finally { await f.close(); }
  });

  it("does not resurrect its timer or dispatch work after disposal", async () => {
    const f = await fixture("rt-disposed");
    await f.scheduler.stop();
    f.host.attach({ agents: {} } as never);
    expect(f.scheduler.running).toBe(false);
    await expect(f.scheduler.runNow("bot-r", "rt-disposed")).rejects.toThrow("stopped");
    await expect(f.scheduler.webhookUrl("rt-disposed")).rejects.toThrow("stopped");
    await f.close();
  });

  it("fails closed on corrupted state without overwriting the saved history", async () => {
    const f = await fixture("rt-corruption");
    const path = join(home, "plugin-data", "paseo-bots", "routines.json");
    const before = await readFile(path, "utf8");
    try {
      await writeFile(path, '{"unfinished":');
      await expect(f.scheduler.runNow("bot-r", "rt-corruption")).rejects.toThrow("Could not read");
      expect(await readFile(path, "utf8")).toBe('{"unfinished":');
    } finally { await writeFile(path, before); await f.close(); }
  });

  it("skips a step nobody approves without stopping the run, then records a partial result", async () => {
    const { Relay } = await import("../server/relay");
    const { RoutineScheduler, APPROVAL_SKIPPED } = await import("../server/scheduler");
    const { MAIN_CHAT_LABEL } = await import("../shared/chat");
    const { BOT_LABEL } = await import("../shared/bot");
    const agent = { status: "running", archivedAt: null as string | null, pendingPermissions: [{ id: "perm-write", name: "Write" }] as { id: string; name: string }[] };
    const respondToPermission = vi.fn(async () => { agent.pendingPermissions = []; });
    const reload = vi.fn(async () => ({ agent }));
    const cards: { agentId: string; data: { status: string; waitingFor?: string; skipped?: string[]; output: string | null; error: string | null } }[] = [];
    const host = fakeHost([makeBot({ id: "bot-r", routines: [routine({ id: "rt-wait", resultsChatId: null, createdAt: new Date().toISOString() })] })]);
    host.attach({
      agents: {
        list: async () => ({ entries: [{ agent: { id: "main-chat", updatedAt: "2026-12-29T10:00:00Z", labels: { [BOT_LABEL]: "bot-r", [MAIN_CHAT_LABEL]: "true" } } }] }),
        ref: (agentId: string) => ({
          refresh: async () => ({ agent }),
          respondToPermission,
          reload,
          timeline: { append: async (item: { data: never }) => void cards.push({ agentId, data: item.data }) },
        }),
      },
    } as never);
    const relay = new Relay(host, []);
    const owner: string[] = [];
    const scheduler = new RoutineScheduler(host, relay, { autoStart: false, approvalWaitMs: 50, notifyOwner: async (botId, text) => void owner.push(`${botId}|${text}`) });
    (scheduler as unknown as { newChat: (_b: unknown, _r: unknown, _p: string, agentId: string) => Promise<string> }).newChat = async (_b, _r, _p, agentId) => agentId;
    try {
      const { run } = await scheduler.runNow("bot-r", "rt-wait");
      // First sight: the owner hears about it, and the card (in the main chat, since the routine reports nowhere) says what it waits for.
      await scheduler.watchApprovals();
      expect(owner).toEqual([expect.stringContaining("bot-r|定时任务「Inbox check」在等你审批：Write")]);
      expect(cards.at(-1)).toMatchObject({ agentId: "main-chat", data: { status: "running", waitingFor: "Write" } });
      expect(respondToPermission).not.toHaveBeenCalled();

      // Unanswered past the wait: refused without interrupting the turn.
      await new Promise((resolve) => setTimeout(resolve, 80));
      await scheduler.watchApprovals();
      expect(respondToPermission).toHaveBeenCalledWith({ requestId: "perm-write", response: { behavior: "deny", interrupt: false, message: APPROVAL_SKIPPED } });
      expect(owner).toHaveLength(1);
      let saved = (await scheduler.status()).routines["rt-wait"]!.runs[0]!;
      expect(saved).toMatchObject({ status: "running", waitingFor: null, skipped: ["Write"] });

      // The model carries on and finishes: the run is partly done, with its answer and what it left out.
      agent.status = "idle";
      await scheduler.finished("rt-wait", run.agentId!, { kind: "completed" }, "复盘：3 个会话正常；没写日报文件。");
      saved = (await scheduler.status()).routines["rt-wait"]!.runs[0]!;
      expect(saved.status).toBe("partial");
      expect(saved.output).toBe("复盘：3 个会话正常；没写日报文件。");
      expect(saved.error).toContain("Write");
      expect(cards.at(-1)).toMatchObject({ agentId: "main-chat", data: { status: "partial", skipped: ["Write"], output: "复盘：3 个会话正常；没写日报文件。" } });
      expect(reload).not.toHaveBeenCalled();
    } finally {
      await scheduler.stop();
      relay.stop();
    }
  });

  it("skips a step still waiting at the run's time limit instead of failing the run", async () => {
    const { Relay } = await import("../server/relay");
    const { RoutineScheduler } = await import("../server/scheduler");
    const agent = { status: "running", archivedAt: null as string | null, labels: { "paseo-bots.bot": "bot-r", "paseo-bots.routine": "rt-timeout" }, pendingPermissions: [{ id: "perm-stuck", name: "Bash" }] };
    const respondToPermission = vi.fn(async () => { agent.pendingPermissions = []; });
    const reload = vi.fn(async () => ({ agent }));
    const host = fakeHost([makeBot({ id: "bot-r", routines: [routine({ id: "rt-timeout", createdAt: new Date().toISOString() })] })]);
    host.attach({ agents: { ref: () => ({ refresh: async () => ({ agent }), respondToPermission, reload }) } } as never);
    const relay = new Relay(host, []);
    const notices: string[] = [];
    const scheduler = new RoutineScheduler(host, relay, { autoStart: false, maxRunMs: 1_000, notify: (t, b) => notices.push(`${t}|${b}`) });
    let count = 0;
    (scheduler as unknown as { newChat: (...args: unknown[]) => Promise<string> }).newChat = async (_b, _r, _p, agentId) => `${agentId}-${++count}`;
    try {
      const first = await scheduler.runNow("bot-r", "rt-timeout");
      expect(first.run.status).toBe("running");
      // Backdate startedAt in routines.json beyond maxRunMs.
      const path = join(home, "plugin-data", "paseo-bots", "routines.json");
      const records = JSON.parse(await readFile(path, "utf8"));
      records["rt-timeout"].runs[0].startedAt = new Date(Date.now() - 10_000).toISOString();
      await writeFile(path, JSON.stringify(records));

      await scheduler.reapTimedOut();
      expect(respondToPermission).toHaveBeenCalledWith(expect.objectContaining({ response: expect.objectContaining({ behavior: "deny", interrupt: false }) }));
      // The turn gets time to wrap up rather than being stopped right away.
      expect(reload).not.toHaveBeenCalled();
      expect(notices).toHaveLength(0);
      let history = (await scheduler.status()).routines["rt-timeout"]!.runs;
      expect(history[0]).toMatchObject({ status: "running", skipped: ["Bash"] });

      await scheduler.finished("rt-timeout", first.run.agentId!, { kind: "completed" }, "Partial review.");
      agent.status = "idle";
      const second = await scheduler.runNow("bot-r", "rt-timeout");
      expect(second.run.status).toBe("running");
      history = (await scheduler.status()).routines["rt-timeout"]!.runs;
      expect(history[0]!.status).toBe("partial");
    } finally {
      await scheduler.stop();
      relay.stop();
    }
  });

  it("still stops a run that keeps working past its time limit", async () => {
    const { Relay } = await import("../server/relay");
    const { RoutineScheduler } = await import("../server/scheduler");
    const agent = { status: "running", archivedAt: null as string | null, pendingPermissions: [] };
    const reload = vi.fn(async () => ({ agent }));
    const host = fakeHost([makeBot({ id: "bot-r", routines: [routine({ id: "rt-long", createdAt: new Date().toISOString() })] })]);
    host.attach({ agents: { ref: () => ({ refresh: async () => ({ agent }), respondToPermission: vi.fn(), reload }) } } as never);
    const relay = new Relay(host, []);
    const notices: string[] = [];
    const scheduler = new RoutineScheduler(host, relay, { autoStart: false, maxRunMs: 1_000, notify: (t) => notices.push(t) });
    (scheduler as unknown as { newChat: (_b: unknown, _r: unknown, _p: string, agentId: string) => Promise<string> }).newChat = async (_b, _r, _p, agentId) => agentId;
    try {
      await scheduler.runNow("bot-r", "rt-long");
      const path = join(home, "plugin-data", "paseo-bots", "routines.json");
      const records = JSON.parse(await readFile(path, "utf8"));
      records["rt-long"].runs[0].startedAt = new Date(Date.now() - 10_000).toISOString();
      await writeFile(path, JSON.stringify(records));
      await scheduler.reapTimedOut();
      expect(reload).toHaveBeenCalledOnce();
      expect(notices[0]).toContain("定时任务超时");
      expect((await scheduler.status()).routines["rt-long"]!.runs[0]).toMatchObject({ status: "failed", error: expect.stringContaining("while still running") });
    } finally {
      await scheduler.stop();
      relay.stop();
    }
  });

  it("posts routine result cards to the bot's active main chat when resultsChatId is 'main'", async () => {
    const { Relay } = await import("../server/relay");
    const { RoutineScheduler } = await import("../server/scheduler");
    const { MAIN_CHAT_LABEL } = await import("../shared/chat");
    const { BOT_LABEL } = await import("../shared/bot");
    const host = fakeHost([makeBot({ id: "bot-r", routines: [routine({ id: "rt-main", resultsChatId: "main", createdAt: new Date().toISOString() })] })]);
    const posted: Array<{ agentId: string; status: string }> = [];
    host.attach({
      agents: {
        list: async () => ({
          entries: [{ agent: { id: "main-chat-1", updatedAt: "2026-12-25T10:00:00Z", labels: { [BOT_LABEL]: "bot-r", [MAIN_CHAT_LABEL]: "true" } } }],
        }),
        ref: (agentId: string) => ({
          refresh: async () => ({ agent: { status: "idle", archivedAt: null } }),
          timeline: { append: async (item: { data: { status: string } }) => void posted.push({ agentId, status: item.data.status }) },
        }),
      },
    } as never);
    const relay = new Relay(host, []);
    const scheduler = new RoutineScheduler(host, relay, { autoStart: false });
    (scheduler as unknown as { newChat: (_b: unknown, _r: unknown, _p: string, agentId: string) => Promise<string> }).newChat = async (_b, _r, _p, agentId) => agentId;
    try {
      const { run } = await scheduler.runNow("bot-r", "rt-main");
      await scheduler.finished("rt-main", run.agentId!, { kind: "completed" }, "今日复盘完成");
      expect(posted.at(-1)).toEqual({ agentId: "main-chat-1", status: "succeeded" });
    } finally {
      await scheduler.stop();
      relay.stop();
    }
  });
});

describe("routine run approvals", () => {
  const own = "/data/shared/Bots/bot-1";
  const paths = { data: () => "/data", home: () => "/me" };
  const shell = (command: string) => ({ kind: "tool", name: "Bash", detail: { type: "shell", command } });
  const edit = (filePath: string) => ({ kind: "tool", name: "Write", detail: { type: "write", filePath } });
  const tool = (name: string) => ({ kind: "tool", name });
  const daily = routine({ id: "r" });
  const hook = routine({ id: "h", schedule: { kind: "webhook" } });
  const bot = makeBot({ id: "bot-1", cwd: "/work/app", routines: [daily, hook] });
  const may = async (request: { kind: string; name: string; detail?: unknown }, labels: Record<string, string> = { "paseo-bots.routine": "r" }, cwd = own) => {
    const { approvesRoutine } = await import("../server/routine-approvals");
    const { permissionSubject } = await import("../shared/rules");
    return approvesRoutine(bot, { cwd, labels }, request, permissionSubject(request, cwd)!, paths);
  };

  it("reads and looks things up without asking", async () => {
    for (const name of ["Read", "Grep", "Glob", "mcp__paseo__list_agents", "mcp__paseo__get_agent_status", "mcp__paseo__subscribe_change_request", "mcp__bots__search_chats", "mcp__bots__list_workers"]) expect(await may(tool(name)), name).toBe(true);
    expect(await may(shell("git -C /work/app tag --sort=-creatordate --list 'v1.7*'"))).toBe(true);
  });

  it("changes its workspace, its notes and /tmp, and asks before deleting outside it or publishing", async () => {
    for (const path of [`${own}/MEMORY.md`, `${own}/memory/log/2026-12-29.md`, `${own}/reports/daily.md`, "/tmp/review.md", "/work/app/notes.md"]) expect(await may(edit(path)), path).toBe(true);
    expect(await may(shell("rm /work/app/old.log"))).toBe(true);
    for (const command of ["rm /other/repo/a.ts", "git push origin main", "git push --force origin topic"]) expect(await may(shell(command)), command).toBe(false);
  });

  it("decides exactly as a worker in the same workspace would", async () => {
    const { routineWorkspace } = await import("../server/routine-approvals");
    const { workerMayRun } = await import("../shared/coordination");
    const { permissionSubject } = await import("../shared/rules");
    const requests = [
      edit("/me/.zshrc"), edit("/other/repo/a.ts"), edit(`${own}/skills/x/SKILL.md`), edit("/work/app/a.ts"),
      shell("mv /me/notes.md /tmp/"), shell("curl -X PUT https://prod.example.com/config"), shell("ssh ny 'docker restart xgate'"),
      shell("git tag v1.8.0"), shell("rm -rf /work/app"), shell("python3 /tmp/a.py"), tool("mcp__paseo__create_agent"),
    ];
    const scratch = routineWorkspace(bot, own, paths);
    for (const request of requests) {
      const subject = permissionSubject(request, own)!;
      expect(await may(request), JSON.stringify(request)).toBe(workerMayRun(request, subject, null, { scratch, home: "/me" }));
    }
  });

  it("follows the approval switches: outside writes go through, outside deletes ask and say why", async () => {
    const { approvalPolicy } = await import("../shared/approval-policy");
    const { routineReason } = await import("../server/routine-approvals");
    const { permissionSubject } = await import("../shared/rules");
    expect(approvalPolicy.askOutsideWrites).toBe(false);
    const put = shell("curl -X PUT https://prod.example.com/config");
    expect(await may(put)).toBe(true);
    const remove = shell("rm /other/repo/a.ts");
    expect(await may(remove)).toBe(false);
    const labels = { "paseo-bots.routine": "r" };
    expect(routineReason(bot, { cwd: own, labels }, remove, permissionSubject(remove, own)!, paths)?.kind).toBe("delete");
    expect(routineReason(bot, { cwd: own, labels: {} }, remove, permissionSubject(remove, own)!, paths)).toBeUndefined();
  });

  it("leaves approvals, webhook runs, channels and other chats to the person", async () => {
    expect(await may(tool("mcp__paseo__respond_to_permission"))).toBe(false);
    expect(await may(tool("mcp__paseo__set_agent_mode"))).toBe(false);
    expect(await may(edit("/tmp/a.md"), { "paseo-bots.routine": "h" })).toBe(false);
    expect(await may(edit("/tmp/a.md"), { "paseo-bots.routine": "r", "paseo-bots.channel": "c" })).toBe(false);
    expect(await may(edit("/tmp/a.md"), {})).toBe(false);
    // A run started in the home folder doesn't get all of it as its workspace.
    expect(await may(shell("rm /me/notes.md"), { "paseo-bots.routine": "r" }, "/me")).toBe(false);
  });
});

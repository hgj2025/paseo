import { describe, expect, it, vi } from "vitest";
import { PermissionWatchdog } from "../server/permission-watchdog";
import { BOT_LABEL } from "../shared/bot";
import { fakeHost, makeBot } from "./helpers";

describe("permission watchdog", () => {
  it("notifies once on arrival and sends one overdue reminder after the threshold", async () => {
    let clock = 1_000_000;
    const host = fakeHost([makeBot({ id: "lead", name: "总管", modeId: "default" })]);
    vi.spyOn(host, "chatOf").mockResolvedValue({ botId: "lead", title: "总管 · 工作台", routineId: null, labels: { [BOT_LABEL]: "lead" } });

    const desktop = vi.fn();
    const channel = vi.fn(async (_botId: string, _text: string, _key: string) => {});
    const watchdog = new PermissionWatchdog(host, { desktop, channel }, () => clock, 10 * 60_000);

    await watchdog.onPermission({ agent: { id: "a1", title: "总管 · 工作台" }, request: { id: "p1", name: "Read" } });
    await watchdog.onPermission({ agent: { id: "a1", title: "总管 · 工作台" }, request: { id: "p1", name: "Read" } });
    expect(desktop).toHaveBeenCalledTimes(1);
    expect(desktop.mock.calls[0]![0]).toBe("Bot 等待审批 · 总管");
    expect(channel).not.toHaveBeenCalled();

    const entries = [
      {
        agent: {
          id: "a1",
          title: "总管 · 工作台",
          labels: { [BOT_LABEL]: "lead" },
          updatedAt: new Date(clock).toISOString(),
          pendingPermissions: [{ id: "p1", name: "Read" }],
        },
      },
    ];
    const paseo = { agents: { list: vi.fn(async () => ({ entries })) } } as never;

    // 5 minutes later: still under threshold.
    clock += 5 * 60_000;
    expect(await watchdog.check(paseo)).toEqual([]);
    expect(channel).not.toHaveBeenCalled();

    // 10 minutes after first seen: overdue reminder fires once on desktop + channel.
    clock += 5 * 60_000;
    expect(await watchdog.check(paseo)).toEqual(["p1"]);
    expect(desktop).toHaveBeenCalledTimes(2);
    expect(channel).toHaveBeenCalledTimes(1);
    expect(channel.mock.calls[0]![0]).toBe("lead");
    expect(channel.mock.calls[0]![1]).toContain("总管「总管 · 工作台」");
    expect(channel.mock.calls[0]![1]).toContain("Read");

    // Repeating check while still pending must not spam.
    clock += 5 * 60_000;
    expect(await watchdog.check(paseo)).toEqual([]);
    expect(channel).toHaveBeenCalledTimes(1);

    // Once resolved, tracking clears cleanly.
    entries[0]!.agent.pendingPermissions = [];
    expect(await watchdog.check(paseo)).toEqual([]);
  });
});

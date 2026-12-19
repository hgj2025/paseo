import { describe, expect, it, vi } from "vitest";
import { restoreBotModes } from "../server/mode-guard";
import { BOT_LABEL } from "../shared/bot";
import { fakeHost, makeBot } from "./helpers";

describe("bot chat modes", () => {
  it("puts bot chats switched to a mode that doesn't ask back on their bot's mode, and leaves the rest", async () => {
    const host = fakeHost([makeBot({ id: "lead", modeId: "default" }), makeBot({ id: "free", modeId: "bypassPermissions" })]);
    const entries = [
      { agent: { id: "a", title: "工作台", currentModeId: "bypassPermissions", labels: { [BOT_LABEL]: "lead" } } },
      { agent: { id: "b", currentModeId: "default", labels: { [BOT_LABEL]: "lead" } } },
      { agent: { id: "c", currentModeId: "bypassPermissions", labels: { [BOT_LABEL]: "free" } } },
      { agent: { id: "d", currentModeId: "bypassPermissions", labels: {} } },
    ];
    const paseo = { agents: { list: async () => ({ entries }) } } as never;
    const setMode = vi.fn(async () => {});
    expect(await restoreBotModes(host, paseo, setMode)).toEqual(["工作台"]);
    expect(setMode).toHaveBeenCalledExactlyOnceWith("a", "default");
  });
});

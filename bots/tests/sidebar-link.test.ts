import { afterEach, describe, expect, it } from "vitest";
import { currentOpenBot, publishOpenBot } from "../client/sidebar-link";

const first = {};
const second = {};
afterEach(() => { publishOpenBot(first, null); publishOpenBot(second, null); });

describe("the bot the sidebar highlights", () => {
  it("survives the previous screen closing after the next one opened", () => {
    publishOpenBot(first, { botId: "a", home: false });
    publishOpenBot(second, { botId: "b", home: true });
    publishOpenBot(first, null);
    expect(currentOpenBot()).toEqual({ botId: "b", home: true });
    publishOpenBot(second, null);
    expect(currentOpenBot()).toBeNull();
  });
});

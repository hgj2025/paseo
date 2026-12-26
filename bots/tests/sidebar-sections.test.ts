import { describe, expect, it } from "vitest";
import { MAIN_CHAT_LABEL } from "../shared/chat";
import { chatKind, findMainChat, isMainChat, relativeTime, sectionChats, sidebarChats, sidebarTitle } from "../shared/sidebar";

const chat = (id: string, patch: Record<string, unknown> = {}) => ({ id, status: "idle", labels: {}, title: id, updatedAt: "2026-12-16T00:00:00Z", ...patch });

describe("sidebar sections", () => {
  it("puts what needs the user first, shows a routine once, and folds system chats away", () => {
    const sections = sectionChats(
      [
        chat("plain"),
        chat("perm", { pendingPermissions: [{}], labels: { "paseo-bots.channel": "c" } }),
        chat("broken", { status: "error" }),
        chat("follow", { title: "跟进 · 发布群", labels: { "paseo-bots.channel": "c" } }),
        chat("inbox", { title: "飞书信息", labels: { "paseo-bots.channel": "c" } }),
        chat("run-old", { labels: { "paseo-bots.routine": "r1" }, updatedAt: "2026-12-15T00:00:00Z" }),
        chat("run-new", { labels: { "paseo-bots.routine": "r1" }, updatedAt: "2026-12-16T09:00:00Z" }),
        chat("run-gone", { labels: { "paseo-bots.routine": "deleted" } }),
        chat("steward", { labels: { "paseo-bots.steward": "s" } }),
      ],
      new Set(["r1"]),
    );
    const ids = (key: keyof typeof sections) => sections[key].map((entry) => entry.id);
    expect(ids("needs")).toEqual(["perm", "broken"]);
    expect(ids("followups")).toEqual(["follow"]);
    expect(ids("channels")).toEqual(["inbox"]);
    expect(ids("chats")).toEqual(["plain"]);
    expect(ids("routines")).toEqual(["run-new"]);
    expect(ids("system")).toEqual(["run-gone", "steward"]);
  });

  it("shortens follow-up titles made of member names", () => {
    expect(sidebarTitle("跟进 · 赵六, 钱七, 张三")).toBe("跟进 · 赵六、钱七 等 3 人");
    expect(sidebarTitle("跟进 · 发布群")).toBe("跟进 · 发布群");
    expect(sidebarTitle("每日复盘")).toBe("每日复盘");
  });

  it("lists what needs the user first, then recent work, keeping system chats out of the sidebar", () => {
    const at = (h: number) => `2026-12-16T${String(h).padStart(2, "0")}:00:00Z`;
    const listed = sidebarChats(
      [
        chat("old", { activityAt: at(1) }),
        chat("new", { activityAt: at(9) }),
        chat("perm", { pendingPermissions: [{}], activityAt: at(0) }),
        chat("steward", { labels: { "paseo-bots.steward": "s" }, activityAt: at(10) }),
        chat("run", { labels: { "paseo-bots.routine": "r1" }, activityAt: at(5) }),
      ],
      new Set(["r1"]),
    );
    expect(listed.map((entry) => entry.id)).toEqual(["perm", "new", "run", "old"]);
    expect(chatKind(chat("f", { title: "跟进 · 群", labels: { "paseo-bots.channel": "c" } }), new Set())).toBe("followups");
    expect(chatKind(chat("r", { labels: { "paseo-bots.routine": "gone" } }), new Set())).toBe("system");
  });

  it("says how long ago in Chinese", () => {
    const now = Date.parse("2026-12-16T12:00:00Z");
    expect(relativeTime("2026-12-16T11:59:30Z", now)).toBe("刚刚");
    expect(relativeTime("2026-12-16T11:55:00Z", now)).toBe("5 分钟");
    expect(relativeTime("2026-12-16T09:00:00Z", now)).toBe("3 小时");
    expect(relativeTime("2026-12-14T12:00:00Z", now)).toBe("2 天");
  });

  it("finds the newest active main chat and ignores archived ones", () => {
    const oldMain = chat("m1", { labels: { [MAIN_CHAT_LABEL]: "true" }, updatedAt: "2026-12-15T00:00:00Z" });
    const archivedMain = chat("m2", { labels: { [MAIN_CHAT_LABEL]: "true" }, updatedAt: "2026-12-17T00:00:00Z", archivedAt: "2026-12-17T01:00:00Z" });
    const activeMain = chat("m3", { labels: { [MAIN_CHAT_LABEL]: "true" }, updatedAt: "2026-12-16T00:00:00Z" });
    expect(isMainChat(activeMain)).toBe(true);
    expect(isMainChat(chat("plain"))).toBe(false);
    expect(findMainChat([oldMain, archivedMain, activeMain, chat("plain")])?.id).toBe("m3");
    expect(findMainChat([archivedMain, chat("plain")])).toBeNull();
  });
});

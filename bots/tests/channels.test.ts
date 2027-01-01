import { type ChildProcess, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ChannelService, ChannelStore } from "../server/channels";
import { BOT_LABEL } from "../shared/bot";
import { CHANNEL_LABEL, channelInstructions, fillArgv, inboundText, incomingText, matchRoute, parseInbound, resolveTransport, RouteSchema, routesPrompt } from "../shared/channels";
import { fakeHost, makeBot } from "./helpers";

let temporary: string;
beforeAll(async () => { temporary = await mkdtemp(join(tmpdir(), "paseo-bots-channels-")); });
afterAll(async () => { await rm(temporary, { recursive: true, force: true }); });

describe("channel commands", () => {
  it("reads Feishu messages and fills reply arguments as whole values", () => {
    const feishu = resolveTransport({ kind: "feishu" });
    const line = JSON.stringify({ message_id: "om_1", chat_id: "oc_1", sender_id: "ou_me", content: " Fix the login bug ", type: "im.message.receive_v1" });
    expect(parseInbound(line, feishu.fields)).toEqual({ id: "om_1", thread: "oc_1", sender: "ou_me", text: "Fix the login bug", kind: "command" });
    expect(parseInbound("not json", feishu.fields)).toBeNull();
    expect(parseInbound(JSON.stringify({ message_id: "om_2", chat_id: "oc_1", sender_id: "ou_me", content: "" }), feishu.fields)).toBeNull();
    const argv = fillArgv(feishu.reply, { messageId: "om_1", text: "--as user; rm -rf /", key: "k" });
    expect(argv).toContain("--as user; rm -rf /");
    expect(argv[argv.indexOf("--markdown") + 1]).toBe("--as user; rm -rf /");
    expect(() => fillArgv(["x", "{{nope}}"], {})).toThrow("{{nope}}");
  });

  it("keeps messages to what was written and gives the rules once, in the system prompt", () => {
    const channel = { name: "Feishu", repos: [{ name: "paseo", path: "/code/paseo" }], instructions: "Plan first.", observe: true };
    expect(inboundText("hi")).toBe("hi");
    expect(incomingText({ text: "测试下", senderName: "小明", chatName: "小明", sender: "u" })).toBe("【小明 · 私聊】\n测试下");
    expect(incomingText({ text: "看下", senderName: "王五", chatName: "发布群", sender: "u" })).toBe("【王五 · 发布群】\n看下");
    const rules = channelInstructions(channel);
    expect(rules).toContain("- paseo: /code/paseo");
    expect(rules).toContain("Plan first.");
    expect(rules).toContain("Nothing you write in this chat is sent to that person");
    expect(rules).toContain("don't run a command or tool for it");
    expect(channelInstructions({ ...channel, observe: false })).not.toContain("another person wrote");
  });
});

async function fixture(name: string) {
  const directory = join(temporary, name);
  const host = fakeHost([makeBot({ id: "lead", name: "Lead", modeId: "default" })]);
  const agents: Record<string, { labels?: Record<string, string>; status?: string; archivedAt?: string | null; pendingPermissions?: unknown[]; currentModeId?: string | null }> = {};
  const send = vi.fn(async (_id: string, _text: string, _options?: unknown) => {});
  const replyText = { value: "Here is the answer.", turnId: "t1" };
  const paseo = { agents: { ref: (id: string) => ({
    refresh: async () => (agents[id] ? { agent: { id, labels: {}, pendingPermissions: [], ...agents[id] } } : null),
    send: (text: string, options?: unknown) => send(id, text, options),
    timeline: { refetch: async () => ({ entries: [{ turnId: replyText.turnId, item: { type: "assistant_message", text: replyText.value } }] }) },
  }) } } as never;
  host.attach(paseo);
  const store = new ChannelStore(() => join(directory, "channels.json"));
  const startChat = vi.fn(async (_bot: unknown, input: { agentId: string; labels: Record<string, string>; prompt: string; instructions: string; title?: string }) => {
    agents[input.agentId] = { labels: { [BOT_LABEL]: "lead", ...input.labels }, status: "running" };
    return input.agentId;
  });
  const replies = vi.fn(async (_argv: string[], _env: Record<string, string>) => {});
  const stdout = new PassThrough();
  const child = Object.assign(new EventEmitter(), { stdout, stderr: new PassThrough(), kill: vi.fn() });
  const service = new ChannelService(host, store, startChat as never, join(directory, "data"), replies, undefined, undefined, () => child as never);
  const channel = await store.save({ name: "Feishu", botId: "lead", transport: { kind: "feishu" }, allowSenders: ["ou_me"], repos: [], instructions: "", enabled: true });
  const message = (id: string, text: string, sender = "ou_me") => ({ id, thread: "oc_1", sender, text, kind: "command" as const });
  return { host, agents, send, replies, replyText, paseo, store, startChat, service, channel, message, stdout };
}

describe("channel conversations", () => {
  it("starts one chat per conversation and ignores repeats and other senders", async () => {
    const f = await fixture("start");
    await Promise.all([f.service.receive(f.channel.id, f.message("om_1", "Why is CI red?")), f.service.receive(f.channel.id, f.message("om_1", "Why is CI red?"))]);
    await f.service.receive(f.channel.id, f.message("om_x", "Do something", "ou_stranger"));
    expect(f.startChat).toHaveBeenCalledOnce();
    const input = f.startChat.mock.calls[0]![1];
    expect(input.labels).toEqual({ [CHANNEL_LABEL]: f.channel.id });
    expect(input.prompt).toBe("Why is CI red?");
    expect(input.instructions).toContain("## Feishu");
    expect(f.send).not.toHaveBeenCalled();
    await f.service.stop();
  });

  it("holds follow-ups while the bot works, replies once per turn, then delivers the next message", async () => {
    const f = await fixture("follow");
    await f.service.receive(f.channel.id, f.message("om_1", "Why is CI red?"));
    const chatId = f.startChat.mock.calls[0]![1].agentId;
    await f.service.receive(f.channel.id, f.message("om_2", "Also check the lint job"));
    expect(f.send).not.toHaveBeenCalled();

    f.agents[chatId]!.status = "idle";
    const turn = { agent: { id: chatId }, turnId: "t1", outcome: { kind: "completed" } };
    await f.service.onTurn(turn, f.paseo);
    await f.service.onTurn(turn, f.paseo);
    expect(f.replies).toHaveBeenCalledOnce();
    const argv = f.replies.mock.calls[0]![0];
    expect(argv.slice(0, 3)).toEqual(["lark-cli", "im", "+messages-reply"]);
    expect(argv[argv.indexOf("--message-id") + 1]).toBe("om_1");
    expect(argv[argv.indexOf("--markdown") + 1]).toBe("Here is the answer.");
    expect(f.send).toHaveBeenCalledOnce();
    expect(f.send.mock.calls[0]![0]).toBe(chatId);
    expect(f.send.mock.calls[0]![1]).toBe("Also check the lint job");
    expect(f.send.mock.calls[0]![2]).toEqual({ messageId: expect.stringMatching(/^bots-channel-/), activeTurnBehavior: "steer" });
    await f.service.stop();
  });

  it("stays quiet on [no-reply] and retries a failed reply without duplicating it", async () => {
    const f = await fixture("quiet");
    await f.service.receive(f.channel.id, f.message("om_1", "status?"));
    const chatId = f.startChat.mock.calls[0]![1].agentId;
    f.agents[chatId]!.status = "idle";
    f.replyText.value = "[no-reply] nothing new";
    await f.service.onTurn({ agent: { id: chatId }, turnId: "t1", outcome: { kind: "completed" } }, f.paseo);
    expect(f.replies).not.toHaveBeenCalled();

    f.replyText.value = "Done.";
    f.replyText.turnId = "t2";
    f.replies.mockRejectedValueOnce(new Error("network"));
    await expect(f.service.onTurn({ agent: { id: chatId }, turnId: "t2", outcome: { kind: "completed" } }, f.paseo)).rejects.toThrow("network");
    await f.service.retry();
    await f.service.retry();
    expect(f.replies).toHaveBeenCalledTimes(2);
    expect(f.replies.mock.calls[1]![0]).toEqual(f.replies.mock.calls[0]![0]);
    await f.service.stop();
  });

  it("tells the conversation when the bot waits for approval, once per request", async () => {
    const f = await fixture("permission");
    await f.service.receive(f.channel.id, f.message("om_1", "fix it"));
    const chatId = f.startChat.mock.calls[0]![1].agentId;
    const event = { agent: { id: chatId }, request: { id: "p1", title: "Run git push" } };
    await f.service.onPermission(event);
    await f.service.onPermission(event);
    expect(f.replies).toHaveBeenCalledOnce();
    expect(f.replies.mock.calls[0]![0]).toContain("Waiting for your approval in Paseo: Run git push.");
    await f.service.stop();
  });

  it("starts a listener for enabled channels of a bot that asks before acting", async () => {
    const f = await fixture("listen");
    await f.service.sync();
    expect(f.service.statusOf(f.channel.id).running).toBe(true);
    f.stdout.write(`${JSON.stringify({ message_id: "om_9", chat_id: "oc_1", sender_id: "ou_me", content: "hello" })}\n`);
    await vi.waitFor(() => expect(f.startChat).toHaveBeenCalledOnce());
    await f.service.stop();

    const blocked = await fixture("blocked");
    (await blocked.host.values())!.bots[0]!.modeId = "bypassPermissions";
    await blocked.service.sync();
    expect(blocked.service.statusOf(blocked.channel.id)).toMatchObject({ running: false, error: expect.stringContaining("doesn't ask") });
    await blocked.service.stop();
  });

  it("reports what others send the owner into the owner's conversation, and never answers them in place", async () => {
    const f = await fixture("observe");
    await f.store.save({ ...f.channel, observe: true, transport: { kind: "command", inbound: ["bridge", "listen"], fields: { id: "message_id", thread: "chat_id", sender: "sender_id", text: "text", kind: "kind", senderName: "sender_name", chatName: "chat_name" }, reply: ["bridge", "send", "--chat", "{{thread}}", "--text", "{{text}}", "--key", "{{key}}"] } });
    const incoming = { id: "m_x", thread: "oc_colleague", sender: "ou_colleague", senderName: "Alice", chatName: "Alice", text: "Can you review my PR today?", kind: "incoming" as const };

    // Before the owner has written anything, others' messages open an inbox chat in Bots that sends nothing out.
    await f.service.receive(f.channel.id, incoming);
    expect(f.startChat).toHaveBeenCalledOnce();
    const inbox = f.startChat.mock.calls[0]![1];
    expect(inbox.prompt).toMatch(/^【Alice · 私聊 · #[a-f0-9]{8}】\nCan you review my PR today\?$/);
    expect(inbox.instructions).toContain("Nothing you write in this chat is sent to that person");
    f.agents[inbox.agentId]!.status = "idle";
    await f.service.onTurn({ agent: { id: inbox.agentId }, turnId: "t1", outcome: { kind: "completed" } }, f.paseo);
    expect(f.replies).not.toHaveBeenCalled();

    // Once the owner writes, replies go back to the owner's chat, and later incoming messages are reported there.
    await f.service.receive(f.channel.id, f.message("om_1", "Watch my inbox"));
    const chatId = f.startChat.mock.calls[1]![1].agentId;
    f.agents[chatId]!.status = "idle";
    await f.service.onTurn({ agent: { id: chatId }, turnId: "t1", outcome: { kind: "completed" } }, f.paseo);
    expect(f.replies.mock.calls[0]![0]).toEqual(["bridge", "send", "--chat", "oc_1", "--text", "Here is the answer.", "--key", expect.any(String)]);
    await f.service.receive(f.channel.id, { ...incoming, id: "m_y", text: "Also, lunch?" });
    expect(f.send).toHaveBeenCalledOnce();
    expect(f.send.mock.calls[0]![0]).toBe(chatId);
    expect(f.send.mock.calls[0]![1]).toContain("Also, lunch?");
    expect(f.replies.mock.calls.flat(2)).not.toContain("oc_colleague");
    await f.service.stop();
  });

  it("drops what others send unless the channel observes them", async () => {
    const f = await fixture("no-observe");
    await f.service.receive(f.channel.id, f.message("om_1", "hi"));
    await f.service.receive(f.channel.id, { id: "m_x", thread: "oc_c", sender: "ou_c", text: "hello", kind: "incoming" });
    const chatId = f.startChat.mock.calls[0]![1].agentId;
    f.agents[chatId]!.status = "idle";
    await f.service.onTurn({ agent: { id: chatId }, turnId: "t1", outcome: { kind: "completed" } }, f.paseo);
    expect(f.send).not.toHaveBeenCalled();
    await f.service.stop();
  });
});

/** A channel whose listener is a program in the test's own folder, started for real. */
async function commandListener(name: string) {
  const f = await fixture(name);
  const folder = join(temporary, name, "bin");
  await mkdir(folder, { recursive: true });
  const program = join(folder, "listener");
  const fields = { id: "id", thread: "thread", sender: "sender", text: "text" };
  await f.store.save({ id: f.channel.id, name: "Command", botId: "lead", transport: { kind: "command", inbound: [program], fields, reply: [program] }, allowSenders: ["ou_me"], repos: [], instructions: "", enabled: true });
  const children: ChildProcess[] = [];
  const closes: Promise<void>[] = [];
  const service = new ChannelService(f.host, f.store, f.startChat as never, join(temporary, name, "data-real"), f.replies, undefined, undefined, ([command, ...args], env) => {
    const child = spawn(command!, args, { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, ...env } });
    children.push(child);
    closes.push(new Promise((resolve) => child.once("close", () => resolve())));
    return child;
  });
  const closed = (index: number) => closes[index]!;
  const install = async (script: string) => { await writeFile(program, `#!/bin/sh\n${script}\n`); await chmod(program, 0o755); };
  return { ...f, service, program, children, closed, install };
}

describe("listener process", () => {
  // Only timers are faked; the listener processes are real.
  beforeEach(() => { vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }); });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  it("reports a listener that can't start, retries once on the backoff, and listens again once it exists", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    const f = await commandListener("missing-program");
    await f.service.sync();
    expect(f.children).toHaveLength(1);
    await f.closed(0);
    await vi.waitFor(() => expect(f.service.statusOf(f.channel.id)).toMatchObject({ running: false, error: expect.stringContaining("ENOENT") }));
    expect(f.service.statusOf(f.channel.id).error).toContain(f.program);
    expect(errors.mock.calls.some((call) => String(call[0]).includes("ENOENT"))).toBe(true);
    expect(vi.getTimerCount()).toBe(1);

    await f.install(`printf '%s\\n' '{"id":"om_back","thread":"oc_1","sender":"ou_me","text":"back again"}'\nexec cat`);
    vi.advanceTimersByTime(4_999);
    expect(f.children).toHaveLength(1);
    vi.advanceTimersByTime(1);
    await vi.waitFor(() => expect(f.children).toHaveLength(2));
    await vi.waitFor(() => expect(f.startChat).toHaveBeenCalledOnce());
    expect(f.startChat.mock.calls[0]![1].prompt).toBe("back again");
    expect(f.service.statusOf(f.channel.id)).toMatchObject({ running: true, error: null });
    expect(vi.getTimerCount()).toBe(0);
    await f.service.stop();
    await f.closed(1);
  });

  it("keeps the backoff for a listener that exits after starting", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    const f = await commandListener("exiting-program");
    await f.install("echo 'listener broke' >&2\nexit 3");
    await f.service.sync();
    await f.closed(0);
    await vi.waitFor(() => expect(f.service.statusOf(f.channel.id)).toEqual(expect.objectContaining({ running: false, error: "listener broke" })));
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(5_000);
    await vi.waitFor(() => expect(f.children).toHaveLength(2));
    await f.closed(1);
    await vi.waitFor(() => expect(vi.getTimerCount()).toBe(1));
    vi.advanceTimersByTime(9_999);
    expect(f.children).toHaveLength(2);
    await f.service.stop();
  });

  it("drops a scheduled retry once the channel is turned off", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    const f = await commandListener("disabled-retry");
    await f.service.sync();
    await f.closed(0);
    await vi.waitFor(() => expect(f.service.statusOf(f.channel.id).running).toBe(false));
    expect(vi.getTimerCount()).toBe(1);
    const channel = (await f.store.get(f.channel.id))!;
    await f.store.save({ id: channel.id, name: channel.name, botId: channel.botId, transport: channel.transport, allowSenders: channel.allowSenders, repos: channel.repos, instructions: channel.instructions, enabled: false });
    await f.install("exec cat");
    await f.service.sync();
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(60_000);
    await new Promise((resolve) => setImmediate(resolve));
    expect(f.children).toHaveLength(1);
    await f.service.stop();
  });

  it("drops a scheduled retry once the plugin stops", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    const f = await commandListener("stopped-retry");
    await f.install("exit 1");
    await f.service.sync();
    await f.closed(0);
    await vi.waitFor(() => expect(f.service.statusOf(f.channel.id).running).toBe(false));
    expect(vi.getTimerCount()).toBe(1);
    await f.service.stop();
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(60_000);
    await new Promise((resolve) => setImmediate(resolve));
    expect(f.children).toHaveLength(1);
  });
});

const route =(patch: Record<string, unknown>) => RouteSchema.parse({ id: String(patch.name), enabled: true, action: "report", ...patch });

describe("routing rules", () => {
  const greeting = route({ name: "打招呼", keywords: ["你好", "在吗"], maxLength: 8, action: "reply", reply: "在的～" });
  const mock = route({ name: "Mock", intent: "问 Mock 平台的问题", action: "bot", botId: "mocker" });
  const boss = route({ name: "老板", senders: ["王总"], action: "report" });

  it("matches fixed conditions in code, first rule wins, and leaves intent rules to the bot", () => {
    const msg = (text: string, senderName = "小明") => ({ text, sender: "u1", senderName, thread: "c1" });
    expect(matchRoute([greeting, boss], msg("你好"))?.name).toBe("打招呼");
    expect(matchRoute([greeting, boss], msg("你好，帮我看下 mock 造数为什么失败"))).toBeNull();
    expect(matchRoute([greeting, boss], msg("你好", "王总"))?.name).toBe("打招呼");
    expect(matchRoute([boss, greeting], msg("你好", "王总"))?.name).toBe("老板");
    expect(matchRoute([mock], msg("mock 怎么配"))).toBeNull();
    expect(matchRoute([{ ...greeting, enabled: false }], msg("你好"))).toBeNull();
    const prompt = routesPrompt([greeting, mock], (id) => (id === "mocker" ? "Mock 助手" : null));
    expect(prompt).toContain('"Mock": 问 Mock 平台的问题 → ask the bot Mock 助手 (ask_bot)');
    expect(prompt).not.toContain("打招呼");
  });

  async function routed(name: string, routes: unknown[]) {
    const f = await fixture(name);
    await f.store.save({ ...f.channel, observe: true, routes: routes as never, transport: { kind: "command", inbound: ["b"], fields: { id: "message_id", thread: "chat_id", sender: "sender_id", text: "text", kind: "kind", senderName: "sender_name", chatName: "chat_name" }, reply: ["b", "send", "--chat", "{{thread}}", "--text", "{{text}}", "--key", "{{key}}"] } });
    const from = (id: string, text: string) => ({ id, thread: "oc_xiaoming", sender: "u_qy", senderName: "小明", chatName: "小明", text, kind: "incoming" as const });
    return { ...f, from };
  }

  it("keeps a fixed reply as a draft until it's approved, without waking the bot", async () => {
    const f = await routed("draft", [greeting]);
    await f.service.receive(f.channel.id, f.from("m1", "你好"));
    expect(f.startChat).not.toHaveBeenCalled();
    expect(f.replies).not.toHaveBeenCalled();
    const [draft] = await f.service.drafts(f.channel.id);
    expect(draft).toMatchObject({ to: "小明", text: "在的～", state: "pending", route: "打招呼", chat: "oc_xiaoming" });
    const sent = await f.service.sendDraft(f.channel.id, draft!.id, false, "在的，稍等～");
    expect(sent.state).toBe("sent");
    expect(f.replies.mock.calls[0]![0]).toEqual(["b", "send", "--chat", "oc_xiaoming", "--text", "在的，稍等～", "--key", expect.any(String)]);
    await f.service.sendDraft(f.channel.id, draft!.id);
    expect(f.replies).toHaveBeenCalledOnce();
    await f.service.stop();
  });

  it("auto-sends only under a rule that allows it, once per chat in the window", async () => {
    const f = await routed("auto", [{ ...greeting, autoSend: true }]);
    await f.service.receive(f.channel.id, f.from("m1", "你好"));
    await f.service.receive(f.channel.id, f.from("m2", "在吗"));
    expect(f.replies).toHaveBeenCalledOnce();
    const drafts = await f.service.drafts(f.channel.id);
    expect(drafts.map((draft) => draft.state).sort()).toEqual(["pending", "sent"]);
    await f.service.stop();
  });

  it("drops ignored messages and hands bot rules over tagged with the rule", async () => {
    const f = await routed("bot", [route({ name: "噪音", senders: ["小明"], keywords: ["广告"], action: "ignore" }), route({ name: "问答", senders: ["小明"], action: "bot" })]);
    await f.service.receive(f.channel.id, f.from("m1", "广告：买一送一"));
    expect(f.startChat).not.toHaveBeenCalled();
    await f.service.receive(f.channel.id, f.from("m2", "mock 怎么配"));
    expect(f.startChat).toHaveBeenCalledOnce();
    expect(f.startChat.mock.calls[0]![1].prompt).toMatch(/^【小明 · 私聊 · #[a-f0-9]{8} · 规则:问答】\nmock 怎么配$/);
    await f.service.stop();
  });

  it("lets a channel chat draft answers only to messages that came in", async () => {
    const f = await routed("tool", []);
    await f.service.receive(f.channel.id, f.from("m1", "这个接口怎么 mock"));
    const chatId = f.startChat.mock.calls[0]![1].agentId;
    const ref = /#([a-f0-9]{8})/.exec(f.startChat.mock.calls[0]![1].prompt)![1]!;
    vi.spyOn(f.host, "chatOf").mockResolvedValue({ botId: "lead", title: null, routineId: null, labels: { [CHANNEL_LABEL]: f.channel.id } });
    f.agents[chatId]!.status = "idle";
    await f.service.onTurn({ agent: { id: chatId }, turnId: "t1", outcome: { kind: "completed" } }, f.paseo);
    const draft = await f.service.draftReply(chatId, `#${ref}`, "用 mockctl 配一条 RPC 规则即可", null);
    expect(draft).toMatchObject({ state: "pending", to: "小明", chat: "oc_xiaoming" });
    expect(f.replies).not.toHaveBeenCalled();
    await expect(f.service.draftReply(chatId, "#deadbeef", "x", null)).rejects.toThrow("No incoming message");
    await expect(f.service.draftReply(chatId, `#${ref}`, "x", "没有这条规则")).rejects.toThrow("No enabled rule");
    await f.service.stop();
  });

  it("holds messages for a conversation switched to a mode that doesn't ask", async () => {
    const f = await fixture("mode");
    await f.service.receive(f.channel.id, f.message("om_1", "first"));
    const chatId = f.startChat.mock.calls[0]![1].agentId;
    f.agents[chatId] = { ...f.agents[chatId], status: "idle", currentModeId: "bypassPermissions" };
    await f.service.receive(f.channel.id, f.message("om_2", "second"));
    expect(f.send).not.toHaveBeenCalled();
    f.agents[chatId]!.currentModeId = "default";
    await f.service.retry();
    expect(f.send).toHaveBeenCalledOnce();
    await f.service.stop();
  });

  it("keeps a /ai follow-up from a group in its own chat, never answers in the group, and notifies the user", async () => {
    const f = await fixture("followup");
    const notices: string[] = [];
    const service = new ChannelService(f.host, f.store, f.startChat as never, join(temporary, "followup", "data2"), f.replies, (title, body) => notices.push(`${title}|${body}`));
    await f.store.save({ ...f.channel, observe: true });
    const ask = { id: "om_g1", thread: "oc_group", sender: "ou_me", chatName: "发布群", text: "【发布群 · 跟进】\n帮我看下这个告警", kind: "followup" as const };
    await service.receive(f.channel.id, ask);
    const input = f.startChat.mock.calls[0]![1];
    expect(input.title).toBe("跟进 · 发布群");
    expect(input.prompt).toBe("【发布群 · 跟进】\n帮我看下这个告警");
    vi.spyOn(f.host, "chatOf").mockResolvedValue({ botId: "lead", title: "跟进 · 发布群", routineId: null, labels: { [CHANNEL_LABEL]: f.channel.id } });
    f.agents[input.agentId]!.status = "idle";
    await service.onTurn({ agent: { id: input.agentId }, turnId: "t1", outcome: { kind: "completed" } }, f.paseo);
    expect(f.replies).not.toHaveBeenCalled();
    expect(notices).toEqual(["跟进 · 发布群|Here is the answer."]);
    // A second /ai in the same group continues that chat.
    await service.receive(f.channel.id, { ...ask, id: "om_g2", text: "【发布群 · 跟进】\n有进展吗" });
    expect(f.startChat).toHaveBeenCalledOnce();
    expect(f.send).toHaveBeenCalledWith(input.agentId, "【发布群 · 跟进】\n有进展吗", expect.anything());
    await service.stop();
  });

  it("excludes group follow-up chats from latestChat and sends owner alerts only for non-[no-reply] text", async () => {
    const f = await fixture("notify-owner");
    const notices: string[] = [];
    const service = new ChannelService(f.host, f.store, f.startChat as never, join(temporary, "notify-owner", "data2"), f.replies, (title, body) => notices.push(`${title}|${body}`));
    await f.store.save({ ...f.channel, observe: true });

    // Before the owner has a command thread, notifyOwner falls back to a desktop notification and ignores [no-reply].
    expect(await service.notifyOwner(f.channel.id, "[no-reply]", "k0")).toBe(false);
    expect(notices).toEqual([]);
    expect(await service.notifyOwner(f.channel.id, "构建挂了，请看一下", "k1")).toBe(false);
    expect(notices).toEqual(["Feishu|构建挂了，请看一下"]);

    // Once the owner writes a command, latestChat prefers it even after a newer group follow-up arrives.
    await service.receive(f.channel.id, f.message("om_cmd", "ping"));
    const ownerChatId = f.startChat.mock.calls[0]![1].agentId;
    await service.receive(f.channel.id, { id: "om_fu", thread: "oc_group", sender: "ou_me", chatName: "发布群", text: "【发布群 · 跟进】\n看下告警", kind: "followup" });
    expect(await service.latestChat(f.channel.id)).toBe(ownerChatId);

    // Alerts go straight to the owner's command thread, never to the group follow-up.
    expect(await service.notifyOwner(f.channel.id, "会话卡在权限确认", "k2")).toBe(true);
    expect(f.replies).toHaveBeenCalledOnce();
    const argv = f.replies.mock.calls[0]![0];
    expect(argv[argv.indexOf("--message-id") + 1]).toBe("om_cmd");
    expect(argv[argv.indexOf("--markdown") + 1]).toBe("会话卡在权限确认");
    await service.stop();
  });

  it("hands messages from others over together in one update, and sets aside ones that waited too long", async () => {
    const f = await fixture("batch");
    await f.store.save({ ...f.channel, observe: true });
    await f.service.receive(f.channel.id, f.message("om_1", "hi"));
    const chatId = f.startChat.mock.calls[0]![1].agentId;
    const from = (id: string, text: string) => ({ id, thread: `oc_${id}`, sender: `u_${id}`, senderName: id, chatName: id, text, kind: "incoming" as const });
    // Three arrive while the bot works.
    for (const id of ["a", "b", "c"]) await f.service.receive(f.channel.id, from(id, `message ${id}`));
    // One of them waited far too long.
    const { readdir, readFile, writeFile } = await import("node:fs/promises");
    const inbox = join(temporary, "batch", "data", f.channel.id, "inbox");
    for (const name of await readdir(inbox)) {
      const record = JSON.parse(await readFile(join(inbox, name), "utf8"));
      if (record.text === "message a") await writeFile(join(inbox, name), JSON.stringify({ ...record, at: Date.now() - 5 * 3_600_000 }));
    }
    f.agents[chatId]!.status = "idle";
    await f.service.onTurn({ agent: { id: chatId }, turnId: "t1", outcome: { kind: "completed" } }, f.paseo);
    expect(f.send).toHaveBeenCalledOnce();
    const text = f.send.mock.calls[0]![1];
    expect(text).toMatch(/^【2 条新消息】/);
    expect(text).toContain("message b");
    expect(text).toContain("message c");
    expect(text).not.toContain("message a");
    f.agents[chatId]!.status = "idle";
    await f.service.retry();
    expect(f.send).toHaveBeenCalledOnce();
    await f.service.stop();
  });

  it("rotates an idle channel chat to a fresh chat when context exceeds the threshold", async () => {
    const f = await fixture("rotate");
    await f.service.receive(f.channel.id, f.message("om_1", "first"));
    const firstChatId = f.startChat.mock.calls[0]![1].agentId;
    // Grow context past 120k while idle -> next message rotates to a fresh chat.
    f.agents[firstChatId] = { ...f.agents[firstChatId], status: "idle", lastUsage: { contextWindowUsedTokens: 135_000 } } as never;
    await f.service.receive(f.channel.id, f.message("om_2", "second"));
    expect(f.startChat).toHaveBeenCalledTimes(2);
    const secondChatId = f.startChat.mock.calls[1]![1].agentId;
    expect(secondChatId).not.toBe(firstChatId);
    expect(f.send).not.toHaveBeenCalled();
    await f.service.stop();
  });

  it("searches stored channel messages by sender and keywords", async () => {
    const f = await fixture("search-messages");
    await f.store.save({ ...f.channel, observe: true });
    await f.service.receive(f.channel.id, { id: "m1", thread: "oc_1", sender: "u1", senderName: "张三", chatName: "张三", text: "新流程 回放 1.0.0.452 要注意 stub-version", kind: "incoming" });
    await f.service.receive(f.channel.id, { id: "m2", thread: "oc_2", sender: "u2", senderName: "李四", chatName: "李四", text: "今天午饭吃什么", kind: "incoming" });
    const bySender = await f.service.searchMessages("lead", { sender: "张三" });
    expect(bySender).toHaveLength(1);
    expect(bySender[0]!.text).toContain("stub-version");
    const byQuery = await f.service.searchMessages("lead", { query: "新流程 452" });
    expect(byQuery).toHaveLength(1);
    expect(byQuery[0]!.sender).toBe("张三");
    expect(await f.service.hasChannels("lead")).toBe(true);
    expect(await f.service.hasChannels("other-bot")).toBe(false);
    await f.service.stop();
  });
});

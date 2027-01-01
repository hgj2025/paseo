import { spawn, execFile, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { z } from "zod";
import { redactSecrets } from "../shared/activity";
import type { Bot } from "../shared/bot";
import {
  CHANNEL_LABEL,
  ChannelInputSchema,
  ChannelSchema,
  channelInstructions,
  fillArgv,
  inboundText,
  incomingText,
  matchRoute,
  routesPrompt,
  NO_REPLY,
  parseInbound,
  resolveTransport,
  type Channel,
  type ChannelInput,
  type ChannelStatus,
  type InboundMessage,
  type Route,
} from "../shared/channels";
import { newUuid } from "../shared/uuid";
import { pluginDataPath } from "./bot-home";
import { atomicWrite, ensureRealDirectory, missingFile, readRegularText } from "./files";
import type { BotsHost } from "./host";
import type { PaseoApi } from "./paseo";
import { chatModeBlocker, stewardBlocker } from "./stewardship";

const run = promisify(execFile);
const REPLY_CHARS = 8_000;
const MAX_CHANNELS = 20;

function hash(parts: unknown[]): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

// ---------------------------------------------------------------- store

const StoreSchema = z.object({ channels: z.array(ChannelSchema) });

export class ChannelStore {
  private queue: Promise<unknown> = Promise.resolve();
  constructor(private readonly path: () => string = () => join(pluginDataPath(), "channels.json")) {}

  async list(): Promise<Channel[]> {
    try {
      return StoreSchema.parse(JSON.parse(await readFile(this.path(), "utf8"))).channels;
    } catch (error) {
      if (missingFile(error)) return [];
      throw new Error("Couldn't read channels. The existing file was kept intact.", { cause: error });
    }
  }

  async get(id: string): Promise<Channel | null> {
    return (await this.list()).find((channel) => channel.id === id) ?? null;
  }

  private change<T>(edit: (channels: Channel[]) => { channels: Channel[]; result: T }): Promise<T> {
    const next = this.queue.then(async () => {
      const { channels, result } = edit(await this.list());
      await atomicWrite(this.path(), JSON.stringify({ version: 1, channels }, null, 2));
      return result;
    });
    this.queue = next.catch(() => {});
    return next;
  }

  save(raw: ChannelInput): Promise<Channel> {
    const input = ChannelInputSchema.parse(raw);
    for (const repo of input.repos) if (!repo.path.startsWith("/")) throw new Error(`The path of ${repo.name} must be absolute.`);
    return this.change((channels) => {
      const existing = input.id ? channels.find((channel) => channel.id === input.id) : undefined;
      if (input.id && !existing) throw new Error("That channel no longer exists.");
      if (existing) {
        const next: Channel = { ...existing, ...input, id: existing.id };
        return { channels: channels.map((channel) => (channel.id === existing.id ? next : channel)), result: next };
      }
      if (channels.length >= MAX_CHANNELS) throw new Error(`There can be at most ${MAX_CHANNELS} channels.`);
      const created: Channel = { ...input, id: newUuid(), createdAt: new Date().toISOString() };
      return { channels: [...channels, created], result: created };
    });
  }

  remove(id: string): Promise<boolean> {
    return this.change((channels) => {
      const next = channels.filter((channel) => channel.id !== id);
      return { channels: next, result: next.length !== channels.length };
    });
  }
}

// ---------------------------------------------------------------- runtime

const MessageSchema = z.object({
  key: z.string().regex(/^[a-f0-9]{64}$/),
  channelId: z.string(),
  id: z.string(),
  thread: z.string(),
  text: z.string(),
  at: z.number(),
  /** The bot chat it goes to; picked and saved before a new chat starts, so a retry finds it. */
  chatId: z.string().nullable(),
  newChat: z.boolean(),
  delivered: z.boolean(),
  /** "incoming": someone else wrote to the owner; it goes to the owner's conversation and is never answered in place. */
  kind: z.enum(["command", "incoming", "followup"]).optional(),
  sender: z.string().optional(),
  senderName: z.string().optional(),
  chatName: z.string().optional(),
  /** For incoming messages: the chat they were written in. */
  origin: z.string().optional(),
  /** The rule that matched it in code, if any. */
  route: z.string().optional(),
  /** Set aside as too old to deliver. */
  skipped: z.boolean().optional(),
});
type Message = z.infer<typeof MessageSchema>;

/** Messages from others older than this when they'd be delivered are set aside. */
const STALE_INCOMING_MS = 2 * 3_600_000;
/** Messages from others handed over in one update. */
const INCOMING_BATCH = 20;
/** Rotate an idle channel chat once its context grows past this, to keep cache-read cost bounded. */
const MAX_CHANNEL_CONTEXT_TOKENS = 120_000;
/** Rotate an idle channel chat once it has taken this many deliveries. */
const MAX_CHANNEL_TURNS = 60;
/** Rotate an idle channel chat older than this once it has also been quiet for ROTATE_QUIET_GAP_MS. */
const ROTATE_IDLE_AGE_MS = 24 * 3_600_000;
const ROTATE_QUIET_GAP_MS = 4 * 3_600_000;

/** Incoming messages wait under this thread until they go to the owner's latest conversation. */
const OWNER = "~owner";
/** Follow-ups from a group live in their own thread, reported to the owner and never answered in the group. */
const FOLLOWUP = "fu:";
const quiet = (thread: string) => thread === OWNER || thread.startsWith(FOLLOWUP);

const ThreadsSchema = z.record(
  z.string(),
  z.object({
    chatId: z.string(),
    lastMessageId: z.string(),
    updatedAt: z.number(),
    turns: z.number().int().nonnegative().optional(),
    startedAt: z.number().optional(),
  }),
);
type Threads = z.infer<typeof ThreadsSchema>;

function rotationReason(
  chat: { status?: string; pendingPermissions?: unknown[]; lastUsage?: { contextWindowUsedTokens?: number | null } | null; createdAt?: string; updatedAt?: string },
  known: { turns?: number; startedAt?: number; updatedAt: number },
  now: number,
): string | null {
  if (chat.status === "running" || chat.status === "initializing" || chat.pendingPermissions?.length) return null;
  const used = chat.lastUsage?.contextWindowUsedTokens ?? 0;
  if (used >= MAX_CHANNEL_CONTEXT_TOKENS) return `context ${Math.round(used / 1000)}k >= ${MAX_CHANNEL_CONTEXT_TOKENS / 1000}k`;
  if ((known.turns ?? 0) >= MAX_CHANNEL_TURNS) return `turns ${known.turns} >= ${MAX_CHANNEL_TURNS}`;
  const createdMs = known.startedAt ?? (chat.createdAt ? Date.parse(chat.createdAt) : NaN);
  const updatedMs = chat.updatedAt ? Date.parse(chat.updatedAt) : known.updatedAt;
  if (Number.isFinite(createdMs) && Number.isFinite(updatedMs) && now - createdMs >= ROTATE_IDLE_AGE_MS && now - updatedMs >= ROTATE_QUIET_GAP_MS) {
    return "daily idle rotation";
  }
  return null;
}

const OutboxSchema = z.object({
  key: z.string().regex(/^[a-f0-9]{64}$/),
  channelId: z.string(),
  messageId: z.string(),
  thread: z.string().optional(),
  text: z.string(),
  at: z.number(),
  sent: z.boolean(),
  attempts: z.number().int(),
});
type Outbox = z.infer<typeof OutboxSchema>;

export const DraftSchema = z.object({
  id: z.string().regex(/^[a-f0-9]{64}$/),
  channelId: z.string(),
  /** The incoming message it answers. */
  ref: z.string(),
  messageId: z.string(),
  chat: z.string(),
  to: z.string(),
  original: z.string().max(2_000),
  text: z.string().max(8_000),
  route: z.string().nullable(),
  createdAt: z.number(),
  state: z.enum(["pending", "sent", "discarded", "failed"]),
  /** Sent without asking, under a rule that allows it. */
  auto: z.boolean(),
  error: z.string().nullable().optional(),
});
export type Draft = z.infer<typeof DraftSchema>;

/** Auto-sends per chat and rule in this window, so a chatty sender can't make the bot talk on and on. */
const AUTO_SEND_WINDOW_MS = 6 * 3_600_000;

interface HookAgent { id: string; title?: string | null }
interface TurnEvent { agent: HookAgent; turnId: string | null; outcome: { kind: string } }
interface PermissionEvent { agent: HookAgent; request: { id: string; title?: string; name?: string; description?: string } }

export type StartChannelChat = (bot: Bot, input: { prompt: string; title: string; labels: Record<string, string>; agentId: string; instructions: string; background?: boolean }) => Promise<string>;
export type RunReply = (argv: string[], env: Record<string, string>) => Promise<void>;

const defaultRunReply: RunReply = async ([command, ...args], env) => {
  await run(command!, args, { timeout: 60_000, maxBuffer: 1024 * 1024, env: { ...process.env, ...env } });
};

/**
 * Keeps one listener process per enabled channel, turns each allowed message
 * into a message in that conversation's bot chat (only while the chat is
 * idle), and sends each finished bot turn back as a reply. Every step is
 * written to disk first and keyed, so restarts and retries don't repeat it.
 */
export class ChannelService {
  private readonly listeners = new Map<string, { child: ChildProcess; signature: string }>();
  private readonly status = new Map<string, ChannelStatus>();
  private readonly backoff = new Map<string, number>();
  /** The pending restart of a listener that ended, per channel. */
  private readonly retries = new Map<string, NodeJS.Timeout>();
  private readonly modeWarned = new Set<string>();
  private readonly locks = new Map<string, Promise<unknown>>();
  private stopped = false;

  constructor(
    private readonly host: BotsHost,
    private readonly store: ChannelStore,
    private readonly startChat: StartChannelChat,
    private readonly directory = join(pluginDataPath(), "channels"),
    private readonly runReply: RunReply = defaultRunReply,
    private readonly notify: (title: string, body: string) => void = () => {},
    private readonly botName: (botId: string) => Promise<string | null> = async () => null,
    private readonly spawnListener: (argv: string[], env: Record<string, string>) => ChildProcess = ([command, ...args], env) =>
      // stdin stays open: listeners such as lark-cli take a closed stdin as the signal to stop.
      spawn(command!, args, { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, ...env } }),
  ) {}

  private exclusive<T>(id: string, work: () => Promise<T>): Promise<T> {
    const next = (this.locks.get(id) ?? Promise.resolve()).catch(() => {}).then(work);
    this.locks.set(id, next);
    void next.finally(() => { if (this.locks.get(id) === next) this.locks.delete(id); }).catch(() => {});
    return next;
  }

  private folder(channelId: string, kind: "inbox" | "outbox"): string { return join(this.directory, channelId, kind); }
  private threadsPath(channelId: string): string { return join(this.directory, channelId, "threads.json"); }

  private async ensure(path: string): Promise<void> {
    await mkdir(path, { recursive: true, mode: 0o700 });
    await ensureRealDirectory(path);
  }

  private async files(folder: string): Promise<string[]> {
    try {
      return (await readdir(folder)).filter((name) => /^[a-f0-9]{64}\.json$/.test(name));
    } catch (error) {
      if (missingFile(error)) return [];
      throw error;
    }
  }

  private async threads(channelId: string): Promise<Threads> {
    const text = await readRegularText(this.threadsPath(channelId), 1024 * 1024);
    return text === null ? {} : ThreadsSchema.parse(JSON.parse(text));
  }

  private async saveThreads(channelId: string, threads: Threads): Promise<void> {
    await this.ensure(join(this.directory, channelId));
    await atomicWrite(this.threadsPath(channelId), JSON.stringify(threads));
  }

  statusOf(channelId: string): ChannelStatus {
    return this.status.get(channelId) ?? { running: false, error: null, lastMessageAt: null };
  }

  private setStatus(channelId: string, patch: Partial<ChannelStatus>): void {
    this.status.set(channelId, { ...this.statusOf(channelId), ...patch });
  }

  /** Why a channel can't run now, or null. */
  async blocker(channel: Channel): Promise<string | null> {
    const bot = await this.host.bot(channel.botId);
    if (!bot) return "Its bot no longer exists.";
    return stewardBlocker(bot);
  }

  /** Starts listeners for enabled channels and stops the rest. */
  async sync(): Promise<void> {
    if (this.stopped) return;
    const channels = await this.store.list();
    const wanted = new Map<string, Channel>();
    for (const channel of channels) {
      if (!channel.enabled) continue;
      const blocker = await this.blocker(channel);
      if (blocker) {
        if (this.statusOf(channel.id).error !== blocker) console.error(`paseo-bots: ${channel.name} isn't listening: ${blocker}`);
        this.setStatus(channel.id, { running: false, error: blocker });
        continue;
      }
      wanted.set(channel.id, channel);
    }
    for (const id of [...this.retries.keys()]) if (!wanted.has(id)) this.cancelRetry(id);
    for (const [id, listener] of this.listeners) {
      const channel = wanted.get(id);
      if (!channel || JSON.stringify(channel.transport) !== listener.signature) {
        this.listeners.delete(id);
        listener.child.kill();
        if (!channel) this.setStatus(id, { running: false });
      }
    }
    for (const channel of wanted.values()) if (!this.listeners.has(channel.id)) this.listen(channel);
  }

  private listen(channel: Channel): void {
    this.cancelRetry(channel.id);
    const transport = resolveTransport(channel.transport);
    let child: ChildProcess;
    try {
      child = this.spawnListener(transport.inbound, transport.env);
    } catch (error) {
      this.setStatus(channel.id, { running: false, error: error instanceof Error ? error.message : String(error) });
      return;
    }
    const entry = { child, signature: JSON.stringify(channel.transport) };
    this.listeners.set(channel.id, entry);
    this.setStatus(channel.id, { running: true, error: null });
    console.log(`paseo-bots: listening for ${channel.name} messages`);
    let stderr = "";
    child.stderr?.on("data", (chunk: Buffer) => { stderr = (stderr + chunk.toString()).slice(-2_000); });
    if (child.stdout) {
      createInterface({ input: child.stdout }).on("line", (line) => {
        const message = parseInbound(line, transport.fields);
        if (message) void this.receive(channel.id, message).catch((error: unknown) => console.error("paseo-bots: couldn't take a channel message", error));
      });
    }
    // A program that can't start (spawn ENOENT) emits only "error" and "close", never "exit";
    // a normal run emits "exit" then "close". Whichever comes first ends this listener, once.
    let ended = false;
    const end = (code: number | null) => {
      if (ended) return;
      ended = true;
      if (this.listeners.get(channel.id) !== entry) return;
      this.listeners.delete(channel.id);
      const error = redactSecrets(stderr.trim().split("\n").slice(-3).join("\n")) || `The listener stopped (exit ${code ?? "signal"}).`;
      this.setStatus(channel.id, { running: false, error });
      if (this.stopped) return;
      console.error(`paseo-bots: the ${channel.name} listener ${child.pid === undefined ? "couldn't start" : "stopped"}: ${error}`);
      const delay = Math.min(60_000, (this.backoff.get(channel.id) ?? 2_500) * 2);
      this.backoff.set(channel.id, delay);
      this.scheduleRetry(channel.id, delay);
    };
    child.on("error", (error) => {
      stderr = `${stderr}\n${error.message}`;
      if (child.pid === undefined) end(null);
    });
    child.on("exit", (code) => end(code));
    child.on("close", (code) => end(code));
  }

  private scheduleRetry(channelId: string, delay: number): void {
    this.cancelRetry(channelId);
    const timer = setTimeout(() => {
      this.retries.delete(channelId);
      void this.sync().catch(() => {});
    }, delay);
    timer.unref();
    this.retries.set(channelId, timer);
  }

  private cancelRetry(channelId: string): void {
    const timer = this.retries.get(channelId);
    if (timer === undefined) return;
    clearTimeout(timer);
    this.retries.delete(channelId);
  }

  /** Takes one incoming message: drops other senders and repeats, saves it, then delivers. */
  async receive(channelId: string, message: InboundMessage): Promise<void> {
    if (this.stopped) return;
    const channel = await this.store.get(channelId);
    if (!channel?.enabled) return;
    this.backoff.delete(channelId);
    this.setStatus(channelId, { lastMessageAt: Date.now() });
    const incoming = message.kind === "incoming";
    if (incoming && !channel.observe) return;
    if (!incoming && !channel.allowSenders.includes(message.sender)) {
      console.error(`paseo-bots: ignored a ${channel.name} message from ${message.sender}, who isn't on the channel's list`);
      return;
    }
    const key = hash([channelId, message.id]);
    const inbox = this.folder(channelId, "inbox");
    await this.ensure(inbox);
    const path = join(inbox, `${key}.json`);
    const route = incoming ? matchRoute(channel.routes ?? [], message) : null;
    let fresh = false;
    await this.exclusive(`in:${key}`, async () => {
      if ((await readRegularText(path, 256 * 1024)) !== null) return;
      fresh = true;
      const saved: Message = {
        key, channelId, id: message.id, thread: incoming ? OWNER : message.kind === "followup" ? `${FOLLOWUP}${message.thread}` : message.thread, text: message.text.slice(0, 20_000), at: Date.now(),
        chatId: null, newChat: false,
        // Rules handled in code never reach the bot.
        delivered: route !== null && route.action !== "bot",
        ...(incoming ? { kind: "incoming" as const, sender: message.sender, senderName: message.senderName, chatName: message.chatName, origin: message.thread } : {}),
        ...(message.kind === "followup" ? { kind: "followup" as const, chatName: message.chatName, origin: message.thread } : {}),
        ...(route ? { route: route.name } : {}),
      };
      await atomicWrite(path, JSON.stringify(saved));
    });
    if (route && route.action !== "bot") {
      if (fresh && route.action === "reply" && route.reply.trim()) {
        await this.createDraft(channel, { key, id: message.id, chat: message.thread, to: message.senderName || message.sender, original: message.text }, route.reply.trim(), route);
      } else if (fresh && route.action === "report") {
        this.notify(`${message.senderName || message.sender}（${route.name}）`, message.text.slice(0, 200));
      }
      return;
    }
    // Without a conversation of the owner's yet, incoming messages get their own inbox chat in Bots.
    const target = incoming ? ((await this.ownerThread(channelId)) ?? OWNER) : message.kind === "followup" ? `${FOLLOWUP}${message.thread}` : message.thread;
    await this.flushThread(channelId, target);
  }

  /** Delivers a thread's waiting messages in order, one per idle turn of its chat. */
  flushThread(channelId: string, thread: string): Promise<void> {
    return this.exclusive(`thread:${channelId}:${thread}`, () => this.deliver(channelId, thread));
  }

  private async deliver(channelId: string, thread: string): Promise<void> {
    const paseo = this.host.paseo;
    const channel = await this.store.get(channelId);
    if (this.stopped || !paseo || !channel?.enabled) return;
    const bot = await this.host.bot(channel.botId);
    if (!bot || stewardBlocker(bot)) return;
    const inbox = this.folder(channelId, "inbox");
    const owner = await this.ownerThread(channelId);
    const waiting: Message[] = [];
    for (const name of await this.files(inbox)) {
      const text = await readRegularText(join(inbox, name), 256 * 1024);
      const message = text === null ? null : MessageSchema.safeParse(JSON.parse(text)).data;
      if (!message || message.delivered) continue;
      if (message.thread === thread || (message.thread === OWNER && thread === owner)) waiting.push(message);
    }
    waiting.sort((a, b) => a.at - b.at);
    // Messages from others that waited too long (the bot was held or away) are old news: set aside, not delivered.
    const cutoff = Date.now() - STALE_INCOMING_MS;
    const stale = waiting.filter((message) => message.kind === "incoming" && message.at < cutoff);
    if (stale.length) {
      await Promise.all(stale.map((message) => atomicWrite(join(inbox, `${message.key}.json`), JSON.stringify({ ...message, delivered: true, skipped: true }))));
      console.error(`paseo-bots: set aside ${stale.length} message(s) from others that waited more than ${STALE_INCOMING_MS / 3_600_000}h`);
    }
    const fresh = waiting.filter((message) => !stale.includes(message));
    const next = fresh[0];
    if (!next) return;
    // Messages from others go over together, one update per idle turn, not one turn each.
    const batch = next.kind === "incoming" ? fresh.filter((message) => message.kind === "incoming").slice(0, INCOMING_BATCH) : [next];
    const threads = await this.threads(channelId);
    const known = threads[thread];
    let message = next;
    if (!message.chatId) {
      const chat = known ? (await paseo.agents.ref(known.chatId).refresh().catch(() => null))?.agent : null;
      const rotate = chat && !chat.archivedAt && known ? rotationReason(chat, known, Date.now()) : null;
      if (rotate && known) console.log(`paseo-bots: rotated channel chat ${known.chatId} (${rotate})`);
      const usable = Boolean(chat && !chat.archivedAt && !rotate);
      message = { ...message, chatId: usable ? known!.chatId : newUuid(), newChat: !usable };
      await atomicWrite(join(inbox, `${message.key}.json`), JSON.stringify(message));
    }
    const chatId = message.chatId!;
    const existing = (await paseo.agents.ref(chatId).refresh().catch(() => null))?.agent;
    if (!existing && message.newChat) {
      await this.startChat(bot, {
        prompt: this.batchText(batch, message),
        instructions: await this.instructionsOf(channel),
        // The channel's name is the conversation's name; rename the channel to rename new ones.
        title: message.kind === "incoming" ? channel.name : message.kind === "followup" ? `跟进 · ${message.chatName ?? "群聊"}` : `${channel.name} · 指令`,
        labels: { [CHANNEL_LABEL]: channelId },
        agentId: chatId,
        background: true,
      });
    } else if (!existing || existing.archivedAt) {
      // The chat went away after it was picked: pick again, which starts a new one.
      await atomicWrite(join(inbox, `${message.key}.json`), JSON.stringify({ ...message, chatId: null, newChat: false }));
      if (known?.chatId === chatId) {
        delete threads[thread];
        await this.saveThreads(channelId, threads);
      }
      return this.deliver(channelId, thread);
    } else if (!message.newChat) {
      // A chat started by an earlier attempt (newChat with a chat) already has the message.
      if (existing.status === "running" || existing.status === "initializing" || existing.pendingPermissions?.length) return;
      const blocked = chatModeBlocker(existing);
      if (blocked) {
        const key = `${chatId}:${existing.currentModeId}`;
        if (!this.modeWarned.has(key)) {
          this.modeWarned.add(key);
          console.error(`paseo-bots: ${blocked}`);
        }
        return;
      }
      const messageId = batch.length > 1 ? `bots-channel-${hash(batch.map((entry) => entry.key))}` : `bots-channel-${message.key}`;
      await paseo.agents.ref(chatId).send(this.batchText(batch, message), { messageId, activeTurnBehavior: "steer" });
    }
    await atomicWrite(join(inbox, `${message.key}.json`), JSON.stringify({ ...message, delivered: true }));
    await Promise.all(batch.filter((entry) => entry.key !== message.key).map((entry) => atomicWrite(join(inbox, `${entry.key}.json`), JSON.stringify({ ...entry, delivered: true }))));
    // Replies answer the owner's own last message, never someone else's.
    const sameChat = known?.chatId === chatId;
    const now = Date.now();
    threads[thread] = {
      chatId,
      lastMessageId: message.kind === "incoming" ? (known?.lastMessageId ?? message.id) : message.id,
      updatedAt: now,
      turns: sameChat ? (known?.turns ?? 1) + 1 : 1,
      startedAt: sameChat ? (known?.startedAt ?? now) : now,
    };
    await this.saveThreads(channelId, threads);
  }

  /** One update for a batch: each message under its own header. The first carries the chat choice. */
  private batchText(batch: readonly Message[], first: Message): string {
    if (batch.length <= 1) return this.textOf(first);
    return [`【${batch.length} 条新消息】`, ...batch.map((entry) => this.textOf(entry))].join("\n\n");
  }

  private textOf(message: Message): string {
    if (message.kind !== "incoming") return inboundText(message.text);
    return incomingText({ text: message.text, senderName: message.senderName, chatName: message.chatName, sender: message.sender ?? "", ref: message.key.slice(0, 8), route: message.route });
  }

  private async instructionsOf(channel: Channel): Promise<string> {
    const names = new Map<string, string | null>();
    for (const route of channel.routes ?? []) if (route.botId) names.set(route.botId, await this.botName(route.botId));
    return channelInstructions(channel) + routesPrompt(channel.routes ?? [], (botId) => names.get(botId) ?? null);
  }

  private draftsFolder(channelId: string): string { return join(this.directory, channelId, "drafts"); }

  private async createDraft(channel: Channel, to: { key: string; id: string; chat: string; to: string; original: string }, text: string, route: Route | null): Promise<Draft> {
    const folder = this.draftsFolder(channel.id);
    await this.ensure(folder);
    const id = hash([channel.id, to.key, route?.name ?? null]);
    const path = join(folder, `${id}.json`);
    const existing = await readRegularText(path, 64 * 1024);
    if (existing !== null) {
      const previous = DraftSchema.parse(JSON.parse(existing));
      if (previous.state !== "pending" || previous.text === text) return previous;
      // A revised answer replaces a draft nobody has sent yet.
      const revised: Draft = { ...previous, text: redactSecrets(text).slice(0, 8_000) };
      await atomicWrite(path, JSON.stringify(revised));
      return revised;
    }
    const draft: Draft = {
      id, channelId: channel.id, ref: to.key, messageId: to.id, chat: to.chat, to: to.to, original: to.original.slice(0, 2_000),
      text: redactSecrets(text).slice(0, 8_000), route: route?.name ?? null, createdAt: Date.now(), state: "pending", auto: false, error: null,
    };
    await atomicWrite(path, JSON.stringify(DraftSchema.parse(draft)));
    if (route?.autoSend && (await this.mayAutoSend(channel.id, draft))) return this.sendDraft(channel.id, id, true);
    this.notify(`给 ${draft.to} 的回复待你确认`, draft.text.slice(0, 200));
    return draft;
  }

  private async mayAutoSend(channelId: string, draft: Draft): Promise<boolean> {
    const since = Date.now() - AUTO_SEND_WINDOW_MS;
    return !(await this.drafts(channelId)).some((other) => other.id !== draft.id && other.auto && other.chat === draft.chat && other.route === draft.route && other.createdAt > since);
  }

  async drafts(channelId?: string): Promise<Draft[]> {
    const channels = channelId ? [channelId] : (await this.store.list()).map((channel) => channel.id);
    const all: Draft[] = [];
    for (const id of channels) {
      for (const name of await this.files(this.draftsFolder(id))) {
        const text = await readRegularText(join(this.draftsFolder(id), name), 64 * 1024);
        const draft = text === null ? undefined : DraftSchema.safeParse(JSON.parse(text)).data;
        if (draft) all.push(draft);
      }
    }
    return all.sort((a, b) => b.createdAt - a.createdAt);
  }

  /** A bot drafts an answer to an incoming message by its #ref; it's sent only if a rule allows it or the owner approves. */
  async draftReply(chatId: string, ref: string, text: string, routeName: string | null): Promise<Draft> {
    const conversation = await this.conversationOf(chatId);
    if (!conversation) throw new Error("draft_reply only works in a channel conversation.");
    const channel = conversation.channel;
    const clean = ref.replace(/^#/, "").toLowerCase();
    if (!/^[a-f0-9]{6,64}$/.test(clean)) throw new Error("Pass the #ref shown in the message header.");
    const inbox = this.folder(channel.id, "inbox");
    const match = (await this.files(inbox)).find((name) => name.startsWith(clean));
    const message = match ? MessageSchema.safeParse(JSON.parse((await readRegularText(join(inbox, match), 256 * 1024)) ?? "null")).data : undefined;
    if (!message || message.kind !== "incoming" || !message.origin) throw new Error(`No incoming message #${clean} in this channel.`);
    const route = routeName ? (channel.routes ?? []).find((entry) => entry.enabled && entry.name === routeName) ?? null : null;
    if (routeName && !route) throw new Error(`No enabled rule named "${routeName}".`);
    return this.createDraft(channel, { key: message.key, id: message.id, chat: message.origin, to: message.senderName || message.sender || "", original: message.text }, text, route);
  }

  /** Sends a pending draft as the owner. */
  async sendDraft(channelId: string, id: string, auto = false, edited?: string): Promise<Draft> {
    return this.exclusive(`draft:${id}`, async () => {
      const path = join(this.draftsFolder(channelId), `${id}.json`);
      const raw = await readRegularText(path, 64 * 1024);
      if (raw === null) throw new Error("That draft no longer exists.");
      const saved = DraftSchema.parse(JSON.parse(raw));
      const draft = edited?.trim() && saved.state !== "sent" ? { ...saved, text: edited.trim().slice(0, 8_000) } : saved;
      if (draft.state === "sent") return draft;
      if (draft.state === "discarded") throw new Error("That draft was discarded.");
      const channel = await this.store.get(channelId);
      if (!channel) throw new Error("That channel no longer exists.");
      const transport = resolveTransport(channel.transport);
      try {
        await this.runReply(fillArgv(transport.reply, { messageId: draft.messageId, thread: draft.chat, text: draft.text, key: draft.id.slice(0, 32) }), transport.env);
      } catch (error) {
        const failed: Draft = { ...draft, state: "failed", auto, error: error instanceof Error ? error.message.slice(0, 500) : String(error) };
        await atomicWrite(path, JSON.stringify(failed));
        return failed;
      }
      const sent: Draft = { ...draft, state: "sent", auto, error: null };
      await atomicWrite(path, JSON.stringify(sent));
      return sent;
    });
  }

  async discardDraft(channelId: string, id: string): Promise<void> {
    await this.exclusive(`draft:${id}`, async () => {
      const path = join(this.draftsFolder(channelId), `${id}.json`);
      const raw = await readRegularText(path, 64 * 1024);
      if (raw === null) return;
      const draft = DraftSchema.parse(JSON.parse(raw));
      if (draft.state === "pending" || draft.state === "failed") await atomicWrite(path, JSON.stringify({ ...draft, state: "discarded" }));
    });
  }

  /** Whether a bot has any configured channel whose stored messages it can search. */
  async hasChannels(botId: string): Promise<boolean> {
    return (await this.store.list()).some((channel) => channel.botId === botId);
  }

  /** Read-only search over a bot's channel inbox (and optionally outbox) messages. */
  async searchMessages(
    botId: string,
    options: { query?: string; sender?: string; chat?: string; sinceHours?: number; limit?: number; includeOutbox?: boolean } = {},
  ): Promise<Array<{ at: number; direction: "in" | "out"; channel: string; sender: string; chat: string; ref: string; text: string }>> {
    const channels = (await this.store.list()).filter((channel) => channel.botId === botId);
    if (!channels.length) return [];
    const cutoff = Date.now() - (options.sinceHours ?? 72) * 3_600_000;
    const limit = Math.max(1, Math.min(100, options.limit ?? 30));
    const senderNeedle = options.sender?.trim().toLowerCase() ?? "";
    const chatNeedle = options.chat?.trim().toLowerCase() ?? "";
    const queryTerms = (options.query?.trim().toLowerCase() ?? "").split(/\s+/).filter(Boolean);
    const matches: Array<{ at: number; direction: "in" | "out"; channel: string; sender: string; chat: string; ref: string; text: string }> = [];

    for (const channel of channels) {
      const inbox = this.folder(channel.id, "inbox");
      for (const name of await this.files(inbox)) {
        const raw = await readRegularText(join(inbox, name), 256 * 1024);
        if (raw === null) continue;
        let parsed: Message | undefined;
        try { parsed = MessageSchema.safeParse(JSON.parse(raw)).data; } catch { continue; }
        if (!parsed || parsed.at < cutoff) continue;
        const sender = parsed.senderName || parsed.sender || (parsed.kind === "incoming" ? "对方" : "我");
        const chat = parsed.chatName || (parsed.kind === "incoming" ? sender : "指令");
        if (senderNeedle && !sender.toLowerCase().includes(senderNeedle) && !(parsed.sender ?? "").toLowerCase().includes(senderNeedle)) continue;
        if (chatNeedle && !chat.toLowerCase().includes(chatNeedle)) continue;
        const haystack = `${sender} ${chat} ${parsed.text}`.toLowerCase();
        if (queryTerms.length && !queryTerms.every((term) => haystack.includes(term))) continue;
        matches.push({ at: parsed.at, direction: "in", channel: channel.name, sender, chat, ref: parsed.key.slice(0, 8), text: parsed.text });
      }
      if (options.includeOutbox) {
        const outbox = this.folder(channel.id, "outbox");
        for (const name of await this.files(outbox)) {
          const raw = await readRegularText(join(outbox, name), 256 * 1024);
          if (raw === null) continue;
          let parsed: Outbox | undefined;
          try { parsed = OutboxSchema.safeParse(JSON.parse(raw)).data; } catch { continue; }
          if (!parsed || parsed.at < cutoff) continue;
          if (senderNeedle && !"bot".includes(senderNeedle) && !"总管".includes(senderNeedle)) continue;
          if (chatNeedle && !channel.name.toLowerCase().includes(chatNeedle)) continue;
          const haystack = `${channel.name} ${parsed.text}`.toLowerCase();
          if (queryTerms.length && !queryTerms.every((term) => haystack.includes(term))) continue;
          matches.push({ at: parsed.at, direction: "out", channel: channel.name, sender: "Bot", chat: channel.name, ref: parsed.key.slice(0, 8), text: parsed.text });
        }
      }
    }
    matches.sort((a, b) => b.at - a.at);
    return matches.slice(0, limit).reverse();
  }

  /** The owner's most recent conversation, where incoming messages are reported. */
  private async ownerThread(channelId: string): Promise<string | null> {
    const entries = Object.entries(await this.threads(channelId)).filter(([thread]) => !quiet(thread));
    entries.sort((a, b) => b[1].updatedAt - a[1].updatedAt);
    return entries[0]?.[0] ?? null;
  }

  /** The chat of a channel's most recent owner conversation (never a group follow-up). */
  async latestChat(channelId: string): Promise<string | null> {
    const entries = Object.entries(await this.threads(channelId)).filter(([thread]) => !thread.startsWith(FOLLOWUP));
    const owner = entries.filter(([thread]) => !quiet(thread));
    const pool = owner.length ? owner : entries;
    pool.sort((a, b) => b[1].updatedAt - a[1].updatedAt);
    return pool[0]?.[1].chatId ?? null;
  }

  /** Sends a proactive alert (such as a stewardship report) to the owner's channel conversation; ignores [no-reply]. */
  async notifyOwner(channelId: string, text: string, key: string): Promise<boolean> {
    if (this.stopped) return false;
    const channel = await this.store.get(channelId);
    if (!channel?.enabled) return false;
    let body = text.trim();
    if (!body || body.startsWith(NO_REPLY)) return false;
    body = redactSecrets(body);
    if (body.length > REPLY_CHARS) body = `${body.slice(0, REPLY_CHARS)}\n\n…(shortened, the full reply is in Paseo)`;
    const owner = await this.ownerThread(channelId);
    const entry = owner ? (await this.threads(channelId))[owner] : undefined;
    if (!owner || !entry) {
      this.notify(channel.name, body.replace(/\s+/g, " ").slice(0, 200));
      return false;
    }
    await this.queueReply(channel.id, owner, entry.lastMessageId, body, hash(["alert", channel.id, key]));
    return true;
  }

  private async conversationOf(agentId: string): Promise<{ channel: Channel; thread: string; lastMessageId: string } | null> {
    const chat = await this.host.chatOf(agentId);
    const channelId = chat?.labels[CHANNEL_LABEL];
    if (!channelId) return null;
    const channel = await this.store.get(channelId);
    if (!channel) return null;
    const entry = Object.entries(await this.threads(channelId)).find(([, value]) => value.chatId === agentId);
    return entry ? { channel, thread: entry[0], lastMessageId: entry[1].lastMessageId } : null;
  }

  /** A channel chat finished a turn: send its reply back, then hand it the next waiting message. */
  async onTurn(event: TurnEvent, paseo: PaseoApi): Promise<void> {
    if (this.stopped) return;
    const conversation = await this.conversationOf(event.agent.id);
    if (!conversation) return;
    const { channel, thread, lastMessageId } = conversation;
    const page = await paseo.agents.ref(event.agent.id).timeline.refetch({ direction: "tail", projection: "projected", limit: 1, wholeTurns: true }).catch(() => null);
    const entries = event.turnId ? (page?.entries ?? []).filter((entry) => entry.turnId === event.turnId) : [];
    const reply = [...entries].reverse().find(({ item }) => item.type === "assistant_message" && item.text.trim());
    let text = reply?.item.type === "assistant_message" ? reply.item.text.trim() : "";
    if (event.outcome.kind === "failed") text = text || "Something went wrong on my side. Check the chat in Paseo.";
    // The inbox chat has nowhere to send to: its answers stay in Bots.
    if (thread.startsWith(FOLLOWUP) && text && !text.startsWith(NO_REPLY)) {
      // A group follow-up's answer stays in Bots; the user hears about it as a notification.
      const chat = await this.host.chatOf(event.agent.id).catch(() => null);
      this.notify(chat?.title ?? "跟进", redactSecrets(text).replace(/\s+/g, " ").slice(0, 200));
    }
    if (!quiet(thread) && text && !text.startsWith(NO_REPLY)) {
      text = redactSecrets(text);
      if (text.length > REPLY_CHARS) text = `${text.slice(0, REPLY_CHARS)}\n\n…(shortened, the full reply is in Paseo)`;
      await this.queueReply(channel.id, thread, lastMessageId, text, hash([event.agent.id, event.turnId ?? Date.now()]));
    }
    await this.flushThread(channel.id, thread);
  }

  /** A channel chat waits for permission: say so in the channel, once per request. */
  async onPermission(event: PermissionEvent): Promise<void> {
    if (this.stopped) return;
    const conversation = await this.conversationOf(event.agent.id);
    if (!conversation || quiet(conversation.thread)) return;
    const what = event.request.title || event.request.name || "a tool";
    await this.queueReply(conversation.channel.id, conversation.thread, conversation.lastMessageId, `Waiting for your approval in Paseo: ${what}.`, hash(["permission", event.agent.id, event.request.id]));
  }

  private async queueReply(channelId: string, thread: string, messageId: string, text: string, key: string): Promise<void> {
    const outbox = this.folder(channelId, "outbox");
    await this.ensure(outbox);
    const path = join(outbox, `${key}.json`);
    await this.exclusive(`out:${key}`, async () => {
      if ((await readRegularText(path, 256 * 1024)) === null) {
        await atomicWrite(path, JSON.stringify(OutboxSchema.parse({ key, channelId, messageId, thread, text, at: Date.now(), sent: false, attempts: 0 })));
      }
    });
    await this.sendReply(channelId, key);
  }

  private sendReply(channelId: string, key: string): Promise<void> {
    return this.exclusive(`out:${key}`, async () => {
      const path = join(this.folder(channelId, "outbox"), `${key}.json`);
      const text = await readRegularText(path, 256 * 1024);
      const record: Outbox | undefined = text === null ? undefined : OutboxSchema.safeParse(JSON.parse(text)).data;
      if (!record || record.sent || record.attempts >= 20) return;
      const channel = await this.store.get(channelId);
      if (!channel) return;
      const transport = resolveTransport(channel.transport);
      try {
        await this.runReply(fillArgv(transport.reply, { messageId: record.messageId, thread: record.thread ?? "", text: record.text, key: record.key.slice(0, 32) }), transport.env);
        await atomicWrite(path, JSON.stringify({ ...record, sent: true }));
      } catch (error) {
        await atomicWrite(path, JSON.stringify({ ...record, attempts: record.attempts + 1 }));
        throw error;
      }
    });
  }

  /** Retries unsent replies and undelivered messages; on a timer and after reconnecting. */
  async retry(): Promise<void> {
    if (this.stopped) return;
    for (const channel of await this.store.list()) {
      for (const name of await this.files(this.folder(channel.id, "outbox"))) {
        await this.sendReply(channel.id, name.slice(0, -5)).catch((error: unknown) => console.error("paseo-bots: couldn't send a channel reply", error));
      }
      const threads = new Set<string>();
      const inbox = this.folder(channel.id, "inbox");
      for (const name of await this.files(inbox)) {
        const text = await readRegularText(join(inbox, name), 256 * 1024);
        const message = text === null ? null : MessageSchema.safeParse(JSON.parse(text)).data;
        if (message && !message.delivered) threads.add(message.thread);
      }
      if (threads.delete(OWNER)) threads.add((await this.ownerThread(channel.id)) ?? OWNER);
      for (const thread of threads) await this.flushThread(channel.id, thread).catch((error: unknown) => console.error("paseo-bots: couldn't deliver a channel message", error));
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    for (const id of [...this.retries.keys()]) this.cancelRetry(id);
    for (const { child } of this.listeners.values()) child.kill();
    this.listeners.clear();
    await Promise.allSettled([...this.locks.values()]);
  }
}

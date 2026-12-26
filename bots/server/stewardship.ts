import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { redactSecrets } from "../shared/activity";
import type { Bot } from "../shared/bot";
import { CHANNEL_LABEL, NO_REPLY } from "../shared/channels";
import {
  batchText,
  inScope,
  MAX_BATCHES_PER_CHAT,
  orderEvents,
  STEWARD_LABEL,
  STEWARD_RULES,
  StewardshipInputSchema,
  StewardshipSchema,
  type StewardEvent,
  type StewardEventKind,
  type Stewardship,
  type StewardshipInput,
} from "../shared/stewardship";
import { newUuid } from "../shared/uuid";
import { workerOrigin } from "../shared/workers";
import { statsLine, type TurnStats } from "../shared/telemetry";
import { pluginDataPath } from "./bot-home";
import { atomicWrite, ensureRealDirectory, missingFile, readRegularText } from "./files";
import type { BotsHost } from "./host";
import type { PaseoApi } from "./paseo";

// Stewardships live on this host, apart from the bots' settings: they name
// this host's sessions and folders, so they're never exported with a bot.

const MAX_STEWARDSHIPS = 50;
const MAX_BATCHES_PER_HOUR = 30;
const DETAIL_CHARS = 1_500;
const KEEP_SENT_MS = 7 * 86_400_000;
/** Queued stewardship events older than this are dropped instead of dumping days-old backlog after a stall. */
const STALE_EVENT_MS = 6 * 3_600_000;

const StoreSchema = z.object({ stewardships: z.array(StewardshipSchema) });

export class StewardshipStore {
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly path: () => string = () => join(pluginDataPath(), "stewardships.json")) {}

  async list(): Promise<Stewardship[]> {
    try {
      return StoreSchema.parse(JSON.parse(await readFile(this.path(), "utf8"))).stewardships;
    } catch (error) {
      if (missingFile(error)) return [];
      throw new Error("Couldn't read stewardships. The existing file was kept intact.", { cause: error });
    }
  }

  async get(id: string): Promise<Stewardship | null> {
    return (await this.list()).find((entry) => entry.id === id) ?? null;
  }

  private change<T>(edit: (entries: Stewardship[]) => { entries: Stewardship[]; result: T }): Promise<T> {
    const run = async () => {
      const { entries, result } = edit(await this.list());
      await atomicWrite(this.path(), JSON.stringify({ version: 1, stewardships: entries }, null, 2));
      return result;
    };
    const next = this.queue.then(run);
    this.queue = next.catch(() => {});
    return next;
  }

  save(raw: StewardshipInput): Promise<Stewardship> {
    const input = StewardshipInputSchema.parse(raw);
    if (input.scope.kind === "folder" && !input.scope.path.startsWith("/")) throw new Error("The folder must be an absolute path.");
    return this.change((entries) => {
      const existing = input.id ? entries.find((entry) => entry.id === input.id) : undefined;
      if (input.id && !existing) throw new Error("That stewardship no longer exists.");
      if (existing) {
        // Moving a stewardship to another bot starts a new duty chat for it.
        const moved = existing.botId !== input.botId;
        const next: Stewardship = { ...existing, ...input, id: existing.id, ...(moved ? { chatId: null, chatBatches: 0 } : {}) };
        return { entries: entries.map((entry) => (entry.id === existing.id ? next : entry)), result: next };
      }
      if (entries.length >= MAX_STEWARDSHIPS) throw new Error(`There can be at most ${MAX_STEWARDSHIPS} stewardships.`);
      const created: Stewardship = { ...input, id: newUuid(), chatId: null, chatBatches: 0, createdAt: new Date().toISOString() };
      return { entries: [...entries, created], result: created };
    });
  }

  remove(id: string): Promise<boolean> {
    return this.change((entries) => {
      const next = entries.filter((entry) => entry.id !== id);
      return { entries: next, result: next.length !== entries.length };
    });
  }

  /** Records the duty chat after an update is sent; ignores stewardships removed meanwhile. */
  recordChat(id: string, chatId: string, chatBatches: number): Promise<void> {
    return this.change((entries) => ({ entries: entries.map((entry) => (entry.id === id ? { ...entry, chatId, chatBatches } : entry)), result: undefined }));
  }
}

/**
 * Why a bot can't steward or take channel messages: it must ask before acting,
 * or the person's rules can't hold it. Only modes known to ask count; a mode
 * left on the provider's default often doesn't (Claude defaults to auto,
 * Codex has no mode that asks before every command).
 */
export function stewardBlocker(bot: Bot): string | null {
  if (bot.hostId) return `${bot.name} runs on another host. Stewardship and channels work on this host.`;
  if (bot.archived) return `${bot.name} is archived.`;
  if (!/^(claude|glm)/.test(bot.provider)) {
    return `${bot.name} uses ${bot.provider}, which can't be held to asking before it acts. Use a Claude provider with the Always Ask mode.`;
  }
  if (bot.modeId !== "default" && bot.modeId !== "plan") {
    return `${bot.name}'s approval mode doesn't ask before acting. Set its mode to Always Ask under Permissions, so your permission rules decide what it does on its own.`;
  }
  return null;
}

/** Modes in which the bot asks before acting, so the person's permission rules hold. */
const ASKING_MODES = new Set(["default", "plan"]);

/**
 * Why updates can't go into a chat now: its live mode was switched (for example
 * in the app's mode menu) to one that doesn't ask. The bot's saved mode is set
 * at creation; a chat's mode can change afterwards, so it's checked on every delivery.
 */
export function chatModeBlocker(agent: { currentModeId?: string | null; title?: string | null }): string | null {
  const mode = agent.currentModeId;
  if (!mode || ASKING_MODES.has(mode)) return null;
  return `"${agent.title?.trim() || "This chat"}" was switched to mode ${mode}, which doesn't ask before acting. Its updates are held while it's put back on its bot's mode, within a minute.`;
}

// ---------------------------------------------------------------- events

const EventSchema = z.object({
  id: z.string(),
  kind: z.enum(["finished", "failed", "permission"]),
  agentId: z.string(),
  title: z.string(),
  cwd: z.string(),
  detail: z.string(),
  requestId: z.string().nullable(),
  at: z.number(),
});

const BatchSchema = z.object({
  id: z.string(),
  text: z.string(),
  /** The duty chat it goes to; for a new chat, the id it's created with. */
  chatId: z.string(),
  newChat: z.boolean(),
  /** The chat's update count after this one. */
  chatBatches: z.number().int(),
  createdAt: z.number(),
  sentAt: z.number().nullable(),
});
type Batch = z.infer<typeof BatchSchema>;

interface HookAgent { id: string; cwd: string; title?: string | null; background?: boolean; metadata?: Record<string, unknown> | null }
interface TurnEvent { agent: HookAgent; turnId: string | null; outcome: { kind: "completed" } | { kind: "failed"; error: { message: string } } | { kind: "canceled"; reason: string } }
interface PermissionEvent { agent: HookAgent; request: { id: string; kind?: string; name?: string; title?: string; description?: string; input?: unknown } }

export type StartDutyChat = (bot: Bot, input: { prompt: string; title: string; labels: Record<string, string>; agentId: string; instructions: string; background?: boolean }) => Promise<string>;

function shorten(text: string): string {
  const clean = redactSecrets(text).trim();
  return clean.length > DETAIL_CHARS ? `${clean.slice(0, DETAIL_CHARS)}\n[shortened]` : clean;
}

function digest(parts: unknown[]): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

/**
 * Captures session events into each matching stewardship's inbox and delivers
 * them to its duty chat in batches, only while that chat is idle. A batch's
 * text is written before it's sent and resent unchanged, so the daemon's
 * message receipts make a retry harmless.
 */
export class StewardEvents {
  private readonly locks = new Map<string, Promise<unknown>>();
  private stopped = false;

  constructor(
    private readonly host: BotsHost,
    private readonly store: StewardshipStore,
    private readonly startChat: StartDutyChat,
    private readonly directory = join(pluginDataPath(), "steward"),
    /** Forwards non-[no-reply] alerts from a duty chat to its linked channel. */
    private readonly sendToChannel: (channelId: string, text: string, key: string) => Promise<unknown> = async () => {},
    private readonly notify: (title: string, body: string) => void = () => {},
    /** The bot waiting for this session's next turn through continue_session, which reports it itself. */
    private readonly watchedBy: (agentId: string) => Promise<string | null> = async () => null,
  ) {}

  private readonly warned = new Set<string>();

  /** Tells the person once per chat and mode why its updates are held. */
  private warn(chatId: string, mode: string, message: string): void {
    const key = `${chatId}:${mode}`;
    if (this.warned.has(key)) return;
    this.warned.add(key);
    console.error(`paseo-bots: ${message}`);
  }

  private exclusive<T>(id: string, work: () => Promise<T>): Promise<T> {
    const next = (this.locks.get(id) ?? Promise.resolve()).catch(() => {}).then(work);
    this.locks.set(id, next);
    void next.finally(() => { if (this.locks.get(id) === next) this.locks.delete(id); }).catch(() => {});
    return next;
  }

  private folder(stewardshipId: string, kind: "events" | "batches"): string {
    return join(this.directory, stewardshipId, kind);
  }

  private async ensure(path: string): Promise<void> {
    await mkdir(path, { recursive: true, mode: 0o700 });
    await ensureRealDirectory(path);
  }

  /** Enabled stewardships this session belongs to and that want this kind of event. */
  private async matching(agent: HookAgent, kind: StewardEventKind): Promise<Stewardship[]> {
    if (agent.background) return [];
    // A bot's own workers report to it directly; its stewardship would only repeat them.
    const worker = workerOrigin(agent.metadata);
    const matched = (await this.store.list()).filter((entry) => entry.enabled && entry.events[kind] && inScope(entry.scope, agent) && worker?.botId !== entry.botId);
    // A session handed to a bot by name is reported once, under that handoff, not again under the bot's wider stewardship.
    const named = new Set(matched.filter((entry) => entry.scope.kind === "agents").map((entry) => entry.botId));
    const watcher = matched.length ? await this.watchedBy(agent.id).catch(() => null) : null;
    const all = matched.filter((entry) => (entry.scope.kind === "agents" || !named.has(entry.botId)) && entry.botId !== watcher);
    if (!all.length) return [];
    // Bot chats, including duty chats, are never stewarded: bots would wake each other.
    if (await this.host.botIdOf(agent.id)) return [];
    return all;
  }

  async onTurn(event: TurnEvent, paseo: PaseoApi, stats: TurnStats | null = null): Promise<void> {
    if (this.stopped) return;
    const duty = (await this.store.list()).filter((entry) => entry.chatId === event.agent.id);
    if (duty.length) {
      // A duty chat finished its turn: forward any non-[no-reply] alert to its linked channel, then flush waiting updates.
      const linked = event.outcome.kind === "canceled" ? [] : duty.filter((entry) => entry.channelId);
      if (linked.length) {
        const page = await paseo.agents.ref(event.agent.id).timeline.refetch({ direction: "tail", projection: "projected", limit: 1, wholeTurns: true }).catch(() => null);
        const entries = event.turnId ? (page?.entries ?? []).filter((entry) => entry.turnId === event.turnId) : (page?.entries ?? []);
        const reply = [...entries].reverse().find(({ item }) => item.type === "assistant_message" && item.text.trim());
        let text = reply?.item.type === "assistant_message" ? reply.item.text.trim() : "";
        if (event.outcome.kind === "failed") text = text || "Something went wrong on my side. Check the chat in Paseo.";
        if (text && !text.startsWith(NO_REPLY)) {
          const key = `${event.agent.id}:${event.turnId ?? Date.now()}`;
          await Promise.all(
            linked.map((entry) =>
              this.sendToChannel(entry.channelId!, text, key).catch((error: unknown) =>
                console.error("paseo-bots: couldn't forward a stewardship alert", error),
              ),
            ),
          );
        }
      }
      await Promise.all(duty.map((entry) => this.flush(entry.id)));
      return;
    }
    // A canceled turn was stopped by someone; it isn't news for the steward.
    if (event.outcome.kind === "canceled") return;
    const kind: StewardEventKind = event.outcome.kind === "failed" ? "failed" : "finished";
    const targets = await this.matching(event.agent, kind);
    if (!targets.length) return;
    const page = await paseo.agents.ref(event.agent.id).timeline.refetch({ direction: "tail", projection: "projected", limit: 1, wholeTurns: true }).catch(() => null);
    const entries = event.turnId ? (page?.entries ?? []).filter((entry) => entry.turnId === event.turnId) : [];
    const reply = [...entries].reverse().find(({ item }) => item.type === "assistant_message" && item.text.trim());
    const text = reply?.item.type === "assistant_message" ? reply.item.text : "";
    const outcome = event.outcome.kind === "failed" ? `Error: ${event.outcome.error.message}${text ? `\n\nLast reply:\n${text}` : ""}` : text;
    // The turn's measured cost and failures come first, so they survive shortening.
    const measured = stats ? statsLine(stats) : "";
    const failed = stats?.failures.slice(0, 3).map((failure) => `✗ ${failure.tool}: ${failure.error.slice(0, 160)}`).join("\n") ?? "";
    const detail = [measured && `【数据】${measured}`, failed, outcome].filter(Boolean).join("\n");
    const identity = event.turnId ?? `cursor:${page?.entries.at(-1)?.seqEnd ?? Date.now()}`;
    await this.capture(targets, (stewardshipId) => ({
      id: digest([stewardshipId, event.agent.id, identity, kind]),
      kind,
      agentId: event.agent.id,
      title: event.agent.title?.trim() || "Untitled session",
      cwd: event.agent.cwd,
      detail: shorten(detail),
      requestId: null,
      at: Date.now(),
    }));
  }

  async onPermission(event: PermissionEvent): Promise<void> {
    if (this.stopped) return;
    const duty = (await this.store.list()).filter((entry) => entry.chatId === event.agent.id && entry.channelId);
    if (duty.length) {
      const what = event.request.title || event.request.name || "a tool";
      const key = `permission:${event.agent.id}:${event.request.id}`;
      await Promise.all(
        duty.map((entry) =>
          this.sendToChannel(entry.channelId!, `Waiting for your approval in Paseo: ${what}.`, key).catch((error: unknown) =>
            console.error("paseo-bots: couldn't forward a stewardship permission request", error),
          ),
        ),
      );
      return;
    }
    const targets = await this.matching(event.agent, "permission");
    if (!targets.length) return;
    const { request } = event;
    const input = request.input === undefined ? "" : JSON.stringify(request.input);
    const detail = [request.title, request.name && request.name !== request.title ? `Tool: ${request.name}` : "", request.description, input ? `Input: ${input.slice(0, 600)}` : ""].filter(Boolean).join("\n");
    await this.capture(targets, (stewardshipId) => ({
      id: digest([stewardshipId, event.agent.id, "permission", request.id]),
      kind: "permission",
      agentId: event.agent.id,
      title: event.agent.title?.trim() || "Untitled session",
      cwd: event.agent.cwd,
      detail: shorten(detail),
      requestId: request.id,
      at: Date.now(),
    }));
  }

  private async capture(targets: Stewardship[], make: (stewardshipId: string) => StewardEvent): Promise<void> {
    for (const target of targets) {
      const event = make(target.id);
      const folder = this.folder(target.id, "events");
      await this.ensure(folder);
      const path = join(folder, `${event.id}.json`);
      if ((await readRegularText(path, 64 * 1024)) === null) await atomicWrite(path, JSON.stringify(EventSchema.parse(event)));
      void this.flush(target.id).catch((error: unknown) => console.error("paseo-bots: couldn't deliver a stewardship update", error));
    }
  }

  /** Sends any waiting updates of every stewardship; called on a timer and after reconnecting. */
  async flushAll(): Promise<void> {
    if (this.stopped) return;
    for (const entry of await this.store.list()) {
      await this.flush(entry.id).catch((error: unknown) => console.error("paseo-bots: couldn't deliver a stewardship update", error));
    }
  }

  flush(stewardshipId: string): Promise<void> {
    return this.exclusive(stewardshipId, () => this.deliver(stewardshipId));
  }

  private async readJson<T>(path: string, schema: z.ZodType<T>): Promise<T | null> {
    const text = await readRegularText(path, 256 * 1024);
    return text === null ? null : schema.parse(JSON.parse(text));
  }

  private async list(folder: string): Promise<string[]> {
    try {
      return (await readdir(folder)).filter((name) => /^[A-Za-z0-9-]+\.json$/.test(name));
    } catch (error) {
      if (missingFile(error)) return [];
      throw error;
    }
  }

  private async deliver(stewardshipId: string): Promise<void> {
    if (this.stopped) return;
    const paseo = this.host.paseo;
    const stewardship = await this.store.get(stewardshipId);
    if (!paseo || !stewardship?.enabled) return;
    const bot = await this.host.bot(stewardship.botId);
    if (!bot || stewardBlocker(bot)) return;
    const batches = this.folder(stewardshipId, "batches");
    await this.ensure(batches);

    // An update that was written but not confirmed sent goes first, unchanged.
    const saved: Batch[] = [];
    for (const name of await this.list(batches)) {
      const batch = await this.readJson(join(batches, name), BatchSchema).catch(() => null);
      if (!batch) continue;
      if (batch.sentAt !== null && batch.sentAt < Date.now() - KEEP_SENT_MS) await rm(join(batches, name), { force: true });
      else saved.push(batch);
    }
    const unsent = saved.find((batch) => batch.sentAt === null);
    if (unsent) {
      if (!(await this.send(paseo, stewardship, bot, unsent))) return;
    }

    const events = this.folder(stewardshipId, "events");
    const waiting: StewardEvent[] = [];
    const staleEvents: StewardEvent[] = [];
    const cutoff = Date.now() - STALE_EVENT_MS;
    for (const name of await this.list(events)) {
      const event = await this.readJson(join(events, name), EventSchema).catch(() => null);
      if (!event) continue;
      if (event.at < cutoff) staleEvents.push(event);
      else waiting.push(event);
    }
    if (staleEvents.length) {
      await Promise.all(staleEvents.map((event) => rm(join(events, `${event.id}.json`), { force: true })));
      console.error(`paseo-bots: set aside ${staleEvents.length} stale stewardship event(s) older than ${STALE_EVENT_MS / 3_600_000}h`);
    }
    if (!waiting.length) return;
    if (saved.filter((batch) => batch.sentAt !== null && batch.sentAt > Date.now() - 3_600_000).length >= MAX_BATCHES_PER_HOUR) return;

    // Batch only while the duty chat can take it, so updates that arrive while it works travel together.
    const chat = await this.dutyChat(paseo, stewardship);
    if (chat === "busy") return;

    const current: StewardEvent[] = [];
    for (const event of orderEvents(waiting)) {
      if (event.kind === "permission" && !(await this.stillPending(paseo, event))) {
        await rm(join(events, `${event.id}.json`), { force: true });
        continue;
      }
      current.push(event);
    }
    if (!current.length) return;
    const batch: Batch = {
      id: newUuid(),
      text: batchText(stewardship, current),
      chatId: chat ?? newUuid(),
      newChat: chat === null,
      chatBatches: chat === null ? 1 : stewardship.chatBatches + 1,
      createdAt: Date.now(),
      sentAt: null,
    };
    await atomicWrite(join(batches, `${batch.id}.json`), JSON.stringify(BatchSchema.parse(batch)));
    await Promise.all(current.map((event) => rm(join(events, `${event.id}.json`), { force: true })));
    await this.send(paseo, stewardship, bot, batch);
  }

  /** The duty chat to append to, "busy" if it can't take an update now, or null to start a new one. */
  private async dutyChat(paseo: PaseoApi, stewardship: Stewardship): Promise<string | "busy" | null> {
    const target = stewardship.chatId;
    if (!target || stewardship.chatBatches >= MAX_BATCHES_PER_CHAT) return null;
    const snapshot = await paseo.agents.ref(target).refresh().catch(() => null);
    const agent = snapshot?.agent;
    // Never append session updates into a channel or group follow-up chat; start a dedicated duty chat instead.
    if (!agent || agent.archivedAt || agent.labels?.[CHANNEL_LABEL]) return null;
    if (agent.status === "running" || agent.status === "initializing" || agent.pendingPermissions?.length) return "busy";
    const blocked = chatModeBlocker(agent);
    if (blocked) {
      this.warn(target, agent.currentModeId ?? "", blocked);
      return "busy";
    }
    return target;
  }

  private async stillPending(paseo: PaseoApi, event: StewardEvent): Promise<boolean> {
    const snapshot = await paseo.agents.ref(event.agentId).refresh().catch(() => null);
    return Boolean(snapshot?.agent.pendingPermissions?.some((request) => request.id === event.requestId));
  }

  /** Sends a saved batch; false when the duty chat is busy and it has to wait. */
  private async send(paseo: PaseoApi, stewardship: Stewardship, bot: Bot, batch: Batch): Promise<boolean> {
    const path = join(this.folder(stewardship.id, "batches"), `${batch.id}.json`);
    if (batch.newChat) {
      // The chat id was picked and saved first, so a retry finds a chat that was created.
      const existing = await paseo.agents.ref(batch.chatId).refresh().catch(() => null);
      if (!existing) {
        await this.startChat(bot, { prompt: batch.text, title: `${bot.name} · 工作台`, labels: { [STEWARD_LABEL]: stewardship.id }, agentId: batch.chatId, instructions: STEWARD_RULES, background: true });
      }
    } else {
      const chat = await this.dutyChat(paseo, { ...stewardship, channelId: null, chatId: batch.chatId, chatBatches: 0 });
      if (chat === "busy") return false;
      if (chat === null) {
        // The duty chat was archived or deleted since; the same update starts a new one.
        const moved: Batch = { ...batch, chatId: newUuid(), newChat: true, chatBatches: 1 };
        await atomicWrite(path, JSON.stringify(BatchSchema.parse(moved)));
        return this.send(paseo, stewardship, bot, moved);
      }
      try {
        await paseo.agents.ref(batch.chatId).send(batch.text, { messageId: `bots-steward-${batch.id}`, activeTurnBehavior: "steer" });
      } catch (error) {
        // The daemon may have taken it before failing to confirm; resending could duplicate it.
        if (!(error instanceof Error && error.message.includes("agent_request_outcome_unknown"))) throw error;
        console.error("paseo-bots: a stewardship update may not have arrived", error);
      }
    }
    await atomicWrite(path, JSON.stringify(BatchSchema.parse({ ...batch, sentAt: Date.now() })));
    await this.store.recordChat(stewardship.id, batch.chatId, batch.chatBatches);
    return true;
  }

  /** Deletes a removed stewardship's waiting updates. */
  async forget(stewardshipId: string): Promise<void> {
    await this.exclusive(stewardshipId, () => rm(join(this.directory, stewardshipId), { recursive: true, force: true }));
  }

  async stop(): Promise<void> {
    this.stopped = true;
    await Promise.allSettled([...this.locks.values()]);
  }
}

import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { BotGroupSchema, BotMcpServerSchema, BotSchema, McpServerConfigSchema, McpToolSchema, TeamFileTeamSchema } from "./bot";
import { ProposalSchema, ProposalSkillSchema } from "./proposals";
import { StewardshipInputSchema, StewardshipSchema } from "./stewardship";
import { ChannelInputSchema, ChannelSchema, ChannelStatusSchema } from "./channels";
import { WorkItemSchema } from "./work";

const BotId = z.string().regex(/^[a-z0-9-]+$/);
/** "MEMORY.md" or a topic file such as "projects.md" (stored under memory/). */
const MemoryFileName = z.string().regex(/^[A-Za-z0-9 ._-]+\.md$/);
const SkillName = z.string().max(128).regex(/^[A-Za-z0-9._-]+$/).refine((id) => id !== "." && id !== "..", "Invalid skill name");

/**
 * Creates (if needed) the Bots project folder and this bot's folder inside it.
 * `root` backs the Bots project, `path` the bot's workspace.
 */
export const ensureBotHomeRpc = defineRpc({
  name: "bots.ensure-home",
  input: z.object({ botId: BotId }),
  output: z.object({ root: z.string(), path: z.string() }),
});

/** Sent by the app on start so the daemon side can run routines. */
export const helloRpc = defineRpc({
  name: "bots.hello",
  input: z.object({}),
  output: z.object({ scheduler: z.boolean() }),
});

const PromptSectionSchema = z.object({ title: z.string(), text: z.string() });

/** The bot's system prompt as it would be sent now, with its memory and skills; `message` (a new chat's first) picks its playbooks. */
export const systemPromptRpc = defineRpc({
  name: "bots.system-prompt",
  input: z.object({ bot: BotSchema, local: z.boolean(), message: z.string().max(100_000).optional(), continues: z.string().max(200).optional() }),
  output: z.object({ systemPrompt: z.string(), sections: z.array(PromptSectionSchema) }),
});

const MemoryFileSchema = z.object({ name: MemoryFileName, bytes: z.number(), lines: z.number(), topic: z.boolean() });

export const memoryListRpc = defineRpc({
  name: "bots.memory.list",
  input: z.object({ botId: BotId }),
  output: z.object({ folder: z.string(), files: z.array(MemoryFileSchema), injectedLines: z.number(), injectedBytes: z.number() }),
});

export const memoryReadRpc = defineRpc({
  name: "bots.memory.read",
  input: z.object({ botId: BotId, name: MemoryFileName }),
  output: z.object({ text: z.string(), revision: z.string().nullable() }),
});

export const memoryWriteRpc = defineRpc({
  name: "bots.memory.write",
  input: z.object({ botId: BotId, name: MemoryFileName, text: z.string().max(200_000), expectedRevision: z.string().regex(/^[a-f0-9]{64}$/).nullable().optional() }),
  output: z.object({ ok: z.boolean() }),
});

export const memoryDeleteRpc = defineRpc({
  name: "bots.memory.delete",
  input: z.object({ botId: BotId, name: MemoryFileName, expectedRevision: z.string().regex(/^[a-f0-9]{64}$/).nullable().optional() }),
  output: z.object({ ok: z.boolean() }),
});

const LogDay = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

/** The daily log: its days, and one day's text when `day` is given. */
export const memoryLogRpc = defineRpc({
  name: "bots.memory.log",
  input: z.object({ botId: BotId, day: LogDay.optional() }),
  output: z.object({ days: z.array(z.object({ day: z.string(), lines: z.number() })), text: z.string().nullable() }),
});

export const memoryLogDeleteRpc = defineRpc({
  name: "bots.memory.log-delete",
  input: z.object({ botId: BotId, day: LogDay }),
  output: z.object({ ok: z.boolean() }),
});

const JournalEntrySchema = z.object({
  id: z.string(),
  at: z.string(),
  file: z.string(),
  actor: z.enum(["bot", "you"]),
  via: z.enum(["chat", "app", "disk", "undo"]),
  chat: z.object({ id: z.string(), title: z.string() }).nullable(),
  kind: z.enum(["created", "edited", "deleted"]),
  diff: z.string(),
  added: z.number(),
  removed: z.number(),
  canUndo: z.boolean(),
});
export type JournalRow = z.infer<typeof JournalEntrySchema>;

/** Recent changes to a bot's memory files, newest first. */
export const memoryJournalRpc = defineRpc({
  name: "bots.memory.journal",
  input: z.object({ botId: BotId }),
  output: z.object({ entries: z.array(JournalEntrySchema) }),
});

/** Puts a memory file back the way it was before a change. */
export const memoryUndoRpc = defineRpc({
  name: "bots.memory.undo",
  input: z.object({ botId: BotId, id: z.string().regex(/^j-[a-z0-9]+$/) }),
  output: z.object({ ok: z.boolean() }),
});

const ImportedSkillSchema = z.object({ id: SkillName, description: z.string(), source: z.string() });

/** Imports skills into the library from "owner/repo", "owner/repo/path", a GitHub URL or a raw SKILL.md URL. */
export const skillImportRpc = defineRpc({
  name: "bots.library.import-skills",
  input: z.object({ source: z.string().min(1).max(500) }),
  output: z.object({ skills: z.array(ImportedSkillSchema) }),
});

export const skillReadRpc = defineRpc({
  name: "bots.library.read-skill",
  input: z.object({ id: SkillName }),
  output: z.object({ text: z.string(), sha: z.string().nullable(), missing: z.boolean(), path: z.string(), files: z.array(z.string()) }),
});

/** Creates or replaces a library skill's SKILL.md; returns its frontmatter description and hash. */
export const skillWriteRpc = defineRpc({
  name: "bots.library.write-skill",
  input: z.object({ id: SkillName, text: z.string().max(256_000) }),
  output: z.object({ description: z.string(), sha: z.string() }),
});

export const skillDeleteRpc = defineRpc({
  name: "bots.library.delete-skill",
  input: z.object({ id: SkillName }),
  output: z.object({ ok: z.boolean() }),
});

/** Starts or connects to an MCP server, lists its tools and disconnects. */
export const mcpProbeRpc = defineRpc({
  name: "bots.library.test-mcp",
  input: z.object({ config: McpServerConfigSchema, serverId: z.string().optional() }),
  output: z.discriminatedUnion("ok", [z.object({ ok: z.literal(true), tools: z.array(McpToolSchema) }), z.object({ ok: z.literal(false), error: z.string() })]),
});

/** MCP servers other apps on this computer have (Claude Code, Claude Desktop, Cursor), to import. */
export const mcpSourcesRpc = defineRpc({
  name: "bots.library.mcp-sources",
  input: z.object({}),
  output: z.object({ sources: z.array(z.object({ label: z.string(), count: z.number(), json: z.string() })) }),
});

/** One run of a routine, like Paseo's ScheduleRun. */
export const RoutineRunSchema = z.object({
  id: z.string(),
  trigger: z.enum(["schedule", "manual", "webhook"]),
  /** When the run was due; for manual and webhook runs, when it was asked for. */
  scheduledFor: z.string(),
  startedAt: z.string(),
  endedAt: z.string().nullable(),
  /** "partial": the run finished, but left out steps nobody approved in time (see `skipped`). */
  status: z.enum(["running", "succeeded", "partial", "failed", "canceled", "skipped-busy", "skipped-missed"]),
  agentId: z.string().nullable(),
  /** The start of the bot's reply once the run finished. */
  output: z.string().nullable(),
  error: z.string().nullable(),
  /** What a running run is waiting for the person to approve. */
  waitingFor: z.string().nullable().optional(),
  /** Steps refused because nobody approved them in time; the run carried on without them. */
  skipped: z.array(z.string()).optional(),
});
export type RoutineRun = z.infer<typeof RoutineRunSchema>;

/** A run's card in the routine's results chat: a plugin timeline item that's replaced (same id) when the run finishes. */
export const RoutineRunCardSchema = RoutineRunSchema.pick({ trigger: true, scheduledFor: true, status: true, agentId: true, output: true, error: true, waitingFor: true, skipped: true }).extend({ routineName: z.string() });
export type RoutineRunCard = z.infer<typeof RoutineRunCardSchema>;
export const ROUTINE_RUN_CARD = { kind: "routine-run", version: 1 } as const;

export const RoutineRecordSchema = z.object({
  /** The last time the schedule fired (runs, skips and misses), which the next due time counts from. */
  lastRunAt: z.string().nullable(),
  /** The latest runs, oldest first. */
  runs: z.array(RoutineRunSchema),
  /** Hashes of manual tool requests survive history trimming, so an old retry never reruns work. */
  manualRequests: z.record(z.string(), z.string()).optional(),
});
export type RoutineRecord = z.infer<typeof RoutineRecordSchema>;

export const routineStatusRpc = defineRpc({
  name: "bots.routines.status",
  input: z.object({}),
  output: z.object({ scheduler: z.boolean(), timeZone: z.string(), error: z.string().nullable(), routines: z.record(z.string(), RoutineRecordSchema) }),
});

export const routineRunNowRpc = defineRpc({
  name: "bots.routines.run-now",
  input: z.object({ botId: BotId, routineId: z.string() }),
  output: z.object({ run: RoutineRunSchema }),
});

export const routineCancelRunRpc = defineRpc({
  name: "bots.routines.cancel-run",
  input: z.object({ botId: BotId, routineId: z.string().min(1).max(100), runId: z.string().min(1).max(100) }).strict(),
  output: z.object({ run: RoutineRunSchema, sessionReopened: z.boolean() }),
});

/** The routine's webhook URL on this host; `rotate` replaces its secret so the old URL stops working. */
export const routineWebhookRpc = defineRpc({
  name: "bots.routines.webhook",
  input: z.object({ routineId: z.string().regex(/^[a-z0-9-]+$/), rotate: z.boolean().optional() }),
  output: z.object({ url: z.string() }),
});

/** A shareable bot file: identity, soul, its skills and MCP servers, routines (paused) and optionally memory. Secrets are redacted. */
export const exportBotRpc = defineRpc({
  name: "bots.export",
  input: z.object({ bot: BotSchema, includeMemory: z.boolean() }),
  output: z.object({ json: z.string() }),
});

/** Writes an exported bot's files for `botId`; returns the bot fields to save and what to add to the library. */
export const importBotRpc = defineRpc({
  name: "bots.import",
  input: z.object({ botId: BotId, json: z.string().max(5_000_000) }),
  output: z.object({ bot: BotSchema, skills: z.array(ImportedSkillSchema), mcpServers: z.array(BotMcpServerSchema) }),
});

const ImportedBotSchema = z.object({ bot: BotSchema, skills: z.array(ImportedSkillSchema), mcpServers: z.array(BotMcpServerSchema) });

/** Several bots in one team file, with the teams they're on; secrets are redacted as in single exports. */
export const exportTeamRpc = defineRpc({
  name: "bots.export-team",
  input: z.object({ bots: z.array(BotSchema).min(1).max(50), groups: z.array(BotGroupSchema).max(50).default([]), includeMemory: z.boolean() }),
  output: z.object({ json: z.string() }),
});

/** Imports a team file, or a single bot file, as new bots and teams. */
export const importTeamRpc = defineRpc({
  name: "bots.import-team",
  input: z.object({ json: z.string().max(20_000_000) }),
  output: z.object({ bots: z.array(ImportedBotSchema), teams: z.array(TeamFileTeamSchema) }),
});

/** Stores a picked file on this host so it can be sent as an `uploaded_file` attachment. */
export const uploadRpc = defineRpc({
  name: "bots.upload",
  input: z.object({ botId: BotId, fileName: z.string().min(1).max(255), dataBase64: z.string().max(36_000_000) }),
  output: z.object({ path: z.string(), size: z.number() }),
});

// ---------------------------------------------------------------- connected apps

const AppCardSchema = z.object({ slug: z.string(), name: z.string(), description: z.string(), logo: z.string().nullable(), domain: z.string().nullable(), noAuth: z.boolean() });
const AppAccountSchema = z.object({ id: z.string(), slug: z.string(), status: z.enum(["connected", "pending", "failed"]), alias: z.string().nullable(), name: z.string().nullable(), wordId: z.string().nullable() });

/** A sign-in a bot started, as its chat shows it. */
export const APP_SIGN_IN_CARD = { kind: "app-sign-in", version: 1 } as const;
export const AppSignInSchema = z.object({ slug: z.string(), url: z.string(), wordId: z.string().nullable(), alias: z.string().nullable() });
const Alias = z.string().max(40).regex(/^[\w .@+-]*$/, "Use letters, numbers, spaces, dots and dashes");
const AppSlug = z.string().regex(/^[a-z0-9_-]+$/);

const ComposioLogin = z.object({ url: z.string().url(), code: z.string(), expiresAt: z.string() });

/** Sign-in progress and account details, with credentials kept on the host. */
export const appsStatusRpc = defineRpc({
  name: "bots.apps.status",
  input: z.object({}),
  output: z.object({
    configured: z.boolean(),
    keyHint: z.string().nullable(),
    account: z.object({ email: z.string(), organization: z.string() }).nullable(),
    login: ComposioLogin.nullable(),
    loginError: z.string().nullable(),
  }),
});

export const appsLoginRpc = defineRpc({
  name: "bots.apps.login",
  input: z.object({}),
  output: ComposioLogin,
});

export const appsCancelLoginRpc = defineRpc({
  name: "bots.apps.cancel-login",
  input: z.object({}),
  output: z.object({ ok: z.boolean() }),
});

export const appsRemoveKeyRpc = defineRpc({
  name: "bots.apps.remove-key",
  input: z.object({}),
  output: z.object({ ok: z.boolean() }),
});

export const appsCatalogRpc = defineRpc({
  name: "bots.apps.catalog",
  input: z.object({}),
  output: z.object({ apps: z.array(AppCardSchema) }),
});

export const appsAccountsRpc = defineRpc({
  name: "bots.apps.accounts",
  input: z.object({ fresh: z.boolean().optional() }),
  output: z.object({ accounts: z.array(AppAccountSchema) }),
});

/** A Composio-hosted sign-in link for an app; `alias` names the new account. */
export const appsConnectRpc = defineRpc({
  name: "bots.apps.connect",
  input: z.object({ slug: AppSlug, alias: Alias.optional() }),
  output: z.object({ url: z.string() }),
});

/** Names an account (unique per app); "" clears the name. */
export const appsRenameRpc = defineRpc({
  name: "bots.apps.rename",
  input: z.object({ accountId: z.string().min(1).max(200), alias: Alias }),
  output: z.object({ ok: z.boolean() }),
});

/** An app's tools, and which ones Composio marks read-only, for choosing what a bot may run. */
export const appsToolsRpc = defineRpc({
  name: "bots.apps.tools",
  input: z.object({ slug: AppSlug }),
  output: z.object({ tools: z.array(z.object({ slug: z.string(), name: z.string(), readOnly: z.boolean() })) }),
});

export const appsDisconnectRpc = defineRpc({
  name: "bots.apps.disconnect",
  input: z.object({ accountId: z.string().min(1).max(200) }),
  output: z.object({ ok: z.boolean() }),
});

/**
 * The plugin's MCP servers for a new chat of a local bot: its tools, and
 * connected apps when the bot uses them. `agentId` is the chat's id, picked
 * before the chat is created.
 */
export const mountRpc = defineRpc({
  name: "bots.mount",
  input: z.object({ botId: BotId, agentId: z.uuid() }),
  output: z.object({ tools: McpServerConfigSchema, apps: McpServerConfigSchema.nullable() }),
});

// ---------------------------------------------------------------- proposals

const ProposalId = z.string().regex(/^p-[a-z0-9]+$/);

/** A proposal a bot made in a chat; null once it's gone. */
export const proposalGetRpc = defineRpc({
  name: "bots.proposals.get",
  input: z.object({ id: ProposalId }),
  output: z.object({ proposal: ProposalSchema.nullable() }),
});

/** Validates without side effects; only receipts for retired cards may be removed. */
export const proposalPrepareRpc = defineRpc({
  name: "bots.proposals.prepare",
  input: z.object({ id: ProposalId, receiptIds: z.array(ProposalId).max(200) }),
  output: z.object({ proposal: ProposalSchema, skill: ProposalSkillSchema.optional(), expiredReceiptIds: z.array(ProposalId) }),
});

/** Completes an application already committed to settings, then notifies its original chat. */
export const proposalAcceptRpc = defineRpc({
  name: "bots.proposals.accept",
  input: z.object({ id: ProposalId }),
  output: z.object({ proposal: ProposalSchema }),
});

export const proposalDismissRpc = defineRpc({
  name: "bots.proposals.dismiss",
  input: z.object({ id: ProposalId }),
  output: z.object({ proposal: ProposalSchema }),
});

// ---------------------------------------------------------------- allowed commands

const CommandRuleSchema = z.discriminatedUnion("kind", [
  z.object({ id: z.string(), kind: z.literal("command"), match: z.enum(["exact", "prefix"]), command: z.string(), cwd: z.string() }),
  z.object({ id: z.string(), kind: z.literal("tool"), tool: z.string(), cwd: z.string() }),
]);

/** What a bot does without asking: exact commands, command prefixes and tools, each in a folder. */
export const commandListRpc = defineRpc({
  name: "bots.commands.list",
  input: z.object({ botId: BotId }),
  output: z.object({ rules: z.array(CommandRuleSchema) }),
});

/** `command` alone saves an exact command; `match: "prefix"` a prefix; `tool` a tool (command is ignored). */
export const commandAllowRpc = defineRpc({
  name: "bots.commands.allow",
  input: z.object({
    botId: BotId,
    command: z.string().max(16_384),
    cwd: z.string().min(1).max(4_096),
    match: z.enum(["exact", "prefix"]).optional(),
    tool: z.string().min(1).max(200).optional(),
  }),
  output: z.object({ rule: CommandRuleSchema }),
});

export const commandRemoveRpc = defineRpc({
  name: "bots.commands.remove",
  input: z.object({ botId: BotId, id: z.string() }),
  output: z.object({ ok: z.boolean() }),
});

// ---------------------------------------------------------------- stewardship

/** Stewardships of one bot, or all of them; `blocker` explains why a bot can't steward. */
export const stewardListRpc = defineRpc({
  name: "bots.steward.list",
  input: z.object({ botId: BotId.optional() }),
  output: z.object({ stewardships: z.array(StewardshipSchema), blockers: z.record(z.string(), z.string()) }),
});

export const stewardSaveRpc = defineRpc({
  name: "bots.steward.save",
  input: StewardshipInputSchema,
  output: z.object({ stewardship: StewardshipSchema }),
});

export const stewardRemoveRpc = defineRpc({
  name: "bots.steward.remove",
  input: z.object({ id: z.string().min(1).max(100) }),
  output: z.object({ ok: z.boolean() }),
});

// ---------------------------------------------------------------- workers

const WorkerSummarySchema = z.object({
  id: z.string(), title: z.string(), status: z.string(), waitingForPermission: z.boolean(), branch: z.string().nullable(),
  cwd: z.string(), pullRequest: z.string().nullable(), reply: z.string(), updatedAt: z.string(), archived: z.boolean(),
});

/** A bot's recent workers: coding sessions it started in their own worktrees. */
export const workersListRpc = defineRpc({
  name: "bots.workers.list",
  input: z.object({ botId: BotId }),
  output: z.object({ workers: z.array(WorkerSummarySchema) }),
});

export const ManagedSessionSummarySchema = z.object({
  id: z.string(),
  kind: z.enum(["worker", "session", "handoff", "bot_chat"]),
  title: z.string(),
  subtitle: z.string().nullable(),
  status: z.string(),
  waitingForPermission: z.boolean(),
  permissionSummary: z.string().nullable(),
  targetBotId: z.string().nullable(),
  stewardshipId: z.string().nullable(),
  cwd: z.string(),
  updatedAt: z.string(),
  archived: z.boolean(),
  /** Title of the work item this worker is on; absent from older hosts. */
  workTitle: z.string().optional(),
});
export type ManagedSessionSummary = z.infer<typeof ManagedSessionSummarySchema>;

/** The bot's work board: open items, and recently closed ones. */
export const workListRpc = defineRpc({
  name: "bots.work.list",
  input: z.object({ botId: BotId }),
  output: z.object({ items: z.array(WorkItemSchema) }),
});

/** The person's decision about one branch on a work item; `patch` is the change they were looking at. */
export const workActRpc = defineRpc({
  name: "bots.work.act",
  input: z.object({
    botId: BotId,
    workId: z.string().min(1).max(40),
    workerId: z.string().min(1).max(200),
    action: z.enum(["approve", "return", "retry", "landed", "confirm", "broken", "waive", "drop"]),
    text: z.string().max(5_000).optional(),
    patch: z.string().max(100).optional(),
  }),
  output: z.object({ item: WorkItemSchema }),
});

/** All child sessions managed by this bot: workers, continued sessions, /bot handoffs and delegated bot chats. */
export const managedSessionsRpc = defineRpc({
  name: "bots.managed-sessions.list",
  input: z.object({ botId: BotId }),
  output: z.object({ sessions: z.array(ManagedSessionSummarySchema) }),
});

/** A bot's one-line state for its sidebar row. */
export const BotSummarySchema = z.object({
  /** The most pressing thing about the bot, or null when nothing is going on. */
  text: z.string().nullable(),
  /** Latest activity: its main chat or any of its sessions. */
  at: z.string().nullable(),
  /** The main chat's own latest activity. */
  mainAt: z.string().nullable(),
  /** Work items waiting on the person (waiting_user or review). */
  waitingWork: z.number(),
  /** Approvals, errored sessions and waiting work items together. */
  needsYou: z.number(),
});
export type BotSummary = z.infer<typeof BotSummarySchema>;

/** Managed child sessions grouped by botId across all active bots on this host (for sidebar cockpit). */
export const allManagedSessionsRpc = defineRpc({
  name: "bots.managed-sessions.all",
  input: z.object({
    /** The host the asking client knows this daemon as; a bot set to run on it counts as local. Older hosts ignore it. */
    selfHostId: z.string().optional(),
  }),
  output: z.object({
    byBotId: z.record(z.string(), z.array(ManagedSessionSummarySchema)),
    /** Absent from hosts with an older plugin. */
    summaryByBotId: z.record(z.string(), BotSummarySchema).optional(),
  }),
});

/** Removes a continued session from the bot's managed child sessions list. */
export const unwatchSessionRpc = defineRpc({
  name: "bots.managed-sessions.unwatch",
  input: z.object({ botId: BotId, agentId: z.string().min(1).max(200) }),
  output: z.object({ ok: z.boolean() }),
});

// ---------------------------------------------------------------- channels

/** Channels (such as Feishu) of one bot, or all, with each one's listener status. */
export const channelListRpc = defineRpc({
  name: "bots.channels.list",
  input: z.object({ botId: BotId.optional() }),
  output: z.object({ channels: z.array(ChannelSchema.extend({ status: ChannelStatusSchema })) }),
});

export const channelSaveRpc = defineRpc({
  name: "bots.channels.save",
  input: ChannelInputSchema,
  output: z.object({ channel: ChannelSchema }),
});

export const channelRemoveRpc = defineRpc({
  name: "bots.channels.remove",
  input: z.object({ id: z.string().min(1).max(100) }),
  output: z.object({ ok: z.boolean() }),
});

// ---------------------------------------------------------------- drafts

const DraftViewSchema = z.object({
  id: z.string(), channelId: z.string(), to: z.string(), original: z.string(), text: z.string(), route: z.string().nullable(),
  createdAt: z.number(), state: z.enum(["pending", "sent", "discarded", "failed"]), auto: z.boolean(), error: z.string().nullable().optional(),
});

/** Answers waiting for approval, and recent sent or failed ones. */
export const draftListRpc = defineRpc({
  name: "bots.drafts.list",
  input: z.object({}),
  output: z.object({ drafts: z.array(DraftViewSchema) }),
});

export const draftSendRpc = defineRpc({
  name: "bots.drafts.send",
  input: z.object({ channelId: z.string().min(1).max(100), id: z.string().regex(/^[a-f0-9]{64}$/), text: z.string().max(8_000).optional() }),
  output: z.object({ draft: DraftViewSchema }),
});

export const draftDiscardRpc = defineRpc({
  name: "bots.drafts.discard",
  input: z.object({ channelId: z.string().min(1).max(100), id: z.string().regex(/^[a-f0-9]{64}$/) }),
  output: z.object({ ok: z.boolean() }),
});

// ---------------------------------------------------------------- home

/** Today's numbers for people's sessions on this host, for a bot's home. */
export const statsTodayRpc = defineRpc({
  name: "bots.stats.today",
  input: z.object({}),
  output: z.object({
    sessions: z.number(), turns: z.number(), failedTurns: z.number(), runningMs: z.number(), inputTokens: z.number(), outputTokens: z.number(),
    costUsd: z.number(), toolCalls: z.number(), toolFailures: z.number(),
    slowest: z.array(z.object({ agentId: z.string(), title: z.string(), ms: z.number() })),
    topFailures: z.array(z.object({ tool: z.string(), error: z.string(), count: z.number() })),
  }),
});

/** Hands one session to a bot by name: a stewardship over just that session, with the goal as its instructions. */
export const handoffSessionRpc = defineRpc({
  name: "bots.sessions.handoff",
  input: z.object({ agentId: z.string().min(1).max(200), bot: z.string().max(100), goal: z.string().max(4_000) }),
  output: z.object({ botId: z.string(), botName: z.string(), stewardshipId: z.string() }),
});

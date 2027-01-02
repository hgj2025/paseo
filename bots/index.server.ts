import { homedir } from "node:os";
import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";
import type { PaseoApi } from "./server/paseo";
import { ensureBotHome, ensureBotsHome, migrateRenamedPluginData } from "./server/bot-home";
import { turnEnded, turnStarted } from "./server/activity";
import { CommandAllowlist } from "./server/commands";
import { MemoryJournal } from "./server/journal";
import { deleteLogDay, listLogDays, listMemory, readLogDay, readMemory } from "./server/memory";
import { systemPrompt } from "./server/prompt";
import { RoutineScheduler } from "./server/scheduler";
import { exportBot, exportTeam, importBot, importTeam } from "./server/share";
import { deleteSkill, importSkills, migrateBotSkills, readSkill, writeSkill } from "./server/library";
import { probeMcpServer } from "./server/mcp-probe";
import { mcpSources } from "./server/mcp-sources";
import { McpOAuth } from "./server/mcp-oauth";
import { McpOAuthProxy } from "./server/mcp-oauth-proxy";
import { registerMcpOAuthLifecycle } from "./server/mcp-oauth-lifecycle";
import { mcpOAuthCancelRpc, mcpOAuthDisconnectRpc, mcpOAuthFinishRpc, mcpOAuthStartRpc, mcpOAuthStatusRpc } from "./shared/mcp-oauth";
import { accounts, appTools, catalog, connect, disconnect, removeKey, renameAccount, startLogin, cancelLogin, status as appsStatus } from "./server/composio";
import { BotsHost } from "./server/host";
import { registerInteractions } from "./server/interactions";
import { registerHandoffs } from "./server/handoffs";
import { connectSchedulerHost } from "./server/connection";
import { Relay } from "./server/relay";
import { acceptProposal, dismissProposal, getProposal, prepareProposal, registerProposalNotifications } from "./server/proposals";
import { BOT_TOOLS } from "./server/tools";
import { saveUpload } from "./server/uploads";
import { botSettings, EMPTY_LIBRARY } from "./shared/bot";
import { approvalReason, type Effect, permissionSubject, shouldAutoApproveMainChat, type Workspace } from "./shared/rules";
import { startChat } from "./server/chats";
import { StewardEvents, StewardshipStore, stewardBlocker } from "./server/stewardship";
import { listActiveAgents, listAllManagedSessions, listManagedSessions, listWorkers, WorkerReports } from "./server/workers";
import { SingleFlight } from "./server/single-flight";
import type { BotSummary, ManagedSessionSummary } from "./shared/rpc";
import { summarizeBots } from "./server/bot-summary";
import { ChannelService, ChannelStore } from "./server/channels";
import { setDraftService } from "./server/tools/drafts";
import { setTelemetry } from "./server/tools/stats";
import { setSessionReports } from "./server/tools/projects";
import { setWorkerReports } from "./server/tools/workers";
import { setPipeline, setWorkBoard } from "./server/tools/work";
import { Pipeline } from "./server/pipeline";
import { MAIN_CHAT_LABEL, ROUTINE_LABEL } from "./shared/chat";
import { CHANNEL_LABEL } from "./shared/channels";
import { MainGuard, type ToolCall } from "./server/main-guard";
import { ApprovalLog, describeRequest, scriptsField, sessionKind, type ApprovalDecision } from "./server/approval-log";
import { ApprovalGate, type PolicyLogField } from "./server/approval-gate";
import { ApprovalDigest } from "./server/approval-digest";
import { fileProbe, readLocalScript } from "./server/script-files";
import { judgedSubject, OwnScripts } from "./server/own-scripts";
import { setGuardedProcesses, setPathProbe } from "./shared/effects";
import { currentPaseoProcesses, paseoProcesses } from "./server/paseo-processes";
import { setScriptReader } from "./shared/shell-read-only";
import { EDIT_REFUSED, LOOKUPS_REFUSED } from "./shared/coordination";
import { RUNAWAY_REFUSED, TurnMeter } from "./shared/runaway";
import { readHandover } from "./server/handover";
import { tidyAll, tidyWork } from "./server/tidy";
import { PullRequestWatch } from "./server/pr-watch";
import { WorkBoard } from "./server/work-board";
import { TurnTelemetry } from "./server/telemetry";
import { restoreBotModes } from "./server/mode-guard";
import { PermissionWatchdog } from "./server/permission-watchdog";
import { approvesRoutine, routineGateWorkspace } from "./server/routine-approvals";
import { personOnly } from "./shared/person-only";
import { summarize } from "./shared/telemetry";
import { workerOrigin } from "./shared/workers";
import {
  allManagedSessionsRpc,
  commandAllowRpc,
  commandListRpc,
  commandRemoveRpc,
  ensureBotHomeRpc,
  exportBotRpc,
  exportTeamRpc,
  helloRpc,
  importBotRpc,
  importTeamRpc,
  managedSessionsRpc,
  workActRpc,
  workListRpc,
  memoryDeleteRpc,
  memoryJournalRpc,
  memoryListRpc,
  memoryLogDeleteRpc,
  memoryLogRpc,
  memoryReadRpc,
  memoryUndoRpc,
  memoryWriteRpc,
  mountRpc,
  mcpProbeRpc,
  mcpSourcesRpc,
  proposalAcceptRpc,
  proposalDismissRpc,
  proposalGetRpc,
  proposalPrepareRpc,
  appsAccountsRpc,
  appsCatalogRpc,
  appsConnectRpc,
  appsDisconnectRpc,
  appsRenameRpc,
  appsToolsRpc,
  appsRemoveKeyRpc,
  appsLoginRpc,
  appsCancelLoginRpc,
  appsStatusRpc,
  routineRunNowRpc,
  routineCancelRunRpc,
  routineStatusRpc,
  routineWebhookRpc,
  skillDeleteRpc,
  skillImportRpc,
  skillReadRpc,
  skillWriteRpc,
  stewardListRpc,
  stewardRemoveRpc,
  stewardSaveRpc,
  channelListRpc,
  channelRemoveRpc,
  channelSaveRpc,
  draftDiscardRpc,
  draftListRpc,
  draftSendRpc,
  statsTodayRpc,
  handoffSessionRpc,
  systemPromptRpc,
  unwatchSessionRpc,
  workersListRpc,
  uploadRpc,
} from "./shared/rpc";

/** How long a managed-session list is reused; the sidebar and board poll every 15–30s. */
const MANAGED_LIST_TTL_MS = 2_500;

export default function contribute(server: PluginServerContext) {
  try {
    migrateRenamedPluginData();
  } catch (error) {
    console.error("paseo-bots: couldn't move the data of the old paseo-bot plugin", error);
  }
  // Moves the old folder if needed and writes the Bots project icon.
  void ensureBotsHome()
    .then(migrateBotSkills)
    .catch((error: unknown) => console.error("paseo-bots: couldn't prepare the Bots folder", error));
  const settings = server.registerSettings(botSettings);
  const library = async () => {
    const state = await settings.read();
    return state.status === "ready" ? (state.values.library ?? EMPTY_LIBRARY) : EMPTY_LIBRARY;
  };
  const host = new BotsHost(settings);
  // Paseo 0.23+ provides a long-lived daemon-owned service client on PluginServerContext at startup.
  const serverPaseo = (server as unknown as { paseo?: PaseoApi }).paseo;
  if (serverPaseo) host.attach(serverPaseo, false, true);
  const stopInteractions = registerInteractions(server, host);
  const stopHandoffs = registerHandoffs(server, host);
  const stopProposalNotifications = registerProposalNotifications(server, host);
  const disconnectSchedulerHost = connectSchedulerHost(host);
  // Bots' tools and connected apps go through this relay; it reads the saved settings on every call.
  const relay = new Relay(host, BOT_TOOLS);
  const oauth = new McpOAuth(host, () => relay.start());
  const oauthProxy = new McpOAuthProxy(host, relay, oauth);
  registerMcpOAuthLifecycle(server, host, oauthProxy);
  void relay.start().catch((error: unknown) => console.error("paseo-bots: couldn't start the relay", error));
  // Goes to the app, and as a push to the phone when the person isn't at a desktop client (the daemon decides by presence).
  const sendDesktopNotice = (title: string, body: string, open?: { agentId: string; key: string }) => {
    const input = { title, body, ...(open ? { key: open.key, open: { type: "agent" as const, agentId: open.agentId } } : {}) };
    void (server as unknown as { notifications?: { send(input: { title: string; body: string; key?: string; open?: { type: "agent"; agentId: string } }): Promise<unknown> } }).notifications?.send(input).catch(() => {});
  };
  // The bot's channel (or any enabled one) reaches the owner away from the app; channels are set up below.
  const notifyOwner = async (botId: string, text: string, key: string) => {
    const enabled = (await channelStore.list()).filter((ch) => ch.enabled);
    const target = enabled.find((ch) => ch.botId === botId) ?? enabled[0];
    if (target) await channels.notifyOwner(target.id, text, key);
  };
  const scheduler = new RoutineScheduler(host, relay, { notify: sendDesktopNotice, notifyOwner });
  const journal = new MemoryJournal();
  const commands = new CommandAllowlist();
  const telemetry = new TurnTelemetry();
  setTelemetry(telemetry);
  const stewardships = new StewardshipStore();
  const channelStore = new ChannelStore();
  const channels = new ChannelService(
    host,
    channelStore,
    (bot, input) => startChat(host, relay, bot, input),
    undefined,
    undefined,
    // Notifications came in Paseo 0.18; the plugin's SDK types (0.16) predate them, so it's optional here.
    sendDesktopNotice,
    async (botId) => (await host.bot(botId))?.name ?? null,
  );
  setDraftService(channels);
  const syncChannels = () => { void channels.sync().catch((error: unknown) => console.error("paseo-bots: couldn't start channel listeners", error)); };
  const steward = new StewardEvents(
    host,
    stewardships,
    (bot, input) => startChat(host, relay, bot, input),
    undefined,
    (channelId, text, key) => channels.notifyOwner(channelId, text, key),
    sendDesktopNotice,
    (agentId) => reports.watchedBy(agentId),
  );
  const watchdog = new PermissionWatchdog(host, {
    desktop: sendDesktopNotice,
    channel: notifyOwner,
  });
  const flushSteward = () => { void steward.flushAll().catch((error: unknown) => console.error("paseo-bots: couldn't deliver stewardship updates", error)); };
  const detachSteward = host.onAttach(flushSteward);
  const board = new WorkBoard();
  setWorkBoard(board);
  const reports = new WorkerReports(host, undefined, board);
  setSessionReports(reports);
  setWorkerReports(reports);
  // Every window's sidebar and board polls these; overlapping asks share one read, kept briefly.
  const managedLists = new SingleFlight<{ sessions: ManagedSessionSummary[] }>(MANAGED_LIST_TTL_MS);
  const allManagedLists = new SingleFlight<{ byBotId: Record<string, ManagedSessionSummary[]>; summaryByBotId: Record<string, BotSummary> }>(MANAGED_LIST_TTL_MS);
  const pipeline = new Pipeline(host, board, reports);
  reports.pipeline = pipeline;
  setPipeline(pipeline);
  const sweepPipeline = (merged = false) => {
    if (host.paseo) void pipeline.sweep(host.paseo, { merged }).catch((error: unknown) => console.error("paseo-bots: couldn't check on changes under way", error));
  };
  const pipelineTimer = setInterval(() => sweepPipeline(), 3 * 60_000);
  pipelineTimer.unref();
  const guard = new MainGuard();
  /** Main chats told about editing the project, and when: undoing it may look like another edit. */
  const strayed = new Map<string, number>();
  const checkEdits = async (event: { agent: { id: string; cwd: string }; turnId: string | null }, paseo: NonNullable<typeof host.paseo>) => {
    const chat = event.turnId ? await host.chatOf(event.agent.id) : null;
    const bot = chat?.labels[MAIN_CHAT_LABEL] === "true" ? await host.bot(chat.botId) : null;
    if (!chat || !bot || Date.now() - (strayed.get(event.agent.id) ?? 0) < 30 * 60_000) return;
    const page = await paseo.agents.ref(event.agent.id).timeline.refetch({ direction: "tail", projection: "projected", limit: 1, wholeTurns: true });
    const files = guard.strayEdits(bot, { cwd: event.agent.cwd, labels: chat.labels }, page.entries.filter((entry) => entry.turnId === event.turnId).map((entry) => entry.item as ToolCall));
    if (!files.length) return;
    strayed.set(event.agent.id, Date.now());
    await reports.notice(paseo, bot.id, JSON.stringify(["stray-edit", event.agent.id, event.turnId]), `[Update from Paseo, not from your user.]\n\nThis chat changed project files itself:\n${files.slice(0, 20).map((file) => `- ${file}`).join("\n")}\n\nThat skips verification, so it doesn't count as done. Start a worker on a work item to make the change on its own branch; tell it which files hold the current version. Don't commit, land or undo anything here yourself. Tell the user what happened and that the files in place are unverified.`);
  };
  const meter = new TurnMeter();
  const approvals = new ApprovalLog();
  // Scripts a session made in the temp folders, which it may run as its own code; see server/own-scripts.ts.
  const ownScripts = new OwnScripts();
  // What the rules don't let through goes through unless it can't be taken back; see server/approval-gate.ts.
  const gate = new ApprovalGate();
  // Once a day, a report of what went through that the person may want to look at.
  const digest = new ApprovalDigest();
  digest.start();
  // Scripts redirected into a shell (`ssh host 'bash -s' < /abs/audit.sh`) are read and judged by what's in them.
  setScriptReader(readLocalScript);
  setPathProbe(fileProbe);
  // A kill that reaches the daemon or this plugin asks (shared/effects.ts kills). The daemon is this process's parent;
  // until `ps` has said what it's called, any pkill or killall asks.
  setGuardedProcesses(paseoProcesses({ pid: process.pid, ppid: process.ppid, execPath: process.execPath, argv: process.argv }));
  void currentPaseoProcesses()
    .then(setGuardedProcesses)
    .catch((error: unknown) => console.error("paseo-bots: couldn't read the daemon's process", error));
  // Pull requests are often merged after the work was closed, and change while their items are open.
  const pullRequests = new PullRequestWatch(reports);
  const tidy = () => { sweepPipeline(true); void tidyAll(host, board, pullRequests).catch((error: unknown) => console.error("paseo-bots: couldn't put finished work away", error)); };
  const tidyTimer = setInterval(tidy, 30 * 60_000);
  tidyTimer.unref();
  // A reload restarts the 30 minutes, so look once soon after starting too.
  const firstTidy = setTimeout(tidy, 2 * 60_000);
  firstTidy.unref();
  let lastReportRetry = 0;
  const retryReports = (force = false) => {
    if (!force && Date.now() - lastReportRetry < 5_000) return;
    lastReportRetry = Date.now();
    void reports.retry().catch((error: unknown) => console.error("paseo-bots: couldn't deliver worker reports", error));
  };
  const detachReports = host.onAttach(() => retryReports(true));
  const detachChannels = host.onAttach(() => {
    syncChannels();
    void channels.retry().catch((error: unknown) => console.error("paseo-bots: couldn't retry channel messages", error));
  });
  let restoring = false;
  const restoreModes = () => {
    const paseo = host.paseo;
    if (!paseo || restoring) return;
    restoring = true;
    void restoreBotModes(host, paseo)
      .then((restored) => {
        if (!restored.length) return;
        console.log(`paseo-bots: put ${restored.length} bot chat(s) back on their asking mode: ${restored.join(", ")}`);
        flushSteward();
        void channels.retry().catch(() => {});
      })
      .catch((error: unknown) => console.error("paseo-bots: couldn't check bot chat modes", error))
      .finally(() => { restoring = false; });
  };
  const detachModes = host.onAttach(restoreModes);
  const stewardTimer = setInterval(() => {
    restoreModes();
    flushSteward();
    retryReports(true);
    syncChannels();
    void channels.retry().catch((error: unknown) => console.error("paseo-bots: couldn't retry channel messages", error));
    if (host.paseo) void watchdog.check(host.paseo).catch((error: unknown) => console.error("paseo-bots: couldn't check pending bot approvals", error));
  }, 30_000);
  stewardTimer.unref();
  // Every handler and hook receives the plugin's Paseo API; features that start chats need it.
  const attach = ({ paseo }: PluginHandlerContext) => host.attach(paseo);

  server.handle(helloRpc, (_input, context) => {
    attach(context);
    return { scheduler: scheduler.running };
  });
  server.handle(ensureBotHomeRpc, (input, context) => {
    attach(context);
    return ensureBotHome(input);
  });
  server.handle(systemPromptRpc, async ({ continues, ...input }, context) => {
    const handover = continues && input.local ? await readHandover(context.paseo, input.bot, continues, await host.bots(), await stewardships.list(), reports) : null;
    return systemPrompt({ ...input, handover }, await library(), context.paseo, await host.values());
  });
  server.handle(memoryListRpc, ({ botId }) => listMemory(botId));
  server.handle(memoryReadRpc, ({ botId, name }) => readMemory(botId, name));
  server.handle(memoryWriteRpc, async ({ botId, name, text, expectedRevision }) => {
    await journal.write(botId, name, text, "app", expectedRevision);
    return { ok: true };
  });
  server.handle(memoryDeleteRpc, async ({ botId, name, expectedRevision }) => {
    await journal.write(botId, name, null, "app", expectedRevision);
    return { ok: true };
  });
  server.handle(memoryJournalRpc, async ({ botId }) => ({
    entries: (await journal.list(botId)).map(({ before, ...entry }) => ({ ...entry, canUndo: entry.kind === "created" || before !== null })),
  }));
  server.handle(memoryUndoRpc, async ({ botId, id }) => {
    await journal.undo(botId, id);
    return { ok: true };
  });
  server.handle(memoryLogRpc, async ({ botId, day }) => ({ ...(await listLogDays(botId)), text: day ? (await readLogDay(botId, day)).text : null }));
  server.handle(memoryLogDeleteRpc, ({ botId, day }) => deleteLogDay(botId, day));
  server.handle(skillImportRpc, importSkills);
  server.handle(skillReadRpc, readSkill);
  server.handle(skillWriteRpc, writeSkill);
  server.handle(skillDeleteRpc, deleteSkill);
  server.handle(mcpProbeRpc, async ({ config, serverId }) => {
    if (config.type === "stdio" || !config.oauth) return probeMcpServer({ config });
    if (!serverId) return { ok: false as const, error: "Save this OAuth server before testing it." };
    const saved = await oauth.server(serverId);
    if (JSON.stringify(saved.config) !== JSON.stringify(config)) return { ok: false as const, error: "The connection changed. Wait for it to save before testing." };
    return probeMcpServer({ config: await oauthProxy.mount(serverId, "probe", "probe") });
  });
  server.handle(mcpOAuthStatusRpc, ({ serverId }) => oauth.status(serverId));
  server.handle(mcpOAuthStartRpc, ({ serverId, ...input }) => oauth.start(serverId, input));
  server.handle(mcpOAuthFinishRpc, ({ serverId, callbackUrl }) => oauth.finish(serverId, callbackUrl));
  server.handle(mcpOAuthCancelRpc, ({ serverId }) => oauth.cancel(serverId));
  server.handle(mcpOAuthDisconnectRpc, ({ serverId }) => oauth.disconnect(serverId));
  server.handle(mcpSourcesRpc, () => mcpSources());
  server.handle(appsStatusRpc, () => appsStatus());
  server.handle(appsLoginRpc, () => startLogin());
  server.handle(appsCancelLoginRpc, () => cancelLogin());
  server.handle(appsRemoveKeyRpc, () => removeKey());
  server.handle(appsCatalogRpc, () => catalog());
  server.handle(appsAccountsRpc, accounts);
  server.handle(appsConnectRpc, connect);
  server.handle(appsDisconnectRpc, disconnect);
  server.handle(appsRenameRpc, renameAccount);
  server.handle(appsToolsRpc, appTools);
  server.handle(mountRpc, async ({ botId, agentId }) => {
    const bot = await host.bot(botId);
    return { tools: await relay.mountTools(botId, agentId), apps: bot?.apps.length ? await relay.mountApps(botId) : null };
  });
  server.handle(proposalGetRpc, async ({ id }) => ({ proposal: await getProposal(id) }));
  server.handle(proposalPrepareRpc, ({ id, receiptIds }) => prepareProposal(id, receiptIds));
  server.handle(proposalAcceptRpc, ({ id }, context) => { attach(context); return acceptProposal(id, host); });
  server.handle(proposalDismissRpc, async ({ id }, context) => { attach(context); return { proposal: await dismissProposal(id, host) }; });
  server.handle(routineStatusRpc, (_input, context) => {
    attach(context);
    return scheduler.status();
  });
  server.handle(routineRunNowRpc, ({ botId, routineId }, context) => {
    attach(context);
    return scheduler.runNow(botId, routineId);
  });
  server.handle(routineCancelRunRpc, ({ botId, routineId, runId }, context) => {
    attach(context);
    return scheduler.cancelRun(botId, routineId, runId);
  });
  server.handle(routineWebhookRpc, ({ routineId, rotate }) => scheduler.webhookUrl(routineId, rotate));
  server.handle(commandListRpc, async ({ botId }) => ({ rules: await commands.list(botId) }));
  server.handle(commandAllowRpc, async ({ botId, command, cwd, match, tool }) => ({
    rule: await commands.addRule(botId, tool ? { kind: "tool", tool, cwd } : { kind: "command", match: match ?? "exact", command, cwd }),
  }));
  server.handle(stewardListRpc, async ({ botId }) => {
    const bots = await host.bots();
    const blockers: Record<string, string> = {};
    for (const bot of bots) {
      const blocker = stewardBlocker(bot);
      if (blocker) blockers[bot.id] = blocker;
    }
    return { stewardships: (await stewardships.list()).filter((entry) => !botId || entry.botId === botId), blockers };
  });
  server.handle(stewardSaveRpc, async (input, context) => {
    attach(context);
    const bot = await host.bot(input.botId);
    if (!bot) throw new Error("That bot no longer exists.");
    const blocker = input.enabled ? stewardBlocker(bot) : null;
    if (blocker) throw new Error(blocker);
    const stewardship = await stewardships.save(input);
    flushSteward();
    return { stewardship };
  });
  server.handle(channelListRpc, async ({ botId }) => ({
    channels: (await channelStore.list()).filter((channel) => !botId || channel.botId === botId).map((channel) => ({ ...channel, status: channels.statusOf(channel.id) })),
  }));
  server.handle(channelSaveRpc, async (input, context) => {
    attach(context);
    const bot = await host.bot(input.botId);
    if (!bot) throw new Error("That bot no longer exists.");
    const blocker = input.enabled ? stewardBlocker(bot) : null;
    if (blocker) throw new Error(blocker);
    const channel = await channelStore.save(input);
    syncChannels();
    return { channel };
  });
  server.handle(channelRemoveRpc, async ({ id }) => {
    const ok = await channelStore.remove(id);
    syncChannels();
    return { ok };
  });
  server.handle(handoffSessionRpc, async ({ agentId, bot: name, goal }, context) => {
    attach(context);
    const bots = (await host.bots()).filter((entry) => !entry.archived);
    const wanted = name.trim().toLowerCase();
    const bot = wanted
      ? bots.find((entry) => entry.name.toLowerCase() === wanted) ?? bots.find((entry) => entry.name.toLowerCase().includes(wanted))
      : bots.find((entry) => !stewardBlocker(entry));
    if (!bot) throw new Error(wanted ? `No bot named "${name}". Bots: ${bots.map((entry) => entry.name).join(", ")}` : "No bot can follow sessions yet.");
    const blocker = stewardBlocker(bot);
    if (blocker) throw new Error(blocker);
    if (await host.botIdOf(agentId)) throw new Error("This is a bot chat; hand over one of your own sessions.");
    const existing = (await stewardships.list()).find((entry) => entry.botId === bot.id && entry.scope.kind === "agents" && entry.scope.agentIds.length === 1 && entry.scope.agentIds[0] === agentId);
    const stewardship = await stewardships.save({
      ...(existing ? { id: existing.id } : {}),
      botId: bot.id,
      scope: { kind: "agents", agentIds: [agentId] },
      instructions: goal.trim() || "跟进这个会话，推进到完成；需要我决定的告诉我。",
      events: { finished: true, failed: true, permission: true },
      enabled: true,
      channelId: null,
    });
    flushSteward();
    return { botId: bot.id, botName: bot.name, stewardshipId: stewardship.id };
  });
  server.handle(statsTodayRpc, async () => {
    const start = new Date();
    start.setHours(0, 0, 0, 0);
    return summarize(await telemetry.read(start.getTime()), start.getTime());
  });
  server.handle(draftListRpc, async () => ({
    drafts: (await channels.drafts()).filter((draft) => draft.state === "pending" || draft.state === "failed" || draft.createdAt > Date.now() - 3 * 86_400_000).slice(0, 100),
  }));
  server.handle(draftSendRpc, async ({ channelId, id, text }) => ({ draft: await channels.sendDraft(channelId, id, false, text) }));
  server.handle(draftDiscardRpc, async ({ channelId, id }) => {
    await channels.discardDraft(channelId, id);
    return { ok: true };
  });
  server.handle(workersListRpc, async ({ botId }, context) => {
    attach(context);
    return { workers: await listWorkers(context.paseo, botId) };
  });
  server.handle(workListRpc, async ({ botId }) => ({ items: await board.list(botId, true) }));
  server.handle(workActRpc, async (input, context) => {
    attach(context);
    const paseo = host.requirePaseo();
    const item = await pipeline.act(paseo, input);
    const bot = item.status === "done" ? await host.bot(input.botId) : null;
    if (bot) void tidyWork(paseo, bot, board).catch((error: unknown) => console.error("paseo-bots: couldn't put finished work away", error));
    return { item };
  });
  server.handle(managedSessionsRpc, async ({ botId }, context) => {
    attach(context);
    return managedLists.run(`bot:${botId}`, async () => {
      const bots = await host.bots();
      const bot = bots.find((entry) => entry.id === botId);
      if (!bot) return { sessions: [] };
      return { sessions: await listManagedSessions(context.paseo, bot, bots, await stewardships.list(), reports) };
    });
  });
  server.handle(allManagedSessionsRpc, async ({ selfHostId }, context) => {
    attach(context);
    return allManagedLists.run(`all:${selfHostId ?? ""}`, async () => {
      const bots = await host.bots();
      const active = await listActiveAgents(context.paseo);
      const byBotId = await listAllManagedSessions(context.paseo, bots, await stewardships.list(), reports, undefined, selfHostId, active);
      const summaryByBotId = await summarizeBots(context.paseo, bots, byBotId, board, active);
      return { byBotId, summaryByBotId };
    });
  });
  server.handle(unwatchSessionRpc, async ({ botId, agentId }, context) => {
    attach(context);
    const unwatched = await reports.unwatch(botId, agentId);
    let removedSteward = false;
    for (const entry of await stewardships.list()) {
      if (entry.botId === botId && entry.scope.kind === "agents" && entry.scope.agentIds.length === 1 && entry.scope.agentIds[0] === agentId) {
        if (await stewardships.remove(entry.id)) {
          await steward.forget(entry.id);
          removedSteward = true;
        }
      }
    }
    // The client refetches right after; it should not get the list from before the change.
    managedLists.clear();
    allManagedLists.clear();
    return { ok: unwatched || removedSteward };
  });
  server.handle(stewardRemoveRpc, async ({ id }) => {
    const ok = await stewardships.remove(id);
    await steward.forget(id);
    return { ok };
  });
  server.handle(commandRemoveRpc, async ({ botId, id }) => ({ ok: await commands.remove(botId, id) }));
  server.handle(exportBotRpc, async (input) => exportBot(input, await library()));
  server.handle(importBotRpc, importBot);
  server.handle(exportTeamRpc, async (input) => exportTeam(input, await library()));
  server.handle(importTeamRpc, importTeam);
  server.handle(uploadRpc, saveUpload);
  server.addHook("agent.turn.before", async (event, context) => {
    host.attach(context.paseo);
    telemetry.onStart(event);
    await turnStarted(host, journal, event).catch((error: unknown) => console.error("paseo-bots: couldn't check memory before a turn", error));
  });
  // A bot's permission rules (the person's "always allow" choices) approve here instead of asking.
  // Irreversible requests never match a rule, so they always reach the person.
  server.addHook("agent.permission.before", async ({ agent, request }, context) => {
    host.attach(context.paseo);
    // Claude's shell stays in the folder a `cd` left it in; the request doesn't say which (see OwnScripts.folder).
    const shellFolder = /^claude/.test(agent.provider ?? "") ? ownScripts.folder(agent.id, agent.cwd) : agent.cwd;
    let subject = permissionSubject(request, shellFolder);
    const chat = subject ? await host.chatOf(agent.id) : null;
    const bot = chat ? await host.bot(chat.botId) : null;
    const worker = chat ? null : workerOrigin(agent.metadata);
    // Every decision about a bot's session goes to the approval log; writing it never waits.
    const loggedBotId = chat?.botId ?? worker?.botId ?? null;
    // Every bot session (main chat, worker, routine run) judges its own temp scripts the same way.
    if (subject && loggedBotId) {
      ownScripts.settle(agent.id);
      subject.owns = ownScripts.owns(agent.id);
    }
    // The followed folder may be stale; see judgedSubject.
    if (subject && shellFolder !== agent.cwd && subject.cwd === shellFolder) subject = judgedSubject(subject, agent.cwd, { roots: [agent.cwd], home: homedir() });
    const scripts = subject && loggedBotId ? ownScripts.plan(agent.id, request, subject, { roots: [agent.cwd], guarded: worker?.repo ? [worker.repo] : [], home: homedir() }) : null;
    const note = (decision: ApprovalDecision, by: string, reason: string | null = null, category?: Effect["kind"], policy?: PolicyLogField) => {
      if (decision === "allow") ownScripts.allowed(scripts);
      else if (decision === "ask") ownScripts.wait(request.id, scripts);
      if (!loggedBotId) return;
      try {
        approvals.record({ botId: loggedBotId, agentId: agent.id, session: sessionKind(chat ? chat.labels : null), ...describeRequest(request, subject), ...scriptsField(subject), decision, decided_by: by, reason, ...(category ? { category } : {}), ...(policy ? { policy } : {}), ...(request.id ? { requestId: request.id } : {}) });
      } catch (error) {
        console.error("paseo-bots: couldn't log a permission decision", error);
      }
    };
    if (chat || worker) {
      const pace = meter.note(agent.id, request, chat?.labels[MAIN_CHAT_LABEL] === "true");
      if (pace === "stop") {
        const api = host.paseo ?? context.paseo;
        // After this hook has answered: cancelling waits for the request it's part of.
        // The SDK types here predate cancel(); without it the refusals below still hold the turn back.
        const handle = api.agents.ref(agent.id) as unknown as { cancel?(): Promise<void> };
        setTimeout(() => void handle.cancel?.().catch((error: unknown) => console.error("paseo-bots: couldn't stop a runaway turn", error)), 0);
        const owner = bot ?? (worker ? await host.bot(worker.botId) : null);
        sendDesktopNotice(`${owner?.name ?? "Bot"} 的会话已自动停止`, "它在一轮里调用了异常多的工具，可能是模型失控。请检查后重新提问，或换一个模型。");
      }
      if (pace !== "ok") {
        note("deny", "runaway", RUNAWAY_REFUSED);
        return { type: "deny", message: RUNAWAY_REFUSED } as unknown as void;
      }
    }
    const verdict = subject && chat && bot ? guard.decide(bot, { id: agent.id, provider: agent.provider, cwd: agent.cwd, labels: chat.labels }, request, subject) : null;
    if (verdict && verdict.type !== "ask") {
      const message = verdict.type === "deny" ? verdict.message : null;
      note(verdict.type, message === EDIT_REFUSED ? "main-guard:project-edit" : message === LOOKUPS_REFUSED ? "main-guard:lookups" : "main-guard", message);
      return verdict as unknown as void;
    }
    const mainWorkspace = chat && bot ? guard.mainWorkspace(bot, agent.cwd) : undefined;
    if (subject && chat && verdict === null && shouldAutoApproveMainChat(chat.labels, subject, mainWorkspace)) {
      // Upstream Paseo evaluates `agent.permission.before` synchronously before registering
      // pendingPermissions, so returning `{ type: "allow" }` approves cleanly without racing.
      note("allow", "main-chat");
      return { type: "allow" } as unknown as void;
    }
    if (subject && chat && (await commands.approves(chat.botId, subject))) {
      note("allow", "bot-rule");
      return { type: "allow" } as unknown as void;
    }
    if (subject && chat && bot && guard.approvesUnattended(bot, chat, request, subject)) {
      note("allow", "unattended");
      return { type: "allow" } as unknown as void;
    }
    if (subject && chat && bot && approvesRoutine(bot, { cwd: agent.cwd, labels: chat.labels }, request, subject)) {
      note("allow", "routine");
      return { type: "allow" } as unknown as void;
    }
    const origin = subject ? worker : null;
    if (subject && origin && (await host.bot(origin.botId)) && guard.approvesWorker(origin, agent, request, subject)) {
      note("allow", "worker");
      return { type: "allow" } as unknown as void;
    }
    const asWorker = Boolean(origin && (await host.bot(origin.botId)));
    // The workspace the session is judged against: a worker's worktree, a routine run's folders, a chat's bot folders.
    // Channel chats and webhook runs carry an outsider's words, so the gate leaves them to the person.
    const routine = chat?.labels[ROUTINE_LABEL];
    const gateWorkspace: Workspace | undefined = !subject
      ? undefined
      : asWorker
        ? guard.workerWorkspace(origin!, agent)
        : chat && bot && !chat.labels[CHANNEL_LABEL]
          ? routine
            ? routineGateWorkspace(bot, { cwd: agent.cwd, labels: chat.labels })
            : (mainWorkspace ?? guard.mainWorkspace(bot, agent.cwd))
          : undefined;
    let label: string | undefined;
    if (subject && gateWorkspace && verdict?.type !== "ask" && !personOnly(request)) {
      const gated = await gate
        .decide({ request, subject, workspace: gateWorkspace, home: homedir(), label: { botId: loggedBotId, agentId: agent.id, requestId: request.id ?? null, summary: describeRequest(request, subject).summary } })
        .catch((error: unknown) => {
          console.error("paseo-bots: the approval gate failed", error);
          return null;
        });
      if (gated?.decision === "allow") {
        note("allow", "policy", gated.policy.why, undefined, gated.policy);
        return { type: "allow" } as unknown as void;
      }
      if (gated) {
        label = gated.label;
        note("ask", "policy", gated.policy.why, gated.category, gated.policy);
      } else note("ask", "policy", "the approval gate failed");
    } else {
      // Only the person answers these: another session's approvals, plans and questions, an outsider's chat.
      const why = !subject ? null : asWorker ? guard.workerReason(origin!, agent, request, subject) : approvalReason(subject, mainWorkspace);
      const forOthers = subject && personOnly(request);
      if (forOthers) label = "替别的会话批准";
      note("ask", verdict?.type === "ask" ? "main-guard" : "no-rule", subject ? (forOthers ? "answers another session's approvals or lifts its mode" : (why?.reason ?? null)) : "not a tool or command", why?.kind);
    }
    // Defer non-blocking observers so the daemon finishes adding the request to
    // pendingPermissions before stewards/watchdogs inspect it. Use the persistent
    // service client because hook-scoped `context.paseo` closes when the hook returns.
    const notifyObservers = () => {
      void steward.onPermission({ agent, request }).catch((error: unknown) => console.error("paseo-bots: couldn't record a permission request for a steward", error));
      void channels.onPermission({ agent, request }).catch((error: unknown) => console.error("paseo-bots: couldn't tell a channel about a permission request", error));
      void watchdog.onPermission({ agent, request }, label ? { danger: label, detail: describeRequest(request, subject).summary } : undefined).catch((error: unknown) => console.error("paseo-bots: couldn't record a pending bot approval", error));
    };
    const timer = setTimeout(notifyObservers, 0);
    timer.unref?.();
  });
  server.addHook("agent.permission.after", async ({ requestId, resolution }) => {
    approvals.answered(requestId, resolution);
    ownScripts.answered(requestId, resolution.behavior === "allow");
  });
  server.addHook("agent.turn.after", async (event, context) => {
    guard.turnEnded(event.agent.id);
    meter.turnEnded(event.agent.id);
    host.attach(context.paseo);
    await turnEnded(host, journal, scheduler, event).catch((error: unknown) => console.error("paseo-bots: couldn't record a turn", error));
    const stats = await telemetry.onEnd(event, context.paseo).catch((error: unknown) => {
      console.error("paseo-bots: couldn't measure a turn", error);
      return null;
    });
    await steward.onTurn(event, context.paseo, stats).catch((error: unknown) => console.error("paseo-bots: couldn't record a turn for a steward", error));
    await checkEdits(event, context.paseo).catch((error: unknown) => console.error("paseo-bots: couldn't check a main chat's edits", error));
    // A worker's turn reports to the chat that started it; any finished turn may free a chat that has reports waiting.
    await reports.finished(event, context.paseo).catch((error: unknown) => console.error("paseo-bots: couldn't report a worker's turn", error));
    await channels.onTurn(event, context.paseo).catch((error: unknown) => console.error("paseo-bots: couldn't reply to a channel", error));
    retryReports();
  });

  return async () => {
    clearInterval(stewardTimer);
    digest.stop();
    clearInterval(tidyTimer);
    clearInterval(pipelineTimer);
    setPipeline(null);
    clearTimeout(firstTidy);
    detachSteward();
    detachReports();
    detachModes();
    await reports.stop();
    detachChannels();
    setDraftService(null);
    setTelemetry(null);
    setSessionReports(null);
    setWorkerReports(null);
    setWorkBoard(null);
    await channels.stop();
    await steward.stop();
    oauthProxy.stop();
    await oauth.stop();
    cancelLogin();
    stopInteractions();
    await stopHandoffs();
    await stopProposalNotifications();
    await scheduler.stop();
    await disconnectSchedulerHost();
    relay.stop();
  };
}

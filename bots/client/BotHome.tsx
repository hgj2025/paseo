import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { ScrollView, SettingsCard, SettingsSection } from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useRef, useState, type ReactNode } from "react";
import { Pressable, Text, View, type LayoutRectangle } from "react-native";
import { remoteBotNote, type Bot, type BotGroup, type HistoryEntry, type Library } from "../shared/bot";
import { displayTitle } from "../shared/chat";
import { chatBucket, chatKind, relativeTime, SECTION_LABELS, sidebarTitle, type ChatSection } from "../shared/sidebar";
import { duration } from "../shared/telemetry";
import { automationRows } from "../shared/automations";
import { localTimeZone } from "../shared/routines";
import { type WorkItem, type WorkStatus } from "../shared/work";
import { CLOSED_PREVIEW, groupWork } from "../shared/work-groups";
import { channelListRpc, draftListRpc, routineStatusRpc, statsTodayRpc, stewardListRpc, stewardRemoveRpc, workersListRpc, workListRpc } from "../shared/rpc";
import { Avatar } from "./Avatar";
import { KebabButton } from "./BotSidebar";
import type { BotChat } from "./chat-directory";
import { useBotChats, useBotHost, type LocalHost } from "./data";
import { errorText, nativeTokens } from "./native";
import { AccessSection, ModelSection, PermissionsSection } from "./panel/AgentSections";
import type { PanelProps } from "./panel/BotPanel";
import { Button, CardNote, PressableRow, RowText, StatusBadge, type BadgeVariant } from "./panel/controls";
import { DraftsSection } from "./panel/DraftsSection";
import { IdentitySection } from "./panel/IdentitySection";
import { MemorySection, PlaybooksSection, SkillsSection, SoulSection } from "./panel/KnowledgeSections";
import { HistorySection, OverviewSection, UsageSection } from "./panel/OverviewSections";
import { RoutinesSection } from "./panel/RoutinesSection";
import { WorkersSection } from "./panel/WorkersSection";
import { WorkspaceSection } from "./panel/WorkspaceSection";
import { ui } from "./typography";
import { measureAnchor } from "./ui/Menu";

type Colors = PluginTheme["colors"];
type HomeTab = "home" | "chats" | "routines" | "memory" | "config";
type ConfigTab = "workspace" | "model" | "identity" | "tools" | "permissions" | "more";

const CONFIG_TABS: readonly { id: ConfigTab; label: string }[] = [
  { id: "workspace", label: "业务域与仓库" },
  { id: "model", label: "模型" },
  { id: "identity", label: "人设与指令" },
  { id: "tools", label: "技能与工具" },
  { id: "permissions", label: "权限" },
  { id: "more", label: "提示词与历史" },
];

interface BotHomeProps {
  colors: Colors;
  bot: Bot;
  localHost: LocalHost;
  history?: HistoryEntry[];
  library?: Library;
  groups?: readonly BotGroup[];
  bottomInset?: number;
  onPatch?(patch: Partial<Bot>): void;
  flush?(): Promise<void>;
  onRestore?(snapshot: Bot): void;
  onSetup?(): void;
  onOpenMainChat?(): void;
  onOpenChat(chatId: string): void;
  /** The ⋮ beside each chat on the chats tab. */
  onChatMenu?(chat: BotChat, anchor: LayoutRectangle): void;
  onOpenAgent?(agentId: string): void;
}

function startOfToday(): number {
  const day = new Date();
  day.setHours(0, 0, 0, 0);
  return day.getTime();
}

function tokens(value: number): string {
  return value >= 1_000_000 ? `${(value / 1_000_000).toFixed(1)}M` : value >= 1_000 ? `${Math.round(value / 1_000)}k` : String(value);
}

/** Why a chat needs the person, in one line. */
function needReason(chat: BotChat): string {
  const permission = chat.pendingPermissions?.[0];
  if (permission) return `等你批准：${permission.title || permission.name || "一个操作"}`;
  return chat.lastError ? `出错：${chat.lastError.slice(0, 120)}` : "出错停下";
}

function workerBadge(status: string, waiting: boolean): { label: string; variant: BadgeVariant } {
  if (waiting) return { label: "需要你", variant: "warning" };
  if (status === "running" || status === "initializing") return { label: "进行中", variant: "muted" };
  if (status === "error") return { label: "出错", variant: "error" };
  return { label: "完成", variant: "success" };
}

const WORK_BADGES: Record<WorkStatus, { label: string; variant: BadgeVariant }> = {
  waiting_user: { label: "等你决定", variant: "warning" },
  review: { label: "验收中", variant: "muted" },
  doing: { label: "进行中", variant: "muted" },
  todo: { label: "待开始", variant: "muted" },
  done: { label: "完成", variant: "success" },
  dropped: { label: "已放弃", variant: "muted" },
};

/**
 * A bot's home, after Orca's: what needs the person first, then what's in
 * progress, what finished today, and today's numbers. Everything is read from
 * the chats, drafts, workers and turn data that already exist.
 */
export function BotHome({
  colors,
  bot,
  localHost,
  history = [],
  library = { skills: [], mcpServers: [] },
  groups = [],
  bottomInset = 0,
  onPatch,
  flush,
  onRestore,
  onSetup,
  onOpenMainChat,
  onOpenChat,
  onChatMenu,
  onOpenAgent,
}: BotHomeProps) {
  const host = useBotHost(bot.hostId, localHost);
  const chats = useBotChats(host, bot.id);
  const listWorkers = useRpc(workersListRpc);
  const listWork = useRpc(workListRpc);
  const listDrafts = useRpc(draftListRpc);
  const listChannels = useRpc(channelListRpc);
  const today = useRpc(statsTodayRpc);
  const local = host.isLocal;
  const workers = useQuery({ queryKey: ["paseo-bots", "workers", bot.id], enabled: local, queryFn: () => listWorkers({ botId: bot.id }), refetchInterval: 15_000 });
  const work = useQuery({ queryKey: ["paseo-bots", "work", bot.id], enabled: local, queryFn: () => listWork({ botId: bot.id }), refetchInterval: 15_000 });
  const channels = useQuery({ queryKey: ["paseo-bots", "channels", bot.id], enabled: local, queryFn: () => listChannels({ botId: bot.id }) });
  const drafts = useQuery({ queryKey: ["paseo-bots", "drafts"], enabled: local, queryFn: () => listDrafts({}), refetchInterval: 10_000 });
  const stats = useQuery({ queryKey: ["paseo-bots", "stats-today"], enabled: local, queryFn: () => today({}), refetchInterval: 60_000 });
  const routineStatus = useRpc(routineStatusRpc);
  // Same key as the routines tab, so both read one cache.
  const routineRecords = useQuery({ queryKey: ["paseo-bots", "routines", host.key], enabled: local && bot.routines.length > 0, queryFn: () => routineStatus({}), refetchInterval: 60_000 });
  const listSteward = useRpc(stewardListRpc);
  const removeSteward = useRpc(stewardRemoveRpc);
  const queryClient = useQueryClient();
  // Sessions handed to this bot (/bot or a stewardship over specific sessions), with their titles.
  const handoffs = useQuery({
    queryKey: ["paseo-bots", "handoffs", bot.id],
    enabled: local && !!host.api,
    refetchInterval: 15_000,
    queryFn: async () => {
      const { stewardships } = await listSteward({ botId: bot.id });
      const rows = stewardships.filter((entry) => entry.enabled && entry.scope.kind === "agents");
      return Promise.all(rows.flatMap((entry) => (entry.scope.kind === "agents" ? entry.scope.agentIds : []).map(async (agentId) => {
        const agent = (await host.api!.agents.ref(agentId).refresh().catch(() => null))?.agent;
        return { stewardshipId: entry.id, agentId, goal: entry.instructions, title: agent?.title?.trim() || agentId.slice(0, 8), status: agent ? chatBucket(agent) : null };
      })));
    },
  });

  const all = chats.data ?? [];
  const since = startOfToday();
  const needs = all.filter((chat) => { const bucket = chatBucket(chat); return bucket === "needs_input" || bucket === "failed"; });
  const running = all.filter((chat) => chatBucket(chat) === "running");
  const done = all.filter((chat) => chatBucket(chat) === "done" && Date.parse(chat.activityAt ?? chat.updatedAt) >= since && !needs.includes(chat));
  const myChannels = new Set((channels.data?.channels ?? []).map((channel) => channel.id));
  const pendingDrafts = (drafts.data?.drafts ?? []).filter((draft) => myChannels.has(draft.channelId) && (draft.state === "pending" || draft.state === "failed"));
  const workerList = workers.data?.workers ?? [];
  const activeWorkers = workerList.filter((worker) => !worker.archived && (worker.status === "running" || worker.status === "initializing" || worker.waitingForPermission));
  const workGroups = groupWork(work.data?.items ?? []);
  const waitingWork = workGroups.needsYou;
  const boardCount = workGroups.doing.length + workGroups.todo.length + workGroups.stale.length + workGroups.closed.length;
  const needCount = needs.length + waitingWork.length + pendingDrafts.length + workerList.filter((worker) => worker.waitingForPermission).length;
  const followed = handoffs.data ?? [];

  const chatRow = (chat: BotChat, hint: string, badge?: { label: string; variant: BadgeVariant }) => (
    <PressableRow key={chat.id} colors={colors} accessibilityLabel={`打开 ${displayTitle(chat.title)}`} onPress={() => onOpenChat(chat.id)}>
      {() => (
        <>
          <RowText colors={colors} label={sidebarTitle(displayTitle(chat.title))} hint={hint} hintLines={2} />
          {badge ? <StatusBadge colors={colors} label={badge.label} variant={badge.variant} /> : null}
        </>
      )}
    </PressableRow>
  );
  // An item opens its latest worker, except a question for the person, which is answered in the main chat.
  const openWorkItem = (item: WorkItem) => {
    const worker = item.workers.at(-1);
    if (item.status !== "waiting_user" && worker && onOpenAgent) onOpenAgent(worker);
    else onOpenMainChat?.();
  };
  /** Within its group the status is already said, so only mixed groups show a badge. */
  const workRow = (item: WorkItem, badge = true) => (
    <PressableRow key={item.id} colors={colors} accessibilityLabel={`打开 ${item.title}`} onPress={() => openWorkItem(item)}>
      {() => (
        <>
          <RowText colors={colors} label={item.title} hint={[item.note || item.goal, item.links.at(-1)].filter(Boolean).join(" · ")} hintLines={2} />
          {badge ? <StatusBadge colors={colors} label={WORK_BADGES[item.status].label} variant={WORK_BADGES[item.status].variant} /> : null}
          <Text style={{ fontSize: ui(12), color: colors.foregroundMuted }}>{relativeTime(item.updatedAt)}</Text>
        </>
      )}
    </PressableRow>
  );
  const groupLabel = (label: string) => (
    <Text key={`label-${label}`} style={{ fontSize: ui(12), fontWeight: "600", color: colors.foregroundMuted, paddingHorizontal: 16, paddingTop: 12, paddingBottom: 4 }}>
      {label}
    </Text>
  );
  const time = (value: string) => new Date(value).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });
  const s = stats.data;
  const [tab, setTab] = useState<HomeTab>("home");
  const [configTab, setConfigTab] = useState<ConfigTab>("workspace");
  const modelSummary = bot.provider ? `${bot.provider}${bot.model ? `/${bot.model}` : ""}` : "未选模型";
  const repoCount = bot.repos?.length ?? 0;
  const canConfigure = Boolean(onPatch);
  const panelProps: PanelProps = {
    colors,
    bot,
    localHost,
    history,
    library,
    groups,
    onPatch: onPatch ?? (() => {}),
    flush: flush ?? (async () => {}),
    onRestore: onRestore ?? (() => {}),
    onSetup: onSetup ?? (() => {}),
    onOpenChat,
    onOpenAgent,
  };
  const header = (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 12, marginBottom: 16 }}>
      <Avatar avatar={bot.avatar} size={36} />
      <View style={{ flex: 1, minWidth: 0 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <Text numberOfLines={1} style={{ fontSize: ui(20), fontWeight: "600", color: colors.foreground, flexShrink: 1 }}>
            {bot.name}
          </Text>
          {bot.domain?.trim() ? <StatusBadge colors={colors} label={bot.domain.trim()} variant="muted" /> : null}
        </View>
        <Text numberOfLines={1} style={{ fontSize: ui(13), color: colors.foregroundMuted, marginTop: 2 }}>
          {needCount ? `${needCount} 件事需要你` : "没有需要你的事"}
          {` · ${running.length + activeWorkers.length} 件进行中 · ${modelSummary}`}
          {repoCount > 0 ? ` · ${repoCount} 仓` : ""}
        </Text>
      </View>
      {onOpenMainChat ? <Button colors={colors} size="sm" variant="default" label="主对话" onPress={onOpenMainChat} /> : null}
    </View>
  );
  const [showAllDone, setShowAllDone] = useState(false);
  const [showStale, setShowStale] = useState(false);
  const [showAllClosed, setShowAllClosed] = useState(false);
  const routineIds = new Set(bot.routines.map((routine) => routine.id));
  const automations = automationRows(bot.routines, (id) => routineRecords.data?.routines[id]?.lastRunAt, routineRecords.data?.timeZone ?? localTimeZone(), new Date());

  const tabItems: readonly (readonly [HomeTab, string])[] = [
    ["home", needCount ? `主页 · ${needCount}` : "主页"],
    ["chats", `对话 · ${all.length}`],
    ["routines", bot.routines.length ? `自动任务 · ${bot.routines.length}` : "自动任务"],
    ["memory", "记忆"],
    ...(canConfigure ? ([["config", "配置"]] as const) : []),
  ];

  const tabs = (
    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 4, marginBottom: 16, borderBottomWidth: 1, borderBottomColor: colors.border }}>
      {tabItems.map(([id, label]) => (
        <Pressable key={id} accessibilityRole="tab" accessibilityState={{ selected: tab === id }} onPress={() => setTab(id)} style={{ paddingVertical: 8, paddingHorizontal: 12, borderBottomWidth: 2, borderBottomColor: tab === id ? colors.foreground : "transparent", marginBottom: -1 }}>
          <Text style={{ fontSize: ui(14), fontWeight: tab === id ? "600" : "400", color: tab === id ? colors.foreground : colors.foregroundMuted }}>{label}</Text>
        </Pressable>
      ))}
    </View>
  );

  if (tab === "chats") {
    const groups = (["followups", "chats", "channels", "routines", "system"] as const).map((kind) => ({ kind, items: all.filter((chat) => chatKind(chat, routineIds) === kind) })).filter((group) => group.items.length);
    return (
      <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: 24, paddingBottom: 32 + bottomInset, gap: 8, maxWidth: 760, width: "100%", alignSelf: "center" }}>
        {header}
        {tabs}
        {groups.length === 0 ? <CardNote colors={colors} text={chats.isLoading ? "加载中…" : "还没有对话"} /> : null}
        {groups.map((group) => (
          <SettingsSection key={group.kind} title={`${SECTION_LABELS[group.kind as ChatSection]} · ${group.items.length}`}>
            <SettingsCard>
              {group.items.map((chat) => {
                const row = chatRow(chat, relativeTime(chat.activityAt ?? chat.updatedAt));
                return onChatMenu ? <WithMenu key={chat.id} colors={colors} label={`${sidebarTitle(displayTitle(chat.title))} 的操作`} onMenu={(anchor) => onChatMenu(chat, anchor)}>{row}</WithMenu> : row;
              })}
            </SettingsCard>
          </SettingsSection>
        ))}
      </ScrollView>
    );
  }

  if (tab === "routines") {
    return (
      <ScrollView keyboardShouldPersistTaps="handled" style={{ flex: 1 }} contentContainerStyle={{ padding: 24, paddingBottom: 32 + bottomInset, gap: 16, maxWidth: 760, width: "100%", alignSelf: "center" }}>
        {header}
        {tabs}
        <RoutinesSection {...panelProps} />
        <WorkersSection {...panelProps} />
      </ScrollView>
    );
  }

  if (tab === "memory") {
    return (
      <ScrollView keyboardShouldPersistTaps="handled" style={{ flex: 1 }} contentContainerStyle={{ padding: 24, paddingBottom: 32 + bottomInset, gap: 16, maxWidth: 760, width: "100%", alignSelf: "center" }}>
        {header}
        {tabs}
        <MemorySection {...panelProps} />
      </ScrollView>
    );
  }

  if (tab === "config" && canConfigure) {
    const tokens = nativeTokens(colors);
    return (
      <ScrollView keyboardShouldPersistTaps="handled" style={{ flex: 1 }} contentContainerStyle={{ padding: 24, paddingBottom: 32 + bottomInset, gap: 16, maxWidth: 760, width: "100%", alignSelf: "center" }}>
        {header}
        {tabs}
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
          {CONFIG_TABS.map((item) => {
            const active = configTab === item.id;
            return (
              <Pressable
                key={item.id}
                accessibilityRole="tab"
                accessibilityState={{ selected: active }}
                onPress={() => setConfigTab(item.id)}
                style={{
                  paddingHorizontal: 12,
                  paddingVertical: 6,
                  borderRadius: 999,
                  borderWidth: 1,
                  borderColor: active ? tokens.borderAccent : colors.border,
                  backgroundColor: active ? colors.surface2 : colors.surface1,
                }}
              >
                <Text style={{ fontSize: ui(12), fontWeight: active ? "600" : "400", color: active ? colors.foreground : colors.foregroundMuted }}>
                  {item.label}
                </Text>
              </Pressable>
            );
          })}
        </View>
        {configTab === "workspace" ? <WorkspaceSection {...panelProps} /> : null}
        {configTab === "model" ? (
          <>
            <ModelSection {...panelProps} />
            <CardNote colors={colors} text="这里的设置用于以后新开的对话。已有对话要换模型，点聊天输入框左下角的模型名。" />
          </>
        ) : null}
        {configTab === "identity" ? (
          <>
            <IdentitySection {...panelProps} />
            <SoulSection {...panelProps} />
          </>
        ) : null}
        {configTab === "tools" ? (
          <>
            <SkillsSection {...panelProps} />
            <PlaybooksSection {...panelProps} />
            <AccessSection {...panelProps} />
          </>
        ) : null}
        {configTab === "permissions" ? <PermissionsSection {...panelProps} /> : null}
        {configTab === "more" ? (
          <>
            <OverviewSection {...panelProps} />
            <UsageSection {...panelProps} />
            <HistorySection {...panelProps} />
          </>
        ) : null}
      </ScrollView>
    );
  }

  return (
    <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: 24, paddingBottom: 32 + bottomInset, gap: 8, maxWidth: 760, width: "100%", alignSelf: "center" }}>
      {header}
      {tabs}

      {local ? null : <CardNote colors={colors} text={remoteBotNote(localHost.label, host.label)} />}
      {chats.isError ? <CardNote colors={colors} text={errorText(chats.error)} /> : null}

      <SettingsSection title={`需要你${needCount ? ` · ${needCount}` : ""}`} info="等你批的权限、出错的对话、等你决定或验收的工作、等你确认的回复。">
        <SettingsCard>
          {needs.length === 0 && waitingWork.length === 0 && pendingDrafts.length === 0 && !workerList.some((worker) => worker.waitingForPermission) ? (
            <CardNote colors={colors} text={chats.isLoading ? "加载中…" : "都处理完了"} />
          ) : null}
          {waitingWork.map((item) => workRow(item))}
          {needs.map((chat) => chatRow(chat, needReason(chat), chat.pendingPermissions?.length ? { label: "需要你", variant: "warning" } : { label: "出错", variant: "error" }))}
          {workerList.filter((worker) => worker.waitingForPermission).map((worker) => (
            <PressableRow key={worker.id} colors={colors} accessibilityLabel={`打开工人 ${worker.title}`} onPress={() => onOpenAgent?.(worker.id)}>
              {() => (
                <>
                  <RowText colors={colors} label={`工人：${worker.title}`} hint="在 Paseo 里等你批准" />
                  <StatusBadge colors={colors} label="需要你" variant="warning" />
                </>
              )}
            </PressableRow>
          ))}
        </SettingsCard>
      </SettingsSection>
      {local && pendingDrafts.length ? <DraftsSection colors={colors} /> : null}

      {local && (work.isError || boardCount > 0) ? (
        <SettingsSection title="工作看板" info="主对话正在统筹的事。换新的主对话也不会丢。等你决定和待验收的在上面「需要你」里。">
          <SettingsCard>
            {work.isError ? <CardNote colors={colors} text={errorText(work.error)} /> : null}
            {workGroups.doing.length ? groupLabel(`进行中 · ${workGroups.doing.length}`) : null}
            {workGroups.doing.map((item) => workRow(item, false))}
            {workGroups.todo.length ? groupLabel(`已计划 · ${workGroups.todo.length}`) : null}
            {workGroups.todo.map((item) => workRow(item, false))}
            {workGroups.stale.length ? (
              <PressableRow colors={colors} accessibilityLabel={showStale ? "收起长期无活动" : "展开长期无活动"} onPress={() => setShowStale(!showStale)}>
                {() => <RowText colors={colors} label={`长期无活动 · ${workGroups.stale.length}`} hint={showStale ? null : "三天以上没有更新，点开查看"} />}
              </PressableRow>
            ) : null}
            {showStale ? workGroups.stale.map((item) => workRow(item)) : null}
            {workGroups.closed.length ? groupLabel(`已关闭 · ${workGroups.closed.length}`) : null}
            {(showAllClosed ? workGroups.closed : workGroups.closed.slice(0, CLOSED_PREVIEW)).map((item) => workRow(item))}
            {workGroups.closed.length > CLOSED_PREVIEW ? (
              <PressableRow colors={colors} accessibilityLabel={showAllClosed ? "收起已关闭" : "显示更多已关闭"} onPress={() => setShowAllClosed(!showAllClosed)}>
                {() => <RowText colors={colors} label={showAllClosed ? "收起" : `再显示 ${workGroups.closed.length - CLOSED_PREVIEW} 项`} />}
              </PressableRow>
            ) : null}
          </SettingsCard>
        </SettingsSection>
      ) : null}

      <SettingsSection title={`进行中 · ${running.length + activeWorkers.length}`}>
        <SettingsCard>
          {running.length + activeWorkers.length === 0 ? <CardNote colors={colors} text="没有进行中的事" /> : null}
          {running.map((chat) => chatRow(chat, `从 ${time(chat.updatedAt)} 起在跑`, { label: "进行中", variant: "muted" }))}
          {activeWorkers.filter((worker) => !worker.waitingForPermission).map((worker) => {
            const badge = workerBadge(worker.status, worker.waitingForPermission);
            return (
              <PressableRow key={worker.id} colors={colors} accessibilityLabel={`打开工人 ${worker.title}`} onPress={() => onOpenAgent?.(worker.id)}>
                {() => (
                  <>
                    <RowText colors={colors} label={`工人：${worker.title}`} hint={worker.branch ?? worker.cwd} />
                    <StatusBadge colors={colors} label={badge.label} variant={badge.variant} />
                  </>
                )}
              </PressableRow>
            );
          })}
        </SettingsCard>
      </SettingsSection>

      {followed.length ? (
        <SettingsSection title={`跟进中的会话 · ${followed.length}`} info="交给这个 bot 跟进的会话（在会话里输入 /bot 名字 目标）。会话每轮结束、出错或等权限时，bot 会按目标处理。">
          <SettingsCard>
            {followed.map((entry) => (
              <PressableRow key={`${entry.stewardshipId}:${entry.agentId}`} colors={colors} accessibilityLabel={`打开 ${entry.title}`} onPress={() => onOpenAgent?.(entry.agentId)}>
                {() => (
                  <>
                    <RowText colors={colors} label={entry.title} hint={entry.goal || "跟进到完成"} hintLines={2} />
                    {entry.status === "needs_input" ? <StatusBadge colors={colors} label="需要你" variant="warning" /> : entry.status === "running" ? <StatusBadge colors={colors} label="进行中" variant="muted" /> : null}
                    <Button
                      colors={colors}
                      size="sm"
                      variant="ghost"
                      label="结束跟进"
                      onPress={() => void removeSteward({ id: entry.stewardshipId }).then(() => queryClient.invalidateQueries({ queryKey: ["paseo-bots", "handoffs", bot.id] }))}
                    />
                  </>
                )}
              </PressableRow>
            ))}
          </SettingsCard>
        </SettingsSection>
      ) : null}

      <SettingsSection title={`今天完成 · ${done.length}`}>
        <SettingsCard>
          {done.length === 0 ? <CardNote colors={colors} text="今天还没有完成的对话" /> : null}
          {(showAllDone ? done : done.slice(0, 5)).map((chat) => chatRow(chat, `${time(chat.activityAt ?? chat.updatedAt)} 完成`))}
          {done.length > 5 ? (
            <PressableRow colors={colors} accessibilityLabel="更多" onPress={() => setShowAllDone(!showAllDone)}>
              {() => <RowText colors={colors} label={showAllDone ? "收起" : `再显示 ${done.length - 5} 条`} />}
            </PressableRow>
          ) : null}
        </SettingsCard>
      </SettingsSection>

      {local ? (
        <SettingsSection title="今日数据" info="本机所有会话（不含 bot 自己的对话）今天的统计，来自每轮结束时的记录。">
          <SettingsCard>
            {!s ? <CardNote colors={colors} text={stats.isError ? errorText(stats.error) : "加载中…"} /> : s.turns === 0 ? <CardNote colors={colors} text="今天还没有记录到会话" /> : (
              <View style={{ padding: 16, gap: 10 }}>
                <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 20 }}>
                  {[
                    ["会话", String(s.sessions)],
                    ["轮次", s.failedTurns ? `${s.turns}（${s.failedTurns} 失败）` : String(s.turns)],
                    ["运行时长", duration(s.runningMs)],
                    ["tokens", `${tokens(s.inputTokens)} / ${tokens(s.outputTokens)}`],
                    ...(s.costUsd ? [["成本", `$${s.costUsd.toFixed(2)}`]] : []),
                    ["工具调用", s.toolFailures ? `${s.toolCalls}（${s.toolFailures} 失败）` : String(s.toolCalls)],
                  ].map(([label, value]) => (
                    <View key={label}>
                      <Text style={{ fontSize: ui(12), color: colors.foregroundMuted }}>{label}</Text>
                      <Text style={{ fontSize: ui(16), fontWeight: "600", color: colors.foreground }}>{value}</Text>
                    </View>
                  ))}
                </View>
                {s.slowest.length ? (
                  <Text style={{ fontSize: ui(13), color: colors.foregroundMuted }}>
                    {`最耗时：${s.slowest.map((entry) => `${entry.title.slice(0, 24)}（${duration(entry.ms)}）`).join("、")}`}
                  </Text>
                ) : null}
                {s.topFailures.length ? (
                  <Text style={{ fontSize: ui(13), color: colors.foregroundMuted }}>
                    {`最常失败：${s.topFailures.map((entry) => `${entry.tool} ×${entry.count}（${entry.error.slice(0, 40)}）`).join("；")}`}
                  </Text>
                ) : null}
              </View>
            )}
          </SettingsCard>
        </SettingsSection>
      ) : null}

      <SettingsSection title="自动化" info="这个 bot 的自动任务和下次运行时间。在「自动任务」页添加和修改。">
        <SettingsCard>
          {automations.length === 0 ? <CardNote colors={colors} text="还没有自动任务" /> : null}
          {automations.map((row) => (
            <PressableRow key={row.id} colors={colors} accessibilityLabel={`查看自动任务 ${row.name}`} onPress={() => setTab("routines")}>
              {() => (
                <>
                  <RowText colors={colors} label={row.name} />
                  <Text style={{ fontSize: ui(12), color: colors.foregroundMuted }}>{row.when}</Text>
                </>
              )}
            </PressableRow>
          ))}
        </SettingsCard>
      </SettingsSection>
    </ScrollView>
  );
}

/** A row with a ⋮ beside it rather than inside it, so opening the menu can't also open the row. */
function WithMenu({ colors, label, onMenu, children }: { colors: Colors; label: string; onMenu(anchor: LayoutRectangle): void; children: ReactNode }) {
  const button = useRef<View>(null);
  return (
    <View style={{ flexDirection: "row", alignItems: "center", paddingRight: 12 }}>
      <View style={{ flex: 1, minWidth: 0 }}>{children}</View>
      <KebabButton colors={colors} buttonRef={button} label={label} box onPress={() => void measureAnchor(button).then((anchor) => anchor && onMenu(anchor))} />
    </View>
  );
}

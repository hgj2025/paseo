import { useHosts, usePaseo, type PluginOpenScreenInput } from "@getpaseo/plugin/client";
import type { PluginTheme } from "@getpaseo/plugin";
import { openProviderSettings } from "./provider-settings";
import { copyText, Icon, useToast } from "@getpaseo/plugin/client/ui";
import { useMemo, useRef, useState, type ReactNode } from "react";
import { Pressable, ScrollView, StyleSheet, Text, View, type LayoutRectangle, type PressableStateCallbackType } from "react-native";
import { DEFAULT_BOT_LIST_UI, type Bot } from "../shared/bot";
import { domainGroups, removeBot } from "../shared/groups";
import type { BotSummary, ManagedSessionSummary } from "../shared/rpc";
import { Avatar, AvatarTheme } from "./Avatar";
import { RenameDialog } from "./BotDialogs";
import { useAllManagedSessions, useChatInvalidation } from "./data";
import { hostIsOffline, relativeTime } from "../shared/sidebar";
import { botLatestAt, botNeedsYou, botRowSelection, botSummaryLine, runsElsewhere, runsElsewhereNote, sessionTitle, sidebarRowFill, splitChildSessions } from "../shared/sidebar-hub";
import { nativeTokens } from "./native";
import { confirmDialog } from "./native";
import { NewBotFlow } from "./NewBotFlow";
import { SearchField } from "./panel/controls";
import { chatScreen, libraryScreen, teamMapScreen } from "./screen-navigation";
import { useOpenBot } from "./sidebar-link";
import { contextMenuProps, measureAnchor, MenuProvider, useMenu } from "./ui/Menu";
import { useBotSettings } from "./useBotSettings";

export interface SidebarAgentRef {
  readonly kind: "agent";
  readonly key: string;
  readonly hostId: string;
  readonly id: string;
}

export interface SidebarHubTheme {
  isDark?: boolean;
  colors: PluginTheme["colors"] & {
    accent?: string;
    primary?: string;
    destructive?: string;
    warning?: string;
    success?: string;
  };
}

export interface SidebarHubProps {
  theme: SidebarHubTheme;
  layout?: { compact?: boolean; embedded?: boolean; hostLabel?: string };
  active?: { agent?: { id: string; hostId: string } | null; workspace?: { id: string; hostId: string } | null };
  navigation: {
    openAgent(ref: SidebarAgentRef): void;
  };
  dismiss(): void;
  openScreen(input: PluginOpenScreenInput): void;
}

interface AttentionEntry {
  bot: Bot;
  session: ManagedSessionSummary;
}

function isInteractiveState(state: PressableStateCallbackType): boolean {
  return Boolean(state.pressed || (state as { hovered?: boolean }).hovered);
}

function folderLabel(cwd: string | null | undefined): string | null {
  if (!cwd) return null;
  const trimmed = cwd.replace(/\/+$/, "");
  if (!trimmed) return null;
  const parts = trimmed.split("/");
  return parts[parts.length - 1] || null;
}

function isRunning(status: string): boolean {
  return status === "running" || status === "initializing";
}

function sessionDotColor(session: ManagedSessionSummary, palette: { warning: string; danger: string; success: string; muted: string }): string {
  if (session.waitingForPermission) return palette.warning;
  if (session.status === "error") return palette.danger;
  if (isRunning(session.status)) return palette.success;
  return palette.muted;
}

function kindShortLabel(kind: ManagedSessionSummary["kind"]): string | null {
  if (kind === "bot_chat") return "委派";
  if (kind === "handoff") return "接管";
  return null;
}

const NO_SUMMARIES: Record<string, BotSummary> = {};

/**
 * Embedded Bot-primary cockpit for Paseo's main sidebar.
 * Surfaces blocked/pending-approval workers first (exception-driven supervision)
 * and organizes parallel git worktree workers directly under their owning Bot.
 */
export function BotsSidebarHub(props: SidebarHubProps) {
  return (
    <MenuProvider colors={props.theme.colors} compact={Boolean(props.layout?.compact)} overWindow>
      <SidebarHubContent {...props} />
    </MenuProvider>
  );
}

function SidebarHubContent({ theme, layout, active, navigation, dismiss, openScreen }: SidebarHubProps) {
  const menu = useMenu();
  const toast = useToast();
  const openBot = useOpenBot();
  const headerMenuRef = useRef<View>(null);
  const [creating, setCreating] = useState(false);
  const [renaming, setRenaming] = useState<Bot | null>(null);
  /** Null while the search field is closed. */
  const [query, setQuery] = useState<string | null>(null);
  const embedded = Boolean(layout?.embedded);
  const hostTitle = layout?.hostLabel?.trim() || "";
  const { settings, commit } = useBotSettings();
  // Collapsed bots are shared with the Bots screen's list. A click shows at once and saves behind.
  const [pendingCollapse, setPendingCollapse] = useState<Record<string, boolean>>({});
  const savedCollapsed = settings.status === "ready" ? (settings.values.ui?.collapsed ?? []) : [];
  const isCollapsed = (botId: string) => pendingCollapse[botId] ?? savedCollapsed.includes(botId);
  const toggleCollapsed = async (botId: string) => {
    const next = !isCollapsed(botId);
    setPendingCollapse((current) => ({ ...current, [botId]: next }));
    await commit((values) => {
      const ui = values.ui ?? DEFAULT_BOT_LIST_UI;
      const others = ui.collapsed.filter((id) => id !== botId);
      return { ...values, ui: { ...ui, collapsed: next ? [...others, botId] : others } };
    });
    // Saved or refused, the settings are the truth again, unless a later click is still saving.
    setPendingCollapse((current) => {
      if (current[botId] !== next) return current;
      const { [botId]: _done, ...rest } = current;
      return rest;
    });
  };
  const paseo = usePaseo();
  const hosts = useHosts();
  useChatInvalidation();

  const localHostId = useMemo(() => {
    try {
      return paseo.agents.ref("probe").address.serverId;
    } catch {
      return hosts[0]?.serverId ?? "";
    }
  }, [paseo, hosts]);

  const showArchived = settings.status === "ready" && settings.values.ui?.showArchived === true;
  const archivedCount = settings.status === "ready" ? settings.values.bots.filter((bot) => bot.archived).length : 0;
  const bots = useMemo(
    () => (settings.status === "ready" ? settings.values.bots.filter((bot) => showArchived || !bot.archived) : []),
    [settings, showArchived],
  );
  const managedQuery = useAllManagedSessions(settings.status === "ready" && bots.length > 0, localHostId || undefined);
  const byBotId = managedQuery.data?.byBotId ?? {};
  const summaryByBotId = managedQuery.data?.summaryByBotId ?? NO_SUMMARIES;
  // Folds of older child sessions start closed and aren't saved.
  const [olderOpen, setOlderOpen] = useState<Record<string, boolean>>({});

  const hostLabels = useMemo(() => {
    const map = new Map<string, string>();
    for (const host of hosts) {
      map.set(host.serverId, host.label || host.serverId);
    }
    return map;
  }, [hosts]);

  /** The list stays from before the connection dropped, so it has to say it's old. */
  const offline = hostIsOffline(hosts, localHostId);

  const { attention, groupedBots, totalRunning } = useMemo(() => {
    const attentionList: AttentionEntry[] = [];
    let running = 0;
    for (const bot of bots) {
      const sessions = byBotId[bot.id] ?? [];
      for (const session of sessions) {
        if (session.archived) continue;
        if (session.waitingForPermission || session.status === "error") {
          attentionList.push({ bot, session });
        }
        if (isRunning(session.status)) {
          running += 1;
        }
      }
    }
    attentionList.sort((a, b) => {
      const aPerm = a.session.waitingForPermission ? 0 : 1;
      const bPerm = b.session.waitingForPermission ? 0 : 1;
      return aPerm - bPerm || b.session.updatedAt.localeCompare(a.session.updatedAt);
    });

    const latestAt = (bot: Bot) => botLatestAt(byBotId[bot.id] ?? [], summaryByBotId[bot.id]) ?? bot.updatedAt ?? "";
    const ordered = [...bots].sort((a, b) => {
      const aSessions = byBotId[a.id] ?? [];
      const bSessions = byBotId[b.id] ?? [];
      const aAlert = botNeedsYou(aSessions, summaryByBotId[a.id]) > 0 ? 0 : 1;
      const bAlert = botNeedsYou(bSessions, summaryByBotId[b.id]) > 0 ? 0 : 1;
      if (aAlert !== bAlert) return aAlert - bAlert;
      const aPin = a.pinned ? 0 : 1;
      const bPin = b.pinned ? 0 : 1;
      if (aPin !== bPin) return aPin - bPin;
      const aRun = aSessions.some((s) => !s.archived && isRunning(s.status)) ? 0 : 1;
      const bRun = bSessions.some((s) => !s.archived && isRunning(s.status)) ? 0 : 1;
      if (aRun !== bRun) return aRun - bRun;
      return latestAt(b).localeCompare(latestAt(a));
    });

    const terms = (query ?? "").trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
    const matching = ordered.filter((bot) => {
      const text = `${bot.name} ${bot.title} ${bot.description} ${bot.domain ?? ""}`.toLocaleLowerCase();
      return terms.every((term) => text.includes(term));
    });
    return { attention: attentionList, groupedBots: domainGroups(matching), totalRunning: running };
  }, [bots, byBotId, summaryByBotId, query]);

  const colors = theme.colors;
  const dark = theme.isDark ?? true;
  // In light themes the sidebar is surface2 itself, so rows need the sidebar's own selected surface.
  const tokens = nativeTokens(colors);
  const fills = { selected: tokens.surfaceSidebarSelected, hover: tokens.interactionHighlight };
  const palette = {
    accent: colors.accent ?? colors.primary ?? colors.foreground,
    warning: colors.warning ?? "#f59e0b",
    danger: colors.destructive ?? "#ef4444",
    success: colors.success ?? "#22c55e",
    muted: colors.foregroundMuted,
  };

  const openBotHome = (bot: Bot) => {
    openScreen(chatScreen({ botId: bot.id, chatId: null, home: true }, bot.name));
    dismiss();
  };

  const openMainChat = (bot: Bot) => {
    openScreen(chatScreen({ botId: bot.id, chatId: null, main: true }, bot.name));
    dismiss();
  };

  const openNewBot = () => setCreating(true);

  const openSettings = (bot: Bot, section = "workspace") => {
    if (layout?.compact) openScreen({ screenId: "bot-settings", params: { botId: bot.id, section: "", title: `${bot.name} 设置` } });
    else openScreen(chatScreen({ botId: bot.id, chatId: null, main: true }, bot.name, { open: true, section }));
    dismiss();
  };

  const patchBot = (botId: string, patch: Partial<Bot>) =>
    commit((values) => ({ ...values, bots: values.bots.map((bot) => (bot.id === botId ? { ...bot, ...patch, updatedAt: new Date().toISOString() } : bot)) }));

  const openBotMenu = (bot: Bot, anchor: LayoutRectangle) =>
    menu.open({
      anchor,
      align: anchor.width ? "end" : "start",
      width: 200,
      title: bot.name,
      entries: [
        { label: "打开主对话", icon: "MessageSquare", onSelect: () => openMainChat(bot) },
        { label: "打开主页", icon: "House", onSelect: () => openBotHome(bot) },
        { label: "新建对话", icon: "Plus", onSelect: () => { openScreen(chatScreen({ botId: bot.id, chatId: null }, bot.name)); dismiss(); } },
        { label: "设置", icon: "Settings", onSelect: () => openSettings(bot) },
        { kind: "separator" },
        { label: bot.pinned ? "取消置顶" : "置顶", icon: bot.pinned ? "PinOff" : "Pin", onSelect: () => void patchBot(bot.id, { pinned: !bot.pinned }) },
        { label: "重命名", icon: "Pencil", onSelect: () => setRenaming(bot) },
        { label: "复制 Bot ID", icon: "Copy", onSelect: () => void copyText(bot.id).then(() => toast.show("已复制 Bot ID", { variant: "success" }), () => toast.error("复制失败")) },
        { kind: "separator" },
        { label: bot.archived ? "取消归档" : "归档", icon: bot.archived ? "ArchiveRestore" : "Archive", onSelect: () => void patchBot(bot.id, { archived: !bot.archived }) },
        {
          label: "删除",
          icon: "Trash2",
          destructive: true,
          onSelect: async () => {
            const confirmed = await confirmDialog({ title: "删除 Bot？", message: `删除「${bot.name}」？\n\n它的对话仍保留在主机上，可在 Paseo 历史里找到。`, confirmLabel: "删除", cancelLabel: "取消", destructive: true });
            if (confirmed) await commit((values) => removeBot(values, bot.id, new Date().toISOString()));
          },
        },
      ],
    });

  const openHeaderMenu = () =>
    void measureAnchor(headerMenuRef).then((anchor) => anchor && menu.open({
      anchor,
      align: "end",
      width: 200,
      title: hostTitle || "Bot",
      entries: [
        { label: "查找 Bot", icon: "Search", onSelect: () => setQuery("") },
        {
          label: showArchived ? "隐藏已归档" : "显示已归档",
          icon: "Archive",
          ...(archivedCount ? { trailing: String(archivedCount) } : {}),
          disabled: archivedCount === 0,
          onSelect: () => void commit((values) => ({ ...values, ui: { ...(values.ui ?? DEFAULT_BOT_LIST_UI), showArchived: !showArchived } })),
        },
        { kind: "separator" },
        { label: "自动任务", icon: "Clock", onSelect: () => { openScreen({ screenId: "bot-routines" }); dismiss(); } },
        { label: "团队图", icon: "Network", onSelect: () => { openScreen(teamMapScreen()); dismiss(); } },
        { label: "技能与工具", icon: "Blocks", onSelect: () => { openScreen(libraryScreen(null)); dismiss(); } },
        { label: "模型提供商", icon: "Boxes", onSelect: () => { void openProviderSettings(hostTitle || "当前主机", toast); dismiss(); } },
      ],
    }));

  const openBotsWorkbench = () => {
    openScreen({ screenId: "bots" });
    dismiss();
  };

  const openManagedSession = (bot: Bot, session: ManagedSessionSummary) => {
    const targetHostId = bot.hostId || localHostId;
    const downHostId = [localHostId, targetHostId].find((id) => hostIsOffline(hosts, id));
    if (downHostId) {
      toast.error(`${hostLabels.get(downHostId) ?? "这台主机"} 已离线，连上后才能打开会话`);
      return;
    }
    if (session.kind === "bot_chat" && session.targetBotId) {
      openScreen(chatScreen({ botId: session.targetBotId, chatId: session.id }, session.subtitle || bot.name));
      dismiss();
      return;
    }
    if (!targetHostId) {
      openBotHome(bot);
      return;
    }
    navigation.openAgent({
      kind: "agent",
      key: `${targetHostId}:${session.id}`,
      hostId: targetHostId,
      id: session.id,
    });
  };

  const activeAgentId = active?.agent?.id ?? null;
  const searching = Boolean(query?.trim());

  const listBody = (
    <>
          {/* Exception-First Attention Queue */}
          {attention.length > 0 ? (
            <View style={[styles.attentionBox, { backgroundColor: `${palette.warning}12`, borderColor: `${palette.warning}38` }]}>
              <View style={styles.sectionHeader}>
                <Text style={[styles.sectionTitle, { color: palette.warning }]}>{offline ? "离线前待处理" : "需立即处理"} ({attention.length})</Text>
              </View>
              {attention.map(({ bot, session }) => {
                const isPerm = session.waitingForPermission;
                const accentColor = isPerm ? palette.warning : palette.danger;
                return (
                  <Pressable
                    key={`att-${bot.id}-${session.id}`}
                    onPress={() => openManagedSession(bot, session)}
                    style={(state) => [
                      styles.attentionRow,
                      { backgroundColor: sidebarRowFill({ selected: false, hovered: isInteractiveState(state) }, fills) },
                    ]}
                  >
                    <View style={[styles.dot, { backgroundColor: accentColor, marginTop: 4 }]} />
                    <View style={styles.rowMain}>
                      <Text numberOfLines={1} style={[styles.attentionTitle, { color: colors.foreground }]}>
                        {session.title}
                      </Text>
                      <Text numberOfLines={1} style={[styles.metaText, { color: colors.foregroundMuted }]}>
                        {bot.name}
                        {session.permissionSummary ? ` · ${session.permissionSummary}` : session.subtitle ? ` · ${session.subtitle}` : ""}
                      </Text>
                    </View>
                    <View style={[styles.actionChip, { backgroundColor: `${accentColor}22` }]}>
                      <Text style={[styles.actionChipText, { color: accentColor }]}>{isPerm ? "审批" : "排查"}</Text>
                    </View>
                  </Pressable>
                );
              })}
            </View>
          ) : null}

          {/* Empty State */}
          {settings.status === "ready" && bots.length === 0 ? (
            embedded ? (
              <View style={styles.compactEmptyRow}>
                <Text style={[styles.metaText, { color: colors.foregroundMuted }]}>该主机暂未配置 Bot，点右上角 + 新建</Text>
              </View>
            ) : (
              <View style={[styles.emptyCard, { backgroundColor: colors.surface1, borderColor: colors.border }]}>
                <Text style={[styles.emptyTitle, { color: colors.foreground }]}>按业务域用 Bot 并行推进</Text>
                <Text style={[styles.emptyBody, { color: colors.foregroundMuted }]}>
                  为每个业务域建一个「大管家 Bot」，指定主机、主目录和多个关联仓库，并行拉起隔离工作树任务，只在需要审批或异常时置顶提醒你。
                </Text>
                <Pressable
                  accessibilityRole="button"
                  onPress={openNewBot}
                  style={(state) => [
                    styles.emptyButton,
                    { backgroundColor: colors.surface2, borderColor: colors.border },
                    isInteractiveState(state) && { opacity: 0.85 },
                  ]}
                >
                  <Icon name="Plus" size={13} color={colors.foreground} />
                  <Text style={[styles.emptyButtonText, { color: colors.foreground }]}>新建业务域 Bot</Text>
                </Pressable>
              </View>
            )
          ) : null}

          {query !== null ? (
            <View style={styles.searchLine}>
              <View style={styles.rowMain}>
                <SearchField colors={colors} value={query} onChangeText={setQuery} placeholder="查找 Bot…" autoFocus />
              </View>
              <Pressable accessibilityRole="button" accessibilityLabel="关闭查找" onPress={() => setQuery(null)} style={(state) => [styles.iconBtn, isInteractiveState(state) && { backgroundColor: fills.hover }]}>
                <Icon name="X" size={14} color={colors.foregroundMuted} />
              </Pressable>
            </View>
          ) : null}
          {searching && groupedBots.length === 0 ? <Text style={[styles.metaText, styles.compactEmptyRow, { color: colors.foregroundMuted }]}>没有匹配的 Bot</Text> : null}

          {/* Bot Fleet Tree (grouped by business domain when several bots share one) */}
          {groupedBots.map((group) => (
            <View key={group.domain || "__default__"} style={styles.domainSection}>
              {group.domain ? (
                <Text numberOfLines={1} style={[styles.domainHeader, { color: colors.foregroundMuted }]}>
                  {group.domain}
                </Text>
              ) : null}
              {group.bots.map((bot) => {
                const sessions = byBotId[bot.id] ?? [];
                const summary = summaryByBotId[bot.id];
                const needsYou = botNeedsYou(sessions, summary);
                const summaryLine = botSummaryLine(sessions, summary);
                const latestAt = botLatestAt(sessions, summary);
                const { visible: recentSessions, older: olderSessions } = splitChildSessions(sessions);
                const showOlder = olderOpen[bot.id] === true;
                const visibleSessions = showOlder ? [...recentSessions, ...olderSessions] : recentSessions;
                const repoCount = bot.repos?.length ?? 0;
                const elsewhere = runsElsewhere(bot.hostId, localHostId);
                const hostTag = elsewhere ? (hostLabels.get(bot.hostId!) ?? "另一台主机") : null;
                const repoTag =
                  repoCount > 1
                    ? `${repoCount} 仓`
                    : repoCount === 1
                      ? (bot.repos[0]!.name.trim() || folderLabel(bot.repos[0]!.path))
                      : folderLabel(bot.cwd);
                const collapsed = isCollapsed(bot.id);
                // A folder named after the bot says nothing new.
                const ownName = repoTag?.toLowerCase() === bot.name.trim().toLowerCase();
                const scopeTag = [bot.archived ? "已归档" : null, hostTag, ownName ? null : repoTag].filter(Boolean).join(" · ") || null;
                const pageOpen = openBot?.botId === bot.id;
                const expanded = !collapsed;
                const selection = botRowSelection({
                  pageOpen,
                  home: openBot?.home === true,
                  expanded,
                  activeAgentId,
                  sessionIds: sessions.map((s) => s.id),
                  visibleSessionIds: visibleSessions.map((s) => s.id),
                });
                const mainRowSelected = selection.main;
                const selectedRow = selection.bot;

                return (
                  <View key={bot.id} style={styles.botGroup}>
                    <BotLine
                      selected={selectedRow}
                      fills={fills}
                      compact={Boolean(layout?.compact)}
                      muted={colors.foregroundMuted}
                      name={bot.name}
                      onMenu={(anchor) => openBotMenu(bot, anchor)}
                      onHome={() => openBotHome(bot)}
                      homeColor={pageOpen && openBot?.home ? colors.foreground : colors.foregroundMuted}
                      toggle={{ collapsed, onPress: () => void toggleCollapsed(bot.id) }}
                      onPress={() => openMainChat(bot)}
                    >
                      <Avatar avatar={bot.avatar} size={20} dark={dark} />
                      <View style={styles.rowMain}>
                        <View style={styles.botTitleLine}>
                          <Text numberOfLines={1} style={[styles.botName, { color: colors.foreground }, bot.archived && { opacity: 0.6 }]}>
                            {bot.name}
                          </Text>
                          {bot.pinned ? <Icon name="Pin" size={11} color={colors.foregroundMuted} /> : null}
                          {scopeTag ? (
                            <Text numberOfLines={1} style={[styles.scopeTag, { color: colors.foregroundMuted }]}>
                              {scopeTag}
                            </Text>
                          ) : null}
                          <View style={styles.spacer} />
                          {latestAt ? <Text style={[styles.timeText, { color: colors.foregroundMuted }]}>{relativeTime(latestAt)}</Text> : null}
                        </View>
                        <View style={styles.botSummaryLine}>
                          {elsewhere && !summaryLine ? <Icon name="Info" size={11} color={colors.foregroundMuted} /> : null}
                          <Text numberOfLines={1} style={[styles.botSummary, { color: colors.foregroundMuted }]}>
                            {summaryLine ?? (elsewhere ? runsElsewhereNote(hostTag!) : "没有进行中的事")}
                          </Text>
                          {needsYou > 0 ? (
                            <View accessibilityLabel={`${needsYou} 件事需要你`} style={[styles.countBadge, { backgroundColor: `${palette.warning}26` }]}>
                              <Text style={[styles.countBadgeText, { color: palette.warning }]}>{needsYou}</Text>
                            </View>
                          ) : null}
                        </View>
                      </View>
                    </BotLine>

                    {expanded ? (
                      <View style={[styles.workerList, { borderLeftColor: colors.border }]}>
                        <Pressable
                          accessibilityRole="button"
                          accessibilityLabel={`打开 ${bot.name} 主对话`}
                          accessibilityState={{ selected: mainRowSelected }}
                          onPress={() => openMainChat(bot)}
                          style={(state) => [
                            styles.workerRow,
                            { backgroundColor: sidebarRowFill({ selected: mainRowSelected, hovered: isInteractiveState(state) }, fills) },
                          ]}
                        >
                          <Icon name="MessageSquare" size={12} color={colors.foregroundMuted} />
                          <Text numberOfLines={1} style={[styles.workerTitle, styles.rowMain, { color: colors.foreground }]}>
                            主对话
                          </Text>
                          {summary?.mainAt ? <Text style={[styles.timeText, { color: colors.foregroundMuted }]}>{relativeTime(summary.mainAt)}</Text> : null}
                        </Pressable>
                        {recentSessions.map((session) => (
                          <ChildSessionRow key={session.id} session={session} selected={activeAgentId === session.id} colors={colors} fills={fills} palette={palette} onPress={() => openManagedSession(bot, session)} />
                        ))}
                        {olderSessions.length > 0 ? (
                          <Pressable
                            accessibilityRole="button"
                            accessibilityState={{ expanded: showOlder }}
                            onPress={() => setOlderOpen((current) => ({ ...current, [bot.id]: !showOlder }))}
                            style={(state) => [styles.workerRow, { backgroundColor: sidebarRowFill({ selected: false, hovered: isInteractiveState(state) }, fills) }]}
                          >
                            <Icon name={showOlder ? "ChevronDown" : "ChevronRight"} size={12} color={colors.foregroundMuted} />
                            <Text style={[styles.moreText, { color: colors.foregroundMuted }]}>
                              {showOlder ? "隐藏更早的" : `更早的 ${olderSessions.length} 个`}
                            </Text>
                          </Pressable>
                        ) : null}
                        {showOlder
                          ? olderSessions.map((session) => (
                              <ChildSessionRow key={session.id} session={session} selected={activeAgentId === session.id} colors={colors} fills={fills} palette={palette} onPress={() => openManagedSession(bot, session)} />
                            ))
                          : null}
                      </View>
                    ) : null}
                  </View>
                );
              })}
            </View>
          ))}
    </>
  );

  const showHeader = embedded || attention.length > 0 || totalRunning > 0 || bots.length > 0;

  return (
    <AvatarTheme dark={dark}>
      <View style={embedded ? styles.embeddedRoot : styles.root}>
        {/* Minimal Cockpit Header */}
        {showHeader ? (
          <View style={styles.cockpitBar}>
            <View style={styles.statusRow}>
              {hostTitle ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`打开 ${hostTitle} Bot 工作台`}
                  onPress={openBotsWorkbench}
                  style={styles.hostHeadingBtn}
                >
                  <Text numberOfLines={1} style={[styles.hostHeading, { color: colors.foregroundMuted }]}>
                    {hostTitle}
                  </Text>
                </Pressable>
              ) : null}
              {offline ? (
                <View style={[styles.pill, { backgroundColor: colors.surface2, borderColor: colors.border }]}>
                  <View style={[styles.dot, { backgroundColor: colors.foregroundMuted }]} />
                  <Text style={[styles.pillText, { color: colors.foregroundMuted }]}>离线</Text>
                </View>
              ) : null}
              {!offline && attention.length > 0 ? (
                <View style={[styles.pill, { backgroundColor: `${palette.warning}22`, borderColor: `${palette.warning}55` }]}>
                  <View style={[styles.dot, { backgroundColor: palette.warning }]} />
                  <Text style={[styles.pillText, { color: palette.warning }]}>待处理 {attention.length}</Text>
                </View>
              ) : null}
              {!offline && totalRunning > 0 ? (
                <View style={[styles.pill, { backgroundColor: `${palette.success}1f`, borderColor: `${palette.success}4d` }]}>
                  <View style={[styles.dot, { backgroundColor: palette.success }]} />
                  <Text style={[styles.pillText, { color: palette.success }]}>并行 {totalRunning}</Text>
                </View>
              ) : null}
            </View>
            <View style={styles.barActions}>
              <View ref={headerMenuRef} collapsable={false}>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={hostTitle ? `${hostTitle} 的 Bot 列表选项` : "Bot 列表选项"}
                  onPress={openHeaderMenu}
                  style={(state) => [styles.iconBtn, isInteractiveState(state) && { backgroundColor: fills.hover }]}
                >
                  <Icon name="Ellipsis" size={14} color={colors.foregroundMuted} />
                </Pressable>
              </View>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={hostTitle ? `在 ${hostTitle} 新建 Bot` : "新建 Bot"}
                onPress={openNewBot}
                style={(state) => [
                  styles.iconBtn,
                  isInteractiveState(state) && { backgroundColor: fills.hover },
                ]}
              >
                <Icon name="Plus" size={14} color={colors.foregroundMuted} />
              </Pressable>
            </View>
          </View>
        ) : null}

        {embedded ? (
          <View style={styles.embeddedContent}>{listBody}</View>
        ) : (
          <ScrollView style={styles.scroll} contentContainerStyle={styles.scrollContent} showsVerticalScrollIndicator={false}>
            {listBody}
          </ScrollView>
        )}
      </View>
      {creating && settings.status === "ready" ? (
        <NewBotFlow
          colors={colors}
          values={settings.values}
          commit={commit}
          localHost={{ id: localHostId, label: hostLabels.get(localHostId) ?? hostTitle }}
          onClose={() => setCreating(false)}
          onCreated={openSettings}
        />
      ) : null}
      {renaming ? (
        <RenameDialog
          colors={colors}
          title="重命名 Bot"
          initialValue={renaming.name}
          placeholder={renaming.name}
          onClose={() => setRenaming(null)}
          onSubmit={async (name) => {
            if (!(await patchBot(renaming.id, { name }))) throw new Error("保存失败");
          }}
        />
      ) : null}
    </AvatarTheme>
  );
}

/** One child session under its bot: status dot, title, when it last moved, and what it's waiting on. */
function ChildSessionRow({ session, selected, colors, fills, palette, onPress }: {
  session: ManagedSessionSummary;
  selected: boolean;
  colors: SidebarHubTheme["colors"];
  fills: { selected: string; hover: string };
  palette: { warning: string; danger: string; success: string; muted: string };
  onPress(): void;
}) {
  const kindTag = kindShortLabel(session.kind);
  const detail = session.waitingForPermission ? session.permissionSummary || "待批准" : session.archived ? "已归档" : session.subtitle || kindTag;
  const active = selected || session.waitingForPermission || (!session.archived && isRunning(session.status));
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected }}
      onPress={onPress}
      style={(state) => [styles.workerRow, { backgroundColor: sidebarRowFill({ selected, hovered: isInteractiveState(state) }, fills) }]}
    >
      <View style={[styles.dot, { backgroundColor: session.archived ? palette.muted : sessionDotColor(session, palette) }, session.archived && { opacity: 0.5 }]} />
      <View style={styles.rowMain}>
        <View style={styles.botTitleLine}>
          <Text numberOfLines={1} style={[styles.workerTitle, styles.rowMain, { color: active ? colors.foreground : colors.foregroundMuted }]}>
            {sessionTitle(session)}
          </Text>
          <Text style={[styles.timeText, { color: colors.foregroundMuted }]}>{relativeTime(session.updatedAt)}</Text>
        </View>
        {detail ? (
          <Text numberOfLines={1} style={[styles.workerMeta, { color: session.waitingForPermission ? palette.warning : colors.foregroundMuted }]}>
            {detail}
          </Text>
        ) : null}
      </View>
    </Pressable>
  );
}

/**
 * One bot: the chevron folds its child sessions, the name opens its main chat, the house its
 * home. The buttons are siblings, not children, so pressing one can't also open the chat.
 */
function BotLine({ selected, fills, compact, muted, name, toggle, homeColor, onPress, onMenu, onHome, children }: {
  selected: boolean;
  fills: { selected: string; hover: string };
  compact: boolean;
  muted: string;
  name: string;
  /** Folds the bot's 主对话 and child session rows. */
  toggle: { collapsed: boolean; onPress(): void };
  homeColor: string;
  onPress(): void;
  onMenu(anchor: LayoutRectangle): void;
  onHome(): void;
  children: ReactNode;
}) {
  const [hovered, setHovered] = useState(false);
  const menuRef = useRef<View>(null);
  const openMenu = () => void measureAnchor(menuRef).then((anchor) => anchor && onMenu(anchor));
  const showMenu = hovered || compact;
  return (
    <View
      onPointerEnter={() => setHovered(true)}
      onPointerLeave={() => setHovered(false)}
      style={[styles.botLine, { backgroundColor: sidebarRowFill({ selected, hovered }, fills) }]}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${toggle.collapsed ? "展开" : "收起"} ${name} 的会话`}
        accessibilityState={{ expanded: !toggle.collapsed }}
        hitSlop={4}
        onPress={toggle.onPress}
        style={styles.chevronBtn}
      >
        <Icon name={toggle.collapsed ? "ChevronRight" : "ChevronDown"} size={12} color={muted} />
      </Pressable>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`打开 ${name} 主对话`}
        accessibilityState={{ selected }}
        onPress={onPress}
        onLongPress={openMenu}
        {...contextMenuProps(onMenu)}
        style={[styles.botRow, styles.botRowMain]}
      >
        {children}
      </Pressable>
      <View ref={menuRef} collapsable={false} pointerEvents={showMenu ? "auto" : "none"} style={{ opacity: showMenu ? 1 : 0 }}>
        <Pressable accessibilityRole="button" accessibilityLabel={`${name} 的操作`} onPress={openMenu} style={styles.rowBtn}>
          <Icon name="MoreVertical" size={13} color={muted} />
        </Pressable>
      </View>
      <Pressable accessibilityRole="button" accessibilityLabel={`打开 ${name} 主页`} onPress={onHome} style={styles.rowBtn}>
        <Icon name="House" size={13} color={homeColor} />
      </Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  chevronBtn: {
    width: 18,
    alignSelf: "stretch",
    alignItems: "center",
    justifyContent: "center",
  },
  rowBtn: {
    width: 22,
    height: 24,
    alignItems: "center",
    justifyContent: "center",
  },
  searchLine: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingVertical: 4,
  },
  botLine: {
    flexDirection: "row",
    alignItems: "center",
    borderRadius: 7,
    paddingRight: 2,
  },
  botRowMain: {
    flex: 1,
    minWidth: 0,
  },
  root: {
    flex: 1,
    minHeight: 0,
  },
  embeddedRoot: {
    minHeight: 0,
  },
  hostHeadingBtn: {
    flexShrink: 1,
    paddingHorizontal: 2,
    paddingVertical: 1,
  },
  hostHeading: {
    fontSize: 11,
    fontWeight: "600",
    letterSpacing: 0.3,
    flexShrink: 1,
  },
  compactEmptyRow: {
    paddingHorizontal: 8,
    paddingVertical: 4,
  },
  cockpitBar: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 10,
    paddingTop: 2,
    paddingBottom: 2,
    gap: 6,
  },
  embeddedContent: {
    paddingHorizontal: 6,
    paddingTop: 2,
    gap: 2,
  },
  statusRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    flex: 1,
    minWidth: 0,
  },
  pill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  pillText: {
    fontSize: 11,
    fontWeight: "600",
  },
  summaryText: {
    fontSize: 12,
  },
  barActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: 2,
  },
  iconBtn: {
    width: 24,
    height: 24,
    borderRadius: 6,
    alignItems: "center",
    justifyContent: "center",
  },
  scroll: {
    flex: 1,
    minHeight: 0,
  },
  scrollContent: {
    paddingHorizontal: 6,
    paddingVertical: 4,
    gap: 4,
  },
  attentionBox: {
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 6,
    gap: 4,
    marginBottom: 4,
  },
  sectionHeader: {
    paddingHorizontal: 4,
    paddingBottom: 2,
  },
  sectionTitle: {
    fontSize: 11,
    fontWeight: "600",
  },
  attentionRow: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 6,
    paddingHorizontal: 6,
    paddingVertical: 5,
    borderRadius: 6,
  },
  attentionTitle: {
    fontSize: 12,
    fontWeight: "500",
  },
  actionChip: {
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 4,
    alignSelf: "center",
  },
  actionChipText: {
    fontSize: 10,
    fontWeight: "600",
  },
  emptyCard: {
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 12,
    gap: 8,
    marginHorizontal: 2,
  },
  emptyTitle: {
    fontSize: 13,
    fontWeight: "600",
  },
  emptyBody: {
    fontSize: 12,
    lineHeight: 17,
  },
  emptyButton: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 5,
    paddingVertical: 7,
    paddingHorizontal: 10,
    borderRadius: 7,
    borderWidth: StyleSheet.hairlineWidth,
    marginTop: 2,
  },
  emptyButtonText: {
    fontSize: 12,
    fontWeight: "500",
  },
  domainSection: {
    gap: 2,
    marginBottom: 4,
  },
  domainHeader: {
    fontSize: 11,
    fontWeight: "600",
    paddingHorizontal: 8,
    paddingTop: 4,
    paddingBottom: 2,
    opacity: 0.85,
  },
  botGroup: {
    gap: 2,
  },
  botRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingRight: 4,
    paddingVertical: 6,
    borderRadius: 7,
  },
  rowMain: {
    flex: 1,
    minWidth: 0,
  },
  botTitleLine: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    minWidth: 0,
  },
  botName: {
    fontSize: 13,
    fontWeight: "500",
    flexShrink: 1,
  },
  scopeTag: {
    fontSize: 11,
    flexShrink: 1,
    opacity: 0.8,
  },
  countBadge: {
    flexDirection: "row",
    alignItems: "center",
    gap: 3,
    paddingHorizontal: 5,
    paddingVertical: 1,
    borderRadius: 999,
  },
  countBadgeText: {
    fontSize: 11,
    fontWeight: "600",
  },
  workerList: {
    marginLeft: 27,
    paddingLeft: 8,
    borderLeftWidth: 1.5,
    gap: 2,
    marginBottom: 4,
  },
  workerRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 6,
    paddingVertical: 4,
    borderRadius: 6,
  },
  workerTitle: {
    fontSize: 12,
  },
  workerMeta: {
    fontSize: 10,
    marginTop: 1,
  },
  metaText: {
    fontSize: 11,
    marginTop: 1,
  },
  spacer: {
    flex: 1,
  },
  timeText: {
    fontSize: 11,
    flexShrink: 0,
  },
  botSummaryLine: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    minWidth: 0,
    marginTop: 2,
  },
  botSummary: {
    fontSize: 11,
    flex: 1,
    minWidth: 0,
  },
  moreText: {
    fontSize: 11,
  },
  dot: {
    width: 6,
    height: 6,
    borderRadius: 3,
    flexShrink: 0,
  },
});

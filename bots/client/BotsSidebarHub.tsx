import { useHosts, usePaseo, type PluginOpenScreenInput } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useMemo } from "react";
import { Pressable, ScrollView, StyleSheet, Text, View, type PressableStateCallbackType } from "react-native";
import type { Bot } from "../shared/bot";
import type { ManagedSessionSummary } from "../shared/rpc";
import { Avatar, AvatarTheme } from "./Avatar";
import { useAllManagedSessions, useChatInvalidation } from "./data";
import { requestIntent } from "./intent";
import { chatScreen } from "./screen-navigation";
import { useBotSettings } from "./useBotSettings";

export interface SidebarAgentRef {
  readonly kind: "agent";
  readonly key: string;
  readonly hostId: string;
  readonly id: string;
}

export interface SidebarHubTheme {
  isDark?: boolean;
  colors: {
    surface0: string;
    surface1: string;
    surface2: string;
    foreground: string;
    foregroundMuted: string;
    border: string;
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

const MAX_SESSIONS_PER_BOT = 5;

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

function sessionLatestTimestamp(bot: Bot, sessions: readonly ManagedSessionSummary[]): string {
  let latest = bot.updatedAt || "";
  for (const session of sessions) {
    if (session.updatedAt > latest) latest = session.updatedAt;
  }
  return latest;
}

/**
 * Embedded Bot-primary cockpit for Paseo's main sidebar.
 * Surfaces blocked/pending-approval workers first (exception-driven supervision)
 * and organizes parallel git worktree workers directly under their owning Bot.
 */
export function BotsSidebarHub({ theme, layout, active, navigation, dismiss, openScreen }: SidebarHubProps) {
  const embedded = Boolean(layout?.embedded);
  const hostTitle = layout?.hostLabel?.trim() || "";
  const { settings } = useBotSettings();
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

  const bots = useMemo(
    () => (settings.status === "ready" ? settings.values.bots.filter((bot) => !bot.archived) : []),
    [settings],
  );
  const managedQuery = useAllManagedSessions(settings.status === "ready" && bots.length > 0);
  const byBotId = managedQuery.data ?? {};

  const hostLabels = useMemo(() => {
    const map = new Map<string, string>();
    for (const host of hosts) {
      map.set(host.serverId, host.label || host.serverId);
    }
    return map;
  }, [hosts]);

  const { attention, groupedBots, hasDomains, totalRunning } = useMemo(() => {
    const attentionList: AttentionEntry[] = [];
    let running = 0;
    for (const bot of bots) {
      const sessions = byBotId[bot.id] ?? [];
      for (const session of sessions) {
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

    const ordered = [...bots].sort((a, b) => {
      const aSessions = byBotId[a.id] ?? [];
      const bSessions = byBotId[b.id] ?? [];
      const aAlert = aSessions.some((s) => s.waitingForPermission || s.status === "error") ? 0 : 1;
      const bAlert = bSessions.some((s) => s.waitingForPermission || s.status === "error") ? 0 : 1;
      if (aAlert !== bAlert) return aAlert - bAlert;
      const aPin = a.pinned ? 0 : 1;
      const bPin = b.pinned ? 0 : 1;
      if (aPin !== bPin) return aPin - bPin;
      const aRun = aSessions.some((s) => isRunning(s.status)) ? 0 : 1;
      const bRun = bSessions.some((s) => isRunning(s.status)) ? 0 : 1;
      if (aRun !== bRun) return aRun - bRun;
      return sessionLatestTimestamp(b, bSessions).localeCompare(sessionLatestTimestamp(a, aSessions));
    });

    // Only draw domain sub-headings when a host has multiple bots sharing a domain;
    // avoid burning an extra header line above a lone bot.
    const byDomain = new Map<string, Bot[]>();
    for (const bot of ordered) {
      const key = (bot.domain ?? "").trim() || "其他";
      const bucket = byDomain.get(key);
      if (bucket) bucket.push(bot);
      else byDomain.set(key, [bot]);
    }
    const showDomainHeaders =
      ordered.length >= 3 && [...byDomain.values()].some((list) => list.length >= 2);
    const groups: { domain: string; bots: Bot[] }[] = [];
    if (!showDomainHeaders) {
      if (ordered.length > 0) groups.push({ domain: "", bots: ordered });
    } else {
      for (const [domain, list] of byDomain.entries()) {
        groups.push({ domain, bots: list });
      }
    }

    return { attention: attentionList, groupedBots: groups, hasDomains: showDomainHeaders, totalRunning: running };
  }, [bots, byBotId]);

  const colors = theme.colors;
  const dark = theme.isDark ?? true;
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

  const openNewBot = () => {
    requestIntent({ kind: "new-bot" });
    openScreen({ screenId: "bots" });
    dismiss();
  };

  const openBotsWorkbench = () => {
    openScreen({ screenId: "bots" });
    dismiss();
  };

  const openManagedSession = (bot: Bot, session: ManagedSessionSummary) => {
    if (session.kind === "bot_chat" && session.targetBotId) {
      openScreen(chatScreen({ botId: session.targetBotId, chatId: session.id }, session.subtitle || bot.name));
      dismiss();
      return;
    }
    const targetHostId = bot.hostId || localHostId;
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

  const listBody = (
    <>
          {/* Exception-First Attention Queue */}
          {attention.length > 0 ? (
            <View style={[styles.attentionBox, { backgroundColor: `${palette.warning}12`, borderColor: `${palette.warning}38` }]}>
              <View style={styles.sectionHeader}>
                <Text style={[styles.sectionTitle, { color: palette.warning }]}>需立即处理 ({attention.length})</Text>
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
                      isInteractiveState(state) && { backgroundColor: colors.surface2 },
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

          {/* Bot Fleet Tree (grouped by business domain when configured) */}
          {groupedBots.map((group) => (
            <View key={group.domain || "__default__"} style={styles.domainSection}>
              {hasDomains ? (
                <Text numberOfLines={1} style={[styles.domainHeader, { color: colors.foregroundMuted }]}>
                  {group.domain}
                </Text>
              ) : null}
              {group.bots.map((bot) => {
                const sessions = byBotId[bot.id] ?? [];
                const waitingCount = sessions.filter((s) => s.waitingForPermission || s.status === "error").length;
                const runningCount = sessions.filter((s) => isRunning(s.status)).length;
                const visibleSessions = sessions.slice(0, MAX_SESSIONS_PER_BOT);
                const overflowCount = Math.max(0, sessions.length - MAX_SESSIONS_PER_BOT);
                const repoCount = bot.repos?.length ?? 0;
                const hostTag = bot.hostId ? (hostLabels.get(bot.hostId) ?? "远程主机") : null;
                const repoTag =
                  repoCount > 1
                    ? `${repoCount} 仓`
                    : repoCount === 1
                      ? (bot.repos[0]!.name.trim() || folderLabel(bot.repos[0]!.path))
                      : folderLabel(bot.cwd);
                const scopeTag = [hostTag, repoTag].filter(Boolean).join(" · ") || null;

                return (
                  <View key={bot.id} style={styles.botGroup}>
                    <Pressable
                      accessibilityRole="button"
                      onPress={() => openBotHome(bot)}
                      style={(state) => [
                        styles.botRow,
                        isInteractiveState(state) && { backgroundColor: colors.surface2 },
                      ]}
                    >
                      <Avatar avatar={bot.avatar} size={20} dark={dark} />
                      <View style={styles.rowMain}>
                        <View style={styles.botTitleLine}>
                          <Text numberOfLines={1} style={[styles.botName, { color: colors.foreground }]}>
                            {bot.name}
                          </Text>
                          {scopeTag ? (
                            <Text numberOfLines={1} style={[styles.scopeTag, { color: colors.foregroundMuted }]}>
                              {scopeTag}
                            </Text>
                          ) : null}
                        </View>
                      </View>
                      <View style={styles.badges}>
                        {waitingCount > 0 ? (
                          <View style={[styles.countBadge, { backgroundColor: `${palette.warning}26` }]}>
                            <Text style={[styles.countBadgeText, { color: palette.warning }]}>!{waitingCount}</Text>
                          </View>
                        ) : null}
                        {runningCount > 0 ? (
                          <View style={[styles.countBadge, { backgroundColor: `${palette.success}22` }]}>
                            <View style={[styles.miniDot, { backgroundColor: palette.success }]} />
                            <Text style={[styles.countBadgeText, { color: palette.success }]}>{runningCount}</Text>
                          </View>
                        ) : sessions.length > 0 && waitingCount === 0 ? (
                          <Text style={[styles.idleCount, { color: colors.foregroundMuted }]}>{sessions.length}</Text>
                        ) : null}
                      </View>
                    </Pressable>

                    {visibleSessions.length > 0 ? (
                      <View style={[styles.workerList, { borderLeftColor: colors.border }]}>
                        {visibleSessions.map((session) => {
                          const dotColor = sessionDotColor(session, palette);
                          const selected = activeAgentId === session.id;
                          const kindTag = kindShortLabel(session.kind);
                          const detail = session.waitingForPermission
                            ? session.permissionSummary || "待批准"
                            : session.subtitle || kindTag;
                          return (
                            <Pressable
                              key={session.id}
                              accessibilityRole="button"
                              onPress={() => openManagedSession(bot, session)}
                              style={(state) => [
                                styles.workerRow,
                                selected && { backgroundColor: colors.surface2 },
                                isInteractiveState(state) && { backgroundColor: colors.surface2 },
                              ]}
                            >
                              <View style={[styles.dot, { backgroundColor: dotColor }]} />
                              <View style={styles.rowMain}>
                                <Text
                                  numberOfLines={1}
                                  style={[
                                    styles.workerTitle,
                                    { color: selected || session.waitingForPermission || isRunning(session.status) ? colors.foreground : colors.foregroundMuted },
                                  ]}
                                >
                                  {session.title}
                                </Text>
                                {detail ? (
                                  <Text numberOfLines={1} style={[styles.workerMeta, { color: session.waitingForPermission ? palette.warning : colors.foregroundMuted }]}>
                                    {detail}
                                  </Text>
                                ) : null}
                              </View>
                            </Pressable>
                          );
                        })}
                        {overflowCount > 0 ? (
                          <Pressable
                            onPress={() => openBotHome(bot)}
                            style={(state) => [
                              styles.moreRow,
                              isInteractiveState(state) && { backgroundColor: colors.surface2 },
                            ]}
                          >
                            <Text style={[styles.moreText, { color: colors.foregroundMuted }]}>+{overflowCount} 个并行任务…</Text>
                          </Pressable>
                        ) : null}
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
              {attention.length > 0 ? (
                <View style={[styles.pill, { backgroundColor: `${palette.warning}22`, borderColor: `${palette.warning}55` }]}>
                  <View style={[styles.dot, { backgroundColor: palette.warning }]} />
                  <Text style={[styles.pillText, { color: palette.warning }]}>待处理 {attention.length}</Text>
                </View>
              ) : null}
              {totalRunning > 0 ? (
                <View style={[styles.pill, { backgroundColor: `${palette.success}1f`, borderColor: `${palette.success}4d` }]}>
                  <View style={[styles.dot, { backgroundColor: palette.success }]} />
                  <Text style={[styles.pillText, { color: palette.success }]}>并行 {totalRunning}</Text>
                </View>
              ) : null}
            </View>
            <View style={styles.barActions}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={hostTitle ? `在 ${hostTitle} 新建 Bot` : "新建 Bot"}
                onPress={openNewBot}
                style={(state) => [
                  styles.iconBtn,
                  isInteractiveState(state) && { backgroundColor: colors.surface2 },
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
    </AvatarTheme>
  );
}

const styles = StyleSheet.create({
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
    paddingHorizontal: 8,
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
  badges: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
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
  idleCount: {
    fontSize: 11,
    paddingHorizontal: 4,
  },
  workerList: {
    marginLeft: 17,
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
  moreRow: {
    paddingHorizontal: 6,
    paddingVertical: 3,
    borderRadius: 5,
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
  miniDot: {
    width: 5,
    height: 5,
    borderRadius: 2.5,
  },
});

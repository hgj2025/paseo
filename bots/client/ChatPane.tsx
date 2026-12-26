import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { useEffect, useRef, useState } from "react";
import { Pressable, Text, View, type LayoutRectangle } from "react-native";
import type { toWire } from "../shared/attachments";
import type { Bot } from "../shared/bot";
import { displayTitle, MAIN_CHAT_LABEL, MAIN_CHAT_TITLE } from "../shared/chat";
import { quoteMessage, type MessageBookmark } from "../shared/bookmarks";
import type { ManagedSessionSummary } from "../shared/rpc";
import { relativeTime } from "../shared/sidebar";
import { Avatar } from "./Avatar";
import { Composer } from "./chat/Composer";
import { ChatStream } from "./chat/Stream";
import { BookmarksSheet, useMessageBookmarks } from "./chat/Bookmarks";
import { pendingBookmarkReveal, requestBookmarkReveal, takeBookmarkReveal } from "./chat/bookmark-reveal";
import { insertDraftText, useDraftStore } from "./chat/composer/drafts";
import { composerDraftKey } from "./chat/composer/logic";
import type { BotHost } from "./data";
import { errorText, nativeTokens } from "./native";
import { ui } from "./typography";
import { measureAnchor } from "./ui/Menu";
import { listenForFind } from "./web";
import type { ChatState } from "./useChat";
import { HeaderButton } from "./ui/HeaderButton";

type Colors = PluginTheme["colors"];

export interface ChatPaneProps {
  colors: Colors;
  bot: Bot;
  host: BotHost;
  chat: ChatState;
  chatId: string | null;
  panelOpen: boolean;
  hostHeader?: boolean;
  layout: { compact: boolean; platform: "ios" | "android" | "web" };
  keyboardOpen: boolean;
  /** Bumps when Paseo's font sizes change, so list rows re-render. */
  typeVersion: number;
  onBack?(): void;
  /** Opens the bot menu anchored to the header's "···" button. */
  onBotMenu(anchor: LayoutRectangle | null): void;
  onTogglePanel(): void;
  /** Creates the chat with its first message. */
  onStart(message: OutgoingMessage): Promise<void>;
  /** Shows another chat of this bot (a routine run's own chat). */
  onOpenChat(chatId: string): void;
  onOpenBotChat?(botId: string, chatId: string): void;
  /** Whether this pane is showing the bot's persistent main chat (主对话). */
  isMain?: boolean;
  /** Starts a fresh context for the main chat (archives the old one). */
  onResetMain?(): void;
  /** Managed child sessions shown in a collapsible summary drawer under the header when viewing 主对话. */
  managedSessions?: readonly ManagedSessionSummary[];
  onOpenManaged?(session: ManagedSessionSummary): void;
  onFollowUpManaged?(session: ManagedSessionSummary): void;
  onOpenAgent?(agentId: string): void;
}

export interface OutgoingMessage {
  text: string;
  messageId: string;
  images: { data: string; mimeType: string }[];
  attachments: ReturnType<typeof toWire>["attachments"];
}

export function ChatPane({ colors, bot, host, chat, chatId, panelOpen, layout, keyboardOpen, typeVersion, hostHeader = false, isMain = false, onResetMain, managedSessions = [], onOpenManaged, onFollowUpManaged, onOpenAgent, onBack, onBotMenu, onTogglePanel, onStart, onOpenChat, onOpenBotChat }: ChatPaneProps) {
  const running = chat.agent?.status === "running" || chat.agent?.status === "initializing";
  const empty = chat.entries.length === 0 && !chat.loading && !chat.error && (chat.agent?.pendingPermissions.length ?? 0) === 0;
  const mainMode = isMain || chat.agent?.labels?.[MAIN_CHAT_LABEL] === "true";
  const title = mainMode ? MAIN_CHAT_TITLE : chatId ? displayTitle(chat.agent?.title) : "New chat";
  const canFind = chatId !== null && !empty;
  const toast = useToast();
  const saved = useMessageBookmarks(bot.id, host.key, chatId);
  const [bookmarksOpen, setBookmarksOpen] = useState(false);
  const [revealBookmark, setRevealBookmark] = useState(() => pendingBookmarkReveal(host.key, bot.id, chatId));
  useEffect(() => { takeBookmarkReveal(host.key, bot.id, chatId); }, [host.key, bot.id, chatId]);
  const [findOpen, setFindOpen] = useState(false);
  const draftStore = useDraftStore();
  useEffect(() => setFindOpen(false), [chatId]);
  // ⌘F / Ctrl+F finds in the open chat on the desktop.
  useEffect(() => (canFind ? listenForFind(() => setFindOpen(true)) : undefined), [canFind]);
  const useDraft = async (text: string) => {
    try { await insertDraftText(draftStore, composerDraftKey(host.key, bot.id, chatId), text); }
    catch (error) { toast.error(errorText(error)); }
  };
  const openBookmark = (bookmark: MessageBookmark) => {
    setBookmarksOpen(false);
    setFindOpen(false);
    if (bookmark.chatId === chatId) setRevealBookmark(bookmark);
    else { requestBookmarkReveal(bookmark); onOpenChat(bookmark.chatId); }
  };

  return (
    <View style={{ flex: 1, backgroundColor: colors.surface0 }}>
      <Header
        colors={colors}
        hostHeader={hostHeader}
        title={title}
        subtitle={bot.name}
        hostBadge={host.isLocal ? null : host.label}
        compact={layout.compact}
        panelOpen={panelOpen}
        onBack={onBack}
        onMenu={onBotMenu}
        onTogglePanel={onTogglePanel}
        onFind={canFind ? () => setFindOpen((open) => !open) : undefined}
        onResetMain={mainMode && chatId !== null && onResetMain ? onResetMain : undefined}
        onBookmarks={() => setBookmarksOpen(true)}
      />
      {mainMode && onResetMain && chat.agent && bot.provider && chat.agent.provider !== bot.provider ? (
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 12, paddingVertical: 6, borderBottomWidth: 1, borderBottomColor: colors.border, backgroundColor: colors.surface1 }}>
          <Text style={{ flex: 1, fontSize: ui(12), color: colors.foregroundMuted }}>
            {`这个主对话仍在用 ${chat.agent.provider}，配置已改为 ${bot.provider}。新开主对话后生效，工作看板和记忆会保留。`}
          </Text>
          <Pressable accessibilityRole="button" onPress={onResetMain} style={({ pressed }) => ({ paddingHorizontal: 8, paddingVertical: 4, borderRadius: 6, borderWidth: 1, borderColor: colors.border, backgroundColor: pressed ? colors.surface2 : colors.surface0 })}>
            <Text style={{ fontSize: ui(12), color: colors.foreground }}>新开主对话</Text>
          </Pressable>
        </View>
      ) : null}
      {mainMode && managedSessions.length > 0 ? (
        <ManagedSessionsStrip
          colors={colors}
          sessions={managedSessions}
          onOpen={onOpenManaged}
          onFollowUp={onFollowUpManaged}
        />
      ) : null}
      {chatId === null || (empty && !revealBookmark) ? (
        <View style={{ flex: 1, alignItems: "center", justifyContent: "center", gap: 12, padding: 24 }}>
          <Avatar avatar={bot.avatar} size={56} />
          <Text style={{ color: colors.foreground, fontSize: ui(18), fontWeight: "500" }}>{mainMode ? `${bot.name} · ${MAIN_CHAT_TITLE}` : bot.name}</Text>
          {mainMode ? (
            <Text style={{ color: colors.foregroundMuted, fontSize: ui(14), textAlign: "center", maxWidth: 420 }}>
              在这里直接安排工作，我会统筹派活、跟进进度并把结果汇总回来。
            </Text>
          ) : bot.description ? (
            <Text style={{ color: colors.foregroundMuted, fontSize: ui(14), textAlign: "center", maxWidth: 420 }}>{bot.description}</Text>
          ) : null}
        </View>
      ) : (
        <ChatStream key={chatId} colors={colors} chat={chat} api={host.api} agentId={chatId} compact={layout.compact} platform={layout.platform} typeVersion={typeVersion} onOpenChat={onOpenChat} onOpenBotChat={onOpenBotChat} onOpenAgent={onOpenAgent} voice={bot.voice} findOpen={findOpen} onCloseFind={() => setFindOpen(false)} onUseDraft={(text) => void useDraft(text)}
          onQuote={(row) => { try { void useDraft(quoteMessage(row.text, row.kind)); } catch (error) { toast.error(errorText(error)); } }}
          bookmarkedRows={saved.savedRows}
          onBookmark={saved.ready ? (row, keep) => void saved.change({ botId: bot.id, hostId: host.key, chatId, rowKey: row.key, role: row.kind, chatTitle: title.slice(0, 200), messageAt: row.timestamp, createdAt: new Date().toISOString() }, keep) : undefined}
          revealBookmark={revealBookmark} onRevealComplete={() => setRevealBookmark(null)}
          {...(host.isLocal ? { botId: bot.id } : {})} />
      )}
      <Composer colors={colors} bot={bot} host={host} agentId={chatId} agent={chat.agent} running={running} layout={layout} keyboardOpen={keyboardOpen} onStart={onStart} />
      {bookmarksOpen ? <BookmarksSheet colors={colors} botName={bot.name} bookmarks={saved.bookmarks} onOpen={openBookmark} onRemove={(bookmark) => void saved.change(bookmark, false)} onClose={() => setBookmarksOpen(false)} /> : null}
    </View>
  );
}

// ---------------------------------------------------------------- header

interface HeaderProps {
  colors: Colors;
  title: string;
  subtitle: string;
  /** Host label when the bot runs on another host (Paseo shows it as a badge in the subtitle). */
  hostBadge: string | null;
  compact: boolean;
  panelOpen: boolean;
  hostHeader?: boolean;
  onBack?(): void;
  onMenu(anchor: LayoutRectangle | null): void;
  onTogglePanel(): void;
  /** Opens or closes find in chat; absent while there's nothing to find. */
  onFind?: () => void;
  /** Starts a fresh context for the persistent main chat. */
  onResetMain?: () => void;
  onBookmarks(): void;
}

// Paseo's workspace header (components/headers/screen-header.tsx, workspace-screen.tsx):
// 36 high on desktop with the title (weight 300) and project name inline; 56 on phones
// with the title (weight 400) over a 12pt subtitle row. Icon buttons are 26 (desktop) or
// 32 (phones) with 16pt glyphs; the back arrow is Paseo's BackHeader (ArrowLeft 20, 44pt box).
function Header({ colors, title, subtitle, hostBadge, compact, panelOpen, onBack, onMenu, onTogglePanel, onFind, onResetMain, onBookmarks, hostHeader }: HeaderProps) {
  const tokens = nativeTokens(colors);
  const menuButton = useRef<View>(null);
  const openMenu = () => void measureAnchor(menuButton).then(onMenu);
  const separator = <Text style={{ fontSize: ui(12), color: tokens.foregroundExtraMuted }}> · </Text>;
  return (
    <View style={{ height: compact ? (hostHeader ? 44 : 56) : 36, flexDirection: "row", alignItems: "center", gap: compact ? 4 : 8, paddingHorizontal: compact ? (hostHeader ? 12 : 4) : 12, borderBottomWidth: 1, borderBottomColor: colors.border, backgroundColor: colors.surface0 }}>
      {onBack && !hostHeader ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Back to bots"
          onPress={onBack}
          style={({ pressed }) => ({ padding: compact ? 12 : 8, borderRadius: 8, backgroundColor: pressed ? tokens.interactionHighlight : "transparent" })}
        >
          <Icon name="ArrowLeft" size={20} color={colors.foregroundMuted} />
        </Pressable>
      ) : null}
      {compact ? (
        <View style={{ flexShrink: 1, gap: 2 }}>
          <Text numberOfLines={1} style={{ fontSize: ui(14), fontWeight: "400", color: colors.foreground }}>
            {title}
          </Text>
          {hostHeader ? null : <Text numberOfLines={1} style={{ fontSize: ui(12), color: colors.foregroundMuted }}>
            {subtitle}
            {hostBadge ? separator : null}
            {hostBadge}
          </Text>}
        </View>
      ) : (
        <>
          <Text numberOfLines={1} style={{ flexShrink: 1, fontSize: ui(14), fontWeight: "300", color: colors.foreground }}>
            {title}
          </Text>
          {subtitle !== title ? (
            <Text numberOfLines={1} style={{ flexShrink: 1, fontSize: ui(14), color: colors.foregroundMuted }}>
              {subtitle}
              {hostBadge ? ` · ${hostBadge}` : ""}
            </Text>
          ) : null}
        </>
      )}
      {compact ? null : (
        <View ref={menuButton} collapsable={false}>
          <HeaderButton colors={colors} compact={false} icon="Ellipsis" label="Bot actions" onPress={openMenu} />
        </View>
      )}
      <View style={{ flex: 1 }} />
      {compact ? (
        <View ref={menuButton} collapsable={false}>
          <HeaderButton colors={colors} compact icon="Ellipsis" label="Bot actions" onPress={openMenu} />
        </View>
      ) : null}
      {onFind ? <HeaderButton colors={colors} compact={compact} icon="Search" label="Find in chat" onPress={onFind} /> : null}
      {onResetMain ? <HeaderButton colors={colors} compact={compact} icon="RotateCcw" label="新开主对话（清空上下文）" onPress={onResetMain} /> : null}
      <HeaderButton colors={colors} compact={compact} icon="Bookmark" label="Saved messages" onPress={onBookmarks} />
      {/* On desktop the open panel owns its close button, so the toggle hides (workspace-explorer-toggle.tsx). */}
      {compact || !panelOpen ? (
        <HeaderButton colors={colors} compact={compact} icon="PanelRight" label="Show bot settings" expanded={panelOpen} onPress={onTogglePanel} />
      ) : null}
    </View>
  );
}

/** Collapsible Orca-style child-session bar under 主对话 header: quiet 1-line summary by default, expands into a clean structured task list. */
function ManagedSessionsStrip({ colors, sessions, onOpen, onFollowUp }: {
  colors: Colors;
  sessions: readonly ManagedSessionSummary[];
  onOpen?(session: ManagedSessionSummary): void;
  onFollowUp?(session: ManagedSessionSummary): void;
}) {
  const [expanded, setExpanded] = useState(false);
  const urgentList = sessions.filter((s) => s.waitingForPermission || s.status === "error");
  const runningCount = sessions.filter((s) => !s.waitingForPermission && (s.status === "running" || s.status === "initializing")).length;
  const firstUrgent = urgentList[0] ?? null;
  const summaryParts = [
    urgentList.length ? `${urgentList.length} 需要你` : null,
    runningCount ? `${runningCount} 进行中` : null,
    !urgentList.length && !runningCount ? "全部空闲" : null,
  ].filter(Boolean);

  return (
    <View style={{ borderBottomWidth: 1, borderBottomColor: colors.border, backgroundColor: colors.surface0 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 12, minHeight: 34, paddingVertical: 4 }}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={expanded ? "收起子会话列表" : "展开子会话列表"}
          accessibilityState={{ expanded }}
          onPress={() => setExpanded((v) => !v)}
          style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: 6, paddingVertical: 3, paddingHorizontal: 6, marginLeft: -6, borderRadius: 6, backgroundColor: pressed ? colors.surface1 : "transparent" })}
        >
          <Icon name={expanded ? "ChevronDown" : "ChevronRight"} size={13} color={colors.foregroundMuted} />
          <Text style={{ fontSize: ui(12), fontWeight: "500", color: colors.foreground }}>
            {`子会话 (${sessions.length})`}
          </Text>
          <Text style={{ fontSize: ui(12), color: urgentList.length ? colors.statusDanger : colors.foregroundMuted }}>
            {summaryParts.join(" · ")}
          </Text>
        </Pressable>
        {!expanded && firstUrgent ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`处理 ${firstUrgent.title}`}
            onPress={() => onOpen?.(firstUrgent)}
            style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: 5, flexShrink: 1, paddingHorizontal: 8, paddingVertical: 3, borderRadius: 999, borderWidth: 1, borderColor: colors.statusDanger, backgroundColor: pressed ? colors.surface2 : colors.surface1 })}
          >
            <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: colors.statusDanger }} />
            <Text numberOfLines={1} style={{ fontSize: ui(11), color: colors.foreground, flexShrink: 1 }}>
              {firstUrgent.title}
            </Text>
            <Icon name="ArrowUpRight" size={11} color={colors.statusDanger} />
          </Pressable>
        ) : null}
        <View style={{ flex: 1 }} />
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={expanded ? "收起" : "查看全部子会话"}
          onPress={() => setExpanded((v) => !v)}
          style={({ pressed }) => ({ paddingHorizontal: 6, paddingVertical: 3, borderRadius: 6, backgroundColor: pressed ? colors.surface1 : "transparent" })}
        >
          <Text style={{ fontSize: ui(11), color: colors.foregroundMuted }}>{expanded ? "收起" : "展开"}</Text>
        </Pressable>
      </View>
      {expanded ? (
        <ScrollView style={{ maxHeight: 220 }} contentContainerStyle={{ paddingHorizontal: 12, paddingBottom: 8, gap: 4 }}>
          {sessions.map((session) => {
            const urgent = session.waitingForPermission || session.status === "error";
            const active = session.status === "running" || session.status === "initializing";
            const dotColor = urgent ? colors.statusDanger : active ? colors.accent : colors.foregroundMuted;
            const statusText = session.waitingForPermission ? "需要你" : session.status === "error" ? "出错" : active ? "进行中" : relativeTime(session.updatedAt);
            return (
              <View
                key={session.id}
                style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 10, paddingVertical: 7, borderRadius: 8, borderWidth: 1, borderColor: urgent ? colors.statusDanger : colors.border, backgroundColor: colors.surface1 }}
              >
                <View style={{ width: 7, height: 7, borderRadius: 4, backgroundColor: dotColor, flexShrink: 0 }} />
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`打开子会话 ${session.title}`}
                  onPress={() => onOpen?.(session)}
                  style={{ flex: 1, minWidth: 0 }}
                >
                  <Text numberOfLines={1} style={{ fontSize: ui(13), fontWeight: "500", color: colors.foreground }}>
                    {session.title}
                  </Text>
                  <Text numberOfLines={1} style={{ fontSize: ui(11), color: urgent ? colors.statusDanger : colors.foregroundMuted }}>
                    {[session.waitingForPermission && session.permissionSummary ? `待批：${session.permissionSummary}` : session.subtitle, statusText].filter(Boolean).join(" · ")}
                  </Text>
                </Pressable>
                {onFollowUp ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={`在主对话跟进 ${session.title}`}
                    onPress={() => { setExpanded(false); onFollowUp(session); }}
                    style={({ pressed }) => ({ paddingHorizontal: 8, paddingVertical: 4, borderRadius: 6, borderWidth: 1, borderColor: colors.border, backgroundColor: pressed ? colors.surface2 : colors.surface0 })}
                  >
                    <Text style={{ fontSize: ui(11), color: colors.foreground }}>跟进</Text>
                  </Pressable>
                ) : null}
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`跳转到 ${session.title}`}
                  onPress={() => onOpen?.(session)}
                  style={({ pressed }) => ({ paddingHorizontal: 8, paddingVertical: 4, borderRadius: 6, borderWidth: 1, borderColor: colors.border, backgroundColor: pressed ? colors.surface2 : colors.surface0 })}
                >
                  <Text style={{ fontSize: ui(11), color: colors.foreground }}>打开</Text>
                </Pressable>
              </View>
            );
          })}
        </ScrollView>
      ) : null}
    </View>
  );
}

import type { PluginTheme } from "@getpaseo/plugin";
import type { PaseoAgent } from "./paseo";
import type { PluginScreenProps, PluginOpenScreenInput } from "@getpaseo/plugin/client";
import { useRpc } from "@getpaseo/plugin/client";
import { copyText, Icon, SettingsAction, SettingsCard, useToast } from "@getpaseo/plugin/client/ui";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { ActivityIndicator, BackHandler, type LayoutRectangle, Platform, Pressable, Text, View } from "react-native";
import { randomSeed } from "../shared/avatar";
import { DEFAULT_BOT_LIST_UI, EMPTY_LIBRARY, newBotId, newGroupId, presetFromBot, pushHistory, type Bot, type BotGroup, type BotListUi, type Library } from "../shared/bot";
import { askingModeId, type ModelChoice } from "../shared/model-choice";
import { removeBot, saveTeam, tabOf, teamTabs } from "../shared/groups";
import { displayTitle, MAIN_CHAT_LABEL, MAIN_CHAT_TITLE, startBotChat, syncBotWorkspaceTitle } from "../shared/chat";
import { findMainChat, moveKey } from "../shared/sidebar";
import { chatTranscript } from "../shared/transcript";
import { ensureBotHomeRpc, mountRpc, exportBotRpc, importBotRpc, systemPromptRpc, unwatchSessionRpc, type ManagedSessionSummary } from "../shared/rpc";
import { AvatarTheme } from "./Avatar";
import { botMenuEntries, chatMenuEntries, ExportDialog, RenameDialog } from "./BotDialogs";
import { BotSidebar, type ChatMenuContext, type MenuSource, type Selection } from "./BotSidebar";
import { ChatPane, type OutgoingMessage } from "./ChatPane";
import { BotHome } from "./BotHome";
import { useBotChats, useBotHost, useChatInvalidation, useHostResolver, useManagedSessions, type LocalHost } from "./data";
import { takeIntent } from "./intent";
import { LibraryView } from "./library/LibraryView";
import { NewBotFlow } from "./NewBotFlow";
import { botListInSidebar, usePublishOpenBot } from "./sidebar-link";
import { LibraryNavigation, type LibraryTarget } from "./navigation";
import { chatScreen, chatSelectionKey, libraryScreen as libraryRoute, libraryTarget, startedChat, rememberStartedChat, claimAutomaticChat, retryAutomaticChat, parentScreen, teamMapScreen, type BotScreen } from "./screen-navigation";
import { Splash } from "./Splash";
import { TeamMap } from "./teams/TeamMap";
import { TeamSheet } from "./teams/TeamSheet";
import { TeamFileDialog } from "./teams/TeamFileDialog";
import { TeamTabsRow, TeamTabSwitcher } from "./teams/TeamTabs";
import { ResizeHandle, SlideOver } from "./ui/Columns";
import { hasTouchScreen } from "./web";
import { fitColumns, isTouchLayout } from "../shared/layout";
import { confirmDialog, errorText, nativeTokens } from "./native";
import { measureAnchor, MenuProvider, useMenu } from "./ui/Menu";
import { useTooltipTheme } from "./ui/Tooltip";
import { homeIndicatorInset, useKeyboardHeight } from "./keyboard";
import { newMessageId } from "./sent-attachments";
import { BotPanel, botSectionTitle, type SectionId } from "./panel/BotPanel";
import { useBotSettings } from "./useBotSettings";
import { fullTimeline, useChat } from "./useChat";
import { newUuid } from "../shared/uuid";
import { ui, useTypeScale } from "./typography";
import { mergeBotEdit, type BotEdit } from "../shared/bot-edits";
import { useSurfaceVisibility } from "./useSurfaceVisibility";
import { insertDraftText, useDraftStore } from "./chat/composer/drafts";
import { composerDraftKey } from "./chat/composer/logic";
import { beginDraftCreation } from "./chat/composer/draft-creation";
import { addPending, discardPending, promotePending, releaseStarted } from "./chat/pending-messages";

type Colors = PluginTheme["colors"];

const SETUP_PROMPT =
  "Let's set you up. Interview me one short question at a time about what I want from you, how I like to work, and what you should never do. " +
  "Then propose standing instructions for yourself and a starting MEMORY.md. Write the memory file once I confirm, and give me the instructions to paste into your Soul settings.";

/** Autosave delay after the last edit in the settings panel. */
const SAVE_DELAY_MS = 600;
/** How long a started chat's first message stays on the "new chat" draft if the chat doesn't open. */
const STARTED_COPY_MS = 3000;

interface BotsSurfaceProps extends PluginScreenProps {
  screen?: BotScreen;
  openScreen?(input: PluginOpenScreenInput): void;
}

export function BotsSurface(props: BotsSurfaceProps) {
  const { colors } = props.theme;
  useTooltipTheme(colors);
  return (
    <MenuProvider colors={colors} compact={props.layout.compact}>
      <AvatarTheme dark={nativeTokens(colors).dark}>
        <BotsSurfaceContent {...props} />
      </AvatarTheme>
    </MenuProvider>
  );
}


function BotsSurfaceContent({ theme, layout, host, navigation, params, screen = "bots", openScreen }: BotsSurfaceProps) {
  const { colors } = theme;
  const { settings, latest, commit } = useBotSettings();
  const toast = useToast();
  const menu = useMenu();
  const surfaceVisibility = useSurfaceVisibility();
  const queryClient = useQueryClient();
  const localHost: LocalHost = { id: host.id, label: host.label };
  const resolveHost = useHostResolver(localHost);
  const exportBot = useRpc(exportBotRpc);
  const importBot = useRpc(importBotRpc);
  const unwatchSession = useRpc(unwatchSessionRpc);
  const composerDrafts = useDraftStore();

  const routed = layout.compact && !!openScreen;
  /** Paseo's main sidebar already lists the bots next to this screen, so a second list here would repeat it. */
  const ownList = layout.compact || !botListInSidebar();
  const initialSelection = (): Selection | null =>
    params.botId
      ? params.home === "1"
        ? { botId: params.botId, chatId: null, home: true }
        : { botId: params.botId, chatId: params.chatId || startedChat(host.id, params.draftId), ...(params.main === "1" ? { main: true } : {}), ...(params.prompt ? { prompt: params.prompt, title: params.chatTitle } : {}) }
      : null;
  const initialPanel = () => ({ open: screen === "bot-settings" || screen === "bot-section" || (!layout.compact && params.panel === "open"), section: botSectionTitle(params.section) ? params.section as SectionId : null });
  const [selection, setSelection] = useState<Selection | null>(initialSelection);
  const selectionKey = chatSelectionKey(host.id, selection, params.draftId);
  const selectionRef = useRef(selectionKey);
  selectionRef.current = selectionKey;
  const [panel, setPanel] = useState<{ open: boolean; section: SectionId | null }>(initialPanel);
  const [panelVersion, setPanelVersion] = useState(0);
  const [creating, setCreating] = useState(false);
  /** The team map replaces the chat pane while open. */
  const [teamMap, setTeamMap] = useState(screen === "bot-teams");
  const [editingTeam, setEditingTeam] = useState<BotGroup | "new" | null>(null);
  const [teamFile, setTeamFile] = useState(false);
  /** Skills & Tools replaces the bot list and chat while open; `target` is its page (null: the list, on compact). */
  const [libraryView, setLibraryView] = useState<{ target: LibraryTarget | null } | null>(() => screen === "bot-library" || screen === "bot-library-item" ? { target: libraryTarget(params) } : null);
  const routeKey = JSON.stringify([screen, params, layout.compact]);
  const previousRoute = useRef(routeKey);
  useEffect(() => {
    if (previousRoute.current === routeKey) return;
    previousRoute.current = routeKey;
    setSelection(initialSelection());
    setPanel(initialPanel());
    setTeamMap(screen === "bot-teams");
    setLibraryView(screen === "bot-library" || screen === "bot-library-item" ? { target: libraryTarget(params) } : null);
  }, [routeKey]);
  const [renaming, setRenaming] = useState<Bot | null>(null);
  const [exporting, setExporting] = useState<Bot | null>(null);
  const [drafts, setDrafts] = useState<Record<string, BotEdit>>({});
  // List state (collapsed groups, pins, order, display options) applies at once and saves behind.
  const [uiOverride, setUiOverride] = useState<BotListUi | null>(null);
  const uiRef = useRef<BotListUi | null>(null);
  const uiSaves = useRef(0);
  const paneRef = useRef<View>(null);
  const keyboardHeight = useKeyboardHeight();
  /** The home indicator on phones; the keyboard covers it while it's up. */
  const bottomInset = keyboardHeight > 0 ? 0 : homeIndicatorInset();
  const [surfaceWidth, setSurfaceWidth] = useState(0);
  /** Widths while a resize handle is being dragged; saved to the list UI on release. */
  const [dragWidths, setDragWidths] = useState<{ list?: number; panel?: number }>({});
  // Re-renders the whole surface when platform accessibility text scaling changes.
  const typeVersion = useTypeScale();
  useChatInvalidation();

  // ------------------------------------------------------------ persistence
  const draftsRef = useRef(drafts);
  draftsRef.current = drafts;
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const flush = async () => {
    if (saveTimer.current) clearTimeout(saveTimer.current);
    saveTimer.current = null;
    const pending = draftsRef.current;
    if (Object.keys(pending).length === 0) return;
    const ok = await commit((values) => {
      let history = values.history;
      const bots = values.bots.map((bot) => {
        const draft = pending[bot.id];
        if (!draft) return bot;
        history = pushHistory(history, bot);
        return { ...mergeBotEdit(bot, draft), updatedAt: new Date().toISOString() };
      });
      return { ...values, bots, history };
    });
    if (ok) {
      const next = { ...draftsRef.current };
      for (const [id, edit] of Object.entries(pending)) if (next[id] === edit) delete next[id];
      draftsRef.current = next;
      setDrafts(next);
    }
  };

  const patchBot = (botId: string, patch: Partial<Bot>) => {
    const current = draftsRef.current;
    const base = current[botId]?.base ?? (latest.current.status === "ready" ? latest.current.values.bots.find((bot) => bot.id === botId) : undefined);
    if (!base) return;
    const next = { ...current, [botId]: { base, patch: { ...current[botId]?.patch, ...patch, updatedAt: new Date().toISOString() } } };
    draftsRef.current = next;
    setDrafts(next);
    if (saveTimer.current) clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(() => void flush(), SAVE_DELAY_MS);
  };

  // Save pending edits when the surface closes.
  useEffect(() => () => void flush(), []);

  const currentUi = (): BotListUi =>
    uiRef.current ?? (latest.current.status === "ready" ? latest.current.values.ui : undefined) ?? DEFAULT_BOT_LIST_UI;

  const updateUi = (mutate: (current: BotListUi) => BotListUi) => {
    const next = mutate(currentUi());
    uiRef.current = next;
    setUiOverride(next);
    uiSaves.current += 1;
    // The main sidebar edits the same state, so change what's saved now instead of writing back this copy.
    void commit((values) => ({ ...values, ui: mutate(values.ui ?? DEFAULT_BOT_LIST_UI) })).finally(() => {
      uiSaves.current -= 1;
      if (uiSaves.current) return;
      uiRef.current = null;
      setUiOverride(null);
    });
  };

  /** Applies a patch to the saved bot and to any unsaved draft of it, so autosave can't undo it. */
  const updateBot = (botId: string, patch: Partial<Bot>, recordHistory = false) => {
    const current = draftsRef.current;
    if (current[botId]) {
      const next = { ...current, [botId]: { ...current[botId], patch: { ...current[botId].patch, ...patch } } };
      draftsRef.current = next;
      setDrafts(next);
    }
    return commit((values) => {
      const previous = values.bots.find((entry) => entry.id === botId);
      if (!previous) return values;
      return {
        ...values,
        bots: values.bots.map((entry) => (entry.id === botId ? { ...entry, ...patch, updatedAt: new Date().toISOString() } : entry)),
        history: recordHistory ? pushHistory(values.history, previous) : values.history,
      };
    });
  };

  /** Opens Skills & Tools. Unsaved bot edits are saved first so the library sees them. */
  const enterLibrary = (target: LibraryTarget | null) => {
    void flush();
    if (routed) {
      const values = latest.current.status === "ready" ? latest.current.values : null;
      const title = target?.kind === "mcp" ? values?.library?.mcpServers.find((entry) => entry.id === target.id)?.name : undefined;
      openScreen!(libraryRoute(target, title));
      return;
    }
    setLibraryView({ target });
  };

  // One step back through the Bots screen, as Paseo's own screens go back: a settings page to
  // the settings list, then the settings, Skills & Tools (page, then list), and on phones the
  // team map or a chat back to the bot list. Android's Back and the phone swipes use it; with
  // nothing left to step back from, Back leaves the plugin.
  const back = useRef({ panel, compact: layout.compact, selection, teamMap, libraryView });
  back.current = { panel, compact: layout.compact, selection, teamMap, libraryView };
  const goBack = (): boolean => {
    const state = back.current;
    if (state.libraryView) {
      setLibraryView(state.compact && state.libraryView.target ? { target: null } : null);
      return true;
    }
    if (state.panel.open) {
      setPanel(state.panel.section ? { open: true, section: null } : { open: false, section: null });
      return true;
    }
    if (!state.compact) return false;
    if (state.teamMap) {
      setTeamMap(false);
      return true;
    }
    if (state.selection) {
      setSelection(null);
      return true;
    }
    return false;
  };
  const goBackRef = useRef(goBack);
  goBackRef.current = goBack;
  useEffect(() => {
    if (Platform.OS !== "android" || routed) return;
    const subscription = BackHandler.addEventListener("hardwareBackPress", () => goBackRef.current());
    return () => subscription.remove();
  }, [routed]);

  // "New bot" from the Command Center opens a fresh Bots screen; only that one consumes it.
  useEffect(() => {
    const intent = takeIntent();
    if (intent?.kind === "new-bot") setCreating(true);
  }, []);

  const readyBots = settings.status === "ready"
    ? settings.values.bots
      .filter((bot) => (uiOverride ?? settings.values.ui ?? DEFAULT_BOT_LIST_UI).showArchived || !bot.archived)
      .sort((a, b) => Number(b.pinned) - Number(a.pinned))
    : [];
  const defaultBotId = readyBots[0]?.id ?? null;
  // On desktop, land straight in the primary bot's 主对话 instead of an empty splash.
  useEffect(() => {
    if (layout.compact || routed || selection || teamMap || libraryView || !defaultBotId) return;
    setSelection({ botId: defaultBotId, chatId: null, main: true });
  }, [layout.compact, routed, selection, teamMap, libraryView, defaultBotId]);

  usePublishOpenBot(teamMap || libraryView ? null : (selection?.botId ?? null), selection?.home === true, surfaceVisibility.visible);

  if (settings.status !== "ready") {
    return (
      <View style={{ flex: 1, padding: 24, gap: 12, backgroundColor: colors.surface0, justifyContent: settings.status === "loading" ? "center" : "flex-start", alignItems: settings.status === "loading" ? "center" : "stretch" }}>
        {settings.status === "loading" ? (
          <ActivityIndicator size="large" color={colors.foregroundMuted} accessibilityLabel="正在加载 Bot" />
        ) : (
          <Text style={{ fontSize: ui(14), color: colors.statusDanger }}>读取 Bot 失败：{settings.error}</Text>
        )}
        {settings.status === "invalid" ? (
          <SettingsCard>
            <SettingsAction label="重置 Bot" hint="把读不出来的 Bot 列表换成空列表" actionLabel="重置" onPress={() => void confirmDialog({ title: "重置 Bot 配置？", message: "这台主机上保存的所有 Bot、团队和偏好都会清空。已有的对话和记忆文件会保留。", confirmLabel: "重置配置", destructive: true }).then((confirmed) => confirmed && settings.reset())} />
          </SettingsCard>
        ) : null}
      </View>
    );
  }

  const listUi = uiOverride ?? settings.values.ui ?? DEFAULT_BOT_LIST_UI;
  const columns = fitColumns(
    surfaceWidth || 1600,
    ownList ? (dragWidths.list ?? listUi.listWidth) : null,
    panel.open && selection ? (dragWidths.panel ?? listUi.panelWidth) : null,
  );
  const commitWidth = (key: "listWidth" | "panelWidth", width: number) => {
    setDragWidths({});
    updateUi((current) => ({ ...current, [key]: Math.round(width) }));
  };
  const allBots = settings.values.bots.map((bot) => drafts[bot.id] ? mergeBotEdit(bot, drafts[bot.id]!) : bot);
  const library = settings.values.library ?? EMPTY_LIBRARY;
  const groups = settings.values.groups ?? [];
  const listed = allBots
    .filter((bot) => listUi.showArchived || !bot.archived)
    .sort((a, b) => Number(b.pinned) - Number(a.pinned));
  const selectedBot = selection ? allBots.find((bot) => bot.id === selection.botId) : undefined;
  const archivedCount = allBots.filter((bot) => bot.archived).length;
  const tabs = teamTabs(groups, listed);
  const openTab = tabs.find((tab) => tab.id === listUi.tab) ?? tabs[0] ?? null;

  // ------------------------------------------------------------ actions

  /** Opens a chat, showing its bot in the list: expanded, and its team's tab open. */
  const select = (next: Selection, nextPanel = panel) => {
    const bot = allBots.find((entry) => entry.id === next.botId);
    const tab = openTab && tabOf(next.botId, groups) !== openTab.id ? tabOf(next.botId, groups) : null;
    if (ownList && (tab || currentUi().collapsed.includes(next.botId))) {
      updateUi((current) => ({ ...current, tab: tab ?? current.tab, collapsed: current.collapsed.filter((id) => id !== next.botId) }));
    }
    if (openScreen) {
      void flush();
      openScreen(chatScreen(next, bot?.name || "Chat", layout.compact ? undefined : nextPanel));
      return;
    }
    setSelection(next);
    setTeamMap(false);
  };

  const openPanel = (bot: Bot, section: SectionId | null) => {
    if (routed) {
      void flush();
      openScreen!({ screenId: section ? "bot-section" : "bot-settings", params: { botId: bot.id, section: section ?? "", title: section ? botSectionTitle(section)! : `${bot.name} settings` } });
      return;
    }
    if (selection?.botId !== bot.id) select({ botId: bot.id, chatId: null }, { open: true, section });
    setPanel({ open: true, section });
  };

  /** Opens a bot that was just saved, with its settings. */
  const showNewBot = (bot: Bot, section: SectionId) => {
    if (routed) return openPanel(bot, section);
    select({ botId: bot.id, chatId: null }, { open: true, section });
    setPanel({ open: true, section });
  };

  const duplicate = async (bot: Bot) => {
    await flush();
    const { json } = await exportBot({ bot, includeMemory: false });
    const { bot: copy } = await importBot({ botId: newBotId(), json });
    // Same library items as the original; the copy's own file only carries redacted server settings.
    const added: Bot = {
      ...copy,
      name: `${bot.name} copy`,
      hostId: bot.hostId,
      cwd: bot.cwd,
      alwaysAllow: bot.alwaysAllow,
      skillIds: bot.skillIds,
      mcpServerIds: bot.mcpServerIds,
      avatar: { ...bot.avatar, seed: randomSeed() },
    };
    if (await commit((values) => ({ ...values, bots: [...values.bots, added] }))) showNewBot(added, "identity");
  };

  const remove = async (bot: Bot) => {
    const ok = await commit((values) => removeBot(values, bot.id, new Date().toISOString()));
    if (ok && selection?.botId === bot.id) setSelection(null);
  };

  /**
   * Swaps a bot with its neighbour as the list shows it: on a team's tab within the team,
   * whose Chief of Staff stays first; otherwise among the listed bots, where pinned and
   * unpinned bots keep their own runs.
   */
  const moveBot = (bot: Bot, delta: -1 | 1): (() => void) | undefined => {
    const shown = openTab?.bots ?? listed;
    const index = shown.findIndex((entry) => entry.id === bot.id);
    const neighbour = shown[index + delta];
    if (index === -1 || !neighbour) return undefined;
    const swap = (ids: readonly string[]) => ids.map((id) => (id === bot.id ? neighbour.id : id === neighbour.id ? bot.id : id));
    const group = openTab?.group;
    if (group) {
      if (bot.id === group.leadId || neighbour.id === group.leadId) return undefined;
      return () =>
        void commit((values) => ({
          ...values,
          groups: (values.groups ?? []).map((entry) => (entry.id === group.id ? { ...entry, memberIds: swap(entry.memberIds), updatedAt: new Date().toISOString() } : entry)),
        }));
    }
    if (neighbour.pinned !== bot.pinned) return undefined;
    return () =>
      void commit((values) => {
        const order = swap(values.bots.map((entry) => entry.id));
        return { ...values, bots: order.map((id) => values.bots.find((entry) => entry.id === id)!) };
      });
  };

  const copy = (text: string, done: string) =>
    void copyText(text)
      .then(() => toast.show(done, { variant: "success" }))
      .catch(() => toast.error("复制失败"));

  const openBotMenu = (bot: Bot, anchor: LayoutRectangle, source: MenuSource) => {
    const botHost = resolveHost(bot.hostId);
    const chats = queryClient.getQueryData<PaseoAgent[]>(["paseo-bots", "chats", botHost.key, bot.id]) ?? [];
    const workspaceId = chats.find((chat) => chat.workspaceId)?.workspaceId;
    const openWorkspace = navigation?.openWorkspace;
    menu.open({
      anchor,
      align: source === "kebab" ? "end" : "start",
      width: 220,
      title: "Bot 操作",
      entries: botMenuEntries({
        bot,
        onOpenInPaseo: openWorkspace && workspaceId && botHost.online ? () => openWorkspace({ workspaceId, serverId: botHost.key }) : undefined,
        onOpenSettings: () => openPanel(bot, "identity"),
        onTogglePin: () => void updateBot(bot.id, { pinned: !bot.pinned }),
        onMoveUp: moveBot(bot, -1),
        onMoveDown: moveBot(bot, 1),
        onRename: () => setRenaming(bot),
        onDuplicate: () => duplicate(bot).catch((error: unknown) => toast.error(`复制失败：${errorText(error)}`)),
        onExport: () => setExporting(bot),
        onCopyId: () => copy(bot.id, "已复制 Bot ID"),
        onSaveAsPreset: () =>
          void flush()
            .then(() => commit((values) => ({ ...values, presets: [...(values.presets ?? []), presetFromBot(values.bots.find((entry) => entry.id === bot.id) ?? bot)] })))
            .then((saved) => saved && toast.show(`已把 ${bot.name} 存为预设，新建 Bot 时可选`, { variant: "success" })),
        onToggleArchive: () => void updateBot(bot.id, { archived: !bot.archived }),
        onDelete: async () => {
          const confirmed = await confirmDialog({
            title: "删除 Bot？",
            message: `删除「${bot.name}」？\n\n它的对话仍保留在主机上，可在 Paseo 历史里找到。`,
            confirmLabel: "删除",
            cancelLabel: "取消",
            destructive: true,
          });
          if (confirmed) await remove(bot);
        },
      }),
    });
  };

  const deleteTeam = async (group: BotGroup) => {
    const confirmed = await confirmDialog({ title: "删除团队？", message: `删除团队「${group.name}」？里面的 Bot 会保留。`, confirmLabel: "删除", cancelLabel: "取消", destructive: true });
    if (!confirmed) return false;
    await commit((values) => ({ ...values, groups: (values.groups ?? []).filter((entry) => entry.id !== group.id) }));
    return true;
  };

  const openTeamMenu = (group: BotGroup, anchor: LayoutRectangle) =>
    menu.open({
      anchor,
      align: "end",
      width: 200,
      title: "团队操作",
      entries: [
        { label: "编辑团队", icon: "Pencil", onSelect: () => setEditingTeam(group) },
        { label: "团队图", icon: "Network", onSelect: () => setTeamMap(true) },
        { kind: "separator" },
        { label: "删除团队", icon: "Trash2", destructive: true, onSelect: () => void deleteTeam(group) },
      ],
    });

  const openChatMenu = (bot: Bot, chat: PaseoAgent, anchor: LayoutRectangle, source: MenuSource, context: ChatMenuContext | null) => {
    // No context: the menu opened outside the list, where pinning and ordering mean nothing.
    const botHost = resolveHost(bot.hostId);
    const move = (delta: -1 | 1) => {
      const order = moveKey(context?.siblings ?? [], chat.id, delta);
      return order ? () => updateUi((current) => ({ ...current, chatOrder: { ...current.chatOrder, [bot.id]: order } })) : undefined;
    };
    const unpin = (current: BotListUi) => ({ ...current, pinnedChats: current.pinnedChats.filter((pin) => pin.chatId !== chat.id) });
    const openAgent = navigation?.openAgent;
    menu.open({
      anchor,
      align: source === "kebab" ? "end" : "start",
      width: 260,
      title: "对话操作",
      entries: chatMenuEntries({
        pinned: context?.pinned ?? false,
        onCopyPath: () => (chat.cwd ? copy(chat.cwd, "已复制路径") : toast.error("没有这个对话的路径")),
        onCopyId: () => copy(chat.id, "已复制对话 ID"),
        onCopyTranscript: async () => {
          if (!botHost.api) {
            toast.error("主机未连接");
            return;
          }
          try {
            const entries = await fullTimeline(botHost.api, chat.id);
            await copyText(chatTranscript({ title: displayTitle(chat.title), botName: bot.name, entries, exportedAt: new Date() }));
            toast.show("已复制对话全文", { variant: "success" });
          } catch (error) {
            toast.error(`复制对话失败：${errorText(error)}`);
          }
        },
        onTogglePin: context ? () =>
          updateUi((current) =>
            context.pinned ? unpin(current) : { ...current, pinnedChats: [...current.pinnedChats, { botId: bot.id, chatId: chat.id }] },
          ) : undefined,
        move: !context || context.pinned || listUi.chatSort !== "manual" ? null : { up: move(-1), down: move(1) },
        onOpenInPaseo: openAgent && botHost.online ? () => openAgent({ agentId: chat.id, serverId: botHost.key }) : undefined,
        onArchive: async () => {
          if (!botHost.api) {
            toast.error("主机未连接");
            return;
          }
          try {
            await botHost.api.agents.ref(chat.id).archive();
            if (selection?.chatId === chat.id && selectionRef.current === selectionKey) setSelection({ botId: bot.id, chatId: null });
            if (listUi.pinnedChats.some((pin) => pin.chatId === chat.id)) updateUi(unpin);
            await queryClient.invalidateQueries({ queryKey: ["paseo-bots", "chats", botHost.key, bot.id] });
          } catch (error) {
            toast.error(`归档对话失败：${errorText(error)}`);
          }
        },
      }),
    });
  };

  const openDisplayMenu = (anchor: LayoutRectangle) => {
    menu.open({
      anchor,
      align: "end",
      width: 232,
      title: "Bot 列表",
      entries: [
        {
          label: "已归档的 Bot",
          trailing: listUi.showArchived ? "显示" : archivedCount ? `隐藏（${archivedCount}）` : "隐藏",
          onSelect: () => updateUi((current) => ({ ...current, showArchived: !current.showArchived })),
        },
        {
          label: "对话排序",
          trailing: listUi.chatSort === "manual" ? "手动" : "最近活动",
          onSelect: () => updateUi((current) => ({ ...current, chatSort: current.chatSort === "manual" ? "activity" : "manual" })),
        },
        ...(openScreen ? [{ kind: "separator" as const }, { label: "管理自动任务", icon: "Clock", onSelect: () => openScreen({ screenId: "bot-routines" }) }] : []),
      ],
    });
  };

  /** The chat header's bot menu has no anchor of its own; hang it from the pane's top-right corner. */
  const openBotMenuFromPane = (bot: Bot) =>
    void measureAnchor(paneRef).then((rect) =>
      openBotMenu(bot, rect ? { x: rect.x + rect.width - 44, y: rect.y, width: 36, height: 36 } : { x: 0, y: 0, width: 0, height: 0 }, "kebab"),
    );

  const openManagedSession = (bot: Bot, session: ManagedSessionSummary) => {
    if (session.kind === "bot_chat" && session.targetBotId) {
      select({ botId: session.targetBotId, chatId: session.id });
      return;
    }
    const botHost = resolveHost(bot.hostId);
    if (navigation?.openAgent && botHost.online) {
      navigation.openAgent({ agentId: session.id, serverId: botHost.key });
      return;
    }
    toast.error("无法打开该子会话，请检查主机连接状态");
  };

  const followUpManagedSession = (bot: Bot, session: ManagedSessionSummary) => {
    const botHost = resolveHost(bot.hostId);
    const cachedChats = queryClient.getQueryData<PaseoAgent[]>(["paseo-bots", "chats", botHost.key, bot.id]) ?? [];
    const mainChatId = findMainChat(cachedChats)?.id ?? null;
    select({ botId: bot.id, chatId: mainChatId, main: true });
    const prompt = `请检查并跟进子会话「${session.title}」（id: ${session.id}）的最新进展，如果下一步明确就直接帮我推进，有阻塞或需要我拍板再告诉我。`;
    void insertDraftText(composerDrafts, composerDraftKey(botHost.key, bot.id, mainChatId), prompt).catch((error: unknown) => toast.error(errorText(error)));
  };

  const openManagedMenu = (bot: Bot, session: ManagedSessionSummary, anchor: LayoutRectangle, source: MenuSource) => {
    const botHost = resolveHost(bot.hostId);
    const canUnwatch = session.kind === "session" || session.kind === "handoff";
    menu.open({
      anchor,
      align: source === "kebab" ? "end" : "start",
      width: 220,
      title: "子会话操作",
      entries: [
        { label: "打开子会话", icon: "ArrowUpRight", onSelect: () => openManagedSession(bot, session) },
        { label: "在主对话跟进", icon: "MessageSquare", onSelect: () => followUpManagedSession(bot, session) },
        { label: "复制会话 ID", icon: "Copy", onSelect: () => copy(session.id, "会话 ID 已复制") },
        ...(canUnwatch
          ? [
              { kind: "separator" as const },
              {
                label: "停止跟进",
                icon: "X",
                destructive: true,
                onSelect: () => {
                  void unwatchSession({ botId: bot.id, agentId: session.id })
                    .then(() => queryClient.invalidateQueries({ queryKey: ["paseo-bots", "managed-sessions", botHost.key, bot.id] }))
                    .catch((error: unknown) => toast.error(`操作失败：${errorText(error)}`));
                },
              },
            ]
          : []),
      ],
    });
  };

  const sidebar = (
    <BotSidebar
      colors={colors}
      bots={listed}
      openTab={openTab}
      hiddenArchivedCount={listUi.showArchived ? 0 : archivedCount}
      selection={selection}
      ui={listUi}
      localHost={localHost}
      touch={isTouchLayout(layout, hasTouchScreen())}
      splash={layout.compact}
      bottomInset={bottomInset}
      onToggle={(botId) =>
        updateUi((current) => ({
          ...current,
          collapsed: current.collapsed.includes(botId) ? current.collapsed.filter((id) => id !== botId) : [...current.collapsed, botId],
        }))
      }
      onTogglePinnedSection={() => updateUi((current) => ({ ...current, pinnedCollapsed: !current.pinnedCollapsed }))}
      onShowArchived={() => updateUi((current) => ({ ...current, showArchived: true }))}
      onSelect={select}
      onNewBot={() => setCreating(true)}
      onBotMenu={openBotMenu}
      onChatMenu={openChatMenu}
      onOpenManaged={openManagedSession}
      onFollowUpManaged={followUpManagedSession}
      onManagedMenu={openManagedMenu}
      onDisplayMenu={openDisplayMenu}
      onEditTeam={setEditingTeam}
      onTeamMap={() => routed ? openScreen!(teamMapScreen()) : setTeamMap(true)}
    />
  );

  const tabProps = openTab
    ? { colors, tabs, openTab, onTab: (tab: string) => updateUi((current) => ({ ...current, tab })), onTeamMenu: openTeamMenu, onNewTeam: () => setEditingTeam("new" as const) }
    : null;

  const selectedChat = () => selectedBot && selection?.home ? (
    <BotHome
      key={`home:${selectedBot.id}`}
      colors={colors}
      bot={selectedBot}
      localHost={localHost}
      history={settings.values.history}
      library={library}
      groups={groups}
      bottomInset={bottomInset}
      onPatch={(patch) => patchBot(selectedBot.id, patch)}
      flush={flush}
      onRestore={(snapshot) => {
        patchBot(selectedBot.id, snapshot);
        setPanelVersion((version) => version + 1);
        toast.show("已恢复，需要的话可在历史里撤销", { variant: "success" });
      }}
      onSetup={() => select({ botId: selectedBot.id, chatId: null, prompt: SETUP_PROMPT, title: "Setup" })}
      onOpenMainChat={() => select({ botId: selectedBot.id, chatId: null, main: true })}
      onOpenChat={(chatId) => select({ botId: selectedBot.id, chatId })}
      onChatMenu={(chat, anchor) => openChatMenu(selectedBot, chat, anchor, "kebab", null)}
      onOpenAgent={(() => {
        const openAgent = navigation?.openAgent;
        const botHost = resolveHost(selectedBot.hostId);
        return openAgent && botHost.online ? (agentId: string) => openAgent({ agentId, serverId: botHost.key }) : undefined;
      })()}
    />
  ) : selectedBot && selection ? (
    <SelectedChat
      key={`${selectedBot.hostId ?? host.id}:${selectedBot.id}:${selection.main ? "main" : (selection.chatId ?? "new")}`}
      colors={colors}
      bot={selectedBot}
      library={library}
      selection={selection}
      selectionIdentity={selectionKey}
      localHost={localHost}
      panelOpen={panel.open}
      hostHeader={routed}
      layout={layout}
      keyboardOpen={keyboardHeight > 0}
      typeVersion={typeVersion}
      onBack={layout.compact && !routed ? () => setSelection(null) : undefined}
      onBotMenu={(anchor) => (anchor ? openBotMenu(selectedBot, anchor, "kebab") : openBotMenuFromPane(selectedBot))}
      onTogglePanel={() => routed ? openPanel(selectedBot, null) : setPanel({ open: !panel.open, section: panel.section })}
      onStarted={(chatId) => {
        rememberStartedChat(host.id, params.draftId, chatId);
        // Finish the originating draft without interrupting a different conversation.
        if (selectionRef.current !== selectionKey) return;
        const next: Selection = { botId: selectedBot.id, chatId, ...(selection.main ? { main: true } : {}) };
        if (surfaceVisibility.isVisible()) select(next);
        else setSelection(next);
      }}
      onResetMain={() => select({ botId: selectedBot.id, chatId: null, main: true })}
      onSetDefaultModel={(choice) => patchBot(selectedBot.id, choice)}
      onOpenManaged={(session) => openManagedSession(selectedBot, session)}
      onFollowUpManaged={(session) => followUpManagedSession(selectedBot, session)}
      onOpenAgent={(() => {
        const openAgent = navigation?.openAgent;
        const botHost = resolveHost(selectedBot.hostId);
        return openAgent && botHost.online ? (agentId: string) => openAgent({ agentId, serverId: botHost.key }) : undefined;
      })()}
      onOpenChat={(chatId) => select({ botId: selectedBot.id, chatId })}
      onOpenBotChat={(botId, chatId) => select({ botId, chatId })}
    />
  ) : null;

  const pane = teamMap ? (
    <TeamMap
      colors={colors}
      groups={groups}
      bots={allBots}
      localHost={localHost}
      compact={layout.compact}
      hostHeader={routed}
      bottomInset={bottomInset}
      onBack={layout.compact ? () => setTeamMap(false) : undefined}
      onNewTeam={() => setEditingTeam("new")}
      onTeamFile={() => { void flush().then(() => setTeamFile(true)); }}
      onEditTeam={setEditingTeam}
      onOpenBot={(bot) => {
        if (routed) return openPanel(bot, "overview");
        select({ botId: bot.id, chatId: null }, { open: true, section: "overview" });
        setPanel({ open: true, section: "overview" });
      }}
    />
  ) : selectedBot && selection ? (
    selectedChat()
    ) : (
      <Splash colors={colors} onNewBot={ownList ? undefined : () => setCreating(true)} />
    );

  const settingsPanel =
    selectedBot && panel.open ? (
      <BotPanel
        key={`${selectedBot.id}:${panelVersion}`}
        colors={colors}
        compact={layout.compact}
        hostHeader={routed}
        bottomInset={bottomInset}
        bot={selectedBot}
        localHost={localHost}
        history={settings.values.history}
        library={library}
        groups={groups}
        section={panel.section}
        onSection={(section) => routed ? openPanel(selectedBot, section) : setPanel({ open: true, section })}
        onClose={() => setPanel({ open: false, section: panel.section })}
        onPatch={(patch) => patchBot(selectedBot.id, patch)}
        flush={flush}
        onRestore={(snapshot) => {
          patchBot(selectedBot.id, snapshot);
          setPanelVersion((version) => version + 1);
          toast.show("已恢复，需要的话可在历史里撤销", { variant: "success" });
        }}
        onSetup={() => select({ botId: selectedBot.id, chatId: null, prompt: SETUP_PROMPT, title: "Setup" })}
        onOpenChat={(chatId) => {
          select({ botId: selectedBot.id, chatId });
          // On phones the panel covers the chat.
          if (layout.compact && !routed) setPanel({ open: false, section: panel.section });
        }}
        onOpenMainChat={() => {
          select({ botId: selectedBot.id, chatId: null, main: true });
          if (layout.compact && !routed) setPanel({ open: false, section: panel.section });
        }}
        onOpenAgent={(() => {
          const openAgent = navigation?.openAgent;
          const botHost = resolveHost(selectedBot.hostId);
          return openAgent && botHost.online ? (agentId: string) => openAgent({ agentId, serverId: botHost.key }) : undefined;
        })()}
      />
    ) : null;

  const libraryScreen = libraryView ? (
    <LibraryView
      colors={colors}
      layout={layout}
      hostNavigation={routed}
      bottomInset={bottomInset}
      values={settings.values}
      commit={commit}
      target={libraryView.target}
      onTarget={(target) => routed ? enterLibrary(target) : setLibraryView({ target })}
      onBack={() => setLibraryView(null)}
    />
  ) : null;

  // On desktop Skills & Tools takes over the screen, like Paseo's settings.
  if (libraryScreen && !layout.compact) {
    return <View ref={surfaceVisibility.ref} collapsable={false} style={{ flex: 1, backgroundColor: colors.surface0, paddingBottom: keyboardHeight }}>{libraryScreen}</View>;
  }

  return (
    <LibraryNavigation.Provider value={(target = null) => enterLibrary(target)}>
    {/* The host gives plugin surfaces no keyboard handling; lift everything above the keyboard. */}
    <View
      ref={surfaceVisibility.ref}
      collapsable={false}
      style={{ flex: 1, backgroundColor: colors.surface0, paddingBottom: keyboardHeight }}
      onLayout={(event) => setSurfaceWidth(event.nativeEvent.layout.width)}
    >
      {routed ? (
        <View ref={paneRef} collapsable={false} style={{ flex: 1 }}>
          {screen !== "bots" ? <MobileNavigation colors={colors} screen={screen} params={params} openScreen={openScreen!} /> : null}
          {libraryScreen ?? settingsPanel ?? (selection || teamMap ? pane : (
            <>
              {tabProps ? <TeamTabSwitcher {...tabProps} /> : null}
              {sidebar}
            </>
          ))}
        </View>
      ) : layout.compact ? (
        <View ref={paneRef} collapsable={false} style={{ flex: 1 }}>
          {tabProps ? <TeamTabSwitcher {...tabProps} /> : null}
          {sidebar}
          {selection || teamMap ? <SlideOver onClose={() => (teamMap ? setTeamMap(false) : setSelection(null))}>{pane}</SlideOver> : null}
          {settingsPanel ? (
            <SlideOver onClose={() => setPanel({ open: false, section: null })} onBack={() => (panel.section ? goBack() : false)}>
              {settingsPanel}
            </SlideOver>
          ) : null}
          {libraryScreen ? <SlideOver onClose={() => setLibraryView(null)}>{libraryScreen}</SlideOver> : null}
        </View>
      ) : (
        <>
          {ownList && tabProps ? <TeamTabsRow {...tabProps} /> : null}
          <View style={{ flex: 1, flexDirection: "row" }}>
            {ownList ? <View style={{ width: columns.list, borderRightWidth: 1, borderRightColor: colors.border, backgroundColor: nativeTokens(colors).surfaceSidebar }}>
              {sidebar}
              <ResizeHandle side="right" width={columns.list} onResize={(width) => setDragWidths((current) => ({ ...current, list: width }))} onCommit={(width) => commitWidth("listWidth", width)} />
            </View> : null}
            <View ref={paneRef} collapsable={false} style={{ flex: 1, minWidth: 0 }}>{pane}</View>
            {settingsPanel && columns.panel !== null ? (
              <View style={{ width: columns.panel, borderLeftWidth: 1, borderLeftColor: colors.border }}>
                {settingsPanel}
                <ResizeHandle side="left" width={columns.panel} onResize={(width) => setDragWidths((current) => ({ ...current, panel: width }))} onCommit={(width) => commitWidth("panelWidth", width)} />
              </View>
            ) : null}
          </View>
        </>
      )}

      {editingTeam ? (
        <TeamSheet
          colors={colors}
          group={editingTeam === "new" ? null : editingTeam}
          groups={groups}
          bots={allBots}
          onClose={() => setEditingTeam(null)}
          onSave={(draft) => {
            const id = editingTeam === "new" ? null : editingTeam.id;
            const teamId = id ?? newGroupId();
            setEditingTeam(null);
            // A new team opens in its tab.
            void commit((values) => ({ ...values, groups: saveTeam(values.groups ?? [], id, draft, teamId, new Date().toISOString()) })).then((saved) => saved && !id && updateUi((current) => ({ ...current, tab: teamId })));
          }}
          onDelete={editingTeam === "new" ? undefined : () => void deleteTeam(editingTeam).then((deleted) => deleted && setEditingTeam(null))}
        />
      ) : null}
      {creating ? (
        <NewBotFlow colors={colors} values={settings.values} commit={commit} localHost={localHost} onClose={() => setCreating(false)} onCreated={showNewBot} />
      ) : null}

      {teamFile ? <TeamFileDialog colors={colors} onClose={() => setTeamFile(false)} /> : null}

      {renaming ? (
        <RenameDialog
          colors={colors}
          title="重命名 Bot"
          initialValue={renaming.name}
          placeholder={renaming.name}
          onClose={() => setRenaming(null)}
          onSubmit={async (name) => {
            if (!(await updateBot(renaming.id, { name }, true))) throw new Error("Unable to save");
            // The identity section holds its own copy of the name.
            if (panel.open && selection?.botId === renaming.id) setPanelVersion((version) => version + 1);
          }}
        />
      ) : null}

      {exporting ? <ExportDialog colors={colors} bot={exporting} onClose={() => setExporting(null)} /> : null}
    </View>
    </LibraryNavigation.Provider>
  );
}

/** Always available, including when a phone restores a detail page with no Back history. */
function MobileNavigation({ colors, screen, params, openScreen }: {
  colors: Colors;
  screen: BotScreen;
  params: PluginScreenProps["params"];
  openScreen(input: PluginOpenScreenInput): void;
}) {
  const parent = parentScreen(screen, params);
  const link = (label: string, target: PluginOpenScreenInput) => (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`返回 ${label}`}
      onPress={() => openScreen(target)}
      style={({ pressed }) => ({ minHeight: 44, paddingHorizontal: 12, flexDirection: "row", alignItems: "center", gap: 6, borderRadius: 8, backgroundColor: pressed ? colors.surface1 : "transparent" })}
    >
      <Icon name="ChevronLeft" size={16} color={colors.foregroundMuted} />
      <Text style={{ color: colors.foregroundMuted, fontSize: ui(14) }}>{label}</Text>
    </Pressable>
  );
  return (
    <View style={{ flexDirection: "row", alignItems: "center", paddingHorizontal: 4, backgroundColor: colors.surface0 }}>
      {link("Bot", { screenId: "bots" })}
      {parent && parent.target.screenId !== "bots" ? link(parent.label, parent.target) : null}
    </View>
  );
}

interface SelectedChatProps {
  colors: Colors;
  bot: Bot;
  library: Library;
  selection: Selection;
  selectionIdentity: string;
  localHost: LocalHost;
  panelOpen: boolean;
  hostHeader?: boolean;
  layout: PluginScreenProps["layout"];
  keyboardOpen: boolean;
  typeVersion: number;
  onBack?(): void;
  onBotMenu(anchor: LayoutRectangle | null): void;
  onTogglePanel(): void;
  onStarted(chatId: string): void;
  onSetDefaultModel(choice: ModelChoice): void;
  onResetMain(): void;
  onOpenManaged?(session: ManagedSessionSummary): void;
  onFollowUpManaged?(session: ManagedSessionSummary): void;
  onOpenAgent?(agentId: string): void;
  onOpenChat(chatId: string): void;
  onOpenBotChat?(botId: string, chatId: string): void;
}

function SelectedChat({ colors, bot, library, selection, selectionIdentity, localHost, panelOpen, hostHeader, layout, keyboardOpen, typeVersion, onBack, onBotMenu, onTogglePanel, onStarted, onSetDefaultModel, onResetMain, onOpenManaged, onFollowUpManaged, onOpenAgent, onOpenChat, onOpenBotChat }: SelectedChatProps) {
  const host = useBotHost(bot.hostId, localHost);
  const botChats = useBotChats(host, bot.id);
  const managedSessions = useManagedSessions(host, bot.id);
  const resolvedMainChat = selection.main && !selection.chatId ? findMainChat(botChats.data ?? []) : null;
  const effectiveChatId = selection.chatId ?? resolvedMainChat?.id ?? null;
  const chat = useChat(host.api, effectiveChatId, host.isLocal);
  const ensureHome = useRpc(ensureBotHomeRpc);
  const compose = useRpc(systemPromptRpc);
  const mountServers = useRpc(mountRpc);
  const queryClient = useQueryClient();
  const toast = useToast();
  const composerDrafts = useDraftStore();

  const start = async (message: OutgoingMessage, title?: string) => {
    if (!host.api) throw new Error(`${host.label} is offline.`);
    const draftKey = composerDraftKey(host.key, bot.id, null);
    const release = beginDraftCreation(composerDrafts, draftKey);
    // The first message shows while the chat is created (that takes a few seconds).
    addPending(draftKey, { messageId: message.messageId, text: message.text, sentAt: Date.now() });
    try {
      // The bot's folder holds its memory and skills even when it works elsewhere.
      const home = await ensureHome({ botId: bot.id });
      const placement = bot.cwd ? { path: bot.cwd, projectRoot: null } : { path: home.path, projectRoot: home.root };
      const chatBot = message.choice ? { ...bot, ...message.choice } : { ...bot };
      const main = selection.main || Boolean(message.continues);
      if (main && host.isLocal) {
        // Asking mode, so requests reach the plugin, which answers in the person's place (server/main-guard.ts).
        const { entries } = await host.api.providers.snapshot();
        const asking = askingModeId(entries.find((entry) => entry.provider === chatBot.provider));
        if (asking) chatBot.modeId = asking;
      }
      const { systemPrompt } = await compose({ bot: chatBot, local: host.isLocal, message: message.text, ...(message.continues ? { continues: message.continues } : {}) });
      // The plugin's tools and connected apps go through this host's relay, so only bots here get them.
      const agentId = newUuid();
      const plugin = host.isLocal ? await mountServers({ botId: bot.id, agentId }) : {};
      const id = await startBotChat(host.api, {
        bot: chatBot,
        library,
        ...(host.isLocal ? { agentId } : {}),
        plugin,
        placement,
        prompt: message.text,
        title: title ?? (main ? MAIN_CHAT_TITLE : undefined),
        labels: main ? { [MAIN_CHAT_LABEL]: "true" } : undefined,
        systemPrompt,
        images: message.images,
        attachments: message.attachments,
        clientMessageId: message.messageId,
      });
      promotePending(draftKey, composerDraftKey(host.key, bot.id, id), message.messageId, id);
      if (message.continues) {
        // Already running at this point, so a failure here must not send the message again.
        await host.api.agents.ref(message.continues).archive().catch((error: unknown) => toast.error(`旧的主对话没能归档：${errorText(error)}`));
        toast.show("主对话较长，已自动换新并接着聊；之前的内容在历史里", { variant: "info" });
      }
      await queryClient.invalidateQueries({ queryKey: ["paseo-bots", "chats", host.key, bot.id] });
      onStarted(id);
      // The chat's pane releases the draft's copy when it opens; this covers a chat opened elsewhere.
      setTimeout(() => releaseStarted(draftKey, id), STARTED_COPY_MS);
    } catch (error) {
      discardPending(message.messageId);
      throw error;
    } finally {
      release();
    }
  };

  const handleResetMain = async () => {
    if (!host.api || !effectiveChatId) return;
    const confirmed = await confirmDialog({
      title: "新开主对话上下文？",
      message: "当前主对话会归档保留在历史中，记忆与项目记录不受影响，接下来会以干净上下文继续安排工作。",
      confirmLabel: "新开主对话",
    });
    if (!confirmed) return;
    try {
      await host.api.agents.ref(effectiveChatId).archive();
      await queryClient.invalidateQueries({ queryKey: ["paseo-bots", "chats", host.key, bot.id] });
      onResetMain();
      toast.show("已开启新的主对话", { variant: "success" });
    } catch (error) {
      toast.error(`切换失败：${errorText(error)}`);
    }
  };

  // Keep the bot's workspace named after the bot.
  useEffect(() => {
    if (!host.api || bot.cwd || !bot.name.trim()) return;
    const api = host.api;
    const timer = setTimeout(() => {
      void ensureHome({ botId: bot.id })
        .then((home) => syncBotWorkspaceTitle(api, bot, { path: home.path, projectRoot: home.root }))
        .catch(() => {});
    }, 1000);
    return () => clearTimeout(timer);
    // Only the name matters here.
  }, [bot.name, host.api]);

  // "Set up with the bot" opens a new chat that sends its first message straight away.
  const autoStartedSelection = useRef<string | null>(null);
  useEffect(() => {
    if (selection.chatId !== null || !selection.prompt || autoStartedSelection.current === selectionIdentity || !host.api) return;
    autoStartedSelection.current = selectionIdentity;
    if (!claimAutomaticChat(selectionIdentity)) return;
    start({ text: selection.prompt, messageId: newMessageId(), images: [], attachments: [] }, selection.title).catch((error: unknown) => {
      retryAutomaticChat(selectionIdentity);
      toast.error(`启动失败：${errorText(error)}`);
    });
  }, [host.api, selection, selectionIdentity]);

  return (
    <ChatPane
      colors={colors}
      bot={bot}
      host={host}
      chat={chat}
      chatId={effectiveChatId}
      isMain={selection.main}
      onSetDefaultModel={onSetDefaultModel}
      onResetMain={selection.main || chat.agent?.labels?.[MAIN_CHAT_LABEL] === "true" ? () => void handleResetMain() : undefined}
      managedSessions={managedSessions.data ?? []}
      onOpenManaged={onOpenManaged}
      onFollowUpManaged={onFollowUpManaged}
      onOpenAgent={onOpenAgent}
      panelOpen={panelOpen}
      hostHeader={hostHeader}
      layout={layout}
      keyboardOpen={keyboardOpen}
      typeVersion={typeVersion}
      onBack={onBack}
      onBotMenu={onBotMenu}
      onTogglePanel={onTogglePanel}
      onStart={start}
      onOpenChat={onOpenChat}
      onOpenBotChat={onOpenBotChat}
    />
  );
}

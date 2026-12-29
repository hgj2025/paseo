import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, Modal, ScrollView } from "@getpaseo/plugin/client/ui";
import { useState, type ReactNode } from "react";
import { Pressable, Text, View } from "react-native";
import { botProblems, remoteBotNote, type Bot, type BotGroup, type HistoryEntry, type Library } from "../../shared/bot";
import { AutomationsSection, NeedsYouSection, useHomeBoard, WorkBoardSection } from "../HomeBoard";
import { useBotHost, type LocalHost } from "../data";
import { nativeTokens, useHover } from "../native";
import { ui } from "../typography";
import { AccessSection, ModelSection, PermissionsSection } from "./AgentSections";
import { Alert, CardNote, SearchField, useCompact } from "./controls";
import { IdentitySection } from "./IdentitySection";
import { MemorySection, PlaybooksSection, SkillsSection, SoulSection } from "./KnowledgeSections";
import { HistorySection, OverviewSection, UsageSection } from "./OverviewSections";
import { RoutinesSection } from "./RoutinesSection";
import { WorkersSection } from "./WorkersSection";
import { WorkspaceSection } from "./WorkspaceSection";
import { tooltip } from "../ui/Tooltip";

type Colors = PluginTheme["colors"];

export type SectionId = "overview" | "workspace" | "identity" | "soul" | "skills" | "playbooks" | "memory" | "routines" | "access" | "model" | "permissions" | "history" | "usage";

interface SectionEntry {
  id: SectionId;
  label: string;
  icon: string;
  /** Setting names inside the section; search matches and lists them. */
  rows: string[];
  keywords: string;
  /** Browsing rather than settings: opens as a modal instead of a page. */
  modal?: boolean;
}

// OpenMausBot's order (bot-settings/sections.ts), minus sections Paseo has no equivalent for,
// grouped like Paseo's settings sidebar.
const GROUPS: { label: string; sections: SectionEntry[] }[] = [
  {
    label: "Bot",
    sections: [
      { id: "overview", label: "概览", icon: "LayoutDashboard", rows: ["Set up with the bot", "System prompt"], keywords: "overview summary setup prompt preview tokens" },
      { id: "workspace", label: "业务域与仓库", icon: "FolderGit2", rows: ["业务域", "运行主机 (Host)", "默认工作目录", "关联仓库", "验证命令"], keywords: "workspace & repos domain host server folder directory cwd repo repository git worktree multi-repo 业务域 主机 目录 仓库" },
      { id: "identity", label: "人设", icon: "IdCard", rows: ["Avatar", "Colour", "Shape", "Image URL", "Name", "Title", "Blurb", "Voice", "Read replies aloud"], keywords: "identity description picture color face upload generate speech speak tts" },
      { id: "soul", label: "长期指令", icon: "ScrollText", rows: ["Standing instructions"], keywords: "soul system prompt soul behaviour behavior" },
    ],
  },
  {
    label: "知识",
    sections: [
      { id: "skills", label: "技能", icon: "Puzzle", rows: ["Library skills"], keywords: "skills skill github SKILL.md library" },
      { id: "playbooks", label: "操作手册", icon: "BookOpenCheck", rows: ["New playbook", "Trigger words", "Steps"], keywords: "playbooks playbook process guidance triggers steps procedure" },
      { id: "memory", label: "记忆", icon: "Brain", rows: ["MEMORY.md", "Topic files", "Changes", "Daily log", "New topic file"], keywords: "memory memory notes remember undo journal log" },
    ],
  },
  {
    label: "自动化",
    sections: [{ id: "routines", label: "自动任务", icon: "CalendarClock", rows: ["New routine", "Cadence", "Run now"], keywords: "routines schedule routine daily interval cron automation" }],
  },
  {
    label: "智能体",
    sections: [
      { id: "access", label: "工具与访问", icon: "KeyRound", rows: ["Working folder", "Paseo tools", "MCP servers", "Connected apps", "Always allowed"], keywords: "access folder directory path mcp tools apps composio gmail slack grants library" },
      { id: "model", label: "模型", icon: "Sparkles", rows: ["Host", "Agent profile", "Provider", "Model", "Thinking"], keywords: "model effort reasoning" },
      { id: "permissions", label: "权限", icon: "Shield", rows: ["Mode", "Contact other bots", "Allowed commands"], keywords: "permissions approval permissions ask auto bots contact delegate commands allowlist shell" },
    ],
  },
  {
    label: "活动",
    sections: [
      { id: "history", label: "历史", icon: "History", rows: ["Earlier versions"], keywords: "history undo restore changes", modal: true },
      { id: "usage", label: "用量", icon: "ChartNoAxesColumn", rows: ["Chats", "Tokens", "Cost"], keywords: "usage usage", modal: true },
    ],
  },
];

const SECTIONS = GROUPS.flatMap((group) => group.sections);

export function botSectionTitle(id: string | undefined): string | null {
  return SECTIONS.find((entry) => entry.id === id && !entry.modal)?.label ?? null;
}

export interface PanelProps {
  colors: Colors;
  bot: Bot;
  localHost: LocalHost;
  history: HistoryEntry[];
  /** The shared skills and MCP servers the bot picks from. */
  library: Library;
  groups: readonly BotGroup[];
  onPatch(patch: Partial<Bot>): void;
  /** Saves pending edits now (routines run from the saved bot). */
  flush(): Promise<void>;
  onRestore(snapshot: Bot): void;
  onSetup(): void;
  /** Shows one of the bot's chats (a routine run). */
  onOpenChat(chatId: string): void;
  /** Opens a session (a worker) in Paseo, when Paseo can navigate there. */
  onOpenAgent?(agentId: string): void;
}

interface BotPanelProps extends PanelProps {
  /** Open section (detail view), or null for the section list. */
  section: SectionId | null;
  onSection(section: SectionId | null): void;
  onClose(): void;
  /** The surface's compact layout; falls back to the window width. */
  compact?: boolean;
  /** The home indicator on phones. */
  bottomInset: number;
  hostHeader?: boolean;
  /** Where a question on the work board is answered. */
  onOpenMainChat?(): void;
}

type PanelTab = "home" | "settings";
const PANEL_TABS: readonly { id: PanelTab; label: string }[] = [
  { id: "home", label: "主页" },
  { id: "settings", label: "设置" },
];

/**
 * Bot settings as Paseo's list+detail (docs/design.md §9) in its compact form: a
 * section list, and a pushed detail page whose header carries a back arrow.
 */
export function BotPanel(props: BotPanelProps) {
  const { colors, bot, localHost, section, onSection, onClose, bottomInset } = props;
  const compact = useCompact(props.compact);
  const [query, setQuery] = useState("");
  const host = useBotHost(bot.hostId, localHost);
  const problems = botProblems(bot, host.isLocal);
  const open = section ? SECTIONS.find((entry) => entry.id === section && !entry.modal) : undefined;
  const [sheet, setSheet] = useState<SectionEntry | null>(null);
  // Opened onto a section, it's for settings; otherwise it opens on the bot's home.
  const [tab, setTab] = useState<PanelTab>(section ? "settings" : "home");
  const choose = (entry: SectionEntry) => (entry.modal ? setSheet(entry) : onSection(entry.id));

  if (open) {
    return (
      <View style={{ flex: 1, backgroundColor: colors.surface0 }}>
        {props.hostHeader ? null : <PanelHeader colors={colors} compact={compact} title={open.label} onBack={() => onSection(null)} onClose={onClose} />}
        <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{ padding: 16, paddingTop: 24, paddingBottom: 32 + bottomInset }}>
          {renderSection(open.id, props)}
        </ScrollView>
      </View>
    );
  }

  const needle = query.trim().toLowerCase();
  const matches = needle
    ? SECTIONS.flatMap((entry) => {
        const rows = entry.rows.filter((row) => row.toLowerCase().includes(needle));
        const hit = rows.length > 0 || `${entry.label} ${entry.keywords}`.toLowerCase().includes(needle);
        return hit ? [{ entry, rows }] : [];
      })
    : [];

  return (
    <View style={{ flex: 1, backgroundColor: colors.surface0 }}>
      {props.hostHeader ? null : <PanelHeader colors={colors} compact={compact} title={bot.name || "未命名 Bot"} onClose={onClose} />}
      <PanelTabs colors={colors} compact={compact} tab={tab} onTab={setTab} />
      {tab === "home" ? (
        <ScrollView contentContainerStyle={{ padding: 12, paddingBottom: 24 + bottomInset }}>
          <PanelHome {...props} host={host} onOpenRoutines={() => onSection("routines")} />
        </ScrollView>
      ) : (
      <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{ paddingBottom: 24 + bottomInset }}>
        <View style={{ paddingHorizontal: 8, paddingTop: 8, gap: 8 }}>
          <SearchField colors={colors} value={query} onChangeText={setQuery} placeholder="查找设置" />
          {problems.length > 0 ? <Alert colors={colors} variant="warning" title="需要处理" description={problems} /> : null}
        </View>
        {needle ? (
          <View style={{ paddingVertical: 8, paddingHorizontal: 8, gap: 2 }}>
            {matches.map(({ entry, rows }) => (
              <SectionRow key={entry.id} colors={colors} compact={compact} entry={entry} hint={rows.join(", ")} onPress={() => choose(entry)} />
            ))}
            {matches.length === 0 ? (
              <Text style={{ fontSize: ui(14), color: colors.foregroundMuted, textAlign: "center", paddingVertical: 32 }}>No settings match "{query.trim()}"</Text>
            ) : null}
          </View>
        ) : (
          GROUPS.map((group) => (
            <View key={group.label} style={{ paddingVertical: 8, paddingHorizontal: 8, gap: 2 }}>
              <Text style={{ fontSize: ui(14), color: nativeTokens(colors).foregroundExtraMuted, paddingHorizontal: 8, paddingVertical: 4 }}>{group.label}</Text>
              {group.sections.map((entry) => (
                <SectionRow key={entry.id} colors={colors} compact={compact} entry={entry} onPress={() => choose(entry)} />
              ))}
            </View>
          ))
        )}
      </ScrollView>
      )}
      {sheet ? (
        <Modal title={sheet.label} open onOpenChange={(next) => !next && setSheet(null)}>
          <Modal.Content>{renderSection(sheet.id, props)}</Modal.Content>
        </Modal>
      ) : null}
    </View>
  );
}

/** The bot home's "needs you", work board and routines, at panel width. Loads only while it's the open tab. */
function PanelHome(props: BotPanelProps & { host: ReturnType<typeof useBotHost>; onOpenRoutines(): void }) {
  const { colors, localHost, host } = props;
  // A bot running elsewhere has no board or workers here.
  if (!host.isLocal) return <CardNote colors={colors} text={remoteBotNote(localHost.label, host.label)} />;
  return <PanelBoard {...props} />;
}

function PanelBoard({ colors, bot, localHost, onOpenChat, onOpenAgent, onOpenMainChat, onOpenRoutines }: BotPanelProps & { onOpenRoutines(): void }) {
  const board = useHomeBoard(bot, localHost);
  const open = { onOpenChat, onOpenAgent, onOpenMainChat };
  return (
    <>
      <NeedsYouSection colors={colors} data={board} dense {...open} />
      <WorkBoardSection colors={colors} data={board} dense {...open} />
      <AutomationsSection colors={colors} data={board} dense onOpenRoutines={onOpenRoutines} />
    </>
  );
}

/** 主页 | 设置, as underlined tabs under the panel header (36 high, 48 on compact). */
function PanelTabs({ colors, compact, tab, onTab }: { colors: Colors; compact: boolean; tab: PanelTab; onTab(tab: PanelTab): void }) {
  return (
    <View accessibilityRole="tablist" style={{ flexDirection: "row", gap: 4, paddingHorizontal: 8, borderBottomWidth: 1, borderBottomColor: colors.border }}>
      {PANEL_TABS.map((entry) => (
        <PanelTabButton key={entry.id} colors={colors} compact={compact} label={entry.label} selected={tab === entry.id} onPress={() => onTab(entry.id)} />
      ))}
    </View>
  );
}

function PanelTabButton({ colors, compact, label, selected, onPress }: { colors: Colors; compact: boolean; label: string; selected: boolean; onPress(): void }) {
  const { hovered, hoverProps } = useHover();
  return (
    <Pressable
      accessibilityRole="tab"
      accessibilityState={{ selected }}
      onPress={onPress}
      {...hoverProps}
      style={{ minHeight: compact ? 48 : 36, justifyContent: "center", paddingHorizontal: 8, borderBottomWidth: 2, borderBottomColor: selected ? colors.foreground : "transparent", marginBottom: -1 }}
    >
      <Text style={{ fontSize: ui(14), color: selected || hovered ? colors.foreground : colors.foregroundMuted }}>{label}</Text>
    </Pressable>
  );
}

function renderSection(id: SectionId, props: PanelProps): ReactNode {
  switch (id) {
    case "overview":
      return <OverviewSection {...props} />;
    case "workspace":
      return <WorkspaceSection {...props} />;
    case "identity":
      return <IdentitySection {...props} />;
    case "soul":
      return <SoulSection {...props} />;
    case "skills":
      return <SkillsSection {...props} />;
    case "playbooks":
      return <PlaybooksSection {...props} />;
    case "memory":
      return <MemorySection {...props} />;
    case "routines":
      return (
        <>
          <RoutinesSection {...props} />
          <WorkersSection {...props} />
        </>
      );
    case "access":
      return <AccessSection {...props} />;
    case "model":
      return <ModelSection {...props} />;
    case "permissions":
      return <PermissionsSection {...props} />;
    case "history":
      return <HistorySection {...props} />;
    case "usage":
      return <UsageSection {...props} />;
  }
}

/**
 * Paseo's settings sidebar item (settings-screen.tsx sidebarStyles.item: 28 min height, 4/8
 * padding, radius 8, 16pt icon, muted 14pt label, surfaceSidebarHover on hover) with a
 * drill-in chevron when the detail replaces the list. Touch-sized (36) on compact.
 */
function SectionRow({ colors, compact, entry, hint, onPress }: { colors: Colors; compact: boolean; entry: SectionEntry; hint?: string; onPress(): void }) {
  const { hovered, hoverProps } = useHover();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={entry.label}
      onPress={onPress}
      {...hoverProps}
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        minHeight: compact ? 36 : 28,
        paddingVertical: 4,
        paddingHorizontal: 8,
        borderRadius: 8,
        backgroundColor: hovered || pressed ? colors.surface1 : "transparent",
      })}
    >
      <Icon name={entry.icon} size={16} color={hovered ? colors.foreground : colors.foregroundMuted} />
      <View style={{ flex: 1, minWidth: 0 }}>
        <Text numberOfLines={1} style={{ fontSize: ui(14), color: hovered ? colors.foreground : colors.foregroundMuted }}>
          {entry.label}
        </Text>
        {hint ? (
          <Text numberOfLines={1} style={{ fontSize: ui(12), color: colors.foregroundMuted }}>
            {hint}
          </Text>
        ) : null}
      </View>
      {entry.modal ? null : <Icon name="ChevronRight" size={14} color={colors.foregroundMuted} />}
    </Pressable>
  );
}

/**
 * One header row: the bot name on the list, a back arrow and the section title on a
 * detail page (BackHeader), and the close button. 36 high on desktop, 48 on compact;
 * the title is ScreenTitle (14pt, weight 300 desktop / 400 compact).
 */
function PanelHeader({ colors, compact, title, onBack, onClose }: { colors: Colors; compact: boolean; title: string; onBack?: () => void; onClose(): void }) {
  return (
    <View
      style={{
        height: compact ? 56 : 36,
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        paddingLeft: onBack ? 4 : compact ? 16 : 12,
        paddingRight: compact ? 8 : 4,
        borderBottomWidth: 1,
        borderBottomColor: colors.border,
        backgroundColor: colors.surface0,
      }}
    >
      {onBack ? <HeaderButton colors={colors} compact={compact} icon="ArrowLeft" label="返回 Bot 设置" iconSize={20} onPress={onBack} /> : null}
      <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, fontSize: ui(14), fontWeight: compact ? "400" : "300", color: colors.foreground }}>
        {title}
      </Text>
      <HeaderButton colors={colors} compact={compact} icon="X" label="关闭 Bot 设置" iconSize={18} onPress={onClose} />
    </View>
  );
}

/** Header control: 34 box on desktop, 32 on compact; interactionHighlight on hover and press. */
function HeaderButton({ colors, compact, icon, label, iconSize, onPress }: { colors: Colors; compact: boolean; icon: string; label: string; iconSize: number; onPress(): void }) {
  const { hovered, hoverProps } = useHover();
  const box = compact ? 32 : 34;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      {...tooltip(label, "bottom")}
      hitSlop={8}
      onPress={onPress}
      {...hoverProps}
      style={({ pressed }) => ({
        width: box,
        height: box,
        borderRadius: 8,
        alignItems: "center",
        justifyContent: "center",
        backgroundColor: hovered || pressed ? nativeTokens(colors).interactionHighlight : "transparent",
      })}
    >
      <Icon name={icon} size={iconSize} color={hovered ? colors.foreground : colors.foregroundMuted} />
    </Pressable>
  );
}

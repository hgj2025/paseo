import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { SettingsCard, SettingsSection } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Text } from "react-native";
import type { Bot } from "../shared/bot";
import { displayTitle } from "../shared/chat";
import { automationRows } from "../shared/automations";
import { localTimeZone } from "../shared/routines";
import { channelListRpc, draftListRpc, routineStatusRpc, workersListRpc, workListRpc } from "../shared/rpc";
import { chatBucket, relativeTime, sidebarTitle } from "../shared/sidebar";
import type { WorkItem, WorkStatus } from "../shared/work";
import { CLOSED_PREVIEW, groupWork, workItemTarget } from "../shared/work-groups";
import type { BotChat } from "./chat-directory";
import { useBotChats, useBotHost, type LocalHost } from "./data";
import { errorText } from "./native";
import { CardNote, PressableRow, RowText, StatusBadge, type BadgeVariant } from "./panel/controls";
import { ui } from "./typography";

// The parts of a bot's home that also sit in the main chat's side panel: what needs the
// person, the grouped work board and the routines. The home and the panel read the same
// query keys, so opening both doesn't poll twice.

type Colors = PluginTheme["colors"];

const WORK_BADGES: Record<WorkStatus, { label: string; variant: BadgeVariant }> = {
  waiting_user: { label: "等你决定", variant: "warning" },
  review: { label: "验收中", variant: "muted" },
  doing: { label: "进行中", variant: "muted" },
  todo: { label: "待开始", variant: "muted" },
  done: { label: "完成", variant: "success" },
  dropped: { label: "已放弃", variant: "muted" },
};

/** Why a chat needs the person, in one line. */
function needReason(chat: BotChat): string {
  const permission = chat.pendingPermissions?.[0];
  if (permission) return `等你批准：${permission.title || permission.name || "一个操作"}`;
  return chat.lastError ? `出错：${chat.lastError.slice(0, 120)}` : "出错停下";
}

export type HomeBoardData = ReturnType<typeof useHomeBoard>;

/** The chats, workers, work board, drafts and routine status a bot's home reads. */
export function useHomeBoard(bot: Bot, localHost: LocalHost) {
  const host = useBotHost(bot.hostId, localHost);
  const local = host.isLocal;
  const chats = useBotChats(host, bot.id);
  const listWorkers = useRpc(workersListRpc);
  const listWork = useRpc(workListRpc);
  const listDrafts = useRpc(draftListRpc);
  const listChannels = useRpc(channelListRpc);
  const routineStatus = useRpc(routineStatusRpc);
  const workers = useQuery({ queryKey: ["paseo-bots", "workers", bot.id], enabled: local, queryFn: () => listWorkers({ botId: bot.id }), refetchInterval: 15_000 });
  const work = useQuery({ queryKey: ["paseo-bots", "work", bot.id], enabled: local, queryFn: () => listWork({ botId: bot.id }), refetchInterval: 15_000 });
  const channels = useQuery({ queryKey: ["paseo-bots", "channels", bot.id], enabled: local, queryFn: () => listChannels({ botId: bot.id }) });
  const drafts = useQuery({ queryKey: ["paseo-bots", "drafts"], enabled: local, queryFn: () => listDrafts({}), refetchInterval: 10_000 });
  // Same key as the routines tab, so both read one cache.
  const routineRecords = useQuery({ queryKey: ["paseo-bots", "routines", host.key], enabled: local && bot.routines.length > 0, queryFn: () => routineStatus({}), refetchInterval: 60_000 });

  const all = chats.data ?? [];
  const needs = all.filter((chat) => { const bucket = chatBucket(chat); return bucket === "needs_input" || bucket === "failed"; });
  const myChannels = new Set((channels.data?.channels ?? []).map((channel) => channel.id));
  const pendingDrafts = (drafts.data?.drafts ?? []).filter((draft) => myChannels.has(draft.channelId) && (draft.state === "pending" || draft.state === "failed"));
  const workerList = workers.data?.workers ?? [];
  const waitingWorkers = workerList.filter((worker) => worker.waitingForPermission);
  const workGroups = groupWork(work.data?.items ?? []);
  const boardCount = workGroups.doing.length + workGroups.todo.length + workGroups.stale.length + workGroups.closed.length;
  const needCount = needs.length + workGroups.needsYou.length + pendingDrafts.length + waitingWorkers.length;
  const automations = automationRows(bot.routines, (id) => routineRecords.data?.routines[id]?.lastRunAt, routineRecords.data?.timeZone ?? localTimeZone(), new Date());
  return { host, local, chats, all, needs, pendingDrafts, workers, workerList, waitingWorkers, work, workGroups, boardCount, needCount, automations };
}

interface SectionProps {
  colors: Colors;
  data: HomeBoardData;
  /** The side panel's narrower layout: one-line hints. */
  dense?: boolean;
}

interface OpenProps {
  onOpenChat(chatId: string): void;
  onOpenAgent?(agentId: string): void;
  onOpenMainChat?(): void;
}

function useOpenWorkItem({ onOpenAgent, onOpenMainChat }: OpenProps) {
  return (item: WorkItem) => {
    const target = workItemTarget(item);
    if (target.kind === "agent" && onOpenAgent) onOpenAgent(target.id);
    else onOpenMainChat?.();
  };
}

/** Within its group the status is already said, so only mixed groups show a badge. */
function WorkRow({ colors, item, badge = true, dense, onOpen }: { colors: Colors; item: WorkItem; badge?: boolean; dense?: boolean; onOpen(item: WorkItem): void }) {
  return (
    <PressableRow colors={colors} dense={dense} accessibilityLabel={`打开 ${item.title}`} onPress={() => onOpen(item)}>
      {() => (
        <>
          <RowText colors={colors} label={item.title} hint={[item.note || item.goal, item.links.at(-1)].filter(Boolean).join(" · ")} hintLines={dense ? 1 : 2} />
          {badge ? <StatusBadge colors={colors} label={WORK_BADGES[item.status].label} variant={WORK_BADGES[item.status].variant} /> : null}
          <Text style={{ fontSize: ui(12), color: colors.foregroundMuted }}>{relativeTime(item.updatedAt)}</Text>
        </>
      )}
    </PressableRow>
  );
}

function GroupLabel({ colors, label }: { colors: Colors; label: string }) {
  return <Text style={{ fontSize: ui(12), fontWeight: "500", color: colors.foregroundMuted, paddingHorizontal: 16, paddingTop: 12, paddingBottom: 4 }}>{label}</Text>;
}

export function NeedsYouSection({ colors, data, dense, ...open }: SectionProps & OpenProps) {
  const openWorkItem = useOpenWorkItem(open);
  const { needs, workGroups, pendingDrafts, waitingWorkers, needCount, chats } = data;
  const empty = needs.length === 0 && workGroups.needsYou.length === 0 && pendingDrafts.length === 0 && waitingWorkers.length === 0;
  return (
    <SettingsSection title={`需要你${needCount ? ` · ${needCount}` : ""}`} info="等你批的权限、出错的对话、等你决定或验收的工作、等你确认的回复。">
      <SettingsCard>
        {empty ? <CardNote colors={colors} text={chats.isLoading ? "加载中…" : "都处理完了"} /> : null}
        {workGroups.needsYou.map((item) => <WorkRow key={item.id} colors={colors} item={item} dense={dense} onOpen={openWorkItem} />)}
        {needs.map((chat) => (
          <PressableRow key={chat.id} colors={colors} dense={dense} accessibilityLabel={`打开 ${displayTitle(chat.title)}`} onPress={() => open.onOpenChat(chat.id)}>
            {() => (
              <>
                <RowText colors={colors} label={sidebarTitle(displayTitle(chat.title))} hint={needReason(chat)} hintLines={dense ? 1 : 2} />
                <StatusBadge colors={colors} {...(chat.pendingPermissions?.length ? { label: "需要你", variant: "warning" as const } : { label: "出错", variant: "error" as const })} />
              </>
            )}
          </PressableRow>
        ))}
        {waitingWorkers.map((worker) => (
          <PressableRow key={worker.id} colors={colors} dense={dense} accessibilityLabel={`打开工人 ${worker.title}`} onPress={() => open.onOpenAgent?.(worker.id)}>
            {() => (
              <>
                <RowText colors={colors} label={`工人：${worker.title}`} hint="在 Paseo 里等你批准" />
                <StatusBadge colors={colors} label="需要你" variant="warning" />
              </>
            )}
          </PressableRow>
        ))}
        {dense && pendingDrafts.length ? <CardNote colors={colors} text={`${pendingDrafts.length} 条回复等你确认，在主页查看`} /> : null}
      </SettingsCard>
    </SettingsSection>
  );
}

/** In progress, planned, stalled (folded) and closed (five, then "show n more"). Nothing shows without board items. */
export function WorkBoardSection({ colors, data, dense, ...open }: SectionProps & OpenProps) {
  const openWorkItem = useOpenWorkItem(open);
  const [showStale, setShowStale] = useState(false);
  const [showAllClosed, setShowAllClosed] = useState(false);
  const { work, workGroups, boardCount, local } = data;
  if (!local || (!work.isError && boardCount === 0)) return null;
  const row = (item: WorkItem, badge = true) => <WorkRow key={item.id} colors={colors} item={item} badge={badge} dense={dense} onOpen={openWorkItem} />;
  return (
    <SettingsSection title="工作看板" info="主对话正在统筹的事。换新的主对话也不会丢。等你决定和待验收的在上面「需要你」里。">
      <SettingsCard>
        {work.isError ? <CardNote colors={colors} text={errorText(work.error)} /> : null}
        {workGroups.doing.length ? <GroupLabel colors={colors} label={`进行中 · ${workGroups.doing.length}`} /> : null}
        {workGroups.doing.map((item) => row(item, false))}
        {workGroups.todo.length ? <GroupLabel colors={colors} label={`已计划 · ${workGroups.todo.length}`} /> : null}
        {workGroups.todo.map((item) => row(item, false))}
        {workGroups.stale.length ? (
          <PressableRow colors={colors} dense={dense} accessibilityLabel={showStale ? "收起长期无活动" : "展开长期无活动"} onPress={() => setShowStale(!showStale)}>
            {() => <RowText colors={colors} label={`长期无活动 · ${workGroups.stale.length}`} hint={showStale ? null : "三天以上没有更新，点开查看"} />}
          </PressableRow>
        ) : null}
        {showStale ? workGroups.stale.map((item) => row(item)) : null}
        {workGroups.closed.length ? <GroupLabel colors={colors} label={`已关闭 · ${workGroups.closed.length}`} /> : null}
        {(showAllClosed ? workGroups.closed : workGroups.closed.slice(0, CLOSED_PREVIEW)).map((item) => row(item))}
        {workGroups.closed.length > CLOSED_PREVIEW ? (
          <PressableRow colors={colors} dense={dense} accessibilityLabel={showAllClosed ? "收起已关闭" : "显示更多已关闭"} onPress={() => setShowAllClosed(!showAllClosed)}>
            {() => <RowText colors={colors} label={showAllClosed ? "收起" : `再显示 ${workGroups.closed.length - CLOSED_PREVIEW} 项`} />}
          </PressableRow>
        ) : null}
      </SettingsCard>
    </SettingsSection>
  );
}

/** The bot's routines with their next run. */
export function AutomationsSection({ colors, data, dense, onOpenRoutines }: SectionProps & { onOpenRoutines(): void }) {
  return (
    <SettingsSection title="自动化" info="这个 bot 的自动任务和下次运行时间。在「自动任务」页添加和修改。">
      <SettingsCard>
        {data.automations.length === 0 ? <CardNote colors={colors} text="还没有自动任务" /> : null}
        {data.automations.map((row) => (
          <PressableRow key={row.id} colors={colors} dense={dense} accessibilityLabel={`查看自动任务 ${row.name}`} onPress={onOpenRoutines}>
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
  );
}

import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { ScrollView, SettingsCard, SettingsSection } from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { Bot } from "../shared/bot";
import { displayTitle } from "../shared/chat";
import { chatBucket, chatKind, relativeTime, SECTION_LABELS, sidebarTitle, type ChatSection } from "../shared/sidebar";
import { describeSchedule, nextRun } from "../shared/routines";
import { duration } from "../shared/telemetry";
import { channelListRpc, draftListRpc, routineStatusRpc, statsTodayRpc, stewardListRpc, stewardRemoveRpc, workersListRpc } from "../shared/rpc";
import { Avatar } from "./Avatar";
import type { BotChat } from "./chat-directory";
import { useBotChats, useBotHost, type LocalHost } from "./data";
import { errorText } from "./native";
import { Button, CardNote, PressableRow, RowText, StatusBadge, type BadgeVariant } from "./panel/controls";
import { DraftsSection } from "./panel/DraftsSection";
import { ui } from "./typography";

type Colors = PluginTheme["colors"];

interface BotHomeProps {
  colors: Colors;
  bot: Bot;
  localHost: LocalHost;
  bottomInset?: number;
  onOpenMainChat?(): void;
  onOpenChat(chatId: string): void;
  onOpenAgent?(agentId: string): void;
}

const RUN_STATUS: Record<string, string> = { running: "运行中", succeeded: "完成", completed: "完成", failed: "失败", canceled: "已取消", "skipped-busy": "跳过（上次还在跑）", "skipped-missed": "错过", "skipped-missed-catchup": "已补跑" };

function ago(at: string | undefined): string {
  const text = relativeTime(at);
  return text === "刚刚" ? text : `${text}前`;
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

/**
 * A bot's home, after Orca's: what needs the person first, then what's in
 * progress, what finished today, and today's numbers. Everything is read from
 * the chats, drafts, workers and turn data that already exist.
 */
export function BotHome({ colors, bot, localHost, bottomInset = 0, onOpenMainChat, onOpenChat, onOpenAgent }: BotHomeProps) {
  const host = useBotHost(bot.hostId, localHost);
  const chats = useBotChats(host, bot.id);
  const listWorkers = useRpc(workersListRpc);
  const listDrafts = useRpc(draftListRpc);
  const listChannels = useRpc(channelListRpc);
  const today = useRpc(statsTodayRpc);
  const local = host.isLocal;
  const workers = useQuery({ queryKey: ["paseo-bots", "workers", bot.id], enabled: local, queryFn: () => listWorkers({ botId: bot.id }), refetchInterval: 15_000 });
  const channels = useQuery({ queryKey: ["paseo-bots", "channels", bot.id], enabled: local, queryFn: () => listChannels({ botId: bot.id }) });
  const drafts = useQuery({ queryKey: ["paseo-bots", "drafts"], enabled: local, queryFn: () => listDrafts({}), refetchInterval: 10_000 });
  const stats = useQuery({ queryKey: ["paseo-bots", "stats-today"], enabled: local, queryFn: () => today({}), refetchInterval: 60_000 });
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
  const needCount = needs.length + pendingDrafts.length + workerList.filter((worker) => worker.waitingForPermission).length;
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
  const time = (value: string) => new Date(value).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });
  const s = stats.data;
  const [tab, setTab] = useState<"home" | "chats" | "routines">("home");
  const header = (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 12, marginBottom: 16 }}>
        <Avatar avatar={bot.avatar} size={36} />
        <View style={{ flex: 1 }}>
          <Text style={{ fontSize: ui(20), fontWeight: "600", color: colors.foreground }}>{bot.name}</Text>
          <Text style={{ fontSize: ui(13), color: colors.foregroundMuted }}>
            {needCount ? `${needCount} 件事需要你` : "没有需要你的事"}
            {` · ${running.length + activeWorkers.length} 件进行中 · 今天完成 ${done.length}`}
          </Text>
        </View>
        {onOpenMainChat ? <Button colors={colors} size="sm" variant="default" label="主对话" onPress={onOpenMainChat} /> : null}
      </View>
  );
  const [showAllDone, setShowAllDone] = useState(false);
  const routineStatus = useRpc(routineStatusRpc);
  const records = useQuery({ queryKey: ["paseo-bots", "routines-status"], enabled: local && tab === "routines", queryFn: () => routineStatus({}), refetchInterval: 30_000 });
  const routineIds = new Set(bot.routines.map((routine) => routine.id));

  const tabs = (
    <View style={{ flexDirection: "row", gap: 4, marginBottom: 16, borderBottomWidth: 1, borderBottomColor: colors.border }}>
      {([["home", needCount ? `主页 · ${needCount}` : "主页"], ["chats", `对话 · ${all.length}`], ["routines", `自动任务 · ${bot.routines.length}`]] as const).map(([id, label]) => (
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
            <SettingsCard>{group.items.map((chat) => chatRow(chat, relativeTime(chat.activityAt ?? chat.updatedAt)))}</SettingsCard>
          </SettingsSection>
        ))}
      </ScrollView>
    );
  }

  if (tab === "routines") {
    const now = new Date();
    return (
      <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: 24, paddingBottom: 32 + bottomInset, gap: 8, maxWidth: 760, width: "100%", alignSelf: "center" }}>
        {header}
        {tabs}
        <SettingsSection title="自动任务" info="在 bot 设置的“自动任务”里新建、修改或手动运行。">
          <SettingsCard>
            {bot.routines.length === 0 ? <CardNote colors={colors} text="还没有自动任务" /> : null}
            {bot.routines.map((routine) => {
              const record = records.data?.routines[routine.id];
              const last = record?.runs.at(-1);
              const next = routine.enabled ? nextRun(routine.schedule, new Date(record?.lastRunAt ?? routine.createdAt), now) : null;
              const parts = [describeSchedule(routine.schedule), next ? `下次 ${next.toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false })}` : routine.enabled ? "" : "已暂停", last ? `上次 ${ago(last.endedAt ?? last.startedAt)} · ${RUN_STATUS[last.status] ?? last.status}` : "还没运行过"].filter(Boolean);
              const open = last?.agentId;
              return (
                <PressableRow key={routine.id} colors={colors} accessibilityLabel={routine.name} onPress={() => { if (open) onOpenChat(open); }}>
                  {() => <RowText colors={colors} label={routine.name || "未命名任务"} hint={parts.join(" · ")} hintLines={2} />}
                </PressableRow>
              );
            })}
          </SettingsCard>
        </SettingsSection>
      </ScrollView>
    );
  }

  return (
    <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: 24, paddingBottom: 32 + bottomInset, gap: 8, maxWidth: 760, width: "100%", alignSelf: "center" }}>
      {header}
      {tabs}

      {chats.isError ? <CardNote colors={colors} text={errorText(chats.error)} /> : null}

      <SettingsSection title={`需要你${needCount ? ` · ${needCount}` : ""}`} info="等你批的权限、出错的对话、等你确认的回复，按时间先后。">
        <SettingsCard>
          {needs.length === 0 && pendingDrafts.length === 0 && !workerList.some((worker) => worker.waitingForPermission) ? (
            <CardNote colors={colors} text={chats.isLoading ? "加载中…" : "都处理完了"} />
          ) : null}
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
    </ScrollView>
  );
}

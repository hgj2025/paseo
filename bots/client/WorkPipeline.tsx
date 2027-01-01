import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { ExternalLink, Icon, Modal, SettingsCard, SettingsSection } from "@getpaseo/plugin/client/ui";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState, type ReactNode } from "react";
import { Pressable, Text, View } from "react-native";
import { cleared, isApproved, isOpenLane, laneLine, RAIL, slowestLane, type Lane } from "../shared/pipeline";
import { workActRpc } from "../shared/rpc";
import { relativeTime } from "../shared/sidebar";
import { shortTime, type WorkItem, type WorkStatus } from "../shared/work";
import { workItemTarget } from "../shared/work-groups";
import { hasOutput, workOutput, type WorkOutput } from "../shared/work-output";
import { confirmDialog, errorText, useHover } from "./native";
import { Button, DrillRow, FormTextArea, PressableRow, RowText, StatusBadge, type BadgeVariant } from "./panel/controls";
import { ui } from "./typography";

// A work item on a bot's home: how far its change has got, what it waits for, and the decisions
// that are the person's, made right there.

type Colors = PluginTheme["colors"];
type Act = "approve" | "return" | "retry" | "landed" | "confirm" | "broken" | "waive" | "drop";

const WORK_BADGES: Record<WorkStatus, { label: string; variant: BadgeVariant }> = {
  waiting_user: { label: "等你决定", variant: "warning" },
  review: { label: "待核对", variant: "muted" },
  doing: { label: "进行中", variant: "muted" },
  todo: { label: "待开始", variant: "muted" },
  done: { label: "完成", variant: "success" },
  dropped: { label: "已放弃", variant: "muted" },
};

/** The session checking a lane, or the last one that did. */
const checker = (lane: Lane) => lane.verifier || lane.verdict?.session || null;
const openLanes = (item: WorkItem) => (item.lanes ?? []).filter(isOpenLane);

function OpenSession({ colors, onPress }: { colors: Colors; onPress(): void }) {
  const { hovered, hoverProps } = useHover();
  const tint = hovered ? colors.foreground : colors.foregroundMuted;
  return (
    <Pressable accessibilityRole="button" accessibilityLabel="打开做这项的会话，可在里面继续跟进" onPress={onPress} hitSlop={4} {...hoverProps} style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
      <Text style={{ fontSize: ui(12), color: tint }}>打开会话</Text>
      <Icon name="ArrowUpRight" size={12} color={tint} />
    </Pressable>
  );
}

/** The item's own state while it waits on a decision or has no pipeline to go by; otherwise the pipeline's. */
function badgeOf(item: WorkItem, output: WorkOutput): { label: string; variant: BadgeVariant } {
  if (!output.status || item.status === "waiting_user") return WORK_BADGES[item.status];
  return { label: output.status.label, variant: output.status.tone };
}

/**
 * What the item produced, under its row: pull requests (to the browser), branch and commit, and the
 * session that did it. Opening that session is also how the person follows up with the worker.
 */
function OutputLine({ colors, output, dense, onOpenAgent }: { colors: Colors; output: WorkOutput; dense?: boolean; onOpenAgent?(agentId: string): void }) {
  const muted = { fontSize: ui(12), color: colors.foregroundMuted } as const;
  const code = [output.branch, output.sha].filter(Boolean).join(" · ");
  const session = output.sessionId;
  return (
    <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", columnGap: 12, rowGap: 4, paddingHorizontal: dense ? 12 : 16, paddingBottom: dense ? 8 : 12, marginTop: -4 }}>
      {output.pullRequests.map((pr) => (
        <ExternalLink key={pr.url} href={pr.url} accessibilityLabel={`在 GitHub 打开 ${pr.label}`}>{pr.label}</ExternalLink>
      ))}
      {code ? (
        <View style={{ flexDirection: "row", alignItems: "center", gap: 4, flexShrink: 1, minWidth: 0 }}>
          <Icon name="GitBranch" size={12} color={colors.foregroundMuted} />
          <Text numberOfLines={1} selectable style={{ ...muted, flexShrink: 1 }}>{code}</Text>
        </View>
      ) : null}
      {session && onOpenAgent ? <OpenSession colors={colors} onPress={() => onOpenAgent(session)} /> : null}
    </View>
  );
}

/** 开发 ─ 验收 ─ 落地 ─ 复验, with where the change is now. */
export function StageRail({ colors, lane }: { colors: Colors; lane: Lane }) {
  const at = lane.stage === "done" ? RAIL.length : RAIL.findIndex((step) => step.stage === lane.stage);
  const skipped = Boolean(lane.target && cleared(lane, lane.target.patch) && lane.verdict?.result !== "PASS");
  return (
    <View accessibilityLabel={`进度：${RAIL[at]?.label ?? "完成"}${lane.stuck ? "，卡住" : ""}`} style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
      {RAIL.map((step, index) => {
        const passed = index < at;
        const current = index === at;
        const stuck = current && lane.stuck !== null;
        const tint = stuck ? colors.statusDanger : passed ? colors.statusSuccess : current ? colors.foreground : colors.foregroundMuted;
        const label = step.stage === "verify" && passed && skipped ? "免验收" : step.stage === "verify" && current && lane.round ? `验收 ${lane.stuck?.kind === "rounds" ? lane.round : lane.round + 1}` : step.label;
        return (
          <View key={step.stage} style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            {index ? <View style={{ width: 12, height: 1, backgroundColor: index <= at ? colors.foregroundMuted : colors.border }} /> : null}
            {passed || stuck ? (
              <Icon name={stuck ? "CircleAlert" : "Check"} size={12} color={tint} />
            ) : (
              <View style={{ width: 8, height: 8, borderRadius: 4, borderWidth: 1, borderColor: current ? tint : colors.foregroundMuted, backgroundColor: current ? tint : "transparent" }} />
            )}
            <Text numberOfLines={1} style={{ fontSize: ui(12), color: current ? tint : colors.foregroundMuted }}>{label}</Text>
          </View>
        );
      })}
    </View>
  );
}

interface Choice {
  act: Act;
  label: string;
  primary?: boolean;
  /** Asks for a sentence first. */
  ask?: string;
  /** Asks for a yes in Paseo's confirm dialog first. */
  confirm?: string;
}

/** What the person can decide about a lane, the likeliest first. `all` adds the rare ones. */
export function laneChoices(lane: Lane, all: boolean): Choice[] {
  const back: Choice = { act: "return", label: "退回修改", ask: "要改什么？会直接发给写这段代码的会话。" };
  const drop: Choice = { act: "drop", label: "放弃这个分支", confirm: "它的改动不会落地。分支和代码都会留着。" };
  const rare = all ? [drop] : [];
  if (lane.stuck) {
    const retry: Choice = { act: "retry", label: "重新验收", primary: lane.stuck.kind === "verifier" };
    return [
      ...(retry.primary ? [retry] : []),
      { ...back, label: "回复并继续", ask: "告诉写这段代码的会话怎么继续。", primary: lane.stuck.kind !== "verifier" },
      ...(retry.primary ? [] : [retry]),
      ...(all ? [{ act: "waive" as const, label: "免验收", ask: "为什么这次不用验收？会留在记录里。" }] : []),
      ...rare,
    ];
  }
  if (lane.stage === "land") return isApproved(lane) ? [{ act: "landed", label: "标记已落地" }, ...(all ? [back] : []), ...rare] : [{ act: "approve", label: "同意落地", primary: true }, back, ...rare];
  if (lane.stage === "live") return [{ act: "confirm", label: "线上正常，完成", primary: true }, { act: "broken", label: "有问题", ask: "哪里不对？会退回给写这段代码的会话继续修。" }];
  return rare;
}

function LaneActions({ colors, botId, item, lane, all = false, accent = false }: { colors: Colors; botId: string; item: WorkItem; lane: Lane; all?: boolean; /** The sheet's one filled button; a list has none, since several rows would each claim it. */ accent?: boolean }) {
  const act = useRpc(workActRpc);
  const queryClient = useQueryClient();
  const [asking, setAsking] = useState<Choice | null>(null);
  const [text, setText] = useState("");
  const run = useMutation({
    mutationFn: (choice: Choice) => act({ botId, workId: item.id, workerId: lane.worker, action: choice.act, patch: lane.target?.patch ?? "", ...(choice.ask ? { text: text.trim() } : {}) }),
    onSuccess: () => { setAsking(null); setText(""); },
    onSettled: () => queryClient.invalidateQueries({ queryKey: ["paseo-bots", "work", botId] }),
  });
  const choices = laneChoices(lane, all);
  if (!choices.length) return null;
  const press = async (choice: Choice) => {
    if (choice.ask) { setAsking(choice); return; }
    if (choice.confirm && !(await confirmDialog({ title: `${choice.label}？`, message: choice.confirm, confirmLabel: "放弃", destructive: true }))) return;
    run.mutate(choice);
  };
  const error = run.isError ? <Text accessibilityRole="alert" style={{ fontSize: ui(12), color: colors.statusDanger }}>{errorText(run.error)}</Text> : null;
  if (asking?.ask) {
    return (
      <View style={{ gap: 8 }}>
        <FormTextArea colors={colors} accessibilityLabel={asking.label} placeholder={asking.ask} value={text} onChangeText={setText} minHeight={72} autoFocus />
        {error}
        <View style={{ flexDirection: "row", gap: 8 }}>
          <Button colors={colors} size="sm" variant={accent ? "default" : "secondary"} label={asking.act === "waive" ? asking.label : "发送"} disabled={!text.trim()} loading={run.isPending} onPress={() => run.mutate(asking)} />
          <Button colors={colors} size="sm" variant="ghost" label="取消" disabled={run.isPending} onPress={() => { setAsking(null); run.reset(); }} />
        </View>
      </View>
    );
  }
  return (
    <View style={{ gap: 8 }}>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
        {choices.map((choice) => (
          <Button
            key={choice.act}
            colors={colors}
            size="sm"
            variant={choice.primary ? (accent ? "default" : "secondary") : "outline"}
            label={choice.label}
            loading={run.isPending && run.variables?.act === choice.act}
            disabled={run.isPending}
            onPress={() => void press(choice)}
          />
        ))}
      </View>
      {error}
    </View>
  );
}

interface OpenProps {
  onOpenAgent?(agentId: string): void;
  onOpenMainChat?(): void;
}

/** One item on the board. Pressing it opens its details; `actions` puts the person's choices under it. */
export function WorkRow({ colors, botId, item, badge = true, dense, actions, ...open }: OpenProps & { colors: Colors; botId: string; item: WorkItem; badge?: boolean; dense?: boolean; actions?: boolean }) {
  const [shown, setShown] = useState(false);
  const lanes = openLanes(item);
  const lane = slowestLane(lanes);
  const output = workOutput(item);
  const mark = badgeOf(item, output);
  const hint = lane ? `${laneLine(lane)}${lanes.length > 1 ? ` · 共 ${lanes.length} 个分支` : ""}` : [item.note || item.goal, item.links.at(-1)].filter(Boolean).join(" · ");
  const side = dense ? 12 : 16;
  return (
    <View>
      <PressableRow colors={colors} dense={dense} accessibilityLabel={`查看 ${item.title}`} onPress={() => setShown(true)}>
        {({ hovered }) => (
          <View style={{ flex: 1, minWidth: 0, gap: 8 }}>
            <View style={{ flexDirection: "row", gap: dense ? 8 : 12 }}>
              <RowText colors={colors} label={item.title} hint={item.status === "waiting_user" && item.note ? item.note : hint} hintLines={dense && !actions ? 1 : 2} />
              <View style={{ alignSelf: "flex-start", alignItems: "flex-end", gap: 4 }}>
                {badge || lane?.stuck ? <StatusBadge colors={colors} label={mark.label} variant={mark.variant} /> : null}
                <Text style={{ fontSize: ui(12), color: colors.foregroundMuted }}>{relativeTime(item.updatedAt)}</Text>
              </View>
              <View style={{ height: 20, justifyContent: "center" }}><Icon name="ChevronRight" size={14} color={hovered ? colors.foreground : colors.foregroundMuted} /></View>
            </View>
            {lane ? <StageRail colors={colors} lane={lane} /> : null}
          </View>
        )}
      </PressableRow>
      {hasOutput(output) ? <OutputLine colors={colors} output={output} dense={dense} onOpenAgent={open.onOpenAgent} /> : null}
      {actions && lane && lanes.length === 1 && laneChoices(lane, false).length ? (
        <View style={{ paddingHorizontal: side, paddingBottom: side }}>
          <LaneActions colors={colors} botId={botId} item={item} lane={lane} />
        </View>
      ) : null}
      {shown ? <WorkDetail colors={colors} botId={botId} item={item} {...open} onClose={() => setShown(false)} /> : null}
    </View>
  );
}

/** Text inside a settings card, on the card's rails. */
function CardBody({ children }: { children: ReactNode }) {
  return <View style={{ padding: 16, gap: 12 }}>{children}</View>;
}

const STATUS_WORDS: Record<string, string> = { todo: "待开始", doing: "进行中", review: "待核对", waiting_user: "等你决定", done: "完成", dropped: "放弃" };
const BY_WORDS: Record<string, string> = { user: "你", pipeline: "流水线", plan_work: "主对话", update_work: "主对话", start_worker: "派出会话", worker_report: "会话汇报", message_worker: "跟进", queued_follow_up: "跟进" };

/** What happened, newest first: status changes and decisions together. */
export function workTimeline(item: WorkItem): { at: string; text: string }[] {
  return [
    // What the pipeline did is told by the lanes below.
    ...(item.history ?? []).filter((entry) => entry.by !== "pipeline").map((entry) => ({ at: entry.at, text: `${STATUS_WORDS[entry.to] ?? entry.to}（${BY_WORDS[entry.by] ?? entry.by}）` })),
    ...(item.decisions ?? []).map((entry) => ({ at: entry.at, text: `决定：${entry.text}` })),
    ...(item.lanes ?? []).flatMap((lane) => [
      ...(lane.verdict ? [{ at: lane.verdict.at, text: lane.verdict.result === "PASS" ? "验收通过" : lane.verdict.result === "SKIPPED" ? "只改文档，免验收" : "验收没通过" }] : []),
      ...(lane.waived ? [{ at: lane.waived.at, text: `你豁免了验收：${lane.waived.reason}` }] : []),
      ...(lane.approved ? [{ at: lane.approved.at, text: "你同意落地" }] : []),
      ...(lane.landed ? [{ at: lane.landed.at, text: `落地：${lane.landed.note}` }] : []),
    ]),
    // Of two things in the same millisecond, the one listed later here came last.
  ].reverse().sort((a, b) => b.at.localeCompare(a.at));
}

export function WorkDetail({ colors, botId, item, onOpenAgent, onOpenMainChat, onClose }: OpenProps & { colors: Colors; botId: string; item: WorkItem; onClose(): void }) {
  const lanes = (item.lanes ?? []).filter((lane) => lane.stage !== "dropped");
  const body = { fontSize: ui(14), color: colors.foreground } as const;
  const muted = { fontSize: ui(12), color: colors.foregroundMuted } as const;
  const go = (run: () => void) => { onClose(); run(); };
  const target = workItemTarget(item);
  const timeline = workTimeline(item).slice(0, 12);
  const accented = lanes.find((lane) => laneChoices(lane, true).some((choice) => choice.primary))?.worker;
  return (
    <Modal title={item.title} open onOpenChange={(open) => !open && onClose()}>
      <Modal.Content>
        {item.note ? (
          <SettingsSection title={item.status === "waiting_user" ? "等你决定" : "最新结论"}>
            <SettingsCard><CardBody><Text selectable style={body}>{item.note}</Text></CardBody></SettingsCard>
          </SettingsSection>
        ) : null}
        {lanes.map((lane) => (
          <SettingsSection key={lane.worker} title={lanes.length > 1 ? `进度 · ${lane.branch}` : "进度"}>
            <SettingsCard>
              <CardBody>
                <StageRail colors={colors} lane={lane} />
                <Text style={{ ...body, color: lane.stuck ? colors.statusDanger : colors.foreground }}>{laneLine(lane)}</Text>
                <LaneActions colors={colors} botId={botId} item={item} lane={lane} all accent={lane.worker === accented} />
              </CardBody>
              {lane.verdict && lane.verdict.result !== "SKIPPED" ? (
                <CardBody>
                  <Text style={muted}>{`验收${lane.verdict.result === "PASS" ? "通过" : "没通过"}${lane.verdict.by ? ` · ${lane.verdict.by}` : ""} · 提交 ${lane.verdict.sha.slice(0, 8)}`}</Text>
                  <Text selectable style={body}>{lane.verdict.summary}</Text>
                </CardBody>
              ) : null}
              {onOpenAgent ? <DrillRow colors={colors} label="开发会话" hint={lane.branch} onPress={() => go(() => onOpenAgent(lane.worker))} /> : null}
              {onOpenAgent && checker(lane) ? <DrillRow colors={colors} label="验收会话" hint={lane.verifier ? "正在验收" : lane.verdict?.by} onPress={() => go(() => onOpenAgent(checker(lane)!))} /> : null}
            </SettingsCard>
          </SettingsSection>
        ))}
        {item.goal || item.links.length ? (
          <SettingsSection title="目标">
            <SettingsCard>
              <CardBody>
                {item.goal ? <Text selectable style={body}>{item.goal}</Text> : null}
                {item.links.map((link) => <Text key={link} selectable style={muted}>{link}</Text>)}
              </CardBody>
            </SettingsCard>
          </SettingsSection>
        ) : null}
        {timeline.length ? (
          <SettingsSection title="经过">
            <SettingsCard>
              <CardBody>
                {timeline.map((entry, index) => (
                  <View key={`${entry.at}:${index}`} style={{ flexDirection: "row", gap: 12 }}>
                    <Text numberOfLines={1} style={{ ...muted, width: ui(96) }}>{shortTime(entry.at)}</Text>
                    <Text style={{ ...muted, flex: 1, color: colors.foreground }}>{entry.text}</Text>
                  </View>
                ))}
              </CardBody>
            </SettingsCard>
          </SettingsSection>
        ) : null}
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
          {onOpenMainChat ? <Button colors={colors} label="在主对话里说" onPress={() => go(onOpenMainChat)} /> : null}
          {!lanes.length && target.kind === "agent" && onOpenAgent ? <Button colors={colors} label="打开会话" onPress={() => go(() => onOpenAgent(target.id))} /> : null}
        </View>
      </Modal.Content>
    </Modal>
  );
}

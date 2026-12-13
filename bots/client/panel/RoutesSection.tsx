import { useRpc } from "@getpaseo/plugin/client";
import { Modal, SettingsCard, SettingsSection, SettingsSelect, useToast } from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { View } from "react-native";
import type { Bot } from "../../shared/bot";
import type { Channel, Route } from "../../shared/channels";
import { channelListRpc, channelSaveRpc } from "../../shared/rpc";
import { newUuid } from "../../shared/uuid";
import { errorText } from "../native";
import type { PanelProps } from "./BotPanel";
import { Button, CardNote, InputField, PressableRow, RowText, SectionLink, SheetFooter, StatusBadge, Switch, TextAreaField } from "./controls";

type Colors = PanelProps["colors"];

const ACTIONS: { label: string; value: Route["action"] }[] = [
  { label: "用固定话术回复", value: "reply" },
  { label: "交给 bot 回答", value: "bot" },
  { label: "汇报给我", value: "report" },
  { label: "忽略", value: "ignore" },
];

function describe(route: Route, bots: readonly Bot[]): string {
  const when = [
    route.senders.length ? `来自 ${route.senders.join("、")}` : "",
    route.chats.length ? `在 ${route.chats.join("、")}` : "",
    route.keywords.length ? `含「${route.keywords.join("」「")}」` : "",
    route.maxLength ? `不超过 ${route.maxLength} 字` : "",
    !route.senders.length && !route.chats.length && !route.keywords.length && route.intent ? `按意思判断：${route.intent}` : "",
  ].filter(Boolean).join("，");
  const what = ACTIONS.find((entry) => entry.value === route.action)?.label ?? route.action;
  const target = route.action === "bot" ? `（${bots.find((bot) => bot.id === route.botId)?.name ?? "本 bot"}）` : "";
  const send = route.action === "reply" || route.action === "bot" ? (route.autoSend ? "，自动发送" : "，草稿待确认") : "";
  return `${when || "未设置条件"} → ${what}${target}${send}`;
}

/** Rules that sort what others send the owner: matched in order, first one wins. */
export function RoutesSection({ colors, bot, bots }: Pick<PanelProps, "colors" | "bot"> & { bots: readonly Bot[] }) {
  const list = useRpc(channelListRpc);
  const save = useRpc(channelSaveRpc);
  const toast = useToast();
  const queryClient = useQueryClient();
  const key = ["paseo-bots", "channels", bot.id];
  const query = useQuery({ queryKey: key, queryFn: () => list({ botId: bot.id }) });
  const channel = query.data?.channels.find((entry) => entry.observe) ?? null;
  const [editing, setEditing] = useState<Route | "new" | null>(null);
  const routes = channel?.routes ?? [];

  const write = async (next: Route[]) => {
    if (!channel) return;
    const { status: _status, id, createdAt: _createdAt, ...rest } = channel as Channel & { status: unknown };
    try {
      await save({ ...rest, id, routes: next });
      setEditing(null);
      await queryClient.invalidateQueries({ queryKey: key });
    } catch (error) {
      toast.error(errorText(error));
    }
  };
  const move = (index: number, delta: -1 | 1) => {
    const next = [...routes];
    const [item] = next.splice(index, 1);
    next.splice(index + delta, 0, item!);
    void write(next);
  };

  if (!channel) return null;
  return (
    <SettingsSection
      title="分流规则"
      info={`别人在 ${channel.name} 发给你的消息，按顺序匹配，命中第一条就按它处理；都没命中的汇报给你。发送人、会话、关键词在代码里直接匹配，不经过模型；只写了“按意思判断”的规则交给 bot 判断。以你名义发出的回复默认先存成草稿，只有打开“自动发送”的规则才会直接发。`}
      trailing={<SectionLink colors={colors} label="新规则" onPress={() => setEditing("new")} />}
    >
      <SettingsCard>
        {routes.length === 0 ? <CardNote colors={colors} text="还没有规则：所有消息都汇报给你" /> : null}
        {routes.map((route, index) => (
          <PressableRow key={route.id} colors={colors} accessibilityLabel={`编辑规则 ${route.name}`} onPress={() => setEditing(route)}>
            {() => (
              <>
                <RowText colors={colors} label={`${index + 1}. ${route.name}`} hint={describe(route, bots)} hintLines={3} />
                <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
                  {index > 0 ? <Button colors={colors} size="sm" variant="ghost" label="↑" onPress={() => move(index, -1)} /> : null}
                  {index < routes.length - 1 ? <Button colors={colors} size="sm" variant="ghost" label="↓" onPress={() => move(index, 1)} /> : null}
                  <StatusBadge colors={colors} label={route.enabled ? "启用" : "停用"} variant={route.enabled ? "success" : "muted"} />
                </View>
              </>
            )}
          </PressableRow>
        ))}
      </SettingsCard>
      {editing ? (
        <RouteEditor
          colors={colors}
          bots={bots}
          route={editing === "new" ? null : editing}
          onCancel={() => setEditing(null)}
          onSubmit={(route) => void write(editing === "new" ? [...routes, route] : routes.map((entry) => (entry.id === route.id ? route : entry)))}
          onRemove={editing === "new" ? undefined : () => void write(routes.filter((entry) => entry.id !== editing.id))}
        />
      ) : null}
    </SettingsSection>
  );
}

const split = (text: string) => text.split(/[,，、\n]+/).map((entry) => entry.trim()).filter(Boolean);

function RouteEditor({ colors, bots, route, onCancel, onSubmit, onRemove }: {
  colors: Colors;
  bots: readonly Bot[];
  route: Route | null;
  onCancel(): void;
  onSubmit(route: Route): void;
  onRemove?(): void;
}) {
  const [name, setName] = useState(route?.name ?? "");
  const [senders, setSenders] = useState(route?.senders.join("、") ?? "");
  const [chats, setChats] = useState(route?.chats.join("、") ?? "");
  const [keywords, setKeywords] = useState(route?.keywords.join("、") ?? "");
  const [maxLength, setMaxLength] = useState(route?.maxLength ? String(route.maxLength) : "");
  const [intent, setIntent] = useState(route?.intent ?? "");
  const [action, setAction] = useState<Route["action"]>(route?.action ?? "reply");
  const [reply, setReply] = useState(route?.reply ?? "");
  const [botId, setBotId] = useState(route?.botId ?? "");
  const [autoSend, setAutoSend] = useState(route?.autoSend ?? false);
  const [enabled, setEnabled] = useState(route?.enabled ?? true);
  const length = maxLength.trim() ? Number(maxLength) : null;
  const lengthError = length !== null && (!Number.isInteger(length) || length <= 0) ? "填正整数" : null;
  const hasCondition = Boolean(split(senders).length || split(chats).length || split(keywords).length || intent.trim());
  const canSubmit = name.trim().length > 0 && hasCondition && !lengthError && (action !== "reply" || reply.trim().length > 0);
  const row = (label: string, value: boolean, change: (value: boolean) => void) => (
    <View style={{ flexDirection: "row", alignItems: "center", paddingVertical: 12, paddingHorizontal: 16, gap: 12 }}>
      <RowText colors={colors} label={label} />
      <Switch colors={colors} label={label} value={value} onValueChange={change} />
    </View>
  );
  return (
    <Modal title={route ? `编辑：${route.name}` : "新规则"} open onOpenChange={(open) => !open && onCancel()}>
      <Modal.Content contentContainerStyle={{ gap: 0 }}>
        <View style={{ marginBottom: 24 }}>
          <SettingsCard>
            <InputField colors={colors} label="名称" initialValue={name} placeholder="打招呼" onChangeText={setName} />
          </SettingsCard>
        </View>
        <SettingsSection title="什么消息" info="填了的条件都要满足；多个值用顿号或逗号分隔，命中任意一个即可。只填“按意思判断”时，由 bot 判断。">
          <SettingsCard>
            <InputField colors={colors} label="发送人" hint="名字或 ID" initialValue={senders} onChangeText={setSenders} />
            <InputField colors={colors} label="会话" hint="群名或会话 ID" initialValue={chats} onChangeText={setChats} />
            <InputField colors={colors} label="关键词" hint="消息里包含其中任意一个" initialValue={keywords} placeholder="你好、在吗" onChangeText={setKeywords} />
            <InputField colors={colors} label="最长字数" hint="超过就不算，避免“你好，帮我看下……”被当成打招呼" initialValue={maxLength} error={lengthError} onChangeText={setMaxLength} />
            <TextAreaField colors={colors} label="按意思判断" hint="用一句话描述，交给 bot 判断" defaultValue={intent} onChangeText={setIntent} placeholder="问 Mock 平台、造数、mock 规则的问题" />
          </SettingsCard>
        </SettingsSection>
        <SettingsSection title="怎么处理">
          <SettingsCard>
            <SettingsSelect label="处理方式" value={action} options={ACTIONS} onValueChange={(value) => setAction(value as Route["action"])} />
            {action === "reply" ? <TextAreaField colors={colors} label="回复内容" defaultValue={reply} onChangeText={setReply} placeholder="在的～稍等，我看下消息" /> : null}
            {action === "bot" ? (
              <SettingsSelect label="由谁回答" value={botId} options={[{ label: "本 bot", value: "" }, ...bots.filter((entry) => !entry.archived).map((entry) => ({ label: entry.name, value: entry.id }))]} onValueChange={setBotId} />
            ) : null}
            {action === "reply" || action === "bot" ? row("自动发送（不打开则存为草稿，等你确认）", autoSend, setAutoSend) : null}
            {row("启用", enabled, setEnabled)}
          </SettingsCard>
        </SettingsSection>
        <SheetFooter>
          {onRemove ? <Button colors={colors} size="md" variant="ghost" label="删除" onPress={onRemove} style={{ flex: 1 }} /> : null}
          <Button colors={colors} size="md" label="取消" onPress={onCancel} style={{ flex: 1 }} />
          <Button
            colors={colors}
            size="md"
            variant="default"
            label="保存"
            disabled={!canSubmit}
            onPress={() =>
              onSubmit({
                id: route?.id ?? newUuid(), name: name.trim(), enabled, senders: split(senders), chats: split(chats), keywords: split(keywords),
                maxLength: length, intent: intent.trim(), action, reply: reply.trim(), botId, autoSend: (action === "reply" || action === "bot") && autoSend,
              })
            }
            style={{ flex: 1 }}
          />
        </SheetFooter>
      </Modal.Content>
    </Modal>
  );
}

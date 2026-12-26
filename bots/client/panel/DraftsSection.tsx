import { useRpc } from "@getpaseo/plugin/client";
import { Modal, SettingsCard, SettingsSection, useToast } from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import type { z } from "zod";
import { Text, View } from "react-native";
import { draftDiscardRpc, draftListRpc, draftSendRpc } from "../../shared/rpc";
import { errorText } from "../native";
import { ui } from "../typography";
import type { PanelProps } from "./BotPanel";
import { Button, CardNote, SheetFooter, StatusBadge, TextAreaField } from "./controls";

type Colors = PanelProps["colors"];
type Draft = z.infer<(typeof draftListRpc)["output"]>["drafts"][number];

const STATE: Record<Draft["state"], { label: string; variant: "warning" | "success" | "muted" | "error" }> = {
  pending: { label: "待确认", variant: "warning" },
  sent: { label: "已发送", variant: "success" },
  discarded: { label: "不发", variant: "muted" },
  failed: { label: "发送失败", variant: "error" },
};

/** Answers to people, written as the owner, waiting for the owner to send or drop them. */
export function DraftsSection({ colors }: Pick<PanelProps, "colors">) {
  const list = useRpc(draftListRpc);
  const send = useRpc(draftSendRpc);
  const discard = useRpc(draftDiscardRpc);
  const toast = useToast();
  const queryClient = useQueryClient();
  const key = ["paseo-bots", "drafts"];
  const query = useQuery({ queryKey: key, queryFn: () => list({}), refetchInterval: 10_000 });
  const [editing, setEditing] = useState<Draft | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const drafts = query.data?.drafts ?? [];
  const pending = drafts.filter((draft) => draft.state === "pending" || draft.state === "failed");
  const recent = drafts.filter((draft) => draft.state === "sent" || draft.state === "discarded").slice(0, 10);

  const act = async (draft: Draft, kind: "send" | "discard", text?: string) => {
    setBusy(draft.id);
    try {
      if (kind === "send") {
        const result = await send({ channelId: draft.channelId, id: draft.id, ...(text ? { text } : {}) });
        if (result.draft.state === "failed") toast.error(`没发出去：${result.draft.error ?? "未知错误"}`);
        else toast.show(`已发给 ${draft.to}`, { variant: "success" });
      } else {
        await discard({ channelId: draft.channelId, id: draft.id });
      }
      setEditing(null);
      await queryClient.invalidateQueries({ queryKey: key });
    } catch (error) {
      toast.error(errorText(error));
    } finally {
      setBusy(null);
    }
  };

  const card = (draft: Draft, actions: boolean) => (
    <View key={draft.id} style={{ paddingVertical: 12, paddingHorizontal: 16, gap: 6 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <Text style={{ flex: 1, fontSize: ui(14), color: colors.foreground }} numberOfLines={1}>
          {`给 ${draft.to}${draft.route ? ` · ${draft.route}` : ""}${draft.auto ? " · 自动" : ""}`}
        </Text>
        <StatusBadge colors={colors} label={STATE[draft.state].label} variant={STATE[draft.state].variant} />
      </View>
      <Text style={{ fontSize: ui(12), color: colors.foregroundMuted }} numberOfLines={2}>{`对方：${draft.original}`}</Text>
      <Text style={{ fontSize: ui(14), color: colors.foreground }}>{draft.text}</Text>
      {draft.error && draft.state === "failed" ? <Text style={{ fontSize: ui(12), color: colors.statusDanger }}>{draft.error}</Text> : null}
      {actions ? (
        <View style={{ flexDirection: "row", gap: 8, marginTop: 4 }}>
          <Button colors={colors} size="sm" variant="default" label="发送" disabled={busy === draft.id} onPress={() => void act(draft, "send")} />
          <Button colors={colors} size="sm" label="修改后发送" disabled={busy === draft.id} onPress={() => setEditing(draft)} />
          <Button colors={colors} size="sm" variant="ghost" label="不发" disabled={busy === draft.id} onPress={() => void act(draft, "discard")} />
        </View>
      ) : null}
    </View>
  );

  return (
    <SettingsSection title="待确认的回复" info="bot 以你的名义起草、还没发出去的回复。点“发送”才会发给对方；打开了“自动发送”的规则发出的也记在这里。">
      <SettingsCard>
        {query.isError ? <CardNote colors={colors} text={errorText(query.error)} /> : null}
        {!query.isError && pending.length === 0 ? <CardNote colors={colors} text={query.isLoading ? "加载中…" : "没有待确认的回复"} /> : null}
        {pending.map((draft) => card(draft, true))}
      </SettingsCard>
      {recent.length ? (
        <View style={{ marginTop: 12 }}>
          <SettingsCard>{recent.map((draft) => card(draft, false))}</SettingsCard>
        </View>
      ) : null}
      {editing ? <EditDraft colors={colors} draft={editing} onCancel={() => setEditing(null)} onSend={(text) => void act(editing, "send", text)} /> : null}
    </SettingsSection>
  );
}

function EditDraft({ colors, draft, onCancel, onSend }: { colors: Colors; draft: Draft; onCancel(): void; onSend(text: string): void }) {
  const [text, setText] = useState(draft.text);
  return (
    <Modal title={`回复 ${draft.to}`} open onOpenChange={(open) => !open && onCancel()}>
      <Modal.Content contentContainerStyle={{ gap: 0 }}>
        <View style={{ marginBottom: 24 }}>
          <SettingsCard>
            <TextAreaField colors={colors} label="回复内容" hint={`对方：${draft.original.slice(0, 120)}`} defaultValue={draft.text} onChangeText={setText} />
          </SettingsCard>
        </View>
        <SheetFooter>
          <Button colors={colors} size="md" label="取消" onPress={onCancel} style={{ flex: 1 }} />
          <Button colors={colors} size="md" variant="default" label="发送" disabled={!text.trim()} onPress={() => onSend(text.trim())} style={{ flex: 1 }} />
        </SheetFooter>
      </Modal.Content>
    </Modal>
  );
}

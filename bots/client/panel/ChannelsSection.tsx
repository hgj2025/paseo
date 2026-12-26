import { useRpc } from "@getpaseo/plugin/client";
import { Modal, SettingsCard, SettingsSection, useToast } from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { View } from "react-native";
import type { Channel, ChannelInput } from "../../shared/channels";
import { channelListRpc, channelRemoveRpc, channelSaveRpc } from "../../shared/rpc";
import { errorText } from "../native";
import type { PanelProps } from "./BotPanel";
import { Button, CardNote, InputField, PressableRow, RowText, SectionLink, SheetFooter, StatusBadge, Switch, TextAreaField } from "./controls";

type Colors = PanelProps["colors"];
type Listed = Channel & { status: { running: boolean; error: string | null; lastMessageAt: number | null } };

/** Where people reach this bot from outside Paseo, such as Feishu. Its replies go back there. */
export function ChannelsSection({ colors, bot }: Pick<PanelProps, "colors" | "bot">) {
  const list = useRpc(channelListRpc);
  const save = useRpc(channelSaveRpc);
  const remove = useRpc(channelRemoveRpc);
  const toast = useToast();
  const queryClient = useQueryClient();
  const key = ["paseo-bots", "channels", bot.id];
  const query = useQuery({ queryKey: key, queryFn: () => list({ botId: bot.id }), refetchInterval: 10_000 });
  const [editing, setEditing] = useState<Listed | "new" | null>(null);
  const items = query.data?.channels ?? [];
  const refresh = () => queryClient.invalidateQueries({ queryKey: key });

  const submit = async (input: ChannelInput) => {
    try {
      await save(input);
      setEditing(null);
      await refresh();
    } catch (error) {
      toast.error(errorText(error));
    }
  };

  return (
    <SettingsSection
      title="Channels"
      info="Message this bot from outside Paseo. Feishu uses lark-cli on this host: it listens over a long connection, so no port is opened. Only the senders you list reach the bot; its replies go back to the conversation."
      trailing={<SectionLink colors={colors} label="Add Feishu" onPress={() => setEditing("new")} />}
    >
      <SettingsCard>
        {query.isError ? <CardNote colors={colors} text={errorText(query.error)} /> : null}
        {!query.isError && items.length === 0 ? <CardNote colors={colors} text={query.isLoading ? "Loading..." : "No channels"} /> : null}
        {items.map((item) => (
          <PressableRow key={item.id} colors={colors} accessibilityLabel={`Edit ${item.name}`} onPress={() => setEditing(item)}>
            {() => (
              <>
                <RowText colors={colors} label={item.name} hint={item.status.error ?? `${item.repos.length} ${item.repos.length === 1 ? "repository" : "repositories"}`} error={null} hintLines={2} />
                <StatusBadge colors={colors} label={!item.enabled ? "Off" : item.status.running ? "Listening" : "Stopped"} variant={!item.enabled ? "muted" : item.status.running ? "success" : "error"} />
              </>
            )}
          </PressableRow>
        ))}
      </SettingsCard>
      {editing ? (
        <ChannelEditor
          colors={colors}
          botId={bot.id}
          channel={editing === "new" ? null : editing}
          onCancel={() => setEditing(null)}
          onSubmit={(input) => void submit(input)}
          onRemove={editing === "new" ? undefined : () => void remove({ id: editing.id }).then(() => { setEditing(null); return refresh(); }).catch((error: unknown) => toast.error(errorText(error)))}
        />
      ) : null}
    </SettingsSection>
  );
}

function parseRepos(text: string): { repos: { name: string; path: string }[]; error: string | null } {
  const repos: { name: string; path: string }[] = [];
  for (const line of text.split("\n").map((entry) => entry.trim()).filter(Boolean)) {
    const at = line.indexOf(":");
    const name = at > 0 ? line.slice(0, at).trim() : "";
    const path = at > 0 ? line.slice(at + 1).trim() : line;
    if (!path.startsWith("/")) return { repos, error: `Use "name: /absolute/path" on each line (${line})` };
    repos.push({ name: name || path.split("/").filter(Boolean).at(-1) || path, path });
  }
  return { repos, error: null };
}

function ChannelEditor({ colors, botId, channel, onCancel, onSubmit, onRemove }: {
  colors: Colors;
  botId: string;
  channel: Channel | null;
  onCancel(): void;
  onSubmit(input: ChannelInput): void;
  onRemove?(): void;
}) {
  const [name, setName] = useState(channel?.name ?? "Feishu");
  const [senders, setSenders] = useState(channel?.allowSenders.join(", ") ?? "");
  const [repos, setRepos] = useState(channel?.repos.map((repo) => `${repo.name}: ${repo.path}`).join("\n") ?? "");
  const [instructions, setInstructions] = useState(channel?.instructions ?? "");
  const [enabled, setEnabled] = useState(channel?.enabled ?? true);
  const allow = senders.split(/[\s,]+/).map((entry) => entry.trim()).filter(Boolean);
  const parsed = parseRepos(repos);
  const canSubmit = name.trim().length > 0 && allow.length > 0 && !parsed.error && instructions.length <= 4_000;
  return (
    <Modal title={channel ? `Edit ${channel.name}` : "Add Feishu"} open onOpenChange={(open) => !open && onCancel()}>
      <Modal.Content contentContainerStyle={{ gap: 0 }}>
        <View style={{ marginBottom: 24 }}>
          <SettingsCard>
            <InputField colors={colors} label="Name" initialValue={name} onChangeText={setName} />
            <InputField
              colors={colors}
              label="Who can message the bot"
              hint="Feishu open_ids (ou_…), separated by commas. Yours is shown by lark-cli auth status."
              initialValue={senders}
              autoCapitalize="none"
              autoCorrect={false}
              onChangeText={setSenders}
            />
            <TextAreaField colors={colors} label="Repositories" hint="One per line: name: /absolute/path" error={parsed.error} defaultValue={repos} onChangeText={setRepos} placeholder="paseo: /Users/me/code/paseo" />
            <TextAreaField colors={colors} label="Instructions" hint="Sent with the first message of each conversation." defaultValue={instructions} onChangeText={setInstructions} placeholder="Answer from the code. For fixes, propose a plan and wait for my OK." />
            <View style={{ flexDirection: "row", alignItems: "center", paddingVertical: 12, paddingHorizontal: 16, gap: 12 }}>
              <RowText colors={colors} label="On" />
              <Switch colors={colors} label="On" value={enabled} onValueChange={setEnabled} />
            </View>
          </SettingsCard>
        </View>
        <SheetFooter>
          {onRemove ? <Button colors={colors} size="md" variant="ghost" label="Remove" onPress={onRemove} style={{ flex: 1 }} /> : null}
          <Button colors={colors} size="md" label="Cancel" onPress={onCancel} style={{ flex: 1 }} />
          <Button
            colors={colors}
            size="md"
            variant="default"
            label={channel ? "Save changes" : "Add"}
            disabled={!canSubmit}
            onPress={() => onSubmit({ ...(channel ? { id: channel.id } : {}), name: name.trim(), botId, transport: channel?.transport ?? { kind: "feishu" }, allowSenders: allow, repos: parsed.repos, instructions: instructions.trim(), enabled })}
            style={{ flex: 1 }}
          />
        </SheetFooter>
      </Modal.Content>
    </Modal>
  );
}

import { useRpc } from "@getpaseo/plugin/client";
import { Modal, SettingsCard, SettingsSection, SettingsSelect, useToast } from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { View } from "react-native";
import { channelListRpc, stewardListRpc, stewardRemoveRpc, stewardSaveRpc } from "../../shared/rpc";
import { describeScope, type Stewardship, type StewardshipInput, type StewardScope } from "../../shared/stewardship";
import { errorText } from "../native";
import type { PanelProps } from "./BotPanel";
import { Alert, Button, CardNote, InputField, PressableRow, RowText, SectionLink, SheetFooter, StatusBadge, Switch, TextAreaField } from "./controls";

type Colors = PanelProps["colors"];

/** Sessions this bot looks after; it hears when they finish, fail or wait for permission. */
export function StewardshipSection({ colors, bot }: Pick<PanelProps, "colors" | "bot">) {
  const list = useRpc(stewardListRpc);
  const remove = useRpc(stewardRemoveRpc);
  const save = useRpc(stewardSaveRpc);
  const toast = useToast();
  const queryClient = useQueryClient();
  const key = ["paseo-bots", "stewardships", bot.id];
  const query = useQuery({ queryKey: key, queryFn: () => list({ botId: bot.id }) });
  const [editing, setEditing] = useState<Stewardship | "new" | null>(null);
  const items = query.data?.stewardships ?? [];
  const blocker = query.data?.blockers[bot.id] ?? null;
  const refresh = () => queryClient.invalidateQueries({ queryKey: key });

  const submit = async (input: StewardshipInput) => {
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
      title="Stewardship"
      info="Sessions this bot looks after. When one finishes, fails or waits for permission, the bot hears about it in its duty chat and decides what to do. What it does without asking follows its permission rules; irreversible operations always ask you."
      trailing={blocker ? undefined : <SectionLink colors={colors} label="Look after sessions" onPress={() => setEditing("new")} />}
    >
      {blocker ? (
        <View style={{ marginBottom: 12 }}>
          <Alert colors={colors} variant="warning" description={blocker} />
        </View>
      ) : null}
      <SettingsCard>
        {query.isError ? <CardNote colors={colors} text={errorText(query.error)} /> : null}
        {!query.isError && items.length === 0 ? <CardNote colors={colors} text={query.isLoading ? "Loading..." : "Not looking after any sessions"} /> : null}
        {items.map((item) => (
          <PressableRow key={item.id} colors={colors} accessibilityLabel={`Edit ${describeScope(item.scope)}`} onPress={() => setEditing(item)}>
            {() => (
              <>
                <RowText colors={colors} label={describeScope(item.scope)} hint={eventsHint(item)} hintLines={2} />
                <StatusBadge colors={colors} label={item.enabled ? "On" : "Off"} variant={item.enabled ? "success" : "muted"} />
              </>
            )}
          </PressableRow>
        ))}
      </SettingsCard>
      {editing ? (
        <StewardshipEditor
          colors={colors}
          botId={bot.id}
          stewardship={editing === "new" ? null : editing}
          onCancel={() => setEditing(null)}
          onSubmit={(input) => void submit(input)}
          onRemove={
            editing === "new"
              ? undefined
              : () =>
                  void remove({ id: editing.id })
                    .then(() => { setEditing(null); return refresh(); })
                    .catch((error: unknown) => toast.error(errorText(error)))
          }
        />
      ) : null}
    </SettingsSection>
  );
}

function eventsHint(item: Stewardship): string {
  const kinds = [item.events.finished ? "finished turns" : "", item.events.failed ? "errors" : "", item.events.permission ? "permission requests" : ""].filter(Boolean);
  return kinds.length ? `Hears about ${kinds.join(", ")}` : "Hears about nothing yet";
}

const SCOPES = [
  { label: "All sessions on this host", value: "all" },
  { label: "Sessions in a folder", value: "folder" },
  { label: "Specific sessions", value: "agents" },
] as const;

function StewardshipEditor({ colors, botId, stewardship, onCancel, onSubmit, onRemove }: {
  colors: Colors;
  botId: string;
  stewardship: Stewardship | null;
  onCancel(): void;
  onSubmit(input: StewardshipInput): void;
  onRemove?(): void;
}) {
  const initial = stewardship?.scope ?? { kind: "all" as const };
  const [kind, setKind] = useState<StewardScope["kind"]>(initial.kind);
  const [folder, setFolder] = useState(initial.kind === "folder" ? initial.path : "");
  const [ids, setIds] = useState(initial.kind === "agents" ? initial.agentIds.join(", ") : "");
  const [instructions, setInstructions] = useState(stewardship?.instructions ?? "");
  const [events, setEvents] = useState(stewardship?.events ?? { finished: true, failed: true, permission: true });
  const [enabled, setEnabled] = useState(stewardship?.enabled ?? true);
  const [channelId, setChannelId] = useState<string>(stewardship?.channelId ?? "");
  const listChannels = useRpc(channelListRpc);
  const channels = useQuery({ queryKey: ["paseo-bots", "channels", botId], queryFn: () => listChannels({ botId }) });

  const agentIds = ids.split(/[\s,]+/).map((id) => id.trim()).filter(Boolean);
  const folderError = kind === "folder" && folder.trim() && !folder.trim().startsWith("/") ? "Use an absolute path" : null;
  const scope: StewardScope | null =
    kind === "all" ? { kind: "all" } : kind === "folder" ? (folder.trim() && !folderError ? { kind: "folder", path: folder.trim() } : null) : agentIds.length ? { kind: "agents", agentIds } : null;
  const canSubmit = scope !== null && instructions.length <= 4_000;

  const toggle = (label: string, value: boolean, change: (value: boolean) => void) => (
    <View style={{ flexDirection: "row", alignItems: "center", paddingVertical: 12, paddingHorizontal: 16, gap: 12 }}>
      <RowText colors={colors} label={label} />
      <Switch colors={colors} label={label} value={value} onValueChange={change} />
    </View>
  );

  return (
    <Modal title={stewardship ? "Edit stewardship" : "Look after sessions"} open onOpenChange={(open) => !open && onCancel()}>
      <Modal.Content contentContainerStyle={{ gap: 0 }}>
        <SettingsSection title="Sessions" info="Bot chats are never included, so bots don't wake each other.">
          <SettingsCard>
            <SettingsSelect label="Look after" value={kind} options={[...SCOPES]} onValueChange={(value) => setKind(value as StewardScope["kind"])} />
            {kind === "folder" ? <InputField colors={colors} label="Folder" initialValue={folder} placeholder="/Users/me/code/app" hint="This folder and everything below it" error={folderError} autoCapitalize="none" autoCorrect={false} onChangeText={setFolder} /> : null}
            {kind === "agents" ? <InputField colors={colors} label="Session ids" initialValue={ids} placeholder="Separate ids with commas" hint="Copy a session's id from its menu in Paseo" autoCapitalize="none" autoCorrect={false} onChangeText={setIds} /> : null}
          </SettingsCard>
        </SettingsSection>
        <SettingsSection title="Tell the bot about" info="Permission requests come first: their sessions are waiting.">
          <SettingsCard>
            {toggle("Finished turns", events.finished, (finished) => setEvents({ ...events, finished }))}
            {toggle("Errors", events.failed, (failed) => setEvents({ ...events, failed }))}
            {toggle("Permission requests", events.permission, (permission) => setEvents({ ...events, permission }))}
          </SettingsCard>
        </SettingsSection>
        <View style={{ marginBottom: 24 }}>
          <SettingsCard>
            <TextAreaField
              colors={colors}
              label="Instructions"
              hint="Sent with every update. For example: when a session finishes, check its work and push the branch if the tests pass; tell me about anything else."
              error={instructions.length > 4_000 ? "Keep the instructions within 4,000 characters" : null}
              defaultValue={instructions}
              onChangeText={setInstructions}
              placeholder="What should the bot do with these sessions?"
            />
            <SettingsSelect
              label="Send updates to"
              value={channelId}
              options={[{ label: "A stewardship chat in Bots", value: "" }, ...(channels.data?.channels ?? []).map((channel) => ({ label: `${channel.name} (latest conversation)`, value: channel.id }))]}
              onValueChange={setChannelId}
            />
            {toggle("On", enabled, setEnabled)}
          </SettingsCard>
        </View>
        <SheetFooter>
          {onRemove ? <Button colors={colors} size="md" variant="ghost" label="Remove" onPress={onRemove} style={{ flex: 1 }} /> : null}
          <Button colors={colors} size="md" label="Cancel" onPress={onCancel} style={{ flex: 1 }} />
          <Button
            colors={colors}
            size="md"
            variant="default"
            label={stewardship ? "Save changes" : "Start"}
            disabled={!canSubmit}
            onPress={() => scope && onSubmit({ ...(stewardship ? { id: stewardship.id } : {}), botId, scope, instructions: instructions.trim(), events, enabled, channelId: channelId || null })}
            style={{ flex: 1 }}
          />
        </SheetFooter>
      </Modal.Content>
    </Modal>
  );
}

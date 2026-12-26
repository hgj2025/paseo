import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, useToast } from "@getpaseo/plugin/client/ui";
import { useRef } from "react";
import { Pressable, Text, View } from "react-native";
import type { PaseoAgent } from "../../paseo";
import type { BotHost } from "../../data";
import { useProviderEntry } from "../../data";
import { errorText, useHover } from "../../native";
import { ui } from "../../typography";
import { measureAnchor, useMenu, type MenuEntry } from "../../ui/Menu";
import { tooltip } from "../../ui/Tooltip";
import { formatThinkingLabel, menuModels, modelChipLabel, resolveModelSelection, selectableModels } from "./logic";

type Colors = PluginTheme["colors"];

interface ModelSwitch {
  applyConfig(patch: { model?: string; thinkingOptionId?: string }): Promise<{ notice: { type: "info" | "warning" | "error"; message: string } | null }>;
}

/** The plugin updates separately from the app: an older app's agent handle can't switch models. */
function modelSwitch(handle: object): ModelSwitch | null {
  return "applyConfig" in handle ? (handle as ModelSwitch) : null;
}

// Paseo's composer model control (composer/agent-controls): a 28 high pill in the toolbar
// with the model in muted 14pt and a chevron, foreground on hover. It reads the catalog from
// the provider snapshot for the agent's directory and refetches a stale one when opened. The
// menu lists the models, then the thinking levels of the current one. A new chat has no agent
// yet, so the bot's own model applies and there is nothing to switch.
export function ModelPicker({ colors, host, agent, compact }: { colors: Colors; host: BotHost; agent: PaseoAgent; compact: boolean }) {
  const toast = useToast();
  const menu = useMenu();
  const { hovered, hoverProps } = useHover();
  const anchorRef = useRef<View>(null);
  const entry = useProviderEntry(host, agent.provider, agent.cwd);
  const models = selectableModels(entry.data?.models);
  const selection = resolveModelSelection({
    models,
    runtimeModelId: agent.runtimeInfo?.model,
    configuredModelId: agent.model,
    runtimeThinkingOptionId: agent.runtimeInfo?.thinkingOptionId,
    configuredThinkingOptionId: agent.thinkingOptionId,
  });
  const label = modelChipLabel(selection) ?? (entry.isLoading ? "Loading..." : "Model");
  const disabled = !host.api;
  const handle = host.api ? modelSwitch(host.api.agents.ref(agent)) : null;

  const change = async (patch: { model?: string; thinkingOptionId?: string }) => {
    if (!handle) return;
    try {
      const { notice } = await handle.applyConfig(patch);
      if (notice?.type === "error") toast.error(notice.message);
      else if (notice) toast.show(notice.message, { variant: notice.type });
    } catch (error) {
      toast.error(errorText(error));
    }
  };

  const open = async () => {
    if (entry.isStale && !entry.isFetching) void entry.refetch();
    const anchor = await measureAnchor(anchorRef);
    if (!anchor) return;
    const listed = menuModels(models, selection.activeModelId);
    const modelEntries: MenuEntry[] = listed.length
      ? listed.map((model) => ({
          label: model.label,
          selected: model.id === selection.activeModelId,
          pendingLabel: "Switching...",
          onSelect: () => (model.id === selection.activeModelId ? undefined : change({ model: model.id })),
        }))
      : [{ label: entry.isError ? "Couldn't load models" : "Loading models...", disabled: true, onSelect: () => {} }];
    const thinkingEntries: MenuEntry[] = selection.thinkingOptions.map((option) => ({
      label: formatThinkingLabel(option),
      icon: "Brain",
      selected: option.id === selection.thinkingId,
      onSelect: () => (option.id === selection.thinkingId ? undefined : change({ thinkingOptionId: option.id })),
    }));
    menu.open({
      anchor,
      align: "start",
      width: 240,
      title: "Model",
      entries: thinkingEntries.length ? [...modelEntries, { kind: "separator" }, ...thinkingEntries] : modelEntries,
    });
  };

  if (host.api && !handle) return null;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`Model: ${label}`}
      {...tooltip("Model")}
      disabled={disabled}
      onPress={() => void open()}
      {...hoverProps}
      style={{ minWidth: 0, flexShrink: 1, height: 28, borderRadius: 14, opacity: disabled ? 0.5 : 1 }}
    >
      <View
        ref={anchorRef}
        collapsable={false}
        style={{ minWidth: 0, flexShrink: 1, height: 28, flexDirection: "row", alignItems: "center", gap: 4, paddingHorizontal: compact ? 6 : 8, borderRadius: 14, backgroundColor: hovered ? colors.surface2 : "transparent" }}
      >
        <Text numberOfLines={1} ellipsizeMode="tail" style={{ minWidth: 0, flexShrink: 1, color: hovered ? colors.foreground : colors.foregroundMuted, fontSize: ui(14) }}>
          {label}
        </Text>
        <Icon name="ChevronDown" size={14} color={hovered ? colors.foreground : colors.foregroundMuted} />
      </View>
    </Pressable>
  );
}

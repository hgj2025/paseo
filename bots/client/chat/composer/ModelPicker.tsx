import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, useToast } from "@getpaseo/plugin/client/ui";
import { useRef } from "react";
import { Pressable, Text, View } from "react-native";
import type { PaseoAgent } from "../../paseo";
import type { BotHost } from "../../data";
import { useProviderEntry, useProviders } from "../../data";
import { defaultModelId, type Bot } from "../../../shared/bot";
import { modeForProvider, type ModelChoice } from "../../../shared/model-choice";
import { errorText, useHover } from "../../native";
import { openProviderSettings } from "../../provider-settings";
import { ui } from "../../typography";
import { measureAnchor, useMenu, type MenuEntry } from "../../ui/Menu";
import { tooltip } from "../../ui/Tooltip";
import { formatThinkingLabel, menuModels, modelChipLabel, resolveModelSelection, selectableModels, type PickerModel } from "./logic";
import { setModelChoice, useModelChoice } from "./model-choice";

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
// menu lists the current provider's models; thinking levels and the other providers' models are
// a level down. Within a provider the running agent changes at once; another provider
// takes over with the next message, and a new chat starts on the pick.
export function ModelPicker({ colors, host, bot, agent, choiceKey, compact, onSetDefault }: {
  colors: Colors;
  host: BotHost;
  bot: Bot;
  /** Null for a chat that hasn't started. */
  agent: PaseoAgent | null;
  /** The chat's draft key, which the pick is kept under. */
  choiceKey: string;
  compact: boolean;
  onSetDefault?(choice: ModelChoice): void;
}) {
  const toast = useToast();
  const menu = useMenu();
  const { hovered, hoverProps } = useHover();
  const anchorRef = useRef<View>(null);
  const choice = useModelChoice(choiceKey);
  const running: ModelChoice = agent
    ? { provider: agent.provider, model: agent.model ?? null, thinkingOptionId: agent.thinkingOptionId ?? null, modeId: agent.currentModeId ?? null }
    : { provider: bot.provider, model: bot.model, thinkingOptionId: bot.thinkingOptionId, modeId: bot.modeId };
  const shown = choice ?? running;
  const live = agent && !choice ? agent.runtimeInfo : undefined;
  const cwd = agent?.cwd ?? bot.cwd;
  const providers = useProviders(host);
  const entry = useProviderEntry(host, shown.provider, cwd);
  const models = selectableModels(entry.data?.models);
  const selection = resolveModelSelection({
    models,
    runtimeModelId: live?.model,
    configuredModelId: shown.model,
    runtimeThinkingOptionId: live?.thinkingOptionId,
    configuredThinkingOptionId: shown.thinkingOptionId,
  });
  const name = modelChipLabel(selection) ?? (entry.isLoading ? "加载中…" : "选择模型");
  const label = agent && choice ? `${name}（下条消息生效）` : name;
  const disabled = !host.api;
  const handle = agent && host.api ? modelSwitch(host.api.agents.ref(agent)) : null;
  const providerOf = (id: string) => providers.data?.find((candidate) => candidate.provider === id);
  const providerName = (id: string) => providerOf(id)?.label ?? id;
  const modeOn = (provider: string, from: ModelChoice) => (provider === from.provider ? from.modeId : modeForProvider(from.modeId, providerOf(from.provider), providerOf(provider)));

  const applyNow = async (patch: { model?: string; thinkingOptionId?: string }) => {
    if (!handle) return;
    try {
      const { notice } = await handle.applyConfig(patch);
      if (notice?.type === "error") toast.error(notice.message);
      else if (notice) toast.show(notice.message, { variant: notice.type });
    } catch (error) {
      toast.error(errorText(error));
    }
  };

  const pickModel = (provider: string, model: string) => {
    if (agent && provider === agent.provider) {
      setModelChoice(choiceKey, null);
      return model === (agent.runtimeInfo?.model ?? agent.model) ? undefined : applyNow({ model });
    }
    setModelChoice(choiceKey, { provider, model, thinkingOptionId: null, modeId: modeOn(provider, running) });
  };
  const pickThinking = (thinkingOptionId: string) => {
    if (agent && !choice) return applyNow({ thinkingOptionId });
    setModelChoice(choiceKey, { ...shown, model: selection.activeModelId, thinkingOptionId });
  };

  const modelEntries = (provider: string, listed: readonly PickerModel[]): MenuEntry[] =>
    listed.map((model) => {
      const selected = provider === shown.provider && model.id === selection.activeModelId;
      return { label: model.label, selected, pendingLabel: "切换中…", onSelect: () => (selected ? undefined : pickModel(provider, model.id)) };
    });

  /** One level down in the menu, with the way back on top. */
  const openPage = async (title: string, back: () => Promise<void>, entries: MenuEntry[]) => {
    const anchor = await measureAnchor(anchorRef);
    if (!anchor) return;
    menu.open({ anchor, align: "start", width: 260, title, entries: [{ label: "返回", icon: "ChevronLeft", onSelect: () => void back() }, { kind: "heading", label: title }, ...entries] });
  };

  const openThinking = () =>
    openPage(
      "思考强度",
      open,
      selection.thinkingOptions.map((option) => ({
        label: formatThinkingLabel(option),
        selected: option.id === selection.thinkingId,
        onSelect: () => (option.id === selection.thinkingId ? undefined : pickThinking(option.id)),
      })),
    );

  const openProvider = (id: string) => openPage(providerName(id), openProviders, modelEntries(id, menuModels(selectableModels(providerOf(id)?.models), null)));

  // Providers that aren't installed are left to Paseo's settings.
  const others = (providers.data ?? []).filter((candidate) => candidate.provider !== shown.provider && candidate.status !== "unavailable");
  const openProviders = () =>
    openPage(
      "换提供商",
      open,
      others.map((candidate) => {
        const count = menuModels(selectableModels(candidate.models), null).length;
        const ready = candidate.status === "ready" && count > 0;
        return {
          label: candidate.label ?? candidate.provider,
          trailing: ready ? `${count} 个模型 ›` : candidate.status === "loading" ? "加载中" : "出错",
          disabled: !ready,
          onSelect: () => void openProvider(candidate.provider),
        };
      }),
    );

  const open = async () => {
    if (entry.isStale && !entry.isFetching) void entry.refetch();
    if (providers.isStale && !providers.isFetching) void providers.refetch();
    const anchor = await measureAnchor(anchorRef);
    if (!anchor) return;
    const listed = menuModels(models, selection.activeModelId);
    const entries: MenuEntry[] = [
      ...(shown.provider ? [{ kind: "heading" as const, label: providerName(shown.provider) }] : []),
      ...(listed.length
        ? modelEntries(shown.provider, listed)
        : shown.provider
          ? [{ label: entry.isLoading ? "正在加载模型…" : "没有可用的模型", disabled: true, onSelect: () => {} }]
          : []),
    ];
    entries.push({ kind: "separator" });
    if (selection.thinkingOptions.length) entries.push({ label: "思考强度", icon: "Brain", trailing: `${selection.thinkingLabel ?? ""} ›`, onSelect: () => void openThinking() });
    if (others.length) entries.push({ label: "换提供商", icon: "ArrowLeftRight", trailing: `${others.length} 个可选 ›`, onSelect: () => void openProviders() });
    if (choice) entries.push({ label: agent ? `取消切换，继续用 ${providerName(running.provider)}` : "恢复 Bot 默认模型", icon: "Undo2", onSelect: () => setModelChoice(choiceKey, null) });
    const isDefault = shown.provider === bot.provider && selection.activeModelId === (bot.model ?? defaultModelId(models)) && (bot.thinkingOptionId === null || selection.thinkingId === bot.thinkingOptionId);
    if (onSetDefault && selection.activeModelId && !isDefault) {
      entries.push({
        label: "设为这个 Bot 的默认模型",
        icon: "Pin",
        onSelect: () => {
          onSetDefault({
            provider: shown.provider,
            model: selection.activeModelId,
            thinkingOptionId: selection.thinkingId,
            modeId: modeOn(shown.provider, { provider: bot.provider, model: bot.model, thinkingOptionId: null, modeId: bot.modeId }),
          });
          toast.show(`${bot.name} 以后新开的对话默认用 ${name}`, { variant: "success" });
        },
      });
    }
    entries.push({ label: "管理模型提供商", icon: "Settings", onSelect: () => void openProviderSettings(host.label, toast) });
    menu.open({ anchor, align: "start", width: 260, title: "模型", entries });
  };

  if (agent && host.api && !handle) return null;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`模型：${label}`}
      {...tooltip("模型")}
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

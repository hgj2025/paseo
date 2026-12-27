import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { useToast } from "@getpaseo/plugin/client/ui";
import { applyDefaults, DEFAULT_BOT_DEFAULTS, type Bot, type BotSettingsValues } from "../shared/bot";
import { addImportedBots } from "../shared/library";
import { importTeamRpc } from "../shared/rpc";
import { botFromPreset, newBot } from "../shared/templates";
import { NewBotDialog } from "./BotDialogs";
import { useBotHost, useProviders, type LocalHost } from "./data";
import { confirmDialog } from "./native";
import type { SectionId } from "./panel/BotPanel";

/** The New bot dialog with everything it saves. It stays where it was opened until a bot exists. */
export function NewBotFlow({ colors, values, commit, localHost, onClose, onCreated }: {
  colors: PluginTheme["colors"];
  values: BotSettingsValues;
  commit(mutate: (values: BotSettingsValues) => BotSettingsValues): Promise<boolean>;
  localHost: LocalHost;
  onClose(): void;
  /** Runs once the bot is saved, with the settings page to start on. */
  onCreated(bot: Bot, section: SectionId): void;
}) {
  const toast = useToast();
  const importTeam = useRpc(importTeamRpc);
  const providers = useProviders(useBotHost(null, localHost));
  const defaultProvider = () => {
    const ready = (providers.data ?? []).filter((entry) => entry.status === "ready");
    return (ready.find((entry) => entry.provider === "claude") ?? ready[0])?.provider ?? "";
  };
  return (
    <NewBotDialog
      colors={colors}
      onClose={onClose}
      presets={values.presets ?? []}
      defaults={values.defaults ?? DEFAULT_BOT_DEFAULTS}
      localHost={localHost}
      onDefaultsChange={(patch) => { void commit((current) => ({ ...current, defaults: { ...(current.defaults ?? DEFAULT_BOT_DEFAULTS), ...patch } })); }}
      onDeletePreset={async (preset) => {
        if (await confirmDialog({ title: "删除预设", message: `删除预设「${preset.name}」？用它创建的 Bot 会保留。`, confirmLabel: "删除", destructive: true })) {
          await commit((current) => ({ ...current, presets: (current.presets ?? []).filter((entry) => entry.id !== preset.id) }));
        }
      }}
      onCreate={(start, defaults) => {
        onClose();
        const base = start?.preset ? botFromPreset(defaultProvider(), start.preset) : newBot(defaultProvider(), start?.template);
        const bot = applyDefaults(base, defaults, defaultProvider());
        const section: SectionId = start && start.template?.id !== "project-lead" ? "overview" : "workspace";
        void commit((current) => ({ ...current, bots: [...current.bots, bot] })).then((saved) => saved && onCreated(bot, section));
      }}
      onImport={async (json) => {
        const { bots, teams } = await importTeam({ json });
        onClose();
        const saved = await commit((current) => addImportedBots(current, bots, teams));
        const first = bots[0]?.bot;
        if (!saved || !first) return;
        onCreated(first, "overview");
        if (bots.length > 1) toast.show(`已添加 ${bots.length} 个 Bot`, { variant: "success" });
      }}
    />
  );
}

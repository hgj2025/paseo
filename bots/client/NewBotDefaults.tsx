import { SettingsCard, SettingsSection, SettingsSelect } from "@getpaseo/plugin/client/ui";
import type { ReactNode } from "react";
import type { BotDefaults } from "../shared/bot";
import { useBotHost, useProviders } from "./data";

export function NewBotDefaults({ localHost, defaults, onChange, trailing }: { localHost: { id: string; label: string }; defaults: BotDefaults; onChange(patch: Partial<BotDefaults>): void; trailing?: ReactNode }) {
  const providers = useProviders(useBotHost(null, localHost));
  const provider = providers.data?.find((entry) => entry.provider === defaults.provider);
  const models = (provider?.models ?? []).filter((model) => model.isSelectable !== false);
  const thinking = (models.find((model) => model.id === defaults.model) ?? models.find((model) => model.isDefault))?.thinkingOptions ?? [];
  return (
    <SettingsSection title="新 Bot 的默认配置" trailing={trailing} info="新 Bot 默认用的智能体，之后可在每个 Bot 的模型和权限里单独改。">
      <SettingsCard>
        <SettingsSelect
          label="提供商"
          hint={defaults.provider ? undefined : "优先用 Claude，不可用时用第一个就绪的提供商"}
          value={defaults.provider}
          options={[{ label: "自动", value: "" }, ...(providers.data ?? []).map((entry) => ({ label: (entry.label ?? entry.provider) + (entry.status === "ready" ? "" : ` (${entry.status})`), value: entry.provider }))]}
          onValueChange={(value) => onChange({ provider: value, model: null, modeId: null, thinkingOptionId: null })}
        />
        {provider ? (
          <>
            <SettingsSelect label="模型" value={defaults.model ?? ""} options={[{ label: "默认", value: "" }, ...models.map((entry) => ({ label: entry.label, value: entry.id }))]} onValueChange={(value) => onChange({ model: value || null, thinkingOptionId: null })} />
            <SettingsSelect label="权限模式" value={defaults.modeId ?? ""} options={[{ label: "默认", value: "" }, ...(provider.modes ?? []).map((mode) => ({ label: mode.label, value: mode.id }))]} onValueChange={(value) => onChange({ modeId: value || null })} />
            {thinking.length ? <SettingsSelect label="思考强度" value={defaults.thinkingOptionId ?? ""} options={[{ label: "默认", value: "" }, ...thinking.map((option) => ({ label: option.label, value: option.id }))]} onValueChange={(value) => onChange({ thinkingOptionId: value || null })} /> : null}
          </>
        ) : null}
        <SettingsSelect
          label="联系其他 Bot"
          value={defaults.contactBots}
          options={[
            { label: "先问我", value: "ask" },
            { label: "允许", value: "allow" },
            { label: "关闭", value: "off" },
          ]}
          onValueChange={(contactBots) => onChange({ contactBots })}
        />
      </SettingsCard>
    </SettingsSection>
  );
}

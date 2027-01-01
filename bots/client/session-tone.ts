import type { PluginTheme } from "@getpaseo/plugin";
import type { SessionTone } from "../shared/sidebar-hub";

/** Theme colours a host may pass beyond the plugin theme. */
export type ToneColors = PluginTheme["colors"] & { warning?: string; destructive?: string; success?: string };

export type TonePalette = Record<SessionTone, string>;

/** The session status colours the sidebar and the 子会话 list both paint with. */
export function tonePalette(colors: ToneColors): TonePalette {
  return {
    warning: colors.warning ?? "#f59e0b",
    danger: colors.destructive ?? "#ef4444",
    success: colors.success ?? "#22c55e",
    muted: colors.foregroundMuted,
  };
}

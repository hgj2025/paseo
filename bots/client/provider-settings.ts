import { openExternalUrl } from "@getpaseo/plugin/client";
import type { useToast } from "@getpaseo/plugin/client/ui";
import { errorText } from "./native";

/**
 * Opens Paseo's host settings, where providers are added, signed in and switched on.
 * Paseo's links reach the list of hosts but not one host's providers, so the toast says the last step.
 */
export async function openProviderSettings(hostLabel: string, toast: ReturnType<typeof useToast>): Promise<void> {
  try {
    await openExternalUrl("paseo://settings/hosts");
    toast.show(`选择主机「${hostLabel}」，再点「提供商」`, { variant: "info" });
  } catch (error) {
    toast.error(errorText(error));
  }
}

import type { ProviderSnapshotEntry } from "@getpaseo/protocol/agent-types";
import {
  resolveSubmissionReadiness,
  type ProviderSelectorProvider,
} from "@/provider-selection/provider-selection";
import type { WorkspaceDraftTabSetup } from "@/workspace-tabs/model";

export const PREFERRED_NEW_CONVERSATION_DEFAULT = {
  provider: "antigravity",
  modelId: "gemini-4-neon",
} as const;

export type TeamDraftSelectionDecision =
  | { kind: "wait" }
  | { kind: "ready" }
  | { kind: "select"; provider: string; modelId: string };

export interface WorkspaceDraftAutoSubmitConfig {
  provider: string;
  model: string | null;
}

export function shouldAllowEmptyDraftText(input: {
  allowsEmptyAutoSubmit: boolean;
  attachments: readonly unknown[];
}): boolean {
  return input.allowsEmptyAutoSubmit || input.attachments.length > 0;
}

export function validateDraftSubmission(input: {
  text: string;
  allowsEmptyAutoSubmit: boolean;
  composerState: {
    providerDefinitions: unknown[];
    selectedProvider: string | null;
    isModelLoading: boolean;
    effectiveModelId: string | null;
    availableModels: unknown[];
  };
  autoSubmitConfig: WorkspaceDraftAutoSubmitConfig | null;
  workspaceDirectory: string | null;
  isConnected: boolean;
}): string | null {
  const {
    text,
    allowsEmptyAutoSubmit,
    composerState,
    autoSubmitConfig,
    workspaceDirectory,
    isConnected,
  } = input;
  const readiness = resolveSubmissionReadiness({
    text,
    allowsEmptyAutoSubmit,
    providerCount: composerState.providerDefinitions.length,
    selection: {
      provider: composerState.selectedProvider,
      modelId: composerState.effectiveModelId ?? "",
      availableModels: composerState.availableModels,
      isModelLoading: composerState.isModelLoading,
    },
    autoSubmitConfig,
    workspaceDirectory,
    isConnected,
  });
  return readiness.ok ? null : (readiness.reason ?? null);
}

export function canAutoCreateTeamDraft(input: {
  hydrated: boolean;
  loading: boolean;
  provider: string | null;
  providers: readonly { id: string }[];
}): boolean {
  return (
    input.hydrated && !input.loading && input.providers.some((entry) => entry.id === input.provider)
  );
}

function resolvePreferredTeamDraftSelection(input: {
  selectedProvider: string | null;
  effectiveModelId: string | null;
  providers: readonly ProviderSelectorProvider[];
  entryByProvider: ReadonlyMap<
    string,
    Pick<ProviderSnapshotEntry, "provider" | "enabled" | "status">
  >;
  isProviderReady: (providerId: string) => boolean;
}): TeamDraftSelectionDecision | null {
  const preferredId = PREFERRED_NEW_CONVERSATION_DEFAULT.provider;
  const preferredEntry = input.entryByProvider.get(preferredId);
  if (preferredEntry?.enabled && preferredEntry.status === "loading") {
    return { kind: "wait" };
  }
  const preferredProvider = input.providers.find((provider) => provider.id === preferredId);
  if (preferredProvider?.modelSelection.kind === "loading") {
    return { kind: "wait" };
  }
  if (
    preferredProvider?.modelSelection.kind !== "models" ||
    !input.isProviderReady(preferredProvider.id)
  ) {
    return null;
  }
  const preferredModel = preferredProvider.modelSelection.rows.find(
    (row) => row.modelId === PREFERRED_NEW_CONVERSATION_DEFAULT.modelId,
  );
  if (!preferredModel) {
    return null;
  }
  if (
    input.selectedProvider === preferredProvider.id &&
    input.effectiveModelId === preferredModel.modelId
  ) {
    return { kind: "ready" };
  }
  return {
    kind: "select",
    provider: preferredProvider.id,
    modelId: preferredModel.modelId,
  };
}

export function resolveTeamDraftSelection(input: {
  hydrated: boolean;
  loading: boolean;
  selectedProvider: string | null;
  effectiveModelId: string | null;
  providers: readonly ProviderSelectorProvider[];
  providerEntries?: readonly Pick<ProviderSnapshotEntry, "provider" | "enabled" | "status">[];
  hasExplicitSetup?: boolean;
}): TeamDraftSelectionDecision {
  if (!input.hydrated || input.loading) {
    return { kind: "wait" };
  }

  const entryByProvider = new Map(
    (input.providerEntries ?? []).map((entry) => [entry.provider, entry]),
  );
  const isProviderReady = (providerId: string): boolean => {
    const entry = entryByProvider.get(providerId);
    return !entry || entry.status === "ready";
  };

  if (!input.hasExplicitSetup) {
    const preferred = resolvePreferredTeamDraftSelection({
      selectedProvider: input.selectedProvider,
      effectiveModelId: input.effectiveModelId,
      providers: input.providers,
      entryByProvider,
      isProviderReady,
    });
    if (preferred) {
      return preferred;
    }
  }

  const available = input.providers.filter(
    (provider) =>
      provider.modelSelection.kind === "models" &&
      provider.modelSelection.rows.length > 0 &&
      isProviderReady(provider.id),
  );
  const selected = available.find((provider) => provider.id === input.selectedProvider);
  if (selected && input.effectiveModelId) {
    return { kind: "ready" };
  }
  const provider = selected ?? available[0];
  if (provider?.modelSelection.kind !== "models") {
    return { kind: "wait" };
  }
  const rows = provider.modelSelection.rows;
  const model = rows.find((row) => row.isDefault) ?? rows[0];
  if (!model) {
    return { kind: "wait" };
  }
  return { kind: "select", provider: provider.id, modelId: model.modelId };
}

export function resolveDraftWorkingDirectory(input: {
  workspaceDirectory: string | null;
  initialSetup: WorkspaceDraftTabSetup | null;
}): string | null {
  if (input.initialSetup) {
    return input.initialSetup.cwd;
  }
  return input.workspaceDirectory;
}

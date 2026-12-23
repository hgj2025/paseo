import { describe, expect, test } from "vitest";

import {
  canAutoCreateTeamDraft,
  PREFERRED_NEW_CONVERSATION_DEFAULT,
  resolveTeamDraftSelection,
  shouldAllowEmptyDraftText,
  validateDraftSubmission,
} from "./workspace-tab-core";
import type { ProviderSelectorProvider } from "@/provider-selection/provider-selection";

const baseComposerState = {
  providerDefinitions: [{ id: "codewhale" }],
  selectedProvider: "codewhale",
  isModelLoading: false,
  effectiveModelId: "",
  availableModels: [],
};

function validate(overrides = {}) {
  return validateDraftSubmission({
    text: "hello",
    allowsEmptyAutoSubmit: false,
    composerState: baseComposerState,
    autoSubmitConfig: null,
    workspaceDirectory: "/tmp/project",
    isConnected: true,
    ...overrides,
  });
}

describe("workspace draft agent model validation", () => {
  test("reports an offline host before an absent catalog or pending model defaults", () => {
    expect(
      validate({
        isConnected: false,
        composerState: {
          ...baseComposerState,
          providerDefinitions: [],
          selectedProvider: null,
          isModelLoading: true,
        },
      }),
    ).toBe("Host is not connected");
  });

  test("allows a ready provider with no models to submit without a selected model", () => {
    expect(validate({})).toBeNull();
  });

  test("keeps waiting while model defaults are loading", () => {
    expect(
      validate({
        composerState: {
          ...baseComposerState,
          isModelLoading: true,
        },
      }),
    ).toBe("Model defaults are still loading");
  });

  test("still requires a selected model when the provider exposes models", () => {
    expect(
      validate({
        composerState: {
          ...baseComposerState,
          availableModels: [{ id: "deepseek/deepseek-v4-pro" }],
        },
      }),
    ).toBe("No model is available for the selected provider");
  });
});

describe("workspace draft empty text readiness", () => {
  test("allows attachment-only retries after a fork draft create fails", () => {
    expect(
      shouldAllowEmptyDraftText({
        allowsEmptyAutoSubmit: false,
        attachments: [{ kind: "chat_history" }],
      }),
    ).toBe(true);
  });

  test("still rejects empty drafts with no auto-submit and no attachments", () => {
    expect(
      shouldAllowEmptyDraftText({
        allowsEmptyAutoSubmit: false,
        attachments: [],
      }),
    ).toBe(false);
  });
});

describe("team draft host readiness", () => {
  test("does not create with the old host's provider while resolving devbox", () => {
    expect(
      canAutoCreateTeamDraft({
        hydrated: true,
        loading: false,
        provider: "opencode",
        providers: [{ id: "claude" }],
      }),
    ).toBe(false);
    expect(
      canAutoCreateTeamDraft({
        hydrated: true,
        loading: true,
        provider: "claude",
        providers: [{ id: "claude" }],
      }),
    ).toBe(false);
    expect(
      canAutoCreateTeamDraft({
        hydrated: false,
        loading: false,
        provider: "claude",
        providers: [{ id: "claude" }],
      }),
    ).toBe(false);
    expect(
      canAutoCreateTeamDraft({
        hydrated: true,
        loading: false,
        provider: "claude",
        providers: [{ id: "claude" }],
      }),
    ).toBe(true);
  });
});

function makeProvider(
  id: string,
  models: Array<{ id: string; isDefault?: boolean }>,
): ProviderSelectorProvider {
  return {
    id,
    label: id,
    modelSelection: {
      kind: "models",
      rows: models.map((model) => ({
        favoriteKey: `${id}:${model.id}`,
        provider: id,
        providerLabel: id,
        modelId: model.id,
        modelLabel: model.id,
        isDefault: model.isDefault,
      })),
    },
  };
}

describe("resolveTeamDraftSelection", () => {
  const codexProvider = makeProvider("codex", [{ id: "gpt-6.1-sol", isDefault: true }]);
  const antigravityProvider = makeProvider("antigravity", [
    { id: "gemini-4-neon", isDefault: true },
    { id: "gemini-4-carbon", isDefault: false },
  ]);

  test("prefers antigravity gemini-4-neon over a previously selected codex provider", () => {
    expect(
      resolveTeamDraftSelection({
        hydrated: true,
        loading: false,
        selectedProvider: "codex",
        effectiveModelId: "gpt-6.1-sol",
        providers: [codexProvider, antigravityProvider],
        providerEntries: [
          { provider: "codex", enabled: true, status: "ready" },
          { provider: "antigravity", enabled: true, status: "ready" },
        ],
      }),
    ).toEqual({
      kind: "select",
      provider: PREFERRED_NEW_CONVERSATION_DEFAULT.provider,
      modelId: PREFERRED_NEW_CONVERSATION_DEFAULT.modelId,
    });
  });

  test("switches to gemini-4-neon when antigravity is selected with another model", () => {
    expect(
      resolveTeamDraftSelection({
        hydrated: true,
        loading: false,
        selectedProvider: "antigravity",
        effectiveModelId: "gemini-4-carbon",
        providers: [codexProvider, antigravityProvider],
        providerEntries: [
          { provider: "codex", enabled: true, status: "ready" },
          { provider: "antigravity", enabled: true, status: "ready" },
        ],
      }),
    ).toEqual({
      kind: "select",
      provider: "antigravity",
      modelId: "gemini-4-neon",
    });
  });

  test("reports ready once antigravity gemini-4-neon is selected", () => {
    expect(
      resolveTeamDraftSelection({
        hydrated: true,
        loading: false,
        selectedProvider: "antigravity",
        effectiveModelId: "gemini-4-neon",
        providers: [codexProvider, antigravityProvider],
        providerEntries: [
          { provider: "codex", enabled: true, status: "ready" },
          { provider: "antigravity", enabled: true, status: "ready" },
        ],
      }),
    ).toEqual({ kind: "ready" });
  });

  test("waits while antigravity is still loading instead of falling back to codex", () => {
    expect(
      resolveTeamDraftSelection({
        hydrated: true,
        loading: false,
        selectedProvider: "codex",
        effectiveModelId: "gpt-6.1-sol",
        providers: [
          codexProvider,
          { id: "antigravity", label: "Antigravity", modelSelection: { kind: "loading" } },
        ],
        providerEntries: [
          { provider: "codex", enabled: true, status: "ready" },
          { provider: "antigravity", enabled: true, status: "loading" },
        ],
      }),
    ).toEqual({ kind: "wait" });
  });

  test("falls back to available host providers when antigravity is unavailable or errored", () => {
    expect(
      resolveTeamDraftSelection({
        hydrated: true,
        loading: false,
        selectedProvider: null,
        effectiveModelId: "",
        providers: [codexProvider],
        providerEntries: [
          { provider: "codex", enabled: true, status: "ready" },
          { provider: "antigravity", enabled: false, status: "unavailable" },
        ],
      }),
    ).toEqual({
      kind: "select",
      provider: "codex",
      modelId: "gpt-6.1-sol",
    });

    expect(
      resolveTeamDraftSelection({
        hydrated: true,
        loading: false,
        selectedProvider: "codex",
        effectiveModelId: "gpt-6.1-sol",
        providers: [
          codexProvider,
          {
            id: "antigravity",
            label: "Antigravity",
            modelSelection: { kind: "error", message: "probe failed" },
          },
        ],
        providerEntries: [
          { provider: "codex", enabled: true, status: "ready" },
          { provider: "antigravity", enabled: true, status: "error" },
        ],
      }),
    ).toEqual({ kind: "ready" });
  });

  test("preserves explicit draft setup such as fork or cross-host template", () => {
    expect(
      resolveTeamDraftSelection({
        hydrated: true,
        loading: false,
        selectedProvider: "codex",
        effectiveModelId: "gpt-6.1-sol",
        providers: [codexProvider, antigravityProvider],
        providerEntries: [
          { provider: "codex", enabled: true, status: "ready" },
          { provider: "antigravity", enabled: true, status: "ready" },
        ],
        hasExplicitSetup: true,
      }),
    ).toEqual({ kind: "ready" });
  });

  test("waits while draft hydration or form model loading is in progress", () => {
    expect(
      resolveTeamDraftSelection({
        hydrated: false,
        loading: false,
        selectedProvider: "antigravity",
        effectiveModelId: "gemini-4-neon",
        providers: [antigravityProvider],
      }),
    ).toEqual({ kind: "wait" });

    expect(
      resolveTeamDraftSelection({
        hydrated: true,
        loading: true,
        selectedProvider: "antigravity",
        effectiveModelId: "gemini-4-neon",
        providers: [antigravityProvider],
      }),
    ).toEqual({ kind: "wait" });
  });
});

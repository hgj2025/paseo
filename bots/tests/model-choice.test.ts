import { describe, expect, it } from "vitest";
import { getModelChoice, setModelChoice, settleModelChoice } from "../client/chat/composer/model-choice";
import { modeForProvider } from "../shared/model-choice";

const claude = {
  defaultModeId: "auto",
  modes: [
    { id: "plan", colorTier: "planning" },
    { id: "default", colorTier: "safe" },
    { id: "acceptEdits", colorTier: "moderate" },
    { id: "auto", colorTier: "moderate" },
    { id: "bypassPermissions", colorTier: "dangerous", isUnattended: true },
  ],
};
const codex = {
  defaultModeId: "auto-review",
  modes: [
    { id: "auto", colorTier: "moderate" },
    { id: "auto-review", colorTier: "moderate" },
    { id: "full-access", colorTier: "dangerous", isUnattended: true },
  ],
};
/** Approves everything unless told otherwise, and says little about its modes. */
const open = { defaultModeId: "full-access", modes: [{ id: "default" }, { id: "accept-edits" }, { id: "auto" }, { id: "full-access", colorTier: "dangerous" }] };

describe("permission mode on another provider", () => {
  it("never does more without asking than the current mode", () => {
    expect(modeForProvider("default", claude, open)).toBe("default");
    expect(modeForProvider("auto", claude, open)).toBe("accept-edits");
    expect(modeForProvider("bypassPermissions", claude, open)).toBe("full-access");
  });

  it("goes by what a mode does, since the same id differs between providers", () => {
    expect(modeForProvider("auto", codex, claude)).toBe("auto");
    expect(modeForProvider("default", claude, codex)).toBe("auto");
    expect(modeForProvider("auto", claude, codex)).toBe("auto-review");
    expect(modeForProvider("auto-review", codex, claude)).toBe("auto");
  });

  it("keeps the mode where both have it, and falls back to the most careful one", () => {
    expect(modeForProvider("acceptEdits", claude, claude)).toBe("acceptEdits");
    expect(modeForProvider("plan", claude, codex)).toBe("auto");
    expect(modeForProvider("unknown", claude, open)).toBe("default");
  });

  it("starts from the provider's own mode when none is set, and leaves a provider without modes alone", () => {
    expect(modeForProvider(null, claude, codex)).toBe("auto-review");
    expect(modeForProvider("auto", claude, { modes: [] })).toBeNull();
    expect(modeForProvider("auto", claude, null)).toBeNull();
  });
});

describe("model picked for the next message", () => {
  const first = { provider: "codex", model: "a", thinkingOptionId: null, modeId: null };

  it("is dropped once sent, but a newer pick made meanwhile stays", () => {
    setModelChoice("chat", first);
    settleModelChoice("chat", first);
    expect(getModelChoice("chat")).toBeNull();
    setModelChoice("chat", first);
    const second = { ...first, model: "b" };
    setModelChoice("chat", second);
    settleModelChoice("chat", first);
    expect(getModelChoice("chat")).toBe(second);
    setModelChoice("chat", null);
  });
});

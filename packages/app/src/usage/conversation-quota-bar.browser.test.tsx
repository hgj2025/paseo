import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { within } from "@testing-library/dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { i18n } from "@/i18n/i18next";
import type { AgentUsageView } from "./model";
import { ConversationQuotaBar } from "./conversation-quota-bar";

const state = vi.hoisted(() => ({ view: { kind: "none" } as AgentUsageView, usage: vi.fn() }));
vi.mock("./queries", () => ({
  useAgentUsage: (...args: unknown[]) => {
    state.usage(...args);
    return state.view;
  },
}));
vi.mock("./agent-usage", () => ({ AgentUsage: () => <div>Account usage details</div> }));
vi.mock("react-native-unistyles", async (importOriginal) => {
  const original = await importOriginal<typeof import("react-native-unistyles")>();
  return {
    ...original,
    withUnistyles: (Component: React.ComponentType<Record<string, unknown>>) =>
      function Styled({ uniProps, ...props }: Record<string, unknown>) {
        const mapped =
          typeof uniProps === "function" ? uniProps(original.useUnistyles().theme) : {};
        return React.createElement(Component, { ...props, ...mapped });
      },
  };
});

let root: Root;
let container: HTMLDivElement;
beforeEach(async () => {
  vi.stubGlobal("React", React);
  await i18n.changeLanguage("zh-CN");
  container = document.createElement("div");
  container.style.cssText = "width:620px;padding:16px;background:#262624;color:white";
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  state.usage.mockClear();
});

it("renders 5H and 7D status bar gauges, other AsterGate accounts, and opens details on click", async () => {
  state.view = {
    kind: "ready",
    reports: [
      {
        id: "claude:alpha",
        sourceId: "claude",
        sourceLabel: "Claude",
        account: { label: "主号" },
        fetchedAt: new Date().toISOString(),
        report: {
          status: "available",
          planLabel: "Ultra",
          windows: [
            {
              id: "five_hour",
              label: "Session",
              shortLabel: "5h",
              usedPct: 72,
              resetsAt: new Date(Date.now() + 38 * 60_000).toISOString(),
            },
            {
              id: "weekly",
              label: "Weekly",
              shortLabel: "7d",
              usedPct: 41,
              resetsAt: new Date(Date.now() + 48 * 3600_000).toISOString(),
            },
          ],
          details: [{ id: "astergate_current", label: "Session", value: "Current" }],
        },
      },
      {
        id: "claude:beta",
        sourceId: "claude",
        sourceLabel: "Claude",
        account: { label: "备号" },
        fetchedAt: new Date().toISOString(),
        report: {
          status: "available",
          planLabel: "Max",
          windows: [
            {
              id: "weekly",
              label: "Weekly",
              shortLabel: "7d",
              usedPct: 88,
              resetsAt: new Date(Date.now() + 24 * 3600_000).toISOString(),
            },
          ],
        },
      },
    ],
  };

  act(() =>
    root.render(
      <ConversationQuotaBar serverId="devbox" agentId="captain" model="claude-opus-4-6" />,
    ),
  );

  expect(container.textContent).toContain("▶ 主号");
  expect(container.textContent).toContain("5H");
  expect(container.textContent).toContain("72%");
  expect(container.textContent).toContain("7D");
  expect(container.textContent).toContain("41%");
  expect(container.textContent).toContain("重置");
  expect(container.textContent).toContain("备号");
  expect(container.textContent).toContain("88%");
  expect(state.usage).toHaveBeenCalledWith("devbox", "captain", { active: true, poll: true });

  act(() => {
    within(container).getByRole("button").click();
  });
  expect(document.body.textContent).toContain("Account usage details");
});

it("shows an unavailable state rather than a misleading zero", () => {
  state.view = { kind: "error", message: "offline" };
  act(() => root.render(<ConversationQuotaBar serverId="home" agentId="other" />));
  expect(container.textContent).toContain("额度暂不可用");
  expect(container.textContent).not.toContain("0%");
});

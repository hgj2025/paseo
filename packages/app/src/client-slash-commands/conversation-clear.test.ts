import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@react-native-async-storage/async-storage", () => ({
  default: {
    getItem: vi.fn(async () => null),
    setItem: vi.fn(async () => undefined),
    removeItem: vi.fn(async () => undefined),
  },
}));

import type { TeamAction, WorkspaceTeam } from "@getpaseo/protocol/workspace-team";
import { activeConversation } from "@/stores/conversation-layout";
import {
  collectAllPanes,
  collectAllTabs,
  useWorkspaceLayoutStore,
} from "@/stores/workspace-layout-store";
import { clearConversationPane } from "./conversation-clear";

const key = "host:workspace";
const ownerScope = { serverId: "host", workspaceId: "workspace" };
const setup = {
  provider: "claude",
  cwd: "/repo",
  modeId: null,
  model: "opus",
  thinkingOptionId: null,
  providerOptions: {},
};

beforeEach(() => {
  useWorkspaceLayoutStore.setState({
    layoutByWorkspace: {},
    conversationsByWorkspace: {},
    activeConversationByWorkspace: {},
    explorerSidebarPaneIdByWorkspace: {},
    sidePaneIdByWorkspace: {},
    splitSizesByWorkspace: {},
  });
});

function startConversationWithMember() {
  const store = useWorkspaceLayoutStore;
  const rootTabId = store.getState().newConversation(key, { kind: "agent", agentId: "captain" });
  const conversationId = store.getState().activeConversationByWorkspace[key]!;
  const memberPaneId = store.getState().addConversationMember(key)!;
  const draftTabId = collectAllPanes(store.getState().layoutByWorkspace[key]!.root).find(
    (pane) => pane.id === memberPaneId,
  )!.focusedTabId!;
  const memberTabId = store
    .getState()
    .replaceTab(key, draftTabId, { kind: "agent", agentId: "worker" })!;
  const member = {
    id: "00000000-0000-4000-8000-000000000001",
    alias: "worker",
    serverId: "host",
    workspaceId: "workspace",
    agentId: "worker",
    provider: "claude",
    role: "",
    skills: [],
    paneId: memberPaneId,
  };
  const team: WorkspaceTeam = {
    version: 1,
    workspaceId: "workspace",
    sessionId: conversationId,
    status: "active",
    revision: 2,
    captainId: "captain",
    members: [member],
    tasks: [],
  };
  return { rootTabId, conversationId, memberPaneId, memberTabId, member, team };
}

describe("clearConversationPane", () => {
  it("leaves the plain tab flow to the caller without an active conversation", async () => {
    await expect(
      clearConversationPane({
        ownerKey: key,
        ownerScope,
        scope: ownerScope,
        tabId: "tab",
        agentId: "agent",
        setup,
        team: null,
      }),
    ).resolves.toBe(false);
  });

  it("starts a new conversation from Captain and keeps the old one intact", async () => {
    const { rootTabId, conversationId, team } = startConversationWithMember();
    const execute = vi.fn(async () => team);

    await expect(
      clearConversationPane({
        ownerKey: key,
        ownerScope,
        scope: ownerScope,
        tabId: rootTabId,
        agentId: "captain",
        setup,
        team: { team, execute },
      }),
    ).resolves.toBe(true);

    const state = useWorkspaceLayoutStore.getState();
    const next = activeConversation(state, key)!;
    expect(next.id).not.toBe(conversationId);
    expect(
      collectAllTabs(state.layoutByWorkspace[key]!.root).find((t) => t.tabId === next.rootTabId)
        ?.target,
    ).toMatchObject({ kind: "draft", setup });
    const previous = state.conversationsByWorkspace[key]![conversationId]!;
    expect(previous.endedAt).toBeUndefined();
    expect(collectAllTabs(previous.layout.root).map((t) => t.target)).toContainEqual({
      kind: "agent",
      agentId: "captain",
    });
    expect(execute).not.toHaveBeenCalled();
  });

  it("removes a member and opens a fresh draft in the same pane", async () => {
    const { conversationId, memberPaneId, memberTabId, member, team } =
      startConversationWithMember();
    const execute = vi.fn(
      async (_action: TeamAction): Promise<WorkspaceTeam> => ({
        ...team,
        revision: 3,
        members: [],
        retiredMembers: [member],
      }),
    );

    await expect(
      clearConversationPane({
        ownerKey: key,
        ownerScope,
        scope: ownerScope,
        tabId: memberTabId,
        agentId: "worker",
        setup,
        team: { team, execute },
      }),
    ).resolves.toBe(true);

    expect(execute).toHaveBeenCalledWith({ kind: "remove", memberId: member.id, revision: 2 });
    const state = useWorkspaceLayoutStore.getState();
    expect(state.activeConversationByWorkspace[key]).toBe(conversationId);
    const pane = collectAllPanes(state.layoutByWorkspace[key]!.root).find(
      (p) => p.id === memberPaneId,
    )!;
    const tab = collectAllTabs(state.layoutByWorkspace[key]!.root).find(
      (t) => t.tabId === pane.focusedTabId,
    );
    expect(tab?.target).toMatchObject({
      kind: "scoped",
      ...ownerScope,
      target: { kind: "draft", setup },
    });
  });
});

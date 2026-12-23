import type { TeamAction, WorkspaceTeam } from "@getpaseo/protocol/workspace-team";
import { activeConversation } from "@/stores/conversation-layout";
import { generateDraftId } from "@/stores/draft-keys";
import { findPaneContainingTab, useWorkspaceLayoutStore } from "@/stores/workspace-layout-store";
import { scopeWorkspaceTabTarget } from "@/workspace-tabs/scope";
import type {
  WorkspaceDraftTabSetup,
  WorkspaceScope,
  WorkspaceTabTarget,
} from "@/workspace-tabs/model";

export interface ConversationClearInput {
  ownerKey: string;
  ownerScope: WorkspaceScope;
  /** The scope the agent runs in, which can differ from the owner for a switched runner. */
  scope: WorkspaceScope;
  tabId: string;
  agentId: string;
  setup: WorkspaceDraftTabSetup;
  team: {
    team: WorkspaceTeam | null;
    execute(action: TeamAction): Promise<WorkspaceTeam>;
  } | null;
}

/**
 * Conversation panes stay bound to their agent, so `/clear` cannot retarget the tab in place.
 * Captain starts a new conversation and leaves the current one intact in the conversation list;
 * a member is removed through the team and its pane receives a fresh draft.
 * Returns false when no conversation is active, leaving the plain tab flow to the caller.
 */
export async function clearConversationPane(input: ConversationClearInput): Promise<boolean> {
  const state = useWorkspaceLayoutStore.getState();
  const conversation = activeConversation(state, input.ownerKey);
  if (!conversation) return false;
  if (conversation.endedAt) throw new Error("This conversation has ended.");

  if (conversation.rootTabId === input.tabId) {
    const draft: WorkspaceTabTarget = {
      kind: "draft",
      draftId: generateDraftId(),
      setup: input.setup,
    };
    const sameScope =
      input.scope.serverId === input.ownerScope.serverId &&
      input.scope.workspaceId === input.ownerScope.workspaceId;
    state.newConversation(
      input.ownerKey,
      sameScope ? draft : scopeWorkspaceTabTarget(draft, input.scope),
    );
    return true;
  }

  const team = input.team?.team;
  if (!input.team || !team) throw new Error("Team is not available yet. Try again.");
  const layout = state.layoutByWorkspace[input.ownerKey];
  const paneId = layout && findPaneContainingTab(layout.root, input.tabId)?.id;
  if (!paneId) throw new Error("Could not find this member's pane.");
  const member = team.members.find(
    (entry) =>
      (entry.serverId === input.scope.serverId && entry.agentId === input.agentId) ||
      (entry.execution?.serverId === input.scope.serverId &&
        entry.execution.agentId === input.agentId),
  );
  if (!member) throw new Error("This agent is not a member of the conversation.");
  const updated = await input.team.execute({
    kind: "remove",
    memberId: member.id,
    revision: team.revision,
  });
  const replacement = useWorkspaceLayoutStore
    .getState()
    .resetConversationMemberScope(input.ownerKey, updated, paneId, input.scope, input.setup);
  if (!replacement) throw new Error("Could not open a fresh session in this pane.");
  return true;
}

import { useMemo, useSyncExternalStore } from "react";
import { useAggregatedAgents } from "@/hooks/use-aggregated-agents";
import { getHostRuntimeStore, useHosts } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import { useSidebarViewStore } from "@/stores/sidebar-view-store";
import { buildHomeSessions } from "./model";
import { useConversationGroups } from "./use-conversation-groups";

/** Shared directory demand only; never acquire timeline demand for overview rows. */
export function useHomeOverview() {
  const directory = useAggregatedAgents({ includeArchived: false });
  const showBackground = useSidebarViewStore((state) => state.showBackground);
  const backgroundWorkspaceKeyList = useSessionStore((state) => {
    if (showBackground) return "[]";
    const keys: string[] = [];
    for (const [serverId, session] of Object.entries(state.sessions)) {
      for (const workspace of session.workspaces.values()) {
        if (workspace.background === true) {
          keys.push(JSON.stringify([serverId, workspace.id]));
        }
      }
    }
    keys.sort();
    return JSON.stringify(keys);
  });
  const backgroundWorkspaces = useMemo(
    () => new Set(JSON.parse(backgroundWorkspaceKeyList) as string[]),
    [backgroundWorkspaceKeyList],
  );
  const profiles = useHosts();
  const runtime = getHostRuntimeStore();
  // Subscribe to the values themselves: React Compiler can eliminate a version
  // used only as an invalidation token while memoizing imperative snapshot reads.
  const readFreshness = () =>
    JSON.stringify(
      profiles.map((profile) => {
        const snapshot = runtime.getSnapshot(profile.serverId);
        return [
          snapshot?.connectionStatus === "online",
          snapshot?.agentDirectoryStatus === "ready",
        ];
      }),
    );
  const freshness = useSyncExternalStore(
    (fn) => runtime.subscribeAll(fn),
    readFreshness,
    readFreshness,
  );
  const hosts = useMemo(() => {
    const states = JSON.parse(freshness) as [boolean, boolean][];
    return profiles.map((profile, index) => ({
      serverId: profile.serverId,
      label: profile.label || profile.serverId,
      connected: states[index]![0],
      fresh: states[index]![0] && states[index]![1],
    }));
  }, [profiles, freshness]);
  const groups = useConversationGroups(directory.agents, hosts);
  const sessions = useMemo(
    () => buildHomeSessions(directory.agents, hosts, groups, backgroundWorkspaces),
    [directory.agents, hosts, groups, backgroundWorkspaces],
  );
  const attentionCount = sessions.filter(
    (row) =>
      row.state !== "unknown" &&
      (row.agent.requiresAttention || row.state === "waiting" || row.state === "failed"),
  ).length;
  return { ...directory, hosts, groups, sessions, attentionCount };
}

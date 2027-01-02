import { getPaseoClient, usePaseo, useHosts, useRpc } from "@getpaseo/plugin/client";
import type { PaseoAgent, PaseoApi } from "./paseo";
import { useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useEffect, useMemo } from "react";
import { BOT_LABEL } from "../shared/bot";
import { paseoToolsState, type PaseoToolsConfig } from "../shared/paseo-tools";
import { allManagedSessionsRpc, managedSessionsRpc, type BotSummary, type ManagedSessionSummary } from "../shared/rpc";
import { listBotChats, type BotChat } from "./chat-directory";
import { observeChatActivity } from "./chat-activity";
import { ChatInvalidation, staleFor } from "./chat-invalidation";

export interface LocalHost {
  id: string;
  label: string;
}

export interface BotHost {
  api: PaseoApi | null;
  /** Stable key for queries; the local host uses its own id. */
  key: string;
  label: string;
  isLocal: boolean;
  online: boolean;
}

type HostSummaries = ReturnType<typeof useHosts>;

function resolveHost(hostId: string | null, local: LocalHost, localApi: PaseoApi, hosts: HostSummaries): BotHost {
  if (!hostId || hostId === local.id) {
    return { api: localApi, key: local.id, label: local.label, isLocal: true, online: true };
  }
  const summary = hosts.find((host) => host.serverId === hostId);
  const label = summary?.label ?? "Unknown host";
  if (summary?.status !== "online") return { api: null, key: hostId, label, isLocal: false, online: false };
  try {
    return { api: getPaseoClient(hostId), key: hostId, label, isLocal: false, online: true };
  } catch {
    return { api: null, key: hostId, label, isLocal: false, online: false };
  }
}

/** Resolves the host a bot runs on. `hostId === null` is the host that stores the bots. */
export function useBotHost(hostId: string | null, local: LocalHost): BotHost {
  const localApi = usePaseo();
  const hosts = useHosts();
  const summary = hostId ? hosts.find((host) => host.serverId === hostId) : undefined;
  const status = summary?.status;
  return useMemo(
    () => resolveHost(hostId, local, localApi, hosts),
    // Only the fields that change the result.
    [hostId, local.id, local.label, localApi, summary?.label, status],
  );
}

/** The same resolution outside render, e.g. for menu actions. */
export function useHostResolver(local: LocalHost): (hostId: string | null) => BotHost {
  const localApi = usePaseo();
  const hosts = useHosts();
  return (hostId) => resolveHost(hostId, local, localApi, hosts);
}

export function useProviders(host: BotHost) {
  return useQuery({
    queryKey: ["paseo-bots", "providers", host.key],
    enabled: !!host.api,
    staleTime: 60_000,
    queryFn: async () => {
      const snapshot = await host.api!.providers.snapshot();
      return snapshot.entries.filter((entry) => entry.enabled);
    },
  });
}

/** One provider's snapshot entry for a working directory, like Paseo's useProvidersSnapshot(serverId, { cwd }). */
export function useProviderEntry(host: BotHost, provider: string | null | undefined, cwd: string | null | undefined) {
  return useQuery({
    queryKey: ["paseo-bots", "provider-entry", host.key, provider ?? "", cwd ?? ""],
    enabled: !!host.api && !!provider,
    staleTime: 60_000,
    queryFn: async () => {
      const snapshot = await host.api!.providers.snapshot(cwd ? { cwd } : undefined);
      return snapshot.entries.find((entry) => entry.provider === provider) ?? null;
    },
  });
}

export function useAgentProfiles(host: BotHost) {
  return useQuery({
    queryKey: ["paseo-bots", "profiles", host.key],
    enabled: !!host.api,
    staleTime: 60_000,
    queryFn: async () => (await host.api!.config.get()).config.agentProfiles ?? [],
  });
}

export interface HostDirectoryOption {
  id: string;
  label: string;
  directory: string;
  kind: "project" | "workspace";
}

export function useHostWorkspaces(host: BotHost) {
  return useQuery({
    queryKey: ["paseo-bots", "workspaces", host.key],
    enabled: !!host.api,
    staleTime: 30_000,
    queryFn: async (): Promise<HostDirectoryOption[]> => {
      const result = await host.api!.workspaces.list();
      const byPath = new Map<string, HostDirectoryOption>();
      // Prefer clean project/repository roots first so multi-worktree repos show up cleanly.
      for (const workspace of result.entries) {
        const root = workspace.projectRootPath?.trim();
        if (root && !byPath.has(root)) {
          byPath.set(root, {
            id: `proj:${root}`,
            label: workspace.projectDisplayName || root.split("/").pop() || root,
            directory: root,
            kind: "project",
          });
        }
      }
      for (const workspace of result.entries) {
        const dir = (workspace.workspaceDirectory ?? workspace.projectRootPath)?.trim();
        if (dir && !byPath.has(dir)) {
          byPath.set(dir, {
            id: workspace.id,
            label: workspace.title || `${workspace.projectDisplayName} · ${workspace.name}`,
            directory: dir,
            kind: "workspace",
          });
        }
      }
      return [...byPath.values()];
    },
  });
}

export function useBotChats(host: BotHost, botId: string) {
  return useQuery({
    queryKey: ["paseo-bots", "chats", host.key, botId],
    enabled: !!host.api,
    // The local host pushes agent updates (useChatInvalidation) and is polled slowly as a backstop.
    refetchInterval: host.isLocal ? 60_000 : 15_000,
    queryFn: ({ signal }): Promise<BotChat[]> => listBotChats(host.api!, botId, signal, host.key),
  });
}

/** Child sessions managed by a local bot (workers, continued sessions, handoffs, delegated bot chats). */
export function useManagedSessions(host: BotHost, botId: string) {
  const listManaged = useRpc(managedSessionsRpc);
  return useQuery({
    queryKey: ["paseo-bots", "managed-sessions", host.key, botId],
    enabled: host.isLocal && !!host.api,
    // Worker and delegated chat changes refetch it at once (useChatInvalidation); watched
    // sessions and handoffs carry no bot label, so they show up by this poll.
    refetchInterval: 15_000,
    queryFn: async (): Promise<ManagedSessionSummary[]> => (await listManaged({ botId })).sessions,
  });
}

/** Child sessions and one-line summaries across all active local bots for the embedded sidebar cockpit. */
export function useAllManagedSessions(enabled = true, selfHostId?: string) {
  const listAll = useRpc(allManagedSessionsRpc);
  return useQuery({
    queryKey: ["paseo-bots", "all-managed-sessions", selfHostId ?? ""],
    enabled,
    // Reads every active agent on the host; label-carrying changes refetch it sooner (useChatInvalidation).
    refetchInterval: 20_000,
    queryFn: async (): Promise<{ byBotId: Record<string, ManagedSessionSummary[]>; summaryByBotId: Record<string, BotSummary> }> => {
      const result = await listAll(selfHostId ? { selfHostId } : {});
      return { byBotId: result.byBotId, summaryByBotId: result.summaryByBotId ?? {} };
    },
  });
}

/** One subscription per client, however many views ask for it. */
const invalidations = new WeakMap<QueryClient, { users: number; stop: () => void }>();

/**
 * Keeps bot chat lists and managed sessions fresh from the local host's agent updates,
 * so chats routines start and worker status changes show up without waiting for a poll.
 * Views that mount it share one subscription; see ChatInvalidation for what refetches when.
 */
export function useChatInvalidation() {
  const paseo = usePaseo();
  const queryClient = useQueryClient();
  useEffect(() => {
    const existing = invalidations.get(queryClient);
    if (existing) {
      existing.users += 1;
    } else {
      invalidations.set(queryClient, { users: 1, stop: startChatInvalidation(paseo, queryClient) });
    }
    return () => {
      const entry = invalidations.get(queryClient);
      if (!entry) return;
      entry.users -= 1;
      if (entry.users > 0) return;
      invalidations.delete(queryClient);
      entry.stop();
    };
  }, [paseo, queryClient]);
}

function startChatInvalidation(paseo: PaseoApi, queryClient: QueryClient): () => void {
  let closed = false;
  let subscription: { release(): Promise<void> } | null = null;
  // Only lists on screen refetch; a running refetch is left to finish rather than restarted.
  const refetch = (predicate: (key: readonly unknown[]) => boolean) =>
    void queryClient.invalidateQueries({ predicate: (query) => predicate(query.queryKey), refetchType: "active" }, { cancelRefetch: false });
  const invalidation = new ChatInvalidation({
    refetch: (stale) => {
      if (stale.chats.size > 0) refetch((key) => key[0] === "paseo-bots" && key[1] === "chats" && staleFor(stale.chats, key));
      if (stale.managed.size > 0) refetch((key) => key[0] === "paseo-bots" && key[1] === "managed-sessions" && staleFor(stale.managed, key));
      if (stale.all) refetch((key) => key[0] === "paseo-bots" && key[1] === "all-managed-sessions");
    },
  });
  const unsubscribe = paseo.agents.subscribe((update) => {
    if (update.kind === "upsert") {
      const activityAt = observeChatActivity(paseo.agents.ref(update.agent).address.serverId, update.agent);
      invalidation.upsert(update.agent, activityAt);
    } else if (update.kind === "remove") {
      invalidation.remove(update.agentId);
    }
  });
  // The daemon only sends agent updates to sessions that subscribed through a list request.
  void paseo.agents
    .list({ filter: { includeBackground: true }, page: { limit: 1 }, subscribe: {} })
    .then((result) => {
      if (closed) void result.subscription.release();
      else subscription = result.subscription;
    })
    .catch(() => {});
  return () => {
    closed = true;
    invalidation.dispose();
    unsubscribe();
    void subscription?.release();
  };
}

/** The host's Paseo-tools settings for a provider, and a way to turn them on. */
export function usePaseoTools(host: BotHost, provider: string) {
  const queryClient = useQueryClient();
  const key = ["paseo-bots", "paseo-tools", host.key];
  const config = useQuery({
    queryKey: key,
    enabled: !!host.api,
    staleTime: 30_000,
    queryFn: async () => (await host.api!.config.get()).config as PaseoToolsConfig,
  });
  const state = config.data ? paseoToolsState(config.data, provider) : null;
  const turnOn = async () => {
    if (!host.api || !state || state.on) return;
    await host.api.config.patch(state.reason === "provider" ? { providers: { [provider]: { paseoTools: { enabled: true } } } } : { mcp: { injectIntoAgents: true } });
    await queryClient.invalidateQueries({ queryKey: key });
  };
  return { state, loading: config.isLoading, turnOn };
}

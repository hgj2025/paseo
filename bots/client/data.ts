import { getPaseoClient, usePaseo, useHosts, useRpc } from "@getpaseo/plugin/client";
import type { PaseoAgent, PaseoApi } from "./paseo";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo } from "react";
import { BOT_LABEL } from "../shared/bot";
import { paseoToolsState, type PaseoToolsConfig } from "../shared/paseo-tools";
import { allManagedSessionsRpc, managedSessionsRpc, type BotSummary, type ManagedSessionSummary } from "../shared/rpc";
import { listBotChats, type BotChat } from "./chat-directory";
import { observeChatActivity } from "./chat-activity";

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
    // The local host pushes agent updates (useChatInvalidation); other hosts are polled.
    refetchInterval: host.isLocal ? false : 15_000,
    queryFn: ({ signal }): Promise<BotChat[]> => listBotChats(host.api!, botId, signal, host.key),
  });
}

/** Child sessions managed by a local bot (workers, continued sessions, handoffs, delegated bot chats). */
export function useManagedSessions(host: BotHost, botId: string) {
  const listManaged = useRpc(managedSessionsRpc);
  return useQuery({
    queryKey: ["paseo-bots", "managed-sessions", host.key, botId],
    enabled: host.isLocal && !!host.api,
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
    refetchInterval: 5_000,
    queryFn: async (): Promise<{ byBotId: Record<string, ManagedSessionSummary[]>; summaryByBotId: Record<string, BotSummary> }> => {
      const result = await listAll(selfHostId ? { selfHostId } : {});
      return { byBotId: result.byBotId, summaryByBotId: result.summaryByBotId ?? {} };
    },
  });
}

/** Refetches chat lists shortly after any agent update, so chats routines start show up too. */
export function useChatInvalidation() {
  const paseo = usePaseo();
  const queryClient = useQueryClient();
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    let closed = false;
    let subscription: { release(): Promise<void> } | null = null;
    const unsubscribe = paseo.agents.subscribe((update) => {
      if (update.kind === "upsert") observeChatActivity(paseo.agents.ref(update.agent).address.serverId, update.agent);
      if (timer) return;
      timer = setTimeout(() => {
        timer = null;
        void queryClient.invalidateQueries({ queryKey: ["paseo-bots", "chats"] });
        void queryClient.invalidateQueries({ queryKey: ["paseo-bots", "managed-sessions"] });
        void queryClient.invalidateQueries({ queryKey: ["paseo-bots", "all-managed-sessions"] });
      }, 500);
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
      if (timer) clearTimeout(timer);
      unsubscribe();
      void subscription?.release();
    };
  }, [paseo, queryClient]);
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

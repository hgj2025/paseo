import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { v4 as uuid } from "uuid";
import { isOpenableProjectPath } from "@/components/project-picker-options";
import type { SidebarWorkspacePlacement } from "@/hooks/use-sidebar-workspaces-list";

export interface SidebarConversationTarget {
  serverId: string;
  iconWorkingDir: string;
  projectId?: string;
}

export interface SidebarConversationHostOption {
  serverId: string;
  projectId: string;
  iconWorkingDir: string;
  hostLabel: string;
}

export interface SidebarConversationPickerItem {
  id: string;
  label: string;
  description: string;
  kind: "directory";
  target: SidebarConversationTarget;
  isTypedPath?: boolean;
}

export function normalizeDirectoryPath(directory: string): string {
  const trimmed = directory.trim();
  if (!trimmed || trimmed === "/") return trimmed;
  return trimmed.replace(/\/+$/, "") || "/";
}

function joinDirectoryPath(baseDirectory: string, relativePath: string): string {
  const normalizedBase = normalizeDirectoryPath(baseDirectory);
  const cleanedRelative = relativePath.replace(/^\/+/, "").replace(/\/+$/, "");
  if (!cleanedRelative || cleanedRelative === ".") return normalizedBase;
  return normalizedBase === "/" ? `/${cleanedRelative}` : `${normalizedBase}/${cleanedRelative}`;
}

export function collectAncestorDirectories(directory: string): string[] {
  const normalized = normalizeDirectoryPath(directory);
  if (!normalized.startsWith("/") || normalized === "/") return [];
  const ancestors: string[] = [];
  let current = normalized;
  while (true) {
    const slashIndex = current.lastIndexOf("/");
    if (slashIndex <= 0) break;
    current = current.slice(0, slashIndex);
    if (current.split("/").filter(Boolean).length < 2) break;
    ancestors.push(current);
  }
  return ancestors;
}

function matchesSearchTokens(haystack: string, query: string): boolean {
  const normalizedHaystack = haystack.toLowerCase();
  const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return true;
  return tokens.every((token) => normalizedHaystack.includes(token));
}

function scoreLocalDirectoryMatch(directory: string, query: string): number {
  const lowerQuery = query.trim().toLowerCase();
  const normalizedDir = normalizeDirectoryPath(directory).toLowerCase();
  const baseName = normalizedDir.slice(normalizedDir.lastIndexOf("/") + 1);
  if (normalizedDir === lowerQuery || baseName === lowerQuery) return 0;
  if (baseName.startsWith(lowerQuery)) return 1;
  if (normalizedDir.startsWith(lowerQuery)) return 2;
  if (baseName.includes(lowerQuery)) return 3;
  return 4;
}

function splitAbsoluteBrowseQuery(query: string): { parent: string; namePrefix: string } {
  if (query.endsWith("/")) {
    return { parent: normalizeDirectoryPath(query) || "/", namePrefix: "" };
  }
  const lastSlash = query.lastIndexOf("/");
  return {
    parent: lastSlash <= 0 ? "/" : query.slice(0, lastSlash),
    namePrefix: query.slice(lastSlash + 1).toLowerCase(),
  };
}

export type DirectorySearchClient = Pick<DaemonClient, "getDirectorySuggestions" | "listDirectory">;

export async function searchHostConversationDirectories(
  client: DirectorySearchClient,
  input: {
    query: string;
    baseDirectory?: string;
    knownDirectories?: readonly string[];
    limit?: number;
  },
): Promise<string[]> {
  const trimmed = input.query.trim();
  if (!trimmed) return [];
  const limit = input.limit ?? 25;

  const calls: Promise<string[]>[] = [];

  if (trimmed.startsWith("/")) {
    const { parent, namePrefix } = splitAbsoluteBrowseQuery(trimmed);
    calls.push(
      client
        .listDirectory(parent, ".")
        .then((listing) => {
          const matching = listing.entries
            .filter((entry) => entry.kind === "directory")
            .filter((entry) => !namePrefix || entry.name.toLowerCase().includes(namePrefix))
            .sort((a, b) => {
              const aLower = a.name.toLowerCase();
              const bLower = b.name.toLowerCase();
              const aExact = namePrefix ? aLower === namePrefix : false;
              const bExact = namePrefix ? bLower === namePrefix : false;
              if (aExact !== bExact) return aExact ? -1 : 1;
              const aPrefix = namePrefix ? aLower.startsWith(namePrefix) : false;
              const bPrefix = namePrefix ? bLower.startsWith(namePrefix) : false;
              if (aPrefix !== bPrefix) return aPrefix ? -1 : 1;
              return a.name.localeCompare(b.name);
            })
            .map((entry) => joinDirectoryPath(parent, entry.name));
          return matching;
        })
        .catch(() => []),
    );
    calls.push(
      client
        .getDirectorySuggestions({
          query: trimmed,
          includeDirectories: true,
          includeFiles: false,
          limit,
        })
        .then((payload) =>
          (payload.entries ?? [])
            .filter((entry) => entry.kind === "directory")
            .map((entry) => normalizeDirectoryPath(entry.path)),
        )
        .catch(() => []),
    );
  } else if (trimmed.startsWith("~")) {
    calls.push(
      client
        .getDirectorySuggestions({
          query: trimmed,
          includeDirectories: true,
          includeFiles: false,
          limit,
        })
        .then((payload) =>
          (payload.entries ?? [])
            .filter((entry) => entry.kind === "directory")
            .map((entry) => normalizeDirectoryPath(entry.path)),
        )
        .catch(() => []),
    );
  } else {
    calls.push(
      client
        .getDirectorySuggestions({
          query: trimmed,
          includeDirectories: true,
          includeFiles: false,
          limit,
        })
        .then((payload) =>
          (payload.entries ?? [])
            .filter((entry) => entry.kind === "directory")
            .map((entry) => normalizeDirectoryPath(entry.path)),
        )
        .catch(() => []),
    );
    if (input.baseDirectory?.trim()) {
      const normalizedBase = normalizeDirectoryPath(input.baseDirectory);
      calls.push(
        client
          .getDirectorySuggestions({
            cwd: normalizedBase,
            query: trimmed,
            includeDirectories: true,
            includeFiles: false,
            limit: Math.min(limit, 15),
          })
          .then((payload) =>
            (payload.entries ?? [])
              .filter((entry) => entry.kind === "directory")
              .map((entry) => joinDirectoryPath(normalizedBase, entry.path)),
          )
          .catch(() => []),
      );
    }
  }

  const remoteBatches = await Promise.all(calls);
  const seen = new Set<string>();
  const results: string[] = [];

  const pushUnique = (candidate: string) => {
    const normalized = normalizeDirectoryPath(candidate);
    if (!normalized || seen.has(normalized)) return;
    seen.add(normalized);
    results.push(normalized);
  };

  for (const batch of remoteBatches) {
    for (const path of batch) {
      pushUnique(path);
      if (results.length >= limit) return results;
    }
  }

  const localCandidates = [
    ...(input.knownDirectories ?? []),
    ...(input.baseDirectory ? collectAncestorDirectories(input.baseDirectory) : []),
  ]
    .map(normalizeDirectoryPath)
    .filter((dir) => dir && matchesSearchTokens(dir, trimmed))
    .sort((a, b) => {
      const cmp = scoreLocalDirectoryMatch(a, trimmed) - scoreLocalDirectoryMatch(b, trimmed);
      return cmp !== 0 ? cmp : a.localeCompare(b);
    });

  for (const candidate of localCandidates) {
    pushUnique(candidate);
    if (results.length >= limit) break;
  }

  return results;
}

function collectMatchingLocalDirectories(
  host: SidebarConversationHostOption,
  knownDirectoriesByHost: ReadonlyMap<string, readonly string[]> | undefined,
  query: string,
): string[] {
  return [
    ...(knownDirectoriesByHost?.get(host.serverId) ?? []),
    ...collectAncestorDirectories(host.iconWorkingDir),
  ]
    .map(normalizeDirectoryPath)
    .filter((dir) => dir && matchesSearchTokens(`${host.hostLabel} ${dir}`, query))
    .sort((a, b) => {
      const cmp = scoreLocalDirectoryMatch(a, query) - scoreLocalDirectoryMatch(b, query);
      return cmp !== 0 ? cmp : a.localeCompare(b);
    });
}

function createPickerItemAdder(items: SidebarConversationPickerItem[]) {
  const seen = new Set<string>();
  let hasTypedPathOption = false;

  const pushItem = (
    host: SidebarConversationHostOption,
    rawDirectory: string,
    isTypedPath = false,
  ) => {
    const directory = normalizeDirectoryPath(rawDirectory);
    if (!directory) return;
    const key = `${host.serverId}\0${directory}`;
    if (seen.has(key)) return;
    seen.add(key);
    const defaultDir = normalizeDirectoryPath(host.iconWorkingDir);
    if (isTypedPath) hasTypedPathOption = true;
    items.push({
      id: key,
      label: host.hostLabel,
      description: directory,
      kind: "directory",
      isTypedPath,
      target: {
        serverId: host.serverId,
        iconWorkingDir: directory,
        ...(directory === defaultDir ? { projectId: host.projectId } : {}),
      },
    });
  };

  return { pushItem, getHasTypedPathOption: () => hasTypedPathOption };
}

export function buildNewConversationPickerOptions(input: {
  hosts: readonly SidebarConversationHostOption[];
  query: string;
  knownDirectoriesByHost?: ReadonlyMap<string, readonly string[]>;
  remoteDirectoriesByHost?: ReadonlyMap<string, readonly string[]>;
}): { items: SidebarConversationPickerItem[]; hasTypedPathOption: boolean } {
  const trimmed = input.query.trim();
  if (!trimmed) {
    return {
      hasTypedPathOption: false,
      items: input.hosts.map((host) => {
        const directory = normalizeDirectoryPath(host.iconWorkingDir);
        return {
          id: `${host.serverId}\0${directory}`,
          label: host.hostLabel,
          description: directory,
          kind: "directory",
          target: {
            serverId: host.serverId,
            projectId: host.projectId,
            iconWorkingDir: directory,
          },
        };
      }),
    };
  }

  const items: SidebarConversationPickerItem[] = [];
  const { pushItem, getHasTypedPathOption } = createPickerItemAdder(items);
  const isTypedOpenablePath = isOpenableProjectPath(trimmed);
  const normalizedTyped = isTypedOpenablePath ? normalizeDirectoryPath(trimmed) : "";

  const pushMatchingDefaults = () => {
    for (const host of input.hosts) {
      const defaultDir = normalizeDirectoryPath(host.iconWorkingDir);
      if (matchesSearchTokens(`${host.hostLabel} ${defaultDir}`, trimmed)) {
        pushItem(host, defaultDir);
      }
    }
  };

  if (isTypedOpenablePath && trimmed.endsWith("/")) {
    for (const host of input.hosts) pushItem(host, normalizedTyped, true);
  }
  if (!isTypedOpenablePath) pushMatchingDefaults();

  for (const host of input.hosts) {
    for (const path of input.remoteDirectoriesByHost?.get(host.serverId) ?? []) {
      pushItem(host, path);
    }
  }

  if (isTypedOpenablePath) pushMatchingDefaults();

  for (const host of input.hosts) {
    for (const candidate of collectMatchingLocalDirectories(
      host,
      input.knownDirectoriesByHost,
      trimmed,
    )) {
      pushItem(host, candidate);
    }
  }

  if (isTypedOpenablePath) {
    for (const host of input.hosts) pushItem(host, normalizedTyped, true);
  }

  return { items, hasTypedPathOption: getHasTypedPathOption() };
}

/** Reuse the directory's workspace; another chat does not need another workspace. */
export async function prepareSidebarConversationWorkspace(
  client: Pick<DaemonClient, "createWorkspace">,
  target: SidebarConversationTarget,
  workspaces: readonly Pick<
    SidebarWorkspacePlacement,
    "serverId" | "workspaceId" | "workspaceDirectory"
  >[],
) {
  const normalizedPath = normalizeDirectoryPath(target.iconWorkingDir);
  const existing = workspaces.find(
    (workspace) =>
      workspace.serverId === target.serverId &&
      typeof workspace.workspaceDirectory === "string" &&
      normalizeDirectoryPath(workspace.workspaceDirectory) === normalizedPath,
  );
  if (existing) return { workspaceId: existing.workspaceId, workspace: null };
  const created = await client.createWorkspace({
    idempotencyKey: uuid(),
    source: {
      kind: "directory",
      path: normalizedPath,
      ...(target.projectId ? { projectId: target.projectId } : {}),
    },
  });
  if (created.error || !created.workspace)
    throw new Error(created.error ?? "Unable to open directory");
  return { workspaceId: created.workspace.id, workspace: created.workspace };
}

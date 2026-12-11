import {
  buildNewConversationPickerOptions,
  prepareSidebarConversationWorkspace,
  searchHostConversationDirectories,
} from "./sidebar-project-conversation";
import { describe, expect, it, vi } from "vitest";
import type {
  SidebarProjectEntry,
  SidebarWorkspaceEntry,
} from "@/hooks/use-sidebar-workspaces-list";
import {
  buildSidebarProjectRowModel,
  resolveSidebarProjectIconTarget,
  resolveSidebarProjectIconTargets,
  resolveSidebarProjectLocalPath,
} from "./sidebar-project-row-model";

function workspace(overrides: Partial<SidebarWorkspaceEntry> = {}): SidebarWorkspaceEntry {
  return {
    workspaceKey: "srv:ws-root",
    serverId: "srv",
    workspaceId: "ws-root",
    projectViewKey: "project-1",
    projectName: "paseo",
    workspaceDirectory: "/repo",
    workspaceDirectoryLabel: "/repo",
    projectKind: "git",
    workspaceKind: "checkout",
    name: "paseo",
    title: null,
    currentBranch: null,
    statusBucket: "done",
    diffStat: null,
    prHint: null,
    archiveHasUncommittedChanges: null,
    archiveUnpushedCommitCount: null,
    scripts: [],
    hasRunningScripts: false,
    statusEnteredAt: null,
    ...overrides,
    archivingAt: overrides.archivingAt ?? null,
  };
}

type ProjectOverrides = Omit<Partial<SidebarProjectEntry>, "hosts"> & {
  hosts?: Array<Omit<SidebarProjectEntry["hosts"][number], "projectId"> & { projectId?: string }>;
};

function project(overrides: ProjectOverrides = {}): SidebarProjectEntry {
  const projectKind = overrides.projectKind ?? "git";
  const hosts = Array.from(
    overrides.hosts ?? [
      {
        serverId: "srv",
        iconWorkingDir: "/repo",
        worktreeSupport: projectKind === "git" ? "supported" : "unsupported",
      },
    ],
    (host) => Object.assign({}, host, { projectId: host.projectId ?? `project-${host.serverId}` }),
  );
  return {
    viewKey: "project-1",
    projectName: "paseo",
    projectKind,
    iconWorkingDir: "/repo",
    workspaces: [workspace()],
    ...overrides,
    hosts,
  };
}

describe("buildSidebarProjectRowModel", () => {
  it("prefers the active host when the grouped project can create there", () => {
    const result = buildSidebarProjectRowModel({
      project: project({
        hosts: [
          { serverId: "host-a", iconWorkingDir: "/repo/a", worktreeSupport: "supported" },
          { serverId: "host-b", iconWorkingDir: "/repo/b", worktreeSupport: "supported" },
        ],
      }),
      collapsed: false,
      preferredServerId: "host-b",
    });

    expect(result.trailingAction).toEqual({
      kind: "new_workspace",
      target: { serverId: "host-b", projectId: "project-host-b", iconWorkingDir: "/repo/b" },
    });
  });

  it.each(["host-b", "another-host"])(
    "keeps the first eligible placement when preferred host %s cannot create here",
    (preferredServerId) => {
      const result = buildSidebarProjectRowModel({
        project: project({
          hosts: [
            { serverId: "host-a", iconWorkingDir: "/repo/a", worktreeSupport: "supported" },
            { serverId: "host-b", iconWorkingDir: "/repo/b", worktreeSupport: "unsupported" },
          ],
        }),
        collapsed: false,
        preferredServerId,
      });

      expect(result.trailingAction).toEqual({
        kind: "new_workspace",
        target: { serverId: "host-a", projectId: "project-host-a", iconWorkingDir: "/repo/a" },
      });
    },
  );

  it("renders a non-git single-workspace project as an expandable section", () => {
    const result = buildSidebarProjectRowModel({
      project: project({
        projectKind: "directory",
        workspaces: [workspace({ workspaceId: "ws-non-git", workspaceKind: "checkout" })],
      }),
      collapsed: false,
    });

    expect(result).toEqual({
      kind: "project_section",
      chevron: "collapse",
      trailingAction: { kind: "none" },
    });
  });

  it("renders a single-workspace git project as an expandable section with the new workspace action", () => {
    const result = buildSidebarProjectRowModel({
      project: project({
        projectKind: "git",
        workspaces: [workspace({ workspaceId: "ws-main", workspaceKind: "checkout" })],
      }),
      collapsed: true,
    });

    expect(result).toEqual({
      kind: "project_section",
      chevron: "expand",
      trailingAction: {
        kind: "new_workspace",
        target: { serverId: "srv", projectId: "project-srv", iconWorkingDir: "/repo" },
      },
    });
  });

  it("shows the new workspace action for a non-git project when the host supports workspace multiplicity", () => {
    const result = buildSidebarProjectRowModel({
      project: project({ projectKind: "directory", workspaces: [] }),
      collapsed: false,
      supportsMultiplicityByServerId: new Map([["srv", true]]),
    });

    expect(result.trailingAction).toEqual({
      kind: "new_workspace",
      target: { serverId: "srv", projectId: "project-srv", iconWorkingDir: "/repo" },
    });
  });

  it("hides the new workspace action for a non-git project when the host lacks workspace multiplicity", () => {
    const result = buildSidebarProjectRowModel({
      project: project({ projectKind: "directory", workspaces: [] }),
      collapsed: false,
      supportsMultiplicityByServerId: new Map([["srv", false]]),
    });

    expect(result.trailingAction).toEqual({ kind: "none" });
  });

  it("still shows the new workspace action for a git project regardless of multiplicity", () => {
    const result = buildSidebarProjectRowModel({
      project: project({ projectKind: "git" }),
      collapsed: false,
      supportsMultiplicityByServerId: new Map([["srv", false]]),
    });

    expect(result.trailingAction).toEqual({
      kind: "new_workspace",
      target: { serverId: "srv", projectId: "project-srv", iconWorkingDir: "/repo" },
    });
  });

  it("targets the project host, not route state, for new workspace actions", () => {
    const result = buildSidebarProjectRowModel({
      project: project({
        hosts: [
          {
            serverId: "host-a",
            iconWorkingDir: "/repo/a",
            worktreeSupport: "unsupported" as const,
          },
          { serverId: "host-b", iconWorkingDir: "/repo/b", worktreeSupport: "supported" as const },
        ],
      }),
      collapsed: false,
    });

    expect(result).toMatchObject({
      trailingAction: {
        kind: "new_workspace",
        target: { serverId: "host-b", iconWorkingDir: "/repo/b" },
      },
    });
  });

  it("targets the first multiplicity-capable host for a non-git project", () => {
    const result = buildSidebarProjectRowModel({
      project: project({
        projectKind: "directory",
        hosts: [
          {
            serverId: "host-a",
            iconWorkingDir: "/repo/a",
            worktreeSupport: "unsupported" as const,
          },
          {
            serverId: "host-b",
            iconWorkingDir: "/repo/b",
            worktreeSupport: "unsupported" as const,
          },
        ],
      }),
      collapsed: false,
      supportsMultiplicityByServerId: new Map([["host-b", true]]),
    });

    expect(result).toMatchObject({
      trailingAction: {
        kind: "new_workspace",
        target: { serverId: "host-b", iconWorkingDir: "/repo/b" },
      },
    });
  });

  it("renders a multi-workspace git project as an expandable section with a new workspace action", () => {
    const result = buildSidebarProjectRowModel({
      project: project({
        projectKind: "git",
        workspaces: [
          workspace({ workspaceId: "ws-main", workspaceKind: "checkout" }),
          workspace({ workspaceId: "ws-feature", workspaceKind: "worktree" }),
        ],
      }),
      collapsed: true,
    });

    expect(result).toEqual({
      kind: "project_section",
      chevron: "expand",
      trailingAction: {
        kind: "new_workspace",
        target: { serverId: "srv", projectId: "project-srv", iconWorkingDir: "/repo" },
      },
    });
  });

  it("resolves project icons from the project host, not the focused host", () => {
    const iconTarget = resolveSidebarProjectIconTarget(
      project({
        hosts: [
          { serverId: "host-b", iconWorkingDir: "/repo/b", worktreeSupport: "supported" as const },
          { serverId: "host-a", iconWorkingDir: "/repo/a", worktreeSupport: "supported" as const },
        ],
      }),
    );

    expect(iconTarget).toEqual({
      serverId: "host-b",
      projectId: "project-host-b",
      iconWorkingDir: "/repo/b",
    });
  });

  it("keys project icon results by the rendered project view", () => {
    const [iconTarget] = resolveSidebarProjectIconTargets([
      project({
        viewKey: '["placement","host-b","project-b"]',
        hosts: [
          {
            serverId: "host-b",
            iconWorkingDir: "/repo/b",
            worktreeSupport: "supported" as const,
            iconRevision: "effective-revision",
          },
        ],
      }),
    ]);

    expect(iconTarget).toEqual({
      projectViewKey: '["placement","host-b","project-b"]',
      serverId: "host-b",
      projectId: "project-host-b",
      iconWorkingDir: "/repo/b",
      iconRevision: "effective-revision",
    });
  });

  it("resolves desktop file actions from the local project placement", () => {
    const groupedProject = project({
      iconWorkingDir: "/remote/repo",
      hosts: [
        {
          serverId: "remote",
          iconWorkingDir: "/remote/repo",
          worktreeSupport: "supported" as const,
        },
        { serverId: "local", iconWorkingDir: "/local/repo", worktreeSupport: "supported" as const },
      ],
    });

    expect(resolveSidebarProjectLocalPath(groupedProject, "local")).toBe("/local/repo");
    expect(resolveSidebarProjectLocalPath(groupedProject, "missing")).toBe("");
  });

  it("renders an empty project as an expandable section", () => {
    const result = buildSidebarProjectRowModel({
      project: project({ projectKind: "git", workspaces: [] }),
      collapsed: false,
    });

    expect(result).toEqual({
      kind: "project_section",
      chevron: "collapse",
      trailingAction: {
        kind: "new_workspace",
        target: { serverId: "srv", projectId: "project-srv", iconWorkingDir: "/repo" },
      },
    });
  });
});

describe("project new conversation", () => {
  it("uses the chosen devbox workspace instead of a matching Mac directory", async () => {
    const client = { createWorkspace: vi.fn() };
    const target = { serverId: "devbox", projectId: "remote-project", iconWorkingDir: "/repo" };
    const result = await prepareSidebarConversationWorkspace(client, target, [
      workspace({ serverId: "mac", workspaceId: "mac-workspace" }),
      workspace({ serverId: "devbox", workspaceId: "devbox-workspace" }),
    ]);
    expect(result.workspaceId).toBe("devbox-workspace");
    expect(client.createWorkspace).not.toHaveBeenCalled();
  });
  it("creates a workspace with the chosen host's project and directory", async () => {
    const client = {
      createWorkspace: vi.fn().mockResolvedValue({ workspace: { id: "remote-new" } }),
    };
    const target = {
      serverId: "devbox",
      projectId: "remote-project",
      iconWorkingDir: "/home/research/repo",
    };
    await prepareSidebarConversationWorkspace(client, target, [workspace({ serverId: "mac" })]);
    expect(client.createWorkspace).toHaveBeenCalledWith(
      expect.objectContaining({
        source: { kind: "directory", path: "/home/research/repo", projectId: "remote-project" },
      }),
    );
  });
  const target = { serverId: "srv", projectId: "rea", iconWorkingDir: "/repo" };
  it("reuses the directory workspace without creating another workspace", async () => {
    const client = { createWorkspace: vi.fn() };
    const existing = workspace();
    expect(await prepareSidebarConversationWorkspace(client, target, [existing])).toEqual({
      workspaceId: existing.workspaceId,
      workspace: null,
    });
    expect(client.createWorkspace).not.toHaveBeenCalled();
  });
  it("creates a directory workspace only when the project has none", async () => {
    const client = {
      createWorkspace: vi.fn().mockResolvedValue({ workspace: { id: "rea-work" } }),
    };
    expect(await prepareSidebarConversationWorkspace(client, target, [])).toEqual({
      workspaceId: "rea-work",
      workspace: { id: "rea-work" },
    });
    expect(client.createWorkspace).toHaveBeenCalledWith({
      idempotencyKey: expect.any(String),
      source: { kind: "directory", path: "/repo", projectId: "rea" },
    });
  });
  it("does not use a workspace on another host even if its path matches", async () => {
    const client = { createWorkspace: vi.fn().mockResolvedValue({ workspace: { id: "remote" } }) };
    expect(
      (
        await prepareSidebarConversationWorkspace(client, target, [
          workspace({ serverId: "other" }),
        ])
      ).workspaceId,
    ).toBe("remote");
    expect(client.createWorkspace).toHaveBeenCalledTimes(1);
  });
  it("omits projectId when creating a workspace for a searched directory", async () => {
    const client = {
      createWorkspace: vi.fn().mockResolvedValue({ workspace: { id: "custom-dir-ws" } }),
    };
    const result = await prepareSidebarConversationWorkspace(
      client,
      { serverId: "sg", iconWorkingDir: "/data00/home/user/code/mock2.0/" },
      [],
    );
    expect(result.workspaceId).toBe("custom-dir-ws");
    expect(client.createWorkspace).toHaveBeenCalledWith({
      idempotencyKey: expect.any(String),
      source: { kind: "directory", path: "/data00/home/user/code/mock2.0" },
    });
  });
  it("reuses an existing workspace even when the picked path has a trailing slash", async () => {
    const client = { createWorkspace: vi.fn() };
    const existing = workspace({
      serverId: "sg",
      workspaceId: "sg-mock",
      workspaceDirectory: "/data00/home/user/code/mock2.0",
    });
    const result = await prepareSidebarConversationWorkspace(
      client,
      { serverId: "sg", iconWorkingDir: "/data00/home/user/code/mock2.0/" },
      [existing],
    );
    expect(result).toEqual({ workspaceId: "sg-mock", workspace: null });
    expect(client.createWorkspace).not.toHaveBeenCalled();
  });
});

describe("searchHostConversationDirectories", () => {
  it("lists matching directories for absolute paths via listDirectory", async () => {
    const client = {
      listDirectory: vi.fn().mockResolvedValue({
        path: ".",
        entries: [
          { name: "mock_http", kind: "directory", path: "mock_http" },
          { name: "mock_rpc", kind: "directory", path: "mock_rpc" },
          { name: "mock", kind: "directory", path: "mock" },
          { name: "README.md", kind: "file", path: "README.md" },
        ],
      }),
      getDirectorySuggestions: vi.fn().mockResolvedValue({ entries: [], error: null }),
    };
    const results = await searchHostConversationDirectories(client, {
      query: "/data00/home/user/code/mock2.0/mock",
    });
    expect(client.listDirectory).toHaveBeenCalledWith("/data00/home/user/code/mock2.0", ".");
    expect(results).toEqual([
      "/data00/home/user/code/mock2.0/mock",
      "/data00/home/user/code/mock2.0/mock_http",
      "/data00/home/user/code/mock2.0/mock_rpc",
    ]);
  });

  it("lists child directories when an absolute path ends with a trailing slash", async () => {
    const client = {
      listDirectory: vi.fn().mockResolvedValue({
        path: ".",
        entries: [
          { name: "mock_rpc", kind: "directory", path: "mock_rpc" },
          { name: "mock_http", kind: "directory", path: "mock_http" },
        ],
      }),
      getDirectorySuggestions: vi.fn().mockResolvedValue({ entries: [], error: null }),
    };
    const results = await searchHostConversationDirectories(client, {
      query: "/data00/home/user/code/mock2.0/",
    });
    expect(client.listDirectory).toHaveBeenCalledWith("/data00/home/user/code/mock2.0", ".");
    expect(results).toEqual([
      "/data00/home/user/code/mock2.0/mock_http",
      "/data00/home/user/code/mock2.0/mock_rpc",
    ]);
  });

  it("searches home suggestions, baseDirectory subdirectories, known workspaces, and ancestors for keywords", async () => {
    const client = {
      listDirectory: vi.fn(),
      getDirectorySuggestions: vi.fn(async ({ cwd }: { cwd?: string }) =>
        cwd
          ? {
              directories: ["sub/mock_nested"],
              entries: [{ path: "sub/mock_nested", kind: "directory" as const }],
              error: null,
              requestId: "req-cwd",
            }
          : {
              directories: ["/data00/home/user/code/mock_other"],
              entries: [{ path: "/data00/home/user/code/mock_other", kind: "directory" as const }],
              error: null,
              requestId: "req-home",
            },
      ),
    };
    const results = await searchHostConversationDirectories(client, {
      query: "mock",
      baseDirectory: "/data00/home/user/code/mock2.0/mock_rpc/kitex_gen/douyin/mock",
      knownDirectories: ["/data00/home/user/ipwiki/ip_wiki"],
    });
    expect(results).toContain("/data00/home/user/code/mock_other");
    expect(results).toContain(
      "/data00/home/user/code/mock2.0/mock_rpc/kitex_gen/douyin/mock/sub/mock_nested",
    );
    expect(results).toContain("/data00/home/user/code/mock2.0/mock_rpc");
    expect(results).toContain("/data00/home/user/code/mock2.0");
  });
});

describe("buildNewConversationPickerOptions", () => {
  const sgHost = {
    serverId: "srv_sg",
    projectId: "prj_mock",
    iconWorkingDir: "/data00/home/user/code/mock2.0/mock_rpc/kitex_gen/douyin/mock",
    hostLabel: "SG",
  };

  it("returns default project hosts with projectId when query is empty", () => {
    const model = buildNewConversationPickerOptions({ hosts: [sgHost], query: "" });
    expect(model.items).toHaveLength(1);
    expect(model.items[0]).toMatchObject({
      label: "SG",
      description: sgHost.iconWorkingDir,
      target: {
        serverId: "srv_sg",
        projectId: "prj_mock",
        iconWorkingDir: sgHost.iconWorkingDir,
      },
    });
  });

  it("surfaces remote and ancestor directories without inheriting the old projectId", () => {
    const model = buildNewConversationPickerOptions({
      hosts: [sgHost],
      query: "mock_http",
      remoteDirectoriesByHost: new Map([["srv_sg", ["/data00/home/user/code/mock2.0/mock_http"]]]),
    });
    expect(model.items).toHaveLength(1);
    expect(model.items[0]).toMatchObject({
      label: "SG",
      description: "/data00/home/user/code/mock2.0/mock_http",
      target: {
        serverId: "srv_sg",
        iconWorkingDir: "/data00/home/user/code/mock2.0/mock_http",
      },
    });
    expect(model.items[0]?.target.projectId).toBeUndefined();
  });

  it("ranks real host directories ahead of a partial typed path while keeping the typed path selectable", () => {
    const model = buildNewConversationPickerOptions({
      hosts: [sgHost],
      query: "/data00/home/user/code/mock2.0/mock_r",
      remoteDirectoriesByHost: new Map([["srv_sg", ["/data00/home/user/code/mock2.0/mock_rpc"]]]),
    });
    expect(model.items[0]?.description).toBe("/data00/home/user/code/mock2.0/mock_rpc");
    expect(model.items.at(-1)?.description).toBe("/data00/home/user/code/mock2.0/mock_r");
    expect(model.items.at(-1)?.isTypedPath).toBe(true);
    expect(model.hasTypedPathOption).toBe(true);
  });

  it("puts the directory itself first when a typed path ends with a trailing slash", () => {
    const model = buildNewConversationPickerOptions({
      hosts: [sgHost],
      query: "/data00/home/user/code/mock2.0/",
      remoteDirectoriesByHost: new Map([
        [
          "srv_sg",
          ["/data00/home/user/code/mock2.0/mock_http", "/data00/home/user/code/mock2.0/mock_rpc"],
        ],
      ]),
    });
    expect(model.items[0]?.description).toBe("/data00/home/user/code/mock2.0");
    expect(model.items[0]?.isTypedPath).toBe(true);
    expect(model.items.map((item) => item.description)).toContain(
      "/data00/home/user/code/mock2.0/mock_http",
    );
  });
});

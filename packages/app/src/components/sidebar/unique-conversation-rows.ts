/** Agent IDs are host-local. Preserve independent drafts and prefer the selected duplicate. */
export function uniqueConversationRows<
  T extends { id: string; serverId: string; agentId?: string },
>(rows: readonly T[], activeId?: string): T[] {
  const result: T[] = [];
  const indices = new Map<string, number>();
  for (const row of rows) {
    if (!row.agentId) {
      result.push(row);
      continue;
    }
    const identity = JSON.stringify([row.serverId, row.agentId]);
    const index = indices.get(identity);
    if (index === undefined) {
      indices.set(identity, result.length);
      result.push(row);
    } else if (row.id === activeId) {
      result[index] = row;
    }
  }
  return result;
}

export interface SidebarConversationRow {
  id: string;
  serverId: string;
  agentId?: string;
  title: string;
  ended: boolean;
  standalone?: boolean;
  agentWorkspaceId?: string;
  createdAt?: number;
}

interface WorkspaceAgentRow {
  cwd?: string;
  id: string;
  serverId: string;
  workspaceId?: string;
  title: string | null;
  provider: string;
  createdAt?: Date | null;
  archivedAt?: Date | null;
  parentAgentId: string | null;
  labels: Record<string, string>;
}

function createdAtMs(value: Date | number | null | undefined): number {
  if (typeof value === "number") return Number.isFinite(value) ? value : 0;
  if (value instanceof Date) {
    const time = value.getTime();
    return Number.isFinite(time) ? time : 0;
  }
  return 0;
}

/** Host-created sessions have no client layout until they are first opened. */
export function appendWorkspaceAgentRows(
  rows: SidebarConversationRow[],
  agents: Iterable<WorkspaceAgentRow>,
  serverId: string,
  workspaceId: string,
  represented: ReadonlySet<string>,
  workspaceDirectory?: string,
): SidebarConversationRow[] {
  const seen = new Set(rows.map((row) => JSON.stringify([row.serverId, row.agentId])));
  const result = [...rows];
  for (const agent of agents) {
    const key = JSON.stringify([agent.serverId, agent.id]);
    if (
      agent.serverId !== serverId ||
      (agent.workspaceId !== workspaceId &&
        (Boolean(agent.workspaceId) || !workspaceDirectory || agent.cwd !== workspaceDirectory)) ||
      agent.archivedAt ||
      agent.parentAgentId ||
      agent.labels["paseo.conversation.executor"] ||
      represented.has(key) ||
      seen.has(key)
    )
      continue;
    seen.add(key);
    const createdAt = agent.createdAt instanceof Date ? agent.createdAt.getTime() : undefined;
    result.push({
      id: `agent:${agent.id}`,
      serverId,
      agentId: agent.id,
      title: agent.title || agent.provider,
      ended: false,
      standalone: true,
      agentWorkspaceId: agent.workspaceId,
      ...(createdAt !== undefined && Number.isFinite(createdAt) ? { createdAt } : {}),
    });
  }
  return result.sort((a, b) => createdAtMs(b.createdAt) - createdAtMs(a.createdAt));
}

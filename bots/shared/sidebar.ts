// Pure sidebar logic, ported from Paseo so the bot list reads its chats the same
// way Paseo's sidebar reads workspaces (protocol/agent-state-bucket.ts,
// utils/sidebar-agent-state.ts, hooks/sidebar-workspaces-view-model.ts).
import { MAIN_CHAT_LABEL } from "./chat";

/** Paseo's sidebar status buckets, most urgent first. */
export type ChatBucket = "needs_input" | "failed" | "running" | "attention" | "done";

export interface ChatBucketInput {
  status: string;
  pendingPermissions?: readonly unknown[] | null;
  requiresAttention?: boolean | null;
  attentionReason?: string | null;
}

/** deriveAgentStateBucket: permission beats error beats running; initializing is not running. */
export function chatBucket(agent: ChatBucketInput): ChatBucket {
  if ((agent.pendingPermissions?.length ?? 0) > 0 || agent.attentionReason === "permission") return "needs_input";
  if (agent.status === "error" || agent.attentionReason === "error") return "failed";
  if (agent.status === "running") return "running";
  if (agent.requiresAttention) return "attention";
  return "done";
}

/**
 * Collapsed-group priority (STATUS_BUCKET_PRIORITY): unlike the listing order,
 * running outranks attention so a working bot keeps its ring.
 */
const AGGREGATE_PRIORITY: readonly ChatBucket[] = ["needs_input", "failed", "running", "attention", "done"];

export function aggregateBuckets(buckets: Iterable<ChatBucket>): ChatBucket {
  let best = AGGREGATE_PRIORITY.length - 1;
  for (const bucket of buckets) {
    const rank = AGGREGATE_PRIORITY.indexOf(bucket);
    if (rank !== -1 && rank < best) best = rank;
  }
  return AGGREGATE_PRIORITY[best] ?? "done";
}

export const BUCKET_LABELS: Record<ChatBucket, string> = {
  needs_input: "Needs input",
  failed: "Failed",
  attention: "Ready to review",
  running: "Working",
  done: "Done",
};

/** Paseo's useLimitedSidebarGroup: groups longer than this get "Show more". */
export const SIDEBAR_GROUP_LIMIT = 20;

/**
 * Paseo's applyStoredOrdering: items keep their base order, except that the
 * items named in `storedOrder` fill their own slots in the stored order. New
 * items therefore appear where the base order puts them and never reshuffle
 * the ones the user arranged.
 */
export function applyStoredOrdering<T>(items: readonly T[], storedOrder: readonly string[], getKey: (item: T) => string): T[] {
  if (items.length <= 1 || storedOrder.length === 0) return [...items];
  const byKey = new Map<string, T>();
  for (const item of items) byKey.set(getKey(item), item);
  const pruned: string[] = [];
  const seen = new Set<string>();
  for (const key of storedOrder) {
    if (!byKey.has(key) || seen.has(key)) continue;
    seen.add(key);
    pruned.push(key);
  }
  if (pruned.length === 0) return [...items];
  const ordered: T[] = [];
  let index = 0;
  for (const item of items) {
    const key = getKey(item);
    if (!seen.has(key)) {
      ordered.push(item);
      continue;
    }
    const target = pruned[index] ?? key;
    index += 1;
    ordered.push(byKey.get(target) ?? item);
  }
  return ordered;
}

export type ChatSort = "manual" | "activity";

export interface OrderableChat {
  id: string;
  createdAt: string;
  updatedAt: string;
  lastUserMessageAt?: string | null;
  /** Client-derived message/turn activity, independent of viewing metadata. */
  activityAt?: string;
}

/**
 * Chat order within a bot. "manual" starts from newest-created first and
 * applies the stored order, so rows don't jump when a chat gets a reply;
 * "activity" is most recent conversation activity first, not metadata edits.
 */
export function orderChats<T extends OrderableChat>(chats: readonly T[], sort: ChatSort, storedOrder: readonly string[] = []): T[] {
  if (sort === "activity") {
    const at = (chat: T) => Date.parse(chat.activityAt ?? chat.lastUserMessageAt ?? chat.createdAt) || 0;
    return [...chats].sort((a, b) => at(b) - at(a) || Date.parse(b.createdAt) - Date.parse(a.createdAt) || a.id.localeCompare(b.id));
  }
  const base = [...chats].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  return applyStoredOrdering(base, storedOrder, (chat) => chat.id);
}

/** Moves `key` one step within `keys` (the full visible order). Returns null at an edge or when missing. */
export function moveKey(keys: readonly string[], key: string, delta: -1 | 1): string[] | null {
  const index = keys.indexOf(key);
  const target = index + delta;
  if (index === -1 || target < 0 || target >= keys.length) return null;
  const next = [...keys];
  next[index] = keys[target]!;
  next[target] = key;
  return next;
}

// ------------------------------------------------------------------ sections

/** A bot's chats sorted into what they are, so the list reads like Orca's bot home: what needs you first. */
export type ChatSection = "needs" | "followups" | "chats" | "channels" | "routines" | "system";

export const SECTION_ORDER: readonly ChatSection[] = ["needs", "followups", "chats", "channels", "routines", "system"];

export const SECTION_LABELS: Record<ChatSection, string> = {
  needs: "需要你",
  followups: "跟进",
  chats: "对话",
  channels: "渠道",
  routines: "自动任务",
  system: "系统",
};

/** Short status words, shown on rows instead of colour alone. */
export const BUCKET_WORDS: Record<ChatBucket, string | null> = {
  needs_input: "需要你",
  failed: "出错",
  running: "进行中",
  attention: "待查看",
  done: null,
};

export interface SectionChat extends ChatBucketInput {
  id: string;
  title?: string | null;
  labels?: Record<string, string> | null;
  updatedAt?: string;
}

const FOLLOWUP_PREFIX = "跟进 · ";

/**
 * Sorts chats into sections. A chat that needs the person (permission, error)
 * goes to "needs" whatever it is. A routine shows once, as its latest run; its
 * older runs stay under the routine. Stewardship chats, and runs of routines
 * that no longer exist, go to "system".
 */
export function sectionChats<T extends SectionChat>(chats: readonly T[], routineIds: ReadonlySet<string>): Record<ChatSection, T[]> {
  const sections: Record<ChatSection, T[]> = { needs: [], followups: [], chats: [], channels: [], routines: [], system: [] };
  const latestRun = new Map<string, T>();
  for (const chat of chats) {
    const labels = chat.labels ?? {};
    const bucket = chatBucket(chat);
    if (bucket === "needs_input" || bucket === "failed") { sections.needs.push(chat); continue; }
    const routine = labels["paseo-bots.routine"];
    if (routine) {
      if (!routineIds.has(routine)) { sections.system.push(chat); continue; }
      const seen = latestRun.get(routine);
      if (!seen || (chat.updatedAt ?? "") > (seen.updatedAt ?? "")) latestRun.set(routine, chat);
      continue;
    }
    if (labels["paseo-bots.steward"]) sections.system.push(chat);
    else if (labels["paseo-bots.channel"]) (chat.title?.startsWith(FOLLOWUP_PREFIX) ? sections.followups : sections.channels).push(chat);
    else sections.chats.push(chat);
  }
  sections.routines = [...latestRun.values()];
  return sections;
}

/** Long titles made of member names ("跟进 · 甲, 乙, 丙, 丁") keep the first two. */
export function sidebarTitle(title: string): string {
  if (!title.startsWith(FOLLOWUP_PREFIX)) return title;
  const names = title.slice(FOLLOWUP_PREFIX.length).split(/[,，、]\s*/).filter(Boolean);
  return names.length > 2 ? `${FOLLOWUP_PREFIX}${names.slice(0, 2).join("、")} 等 ${names.length} 人` : title;
}

/** What a chat is, for its icon: a needs/failed chat keeps its kind; the row's status shows urgency. */
export function chatKind(chat: SectionChat, routineIds: ReadonlySet<string>): Exclude<ChatSection, "needs"> {
  const labels = chat.labels ?? {};
  const routine = labels["paseo-bots.routine"];
  if (routine) return routineIds.has(routine) ? "routines" : "system";
  if (labels["paseo-bots.steward"]) return "system";
  if (labels["paseo-bots.channel"]) return chat.title?.startsWith(FOLLOWUP_PREFIX) ? "followups" : "channels";
  return "chats";
}

/** "刚刚", "5 分钟", "3 小时", "2 天". */
export function relativeTime(at: string | undefined, now = Date.now()): string {
  const ms = at ? now - Date.parse(at) : NaN;
  if (!Number.isFinite(ms) || ms < 60_000) return "刚刚";
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 60) return `${minutes} 分钟`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} 小时`;
  return `${Math.floor(hours / 24)} 天`;
}

/** The chats a bot shows under it: what needs the person first, then the rest by recent activity; system chats stay in its home. */
export function sidebarChats<T extends SectionChat & { activityAt?: string }>(chats: readonly T[], routineIds: ReadonlySet<string>): T[] {
  const sections = sectionChats(chats, routineIds);
  const recent = (a: T, b: T) => (b.activityAt ?? b.updatedAt ?? "").localeCompare(a.activityAt ?? a.updatedAt ?? "");
  return [...sections.needs, ...[...sections.followups, ...sections.chats, ...sections.channels, ...sections.routines].sort(recent)];
}

/** Rows shown before "更多". */
export const SIDEBAR_RECENT_LIMIT = 5;

export function isMainChat(chat: { labels?: Record<string, string> | null }): boolean {
  return chat.labels?.[MAIN_CHAT_LABEL] === "true";
}

/** Finds a bot's active persistent main chat, newest activity first if more than one exists. */
export function findMainChat<
  T extends { id: string; labels?: Record<string, string> | null; updatedAt?: string; activityAt?: string; archivedAt?: string | null },
>(chats: readonly T[]): T | null {
  let best: T | null = null;
  let bestAt = -1;
  for (const chat of chats) {
    if (chat.archivedAt || !isMainChat(chat)) continue;
    const at = Date.parse(chat.activityAt ?? chat.updatedAt ?? "") || 0;
    if (!best || at > bestAt) {
      best = chat;
      bestAt = at;
    }
  }
  return best;
}

/** Whether a host is known to have lost its connection. One that isn't listed, or is still connecting, isn't called offline. */
export function hostIsOffline(hosts: readonly { serverId: string; status: string }[], hostId: string): boolean {
  const status = hosts.find((host) => host.serverId === hostId)?.status;
  return status === "offline" || status === "error";
}

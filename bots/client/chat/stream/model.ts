// Pure stream model: timeline entries → display rows → layout (gaps, turn
// footers, assistant padding). Mirrors Paseo's agent-stream/layout.ts,
// agent-stream/spacing.ts, agent-stream/turn-membership.ts and
// timeline/turn-time.ts. No React or React Native here, so it's unit tested.

import {
  deriveTaskActivities,
  extractTaskEntriesFromToolCall,
  isHiddenTaskTool,
  isHiddenToolCall,
  taskStatus,
  type TaskActivity,
  type TaskEntry,
  type ToolCallDetail,
  type ToolCallStatus,
} from "../../../shared/tools";
import { ROUTINE_RUN_CARD, RoutineRunCardSchema, type RoutineRunCard } from "../../../shared/rpc";
import { PLUGIN_ID } from "../../../shared/version";
import { botToolName } from "../../../shared/bot-tools";
import { INTERACTION_CARD, InteractionSchema, interactionIdOf, interactionReplySummary, interactionSearchText, type Interaction } from "../../../shared/interaction";
import { HANDOFF_CARD, HandoffCardSchema, handoffSearchText, type HandoffCard } from "../../../shared/handoff";
import { appSignIns } from "../../../shared/apps";
import { proposalIdOf } from "../../../shared/proposals";
import { extractToolSources } from "../../../shared/tool-results";
import { cleanSessionTitle } from "../../../shared/workers";

/** The fields of a projected timeline entry the stream reads. */
export interface StreamEntry {
  provider: string;
  item: { type: string; [key: string]: unknown };
  turnId?: string;
  timestamp: string;
  seqStart: number;
  seqEnd: number;
}

interface RowBase {
  /** Stable across streaming: the entry's first seq, or the tool call id. */
  key: string;
  turnId?: string;
  timestamp: number;
}

export type ToolStreamRow = RowBase & {
  kind: "tool";
  name: string;
  status: ToolCallStatus;
  error: unknown;
  detail: ToolCallDetail;
  metadata?: Record<string, unknown>;
};

export type ThoughtStreamRow = RowBase & {
  kind: "thought";
  text: string;
  loading: boolean;
};

export type ActivityStepRow = ToolStreamRow | ThoughtStreamRow;

export interface WorkerUpdateInfo {
  workerId: string;
  title: string;
  repoName: string | null;
  branch: string | null;
  status: "finished" | "failed" | "permission";
  detail: string | null;
  pullRequest: string | null;
  reply: string | null;
}

export type StreamRow =
  | (RowBase & { kind: "user"; text: string; messageId?: string; clientMessageId?: string; cardReply?: string; /** Shown on send, before the timeline has it. */ pending?: true })
  | (RowBase & { kind: "worker-update"; update: WorkerUpdateInfo; rawText: string })
  | (RowBase & { kind: "assistant"; text: string; phase: "streaming" | "complete" })
  | ThoughtStreamRow
  | ToolStreamRow
  | (RowBase & { kind: "tool-group"; tools: ActivityStepRow[] })
  /** A finished turn's steps and interim replies, folded above its final reply. */
  | (RowBase & { kind: "turn-work"; rows: StreamRow[]; durationMs: number | null })
  | (RowBase & { kind: "speak"; text: string })
  | (RowBase & { kind: "todo"; items: TaskEntry[]; activity: TaskActivity })
  | (RowBase & { kind: "notification"; level: "info" | "warning" | "error"; message: string })
  | (RowBase & { kind: "compaction"; status: "loading" | "completed"; trigger?: "auto" | "manual"; preTokens?: number })
  | (RowBase & { kind: "model-switch"; provider: string; model: string | null })
  | (RowBase & { kind: "routine-run"; card: RoutineRunCard })
  | (RowBase & { kind: "interaction"; card: Interaction })
  | (RowBase & { kind: "handoff"; card: HandoffCard });

/** Parses system-injected worker completion / error / permission updates so they render as structured cards instead of user bubbles. */
export function parseWorkerUpdate(text: string): WorkerUpdateInfo | null {
  if (!text.startsWith("[Worker update from Paseo")) return null;
  const repoLeaf = (repo: string) => {
    const clean = repo.trim().replace(/[\\/]+$/, "");
    return clean.split(/[\\/]/).filter(Boolean).at(-1) ?? null;
  };
  const permMatch = /Your managed child session "(.+?)" \(([^,]+),\s*(.+?)\s+of\s+([^)]+)\)\s+is paused waiting for user approval:\s*([^\n]+)/.exec(text);
  if (permMatch) {
    const [, rawTitle, workerId, rawBranch, repo, detail] = permMatch;
    const branch = rawBranch?.trim() && rawBranch.trim() !== "（原目录）" && rawBranch.trim() !== "（已有会话）" ? rawBranch.trim() : null;
    return {
      workerId: workerId!.trim(),
      title: cleanSessionTitle(rawTitle),
      repoName: repoLeaf(repo!),
      branch,
      status: "permission",
      detail: detail!.trim().replace(/\.$/, ""),
      pullRequest: null,
      reply: null,
    };
  }
  const turnMatch = /Your worker "(.+?)" \(([^,]+),\s*branch\s+(.+?)\s+of\s+([^)]+)\)\s+(finished a turn|stopped with an error:\s*[^\n]+)/.exec(text);
  if (!turnMatch) return null;
  const [, rawTitle, workerId, rawBranch, repo, outcomeText] = turnMatch;
  const failed = outcomeText!.startsWith("stopped with an error:");
  const detail = failed ? outcomeText!.replace(/^stopped with an error:\s*/, "").trim().replace(/\.$/, "") : null;
  const prMatch = /^Pull request:\s*(https?:\/\/\S+)/m.exec(text);
  const replyMatch = /~~~worker-reply\n([\s\S]*?)\n~~~/.exec(text);
  const branch = rawBranch?.trim() && rawBranch.trim() !== "（原目录）" && rawBranch.trim() !== "（已有会话）" ? rawBranch.trim() : null;
  return {
    workerId: workerId!.trim(),
    title: cleanSessionTitle(rawTitle),
    repoName: repoLeaf(repo!),
    branch,
    status: failed ? "failed" : "finished",
    detail,
    pullRequest: prMatch?.[1] ?? null,
    reply: replyMatch?.[1]?.trim() || null,
  };
}

export interface TurnFooterInfo {
  /** Key of the assistant row the footer belongs to. */
  key: string;
  /** The response's assistant text, for the copy button. */
  copy: string;
  completedAt: number | null;
  durationMs: number | null;
}

export interface StreamLayoutItem {
  row: StreamRow;
  gapBelow: number;
  /** Assistant rows drop their bottom padding when a footer follows. */
  compactBottom: boolean;
  footer: TurnFooterInfo | null;
}

export interface StreamLayout {
  items: StreamLayoutItem[];
  /** Footer of the latest response, rendered after the list when no turn is running. */
  auxiliaryFooter: TurnFooterInfo | null;
}

const EMPTY: never[] = [];

function toTime(timestamp: string): number {
  const value = Date.parse(timestamp);
  return Number.isFinite(value) ? value : 0;
}

function toolStatus(value: unknown): ToolCallStatus {
  return value === "running" || value === "failed" || value === "canceled" ? value : "completed";
}

// ---------------------------------------------------------------- rows

/**
 * One row per visible timeline item. Tool calls hidden by Paseo (plan approval,
 * Claude's task tools) are dropped; task lists become per-change rows.
 */
export function buildRows(entries: readonly StreamEntry[], running: boolean): StreamRow[] {
  const rows: StreamRow[] = [];
  let lastTodo: Extract<StreamRow, { kind: "todo" }> | null = null;
  // Only our validated native records can provide a readable rendering of a
  // card reply. A copied JSON message or a stale/missing card stays plain text.
  const interactions = new Map<string, Interaction>();
  for (const { item } of entries) {
    if (item.type !== "plugin" || item.pluginId !== PLUGIN_ID || item.kind !== INTERACTION_CARD.kind || item.version !== INTERACTION_CARD.version) continue;
    const card = InteractionSchema.safeParse(item.data);
    if (card.success) interactions.set(`bots-card-${card.data.id}`, card.data);
  }

  const appendTodo = (entry: StreamEntry, items: TaskEntry[]) => {
    const timestamp = toTime(entry.timestamp);
    const activities = deriveTaskActivities(lastTodo?.items ?? EMPTY, items);
    if (activities.length === 0) {
      if (lastTodo) {
        lastTodo.items = items;
        lastTodo.timestamp = timestamp;
      }
      return;
    }
    const tail = rows[rows.length - 1];
    if (
      activities.length === 1 &&
      activities[0]!.type === "added" &&
      tail?.kind === "todo" &&
      tail.activity.type === "created" &&
      items.every((task) => taskStatus(task) === "pending")
    ) {
      tail.items = items;
      tail.activity = { type: "created", count: items.length };
      tail.timestamp = timestamp;
      lastTodo = tail;
      return;
    }
    activities.forEach((activity, index) => {
      const row: Extract<StreamRow, { kind: "todo" }> = { key: `${entry.seqStart}:todo:${index}`, kind: "todo", turnId: entry.turnId, timestamp, items, activity };
      rows.push(row);
      lastTodo = row;
    });
  };

  entries.forEach((entry, index) => {
    const item = entry.item;
    const base = { key: `e${entry.seqStart}`, turnId: entry.turnId, timestamp: toTime(entry.timestamp) };
    const isLast = index === entries.length - 1;
    switch (item.type) {
      case "user_message": {
        const text = String(item.text ?? "");
        const workerUpdate = parseWorkerUpdate(text);
        if (workerUpdate) {
          rows.push({ ...base, kind: "worker-update", update: workerUpdate, rawText: text });
          break;
        }
        const messageIds = [item.messageId, item.clientMessageId].filter((id): id is string => typeof id === "string");
        const card = messageIds[0] ? interactions.get(messageIds[0]) : undefined;
        const cardReply = card ? interactionReplySummary(card, text, messageIds) : null;
        rows.push({
          ...base,
          kind: "user",
          text,
          ...(cardReply === null ? {} : { cardReply }),
          ...(typeof item.messageId === "string" ? { messageId: item.messageId } : {}),
          ...(typeof item.clientMessageId === "string" ? { clientMessageId: item.clientMessageId } : {}),
        });
        break;
      }
      case "assistant_message":
        rows.push({ ...base, kind: "assistant", text: String(item.text ?? ""), phase: running && isLast ? "streaming" : "complete" });
        break;
      case "reasoning": {
        const text = String(item.text ?? "");
        rows.push({ ...base, kind: "thought", text, loading: running && isLast });
        break;
      }
      case "tool_call": {
        const name = String(item.name ?? "");
        const status = toolStatus(item.status);
        // A rebuilt provider session can lose plugin rows. Keep the tool result
        // visible until its durable card has been restored.
        const cardId = interactionIdOf({ name, status, detail: item.detail, error: item.error });
        if (cardId && interactions.has(`bots-card-${cardId}`)) break;
        const detail = (item.detail ?? { type: "unknown", input: null, output: null }) as ToolCallDetail;
        if (isHiddenToolCall(name, status) || isHiddenTaskTool(name, entry.provider)) break;
        const tasks = extractTaskEntriesFromToolCall(name, detail.type === "unknown" ? detail.input : null);
        if (tasks) {
          appendTodo(entry, tasks);
          break;
        }
        const key = typeof item.callId === "string" && item.callId ? `tool:${item.callId}` : base.key;
        if (name === "speak" && detail.type === "unknown" && typeof detail.input === "string" && detail.input.trim()) {
          rows.push({ ...base, key, kind: "speak", text: detail.input });
          break;
        }
        rows.push({
          ...base,
          key,
          kind: "tool",
          name,
          status,
          error: item.error ?? null,
          detail,
          ...(item.metadata && typeof item.metadata === "object" ? { metadata: item.metadata as Record<string, unknown> } : {}),
        });
        break;
      }
      case "todo": {
        const items = Array.isArray(item.items) ? (item.items as TaskEntry[]) : [];
        appendTodo(entry, items);
        break;
      }
      case "error":
        rows.push({ ...base, kind: "notification", level: "error", message: String(item.message ?? "") });
        break;
      case "notification": {
        const level = item.level === "warning" || item.level === "error" ? item.level : "info";
        rows.push({ ...base, kind: "notification", level, message: String(item.message ?? "") });
        break;
      }
      case "compaction":
        rows.push({
          ...base,
          kind: "compaction",
          status: item.status === "loading" ? "loading" : "completed",
          ...(item.trigger === "auto" || item.trigger === "manual" ? { trigger: item.trigger } : {}),
          ...(typeof item.preTokens === "number" ? { preTokens: item.preTokens } : {}),
        });
        break;
      case "provider_switch":
        rows.push({ ...base, kind: "model-switch", provider: String(item.toProvider ?? ""), model: typeof item.toModel === "string" ? item.toModel : null });
        break;
      case "plugin": {
        if (item.pluginId !== PLUGIN_ID) break;
        if (item.kind === HANDOFF_CARD.kind) {
          if (item.version !== HANDOFF_CARD.version) break;
          const card = HandoffCardSchema.safeParse(item.data);
          if (card.success) rows.push({ ...base, key: `handoff:${card.data.targetAgentId}`, kind: "handoff", card: card.data });
          break;
        }
        if (item.kind === INTERACTION_CARD.kind) {
          if (item.version !== INTERACTION_CARD.version) break;
          const card = InteractionSchema.safeParse(item.data);
          if (card.success) rows.push({ ...base, key: `interaction:${card.data.id}`, kind: "interaction", card: card.data });
          break;
        }
        if (item.kind !== ROUTINE_RUN_CARD.kind) break;
        const card = RoutineRunCardSchema.safeParse(item.data);
        if (card.success) rows.push({ ...base, key: `plugin:${String(item.id ?? entry.seqStart)}`, kind: "routine-run", card: card.data });
        break;
      }
      default:
        break;
    }
  });
  // FlatList keys must be unique even if a provider reuses a call id.
  const seen = new Set<string>();
  for (const row of rows) {
    let key = row.key;
    for (let n = 1; seen.has(key); n++) key = `${row.key}#${n}`;
    row.key = key;
    seen.add(key);
  }
  return rows;
}

/** Fold consecutive completed background steps (tools and finished reasoning). Requests, sources and errors stay visible. */
export function groupToolRows(rows: readonly StreamRow[]): StreamRow[] {
  const grouped: StreamRow[] = [];
  let pending: ActivityStepRow[] = [];
  const flush = () => {
    if (pending.length >= 3) grouped.push({ key: `steps:${pending[0]!.key}`, turnId: pending[0]!.turnId, timestamp: pending[pending.length - 1]!.timestamp, kind: "tool-group", tools: pending });
    else grouped.push(...pending);
    pending = [];
  };
  for (const row of rows) {
    const eligibleTool = row.kind === "tool" && row.status === "completed" && !row.error && row.detail.type !== "plan" && !proposalIdOf(row) && !appSignIns(row).length && !extractToolSources(row.detail, row.name).length;
    const eligibleThought = row.kind === "thought" && !row.loading;
    if (!eligibleTool && !eligibleThought) { flush(); grouped.push(row); continue; }
    if (pending.length && pending[0]!.turnId !== row.turnId) flush();
    pending.push(row);
  }
  flush();
  return grouped;
}

// ---------------------------------------------------------------- turn folds

/** Steps a finished turn folds away. Proposals, sign-ins and plans ask something of the person, so they stay. */
function foldsAway(row: StreamRow): boolean {
  switch (row.kind) {
    case "tool":
      return row.detail.type !== "plan" && !proposalIdOf(row) && !appSignIns(row).length;
    case "tool-group":
    case "thought":
    case "todo":
    case "assistant":
      return true;
    default:
      return false;
  }
}

function foldTurn(turn: StreamRow[]): StreamRow[] {
  let last = -1;
  for (let i = turn.length - 1; i >= 0; i--) if (turn[i]!.kind === "assistant") { last = i; break; }
  const head = turn[0]?.kind === "user" || turn[0]?.kind === "worker-update" ? 1 : 0;
  if (last <= head) return turn;
  const folded: StreamRow[] = [];
  const kept: StreamRow[] = [];
  for (const row of turn.slice(head, last)) (foldsAway(row) ? folded : kept).push(row);
  // Interim replies alone aren't work worth folding.
  if (!folded.some((row) => row.kind !== "assistant")) return turn;
  const first = folded[0]!;
  const fold: StreamRow = {
    key: `work:${first.key}`,
    ...(first.turnId !== undefined ? { turnId: first.turnId } : {}),
    timestamp: folded[folded.length - 1]!.timestamp,
    kind: "turn-work",
    rows: folded,
    durationMs: head ? Math.max(0, turn[last]!.timestamp - turn[0]!.timestamp) : null,
  };
  return [...turn.slice(0, head), fold, ...kept, ...turn.slice(last)];
}

/**
 * Orca's turn fold: once a turn has finished, its tool calls, reasoning and interim replies
 * fold into one "worked for" row above the final reply. The running turn stays open.
 */
export function foldTurns(rows: readonly StreamRow[], running: boolean): StreamRow[] {
  const out: StreamRow[] = [];
  let start = 0;
  for (let i = 1; i <= rows.length; i++) {
    if (i < rows.length && continuesTurn(rows[i - 1]!, rows[i]!)) continue;
    const turn = rows.slice(start, i);
    out.push(...(running && i === rows.length ? turn : foldTurn(turn)));
    start = i;
  }
  return out;
}

/** "工作了 12 秒"; a turn with no prompt to time from just says it worked. */
export function workedForLabel(durationMs: number | null): string {
  if (durationMs === null || !Number.isFinite(durationMs)) return "工作过程";
  const seconds = Math.floor(Math.max(0, durationMs) / 1000);
  if (seconds < 60) return `工作了 ${seconds} 秒`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return seconds % 60 ? `工作了 ${minutes} 分 ${seconds % 60} 秒` : `工作了 ${minutes} 分钟`;
  const hours = Math.floor(minutes / 60);
  return minutes % 60 ? `工作了 ${hours} 小时 ${minutes % 60} 分` : `工作了 ${hours} 小时`;
}

/**
 * Where the "new messages" line goes: above the first row that arrived after the chat was last
 * seen and before it was opened this time. Rows arriving while it's open aren't new to the reader.
 * Both times are timeline timestamps, so a host clock that differs from this device's doesn't matter.
 */
export function newMessagesKey(rows: readonly StreamRow[], seenAt: number | null, openedAt: number | null): string | null {
  if (seenAt === null || openedAt === null || openedAt <= seenAt) return null;
  const first = rows.find((row) => !(row.kind === "user" && row.pending) && row.timestamp > seenAt && row.timestamp <= openedAt);
  return first?.key ?? null;
}

/** The newest timestamp in the timeline, which is what "seen" records. */
export function latestTimestamp(rows: readonly StreamRow[]): number | null {
  let latest: number | null = null;
  for (const row of rows) if (!(row.kind === "user" && row.pending) && row.timestamp > 0 && (latest === null || row.timestamp > latest)) latest = row.timestamp;
  return latest;
}

// ---------------------------------------------------------------- turns

type Category = "user" | "assistant" | "tool" | "other";

function category(row: StreamRow | null | undefined): Category | null {
  if (!row) return null;
  switch (row.kind) {
    case "user":
    case "worker-update":
      return "user";
    case "assistant":
      return "assistant";
    case "tool":
    case "tool-group":
    case "turn-work":
    case "thought":
    case "todo":
    case "speak":
      return "tool";
    default:
      return "other";
  }
}

/** turn-membership.ts continuesTurn: canonical turn ids first, else a user message starts a turn. */
/** Routine result cards and model switches come between turns and belong to none. */
const standsAlone = (row: StreamRow) => row.kind === "routine-run" || row.kind === "interaction" || row.kind === "handoff" || row.kind === "model-switch";

function continuesTurn(previous: StreamRow | null, next: StreamRow | null): boolean {
  if (!previous || !next || standsAlone(previous) || standsAlone(next)) return false;
  if (previous.turnId !== undefined && next.turnId !== undefined) return previous.turnId === next.turnId;
  return next.kind !== "user" && next.kind !== "worker-update";
}

function continuesResponse(previous: StreamRow | null, next: StreamRow | null): boolean {
  if (!previous || !next || standsAlone(previous) || standsAlone(next)) return false;
  return continuesTurn(previous, next) || (next.kind !== "user" && next.kind !== "worker-update");
}

function isResponseBoundary(previous: StreamRow | null, next: StreamRow | null): boolean {
  return previous !== null && next !== null && !continuesResponse(previous, next);
}

/** spacing.ts getGapBetweenStreamItems. */
export function gapBetween(row: StreamRow | null, below: StreamRow | null): number {
  const a = category(row);
  const b = category(below);
  if (!a || !b) return 0;
  if (a === "user" && b === "user") return 4;
  if (a === "user" && b === "assistant") return 0;
  if (a === "tool" && b === "tool") return 0;
  if (a === "user" && b === "tool") return 16;
  if (a === "assistant" && b === "tool") return 4;
  if (a === "tool" && b === "assistant") return 4;
  return 16;
}

interface TurnTiming {
  completedAt: number;
  durationMs: number | null;
}

/** timeline/turn-time.ts deriveStreamTurnTiming, keyed by assistant row key. */
export function deriveTurnTiming(rows: readonly StreamRow[], running: boolean): Map<string, TurnTiming> {
  const timing = new Map<string, TurnTiming>();
  let userAt: number | null = null;
  let lastAt: number | null = null;
  let assistants: string[] = [];
  let previous: StreamRow | null = null;
  const flush = () => {
    if (lastAt === null || assistants.length === 0) return;
    const value = { completedAt: lastAt, durationMs: userAt !== null ? Math.max(0, lastAt - userAt) : null };
    for (const key of assistants) timing.set(key, value);
  };
  for (const row of rows) {
    if (previous === null || !continuesTurn(previous, row)) {
      flush();
      userAt = row.kind === "user" || row.kind === "worker-update" ? row.timestamp : null;
      lastAt = null;
      assistants = [];
    }
    lastAt = row.timestamp;
    if (row.kind === "assistant") assistants.push(row.key);
    previous = row;
  }
  if (!running) flush();
  return timing;
}

/** The newest assistant row of the response that ends at `index`, walking back to its prompt. */
function latestAssistantInResponse(rows: readonly StreamRow[], index: number): number | null {
  let later: StreamRow | null = null;
  for (let i = index; i >= 0; i--) {
    const row = rows[i]!;
    if (later && !continuesResponse(row, later)) return null;
    if (row.kind === "assistant") return i;
    later = row;
  }
  return null;
}

/** strategy.ts collectAssistantResponseContent. */
function responseText(rows: readonly StreamRow[], index: number): string {
  const messages: string[] = [];
  let later: StreamRow | null = null;
  for (let i = index; i >= 0; i--) {
    const row = rows[i]!;
    if (later && !continuesResponse(row, later)) break;
    if (row.kind === "assistant") messages.push(row.text);
    later = row;
  }
  return messages.reverse().join("\n\n");
}

/** Whether the response ending at `index` has a folded work row, which already says how long it took. */
function responseFolded(rows: readonly StreamRow[], index: number): boolean {
  let later: StreamRow | null = null;
  for (let i = index; i >= 0; i--) {
    const row = rows[i]!;
    if (later && !continuesResponse(row, later)) return false;
    if (row.kind === "turn-work") return true;
    later = row;
  }
  return false;
}

function footerFor(rows: readonly StreamRow[], assistantIndex: number, timing: Map<string, TurnTiming>): TurnFooterInfo {
  const row = rows[assistantIndex]!;
  const time = timing.get(row.key);
  const durationMs = responseFolded(rows, assistantIndex) ? null : (time?.durationMs ?? null);
  return { key: row.key, copy: responseText(rows, assistantIndex), completedAt: time?.completedAt ?? null, durationMs };
}

/** layout.ts layoutStream for a forward (oldest-first) list. */
export function layoutStream(rows: readonly StreamRow[], running: boolean): StreamLayout {
  const timing = deriveTurnTiming(rows, running);
  let auxiliaryFooter: TurnFooterInfo | null = null;
  if (!running && rows.length > 0) {
    const assistant = latestAssistantInResponse(rows, rows.length - 1);
    if (assistant !== null) auxiliaryFooter = footerFor(rows, assistant, timing);
  }
  const hasAuxiliaryFooter = running || auxiliaryFooter !== null;
  const items = rows.map((row, index): StreamLayoutItem => {
    const below = rows[index + 1] ?? null;
    let footer: TurnFooterInfo | null = null;
    if (row.kind !== "user" && row.kind !== "worker-update" && isResponseBoundary(row, below)) {
      const assistant = latestAssistantInResponse(rows, index);
      if (assistant !== null && rows[assistant]!.key !== auxiliaryFooter?.key) footer = footerFor(rows, assistant, timing);
    }
    const compactBottom = row.kind === "assistant" && (footer !== null || (hasAuxiliaryFooter && below === null));
    return { row, gapBelow: footer ? 0 : gapBetween(row, below), compactBottom, footer };
  });
  return { items, auxiliaryFooter };
}

// ---------------------------------------------------------------- identity

function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    try {
      return JSON.stringify(a) === JSON.stringify(b);
    } catch {
      return false;
    }
  }
  return false;
}

function shallowEqual(a: object, b: object): boolean {
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = Object.keys(left);
  if (keys.length !== Object.keys(right).length) return false;
  return keys.every((key) => sameValue(left[key], right[key]));
}

function sameFooter(a: TurnFooterInfo | null, b: TurnFooterInfo | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.key === b.key && a.copy === b.copy && a.completedAt === b.completedAt && a.durationMs === b.durationMs;
}

/**
 * Keeps the previous object for every row and layout item whose content didn't
 * change, so memoised rows skip rendering while another row streams.
 */
/** Messages sent from here that the timeline doesn't hold yet go last, as the user's own rows. */
export function withPendingRows(rows: StreamRow[], pending: readonly { messageId: string; text: string; sentAt: number }[]): StreamRow[] {
  if (pending.length === 0) return rows;
  return [...rows, ...pending.map((message): StreamRow => ({ key: `pending:${message.messageId}`, kind: "user", text: message.text, timestamp: message.sentAt, messageId: message.messageId, pending: true }))];
}

export function retainLayout(previous: StreamLayout | null, next: StreamLayout): StreamLayout {
  if (!previous) return next;
  const byKey = new Map(previous.items.map((item) => [item.row.key, item]));
  let changed = previous.items.length !== next.items.length;
  const items = next.items.map((item, index) => {
    const old = byKey.get(item.row.key);
    if (!old) {
      changed = true;
      return item;
    }
    const row = old.row === item.row || (old.row.kind === item.row.kind && shallowEqual(old.row, item.row)) ? old.row : item.row;
    const same = row === old.row && old.gapBelow === item.gapBelow && old.compactBottom === item.compactBottom && sameFooter(old.footer, item.footer);
    const kept = same ? old : { ...item, row };
    if (kept !== previous.items[index]) changed = true;
    return kept;
  });
  const auxiliaryFooter = sameFooter(previous.auxiliaryFooter, next.auxiliaryFooter) ? previous.auxiliaryFooter : next.auxiliaryFooter;
  if (!changed && auxiliaryFooter === previous.auxiliaryFooter) return previous;
  return { items: changed ? items : previous.items, auxiliaryFooter };
}

/** Web treats programmatic scrolling as a drag, so dismissing there blurs a composing input. */
export function chatKeyboardDismissMode(platform: "ios" | "android" | "web"): "none" | "on-drag" | "interactive" {
  if (platform === "web") return "none";
  return platform === "ios" ? "interactive" : "on-drag";
}

// ---------------------------------------------------------------- timeline merge

export interface MergeableEntry {
  seqStart: number;
  seqEnd: number;
  sourceSeqRanges?: readonly { startSeq: number; endSeq: number }[];
}

function sameEntry(a: MergeableEntry, b: MergeableEntry): boolean {
  if (a.seqStart !== b.seqStart || a.seqEnd !== b.seqEnd) return false;
  return JSON.stringify(a.sourceSeqRanges ?? null) === JSON.stringify(b.sourceSeqRanges ?? null);
}

function searchText(row: StreamRow): string {
  switch (row.kind) {
    case "user":
      return `${row.text}\n${row.cardReply ?? ""}`;
    case "worker-update":
      return `${row.update.title}\n${row.update.detail ?? ""}\n${row.update.reply ?? ""}`;
    case "assistant":
    case "speak":
      return row.text;
    case "interaction":
      return interactionSearchText(row.card);
    case "handoff":
      return handoffSearchText(row.card);
    case "turn-work":
      return row.rows.map(searchText).join("\n");
    default:
      return "";
  }
}

/** Rows whose text contains `needle` (lower-case), by index. A match inside a folded turn finds the fold. */
export function findRows(items: readonly StreamLayoutItem[], needle: string): number[] {
  if (!needle) return [];
  return items.flatMap((item, index) => (searchText(item.row).toLowerCase().includes(needle) ? [index] : []));
}

/**
 * Merges a fetched page into the entries we hold, by the projected entry's
 * first seq: a re-sent entry (a message still streaming, a tool that finished)
 * replaces the old one, unchanged ones keep their identity.
 */
export function mergeEntries<T extends MergeableEntry>(current: readonly T[], incoming: readonly T[]): T[] {
  if (incoming.length === 0) return current as T[];
  const bySeq = new Map<number, T>();
  for (const entry of current) bySeq.set(entry.seqStart, entry);
  let changed = false;
  for (const entry of incoming) {
    const existing = bySeq.get(entry.seqStart);
    if (existing && sameEntry(existing, entry)) continue;
    bySeq.set(entry.seqStart, entry);
    changed = true;
  }
  if (!changed) return current as T[];
  return [...bySeq.values()].sort((a, b) => a.seqStart - b.seqStart);
}

import { useSyncExternalStore } from "react";

// Messages shown the moment they're sent, before the daemon's timeline has them
// (Paseo's composer/submission/writer.ts with appendSubmittedUserMessage). Grouped
// by composer draft key so each chat, and the "new chat" draft, has its own.

export interface PendingMessage {
  messageId: string;
  /** The text as sent (after /learn expansion), which is what the timeline records. */
  text: string;
  /** Client clock when sent; text matches only consider entries from around then. */
  sentAt: number;
  /** Set once a new chat's agent exists, so the "new chat" copy can be dropped. */
  agentId?: string;
}

/** The fields of a timeline entry the matcher reads. */
export interface PendingMatchEntry {
  item: { type: string };
  timestamp: string;
}

type UserItem = { type: string; text?: unknown; messageId?: unknown; clientMessageId?: unknown };

/** Text matches allow for a daemon clock that runs a little behind ours. */
const CLOCK_SKEW_MS = 2 * 60 * 1000;

/**
 * The pending messages the timeline already holds: by message id first, then
 * (for entries that carry no client id of their own) by text. Each timeline
 * entry confirms at most one pending message.
 */
export function confirmedPending(pending: readonly PendingMessage[], entries: readonly PendingMatchEntry[]): Set<string> {
  const confirmed = new Set<string>();
  if (pending.length === 0) return confirmed;
  const users = entries.filter((entry) => entry.item.type === "user_message").map((entry) => ({ item: entry.item as UserItem, timestamp: entry.timestamp }));
  const used = new Set<(typeof users)[number]>();
  const idOf = (value: unknown) => (typeof value === "string" && value ? value : undefined);
  for (const message of pending) {
    const match = users.find((entry) => !used.has(entry) && (idOf(entry.item.messageId) === message.messageId || idOf(entry.item.clientMessageId) === message.messageId));
    if (!match) continue;
    used.add(match);
    confirmed.add(message.messageId);
  }
  const text = (value: unknown) => String(value ?? "").trim();
  for (const message of pending) {
    if (confirmed.has(message.messageId)) continue;
    const match = users.find((entry) => {
      if (used.has(entry) || idOf(entry.item.clientMessageId)) return false;
      const at = Date.parse(entry.timestamp);
      return (!Number.isFinite(at) || at >= message.sentAt - CLOCK_SKEW_MS) && text(entry.item.text) === message.text.trim();
    });
    if (!match) continue;
    used.add(match);
    confirmed.add(message.messageId);
  }
  return confirmed;
}

/** The pending messages still to show after the timeline's own. */
export function unconfirmedPending(pending: readonly PendingMessage[], entries: readonly PendingMatchEntry[]): PendingMessage[] {
  const confirmed = confirmedPending(pending, entries);
  return confirmed.size === 0 ? (pending as PendingMessage[]) : pending.filter((message) => !confirmed.has(message.messageId));
}

// ---------------------------------------------------------------- store

const EMPTY: PendingMessage[] = [];
const byKey = new Map<string, PendingMessage[]>();
const listeners = new Set<() => void>();

function write(key: string, next: PendingMessage[]): void {
  if (next.length === 0) byKey.delete(key);
  else byKey.set(key, next);
  for (const listener of listeners) listener();
}

export function readPending(key: string): PendingMessage[] {
  return byKey.get(key) ?? EMPTY;
}

export function addPending(key: string, message: PendingMessage): void {
  const current = readPending(key);
  if (current.some((entry) => entry.messageId === message.messageId)) return;
  write(key, [...current, message]);
}

export function removePending(key: string, messageIds: Iterable<string>): void {
  const drop = new Set(messageIds);
  const current = readPending(key);
  const next = current.filter((entry) => !drop.has(entry.messageId));
  if (next.length !== current.length) write(key, next);
}

/** A failed send leaves no trace in any chat. */
export function discardPending(messageId: string): void {
  for (const key of [...byKey.keys()]) removePending(key, [messageId]);
}

/** A new chat's first message moves to the chat it started; the draft keeps a copy until that chat shows. */
export function promotePending(fromKey: string, toKey: string, messageId: string, agentId: string): void {
  const message = readPending(fromKey).find((entry) => entry.messageId === messageId);
  if (!message) return;
  write(fromKey, readPending(fromKey).map((entry) => (entry.messageId === messageId ? { ...entry, agentId } : entry)));
  addPending(toKey, { ...message, agentId });
}

/** Drops a draft's copies of messages that started `agentId`, once that chat is on screen. */
export function releaseStarted(fromKey: string, agentId: string): void {
  removePending(fromKey, readPending(fromKey).filter((entry) => entry.agentId === agentId).map((entry) => entry.messageId));
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function usePendingMessages(key: string): PendingMessage[] {
  return useSyncExternalStore(subscribe, () => readPending(key), () => readPending(key));
}

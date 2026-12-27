import { useSyncExternalStore } from "react";
import type { ModelChoice } from "../../../shared/model-choice";

// A model picked for the next message: another provider takes over a chat together with a
// message, and a new chat has no agent to switch yet. Kept outside the composer, like the
// queue, so that opening another chat and coming back keeps the pick.
const choices = new Map<string, ModelChoice>();
const listeners = new Set<() => void>();

export function getModelChoice(key: string): ModelChoice | null {
  return choices.get(key) ?? null;
}

export function setModelChoice(key: string, choice: ModelChoice | null): void {
  if (choice) choices.set(key, choice);
  else if (!choices.delete(key)) return;
  for (const listener of listeners) listener();
}

/** Drops the pick a message was sent with, unless the user picked another one meanwhile. */
export function settleModelChoice(key: string, sent: ModelChoice): void {
  if (choices.get(key) === sent) setModelChoice(key, null);
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function useModelChoice(key: string): ModelChoice | null {
  const read = () => getModelChoice(key);
  return useSyncExternalStore(subscribe, read, read);
}

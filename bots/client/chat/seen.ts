import { readWebStorage, writeWebStorage } from "../web";

// When each chat was last on screen, as the newest timeline timestamp it showed. Kept in the
// browser's storage on web and desktop; on phones only for the app session.

const STORAGE_KEY = "@paseo-bots:chat-seen:v1";
const LIMIT = 500;
let seen: Map<string, number> | null = null;

function load(): Map<string, number> {
  if (seen) return seen;
  seen = new Map();
  try {
    const stored: unknown = JSON.parse(readWebStorage(STORAGE_KEY) ?? "[]");
    if (Array.isArray(stored)) {
      for (const entry of stored.slice(-LIMIT)) {
        if (Array.isArray(entry) && typeof entry[0] === "string" && typeof entry[1] === "number" && Number.isFinite(entry[1])) seen.set(entry[0], entry[1]);
      }
    }
  } catch {
    // Unreadable storage starts empty.
  }
  return seen;
}

export function chatSeenKey(hostKey: string, chatId: string): string {
  return JSON.stringify([hostKey, chatId]);
}

export function chatSeenAt(key: string): number | null {
  return load().get(key) ?? null;
}

/** Records `at` if it's newer; the most recently seen chats are kept. */
export function markChatSeen(key: string, at: number): void {
  const all = load();
  const previous = all.get(key);
  if (previous !== undefined && previous >= at) return;
  all.delete(key);
  all.set(key, at);
  while (all.size > LIMIT) all.delete(all.keys().next().value!);
  writeWebStorage(STORAGE_KEY, JSON.stringify([...all]));
}

/** Test hook: forget what was loaded. */
export function resetChatSeen(): void {
  seen = null;
}

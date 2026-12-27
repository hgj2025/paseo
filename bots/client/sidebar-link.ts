import { useEffect, useRef, useSyncExternalStore } from "react";

// What the Bots screen and the bot list in Paseo's main sidebar tell each other.
// Paseo gives a sidebar view the active workspace and agent, but not the open plugin screen.

let listInSidebar = false;

/** Called once at startup when this Paseo can show the bot list in its main sidebar. */
export function markBotListInSidebar(): void {
  listInSidebar = true;
}

/** While the main sidebar lists the bots, the desktop Bots screen leaves its own list out. */
export function botListInSidebar(): boolean {
  return listInSidebar;
}

export interface OpenBot {
  botId: string;
  home: boolean;
}

let open: { owner: object; value: OpenBot } | null = null;
const listeners = new Set<() => void>();

/** Screens overlap while Paseo switches between them, so only the screen that set a bot may clear it. */
export function publishOpenBot(owner: object, value: OpenBot | null): void {
  if (!value && open?.owner !== owner) return;
  open = value ? { owner, value } : null;
  for (const listener of listeners) listener();
}

export function currentOpenBot(): OpenBot | null {
  return open?.value ?? null;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** The bot whose page is on screen, for the sidebar to highlight. */
export function useOpenBot(): OpenBot | null {
  return useSyncExternalStore(subscribe, currentOpenBot, currentOpenBot);
}

export function usePublishOpenBot(botId: string | null, home: boolean, visible: boolean): void {
  const owner = useRef({}).current;
  useEffect(() => {
    publishOpenBot(owner, visible && botId ? { botId, home } : null);
  }, [owner, botId, home, visible]);
  useEffect(() => () => publishOpenBot(owner, null), [owner]);
}

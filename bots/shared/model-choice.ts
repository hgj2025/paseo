// The model picked for one chat, which can be on another provider than the bot's own.

export interface ModelChoice {
  provider: string;
  model: string | null;
  thinkingOptionId: string | null;
  modeId: string | null;
}

interface ProviderMode {
  id: string;
  colorTier?: string;
  isUnattended?: boolean;
}

/** The fields of a provider snapshot entry that decide which permission mode a chat gets there. */
export interface ProviderModes {
  modes?: readonly ProviderMode[];
  defaultModeId?: string | null;
}

const TIER_RANK: Record<string, number> = { planning: 0, safe: 1, moderate: 2, dangerous: 4 };
const ID_RANK: Record<string, number> = { plan: 0, default: 1, ask: 1, acceptEdits: 2, "accept-edits": 2 };
const ASKS = 1;
const RUNS_FREELY = 4;

/** How much a mode does without asking. A mode that says nothing about itself counts as asking the least. */
function freedom(mode: ProviderMode): number {
  if (mode.isUnattended) return RUNS_FREELY;
  return TIER_RANK[mode.colorTier ?? ""] ?? ID_RANK[mode.id] ?? RUNS_FREELY;
}

/** The mode in which a provider asks before edits and commands; null when it has none. */
export function askingModeId(provider: ProviderModes | null | undefined): string | null {
  return provider?.modes?.find((mode) => freedom(mode) === ASKS)?.id ?? null;
}

/**
 * The permission mode for a chat that moves to another provider. Mode ids mean different things
 * to different providers and some providers approve everything by default, so this takes the
 * closest mode that doesn't do more without asking than the current one. Null leaves it to the provider.
 */
export function modeForProvider(currentModeId: string | null | undefined, from: ProviderModes | null | undefined, to: ProviderModes | null | undefined): string | null {
  const targets = to?.modes ?? [];
  if (targets.length === 0) return null;
  const currentId = currentModeId ?? from?.defaultModeId ?? null;
  // The same modes, e.g. the same agent behind another gateway.
  if (currentId && targets.every((mode) => from?.modes?.some((own) => own.id === mode.id)) && targets.some((mode) => mode.id === currentId)) return currentId;
  const current = from?.modes?.find((mode) => mode.id === currentId);
  const limit = current ? freedom(current) : ASKS;
  const allowed = targets.filter((mode) => freedom(mode) <= limit);
  const least = Math.min(...targets.map(freedom));
  const wanted = allowed.length ? Math.max(...allowed.map(freedom)) : least;
  const closest = targets.filter((mode) => freedom(mode) === wanted);
  // Every mode here does more than the current one. Providers list the careful ones first.
  if (allowed.length === 0) return (closest.find((mode) => mode.id === currentId) ?? closest[0]!).id;
  return (closest.find((mode) => mode.id === to?.defaultModeId) ?? closest.find((mode) => mode.id === currentId) ?? closest[0]!).id;
}

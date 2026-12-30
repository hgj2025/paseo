import { appendFile, mkdir, readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { redactSecrets } from "../shared/activity";
import { BOT_LABEL } from "../shared/bot";
import { toolSummary, TurnStatsSchema, type TurnStats } from "../shared/telemetry";
import { pluginDataPath } from "./bot-home";
import { ensureRealDirectory, missingFile } from "./files";
import type { PaseoApi } from "./paseo";

// A day-by-day ledger of every session turn on this host: one JSON line per
// turn, kept 30 days. Written from the lifecycle hooks, read by bot tools.

const KEEP_DAYS = 30;

interface HookAgent { id: string; cwd: string; title?: string | null; background?: boolean; provider?: string }
interface TurnEnd {
  agent: HookAgent;
  turnId: string | null;
  outcome: { kind: "completed" } | { kind: "failed"; error: { message: string } } | { kind: "canceled"; reason: string };
}

function day(at: number): string {
  const date = new Date(at);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** How long after a session was made its first turn can start and still be known as its first. */
const FIRST_TURN_WINDOW_MS = 10 * 60_000;
/** How far back the ledger is read for a session's previous turn. */
const LOOKBACK_MS = 2 * 86_400_000;

interface PreviousTurn { endedAt: number; costTotalUsd: number | null }

export class TurnTelemetry {
  private readonly started = new Map<string, { turnId: string | null; at: number }>();
  /** Each session's last recorded turn: when it ended and its running cost total. */
  private readonly previous = new Map<string, PreviousTurn | null>();
  private pruned = "";

  constructor(private readonly directory = join(pluginDataPath(), "telemetry"), private readonly now = () => Date.now()) {}

  onStart(event: { agent: HookAgent; turnId: string | null }): void {
    if (this.started.size > 2_000) this.started.clear();
    this.started.set(event.agent.id, { turnId: event.turnId, at: this.now() });
  }

  /** Measures a finished turn and records it, background sessions included; null when the turn can't be read. */
  async onEnd(event: TurnEnd, paseo: PaseoApi): Promise<TurnStats | null> {
    const endedAt = this.now();
    const start = this.started.get(event.agent.id);
    this.started.delete(event.agent.id);
    const [snapshot, page] = await Promise.all([
      paseo.agents.ref(event.agent.id).refresh().catch(() => null),
      paseo.agents.ref(event.agent.id).timeline.refetch({ direction: "tail", projection: "projected", limit: 1, wholeTurns: true }).catch(() => null),
    ]);
    const agent = snapshot?.agent as (NonNullable<typeof snapshot>["agent"] & { createdAt?: string; lastUserMessageAt?: string | null }) | undefined;
    const items = (page?.entries ?? []).filter((entry) => !event.turnId || entry.turnId === event.turnId).map((entry) => entry.item as { type: string; name?: string; status?: string; error?: unknown });
    const usage = agent?.lastUsage;
    const provider = agent?.provider ?? event.agent.provider ?? "";
    const previous = await this.previousTurn(event.agent.id);
    const startedAt = this.startOf(start, agent?.lastUserMessageAt, previous, endedAt);
    const stats: TurnStats = {
      agentId: event.agent.id,
      turnId: event.turnId,
      title: redactSecrets(agent?.title?.trim() || event.agent.title?.trim() || "Untitled session").slice(0, 200),
      cwd: event.agent.cwd,
      provider,
      isBot: Boolean(agent?.labels?.[BOT_LABEL]),
      outcome: event.outcome.kind,
      startedAt,
      endedAt,
      durationMs: startedAt === null ? null : endedAt - startedAt,
      inputTokens: usage?.inputTokens ?? null,
      cachedInputTokens: usage?.cachedInputTokens ?? null,
      outputTokens: usage?.outputTokens ?? null,
      ...turnCost(usage?.totalCostUsd ?? null, previous, provider, firstTurn(agent?.createdAt, previous, startedAt ?? endedAt)),
      contextUsedTokens: usage?.contextWindowUsedTokens ?? null,
      contextMaxTokens: usage?.contextWindowMaxTokens ?? null,
      ...toolSummary(items),
      error: event.outcome.kind === "failed" ? redactSecrets(event.outcome.error.message).slice(0, 500) : null,
      ...(event.agent.background ? { background: true } : {}),
    };
    stats.failures = stats.failures.map((failure) => ({ ...failure, error: redactSecrets(failure.error) }));
    if (this.previous.size > 2_000) this.previous.clear();
    // A turn without a total (a canceled one) keeps the last total known for the next turn.
    this.previous.set(event.agent.id, { endedAt, costTotalUsd: stats.costTotalUsd ?? previous?.costTotalUsd ?? null });
    await this.append(stats);
    return stats;
  }

  /**
   * When the turn started. Providers that name a turn only once it has run (ACP's message ids) end it under
   * another id than it started with, so any start seen since the last end counts. After a plugin reload
   * the session's last message from the person stands in, when it came after the previous turn ended.
   */
  private startOf(start: { at: number } | undefined, lastUserMessageAt: string | null | undefined, previous: PreviousTurn | null, endedAt: number): number | null {
    if (start && start.at <= endedAt) return start.at;
    const asked = lastUserMessageAt ? Date.parse(lastUserMessageAt) : Number.NaN;
    if (Number.isNaN(asked) || asked > endedAt) return null;
    if (previous && asked < previous.endedAt) return null;
    return asked;
  }

  /** The session's last recorded turn, from memory or the ledger's last two days. */
  private async previousTurn(agentId: string): Promise<PreviousTurn | null> {
    const known = this.previous.get(agentId);
    if (known !== undefined) return known;
    const earlier = (await this.read(this.now() - LOOKBACK_MS).catch(() => [])).filter((row) => row.agentId === agentId);
    const last = earlier.at(-1);
    if (!last) return null;
    const total = [...earlier].reverse().find((row) => typeof row.costTotalUsd === "number")?.costTotalUsd ?? null;
    return { endedAt: last.endedAt, costTotalUsd: total };
  }

  private async append(stats: TurnStats): Promise<void> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    await ensureRealDirectory(this.directory);
    await appendFile(join(this.directory, `${day(stats.endedAt)}.jsonl`), `${JSON.stringify(stats)}\n`, { mode: 0o600 });
    const today = day(this.now());
    if (this.pruned !== today) {
      this.pruned = today;
      const cutoff = day(this.now() - KEEP_DAYS * 86_400_000);
      for (const name of await readdir(this.directory).catch(() => [] as string[])) {
        if (/^\d{4}-\d{2}-\d{2}\.jsonl$/.test(name) && name.slice(0, 10) < cutoff) await rm(join(this.directory, name), { force: true });
      }
    }
  }

  /** Recorded turns that ended at or after `sinceMs`. */
  async read(sinceMs: number): Promise<TurnStats[]> {
    const first = day(sinceMs);
    let names: string[];
    try {
      names = (await readdir(this.directory)).filter((name) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(name) && name.slice(0, 10) >= first);
    } catch (error) {
      if (missingFile(error)) return [];
      throw error;
    }
    const rows: TurnStats[] = [];
    for (const name of names.sort()) {
      for (const line of (await readFile(join(this.directory, name), "utf8")).split("\n")) {
        if (!line.trim()) continue;
        const parsed = TurnStatsSchema.safeParse(JSON.parse(line));
        if (parsed.success && parsed.data.endedAt >= sinceMs) rows.push(parsed.data);
      }
    }
    return rows;
  }
}

/** Whether this is the session's first turn: nothing recorded for it, and it was made just before the turn began. */
function firstTurn(createdAt: string | undefined, previous: PreviousTurn | null, startedAt: number): boolean {
  if (previous) return false;
  const created = createdAt ? Date.parse(createdAt) : Number.NaN;
  return !Number.isNaN(created) && startedAt - created < FIRST_TURN_WINDOW_MS;
}

/** The cost of this turn from the session's running total, or "unknown" with why. */
function turnCost(total: number | null, previous: PreviousTurn | null, provider: string, first: boolean): Pick<TurnStats, "costUsd" | "costTotalUsd" | "costUnknownReason"> {
  if (total === null) return { costUsd: "unknown", costTotalUsd: null, costUnknownReason: `${provider || "The provider"} doesn't report a cost for this session.` };
  const before = previous?.costTotalUsd ?? (first ? 0 : null);
  if (before === null) {
    return { costUsd: "unknown", costTotalUsd: total, costUnknownReason: `No earlier turn of this session was recorded, so this turn's share of its $${total.toFixed(2)} total isn't known.` };
  }
  // A lower total means the session started over (a new provider session).
  const cost = total >= before ? total - before : total;
  return { costUsd: Math.round(cost * 10_000) / 10_000, costTotalUsd: total };
}

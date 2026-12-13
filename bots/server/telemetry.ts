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

export class TurnTelemetry {
  private readonly started = new Map<string, { turnId: string | null; at: number }>();
  /** Each session's last reported running cost total. */
  private readonly costTotals = new Map<string, number>();
  private pruned = "";

  constructor(private readonly directory = join(pluginDataPath(), "telemetry"), private readonly now = () => Date.now()) {}

  onStart(event: { agent: HookAgent; turnId: string | null }): void {
    if (event.agent.background) return;
    if (this.started.size > 2_000) this.started.clear();
    this.started.set(event.agent.id, { turnId: event.turnId, at: this.now() });
  }

  /** Measures a finished turn and records it; null for background agents or when the turn can't be read. */
  async onEnd(event: TurnEnd, paseo: PaseoApi): Promise<TurnStats | null> {
    if (event.agent.background) return null;
    const endedAt = this.now();
    const start = this.started.get(event.agent.id);
    this.started.delete(event.agent.id);
    const [snapshot, page] = await Promise.all([
      paseo.agents.ref(event.agent.id).refresh().catch(() => null),
      paseo.agents.ref(event.agent.id).timeline.refetch({ direction: "tail", projection: "projected", limit: 1, wholeTurns: true }).catch(() => null),
    ]);
    const agent = snapshot?.agent;
    const items = (page?.entries ?? []).filter((entry) => !event.turnId || entry.turnId === event.turnId).map((entry) => entry.item as { type: string; name?: string; status?: string; error?: unknown });
    const usage = agent?.lastUsage;
    const startedAt = start && (start.turnId === event.turnId || !event.turnId) ? start.at : null;
    const stats: TurnStats = {
      agentId: event.agent.id,
      turnId: event.turnId,
      title: redactSecrets(agent?.title?.trim() || event.agent.title?.trim() || "Untitled session").slice(0, 200),
      cwd: event.agent.cwd,
      provider: agent?.provider ?? event.agent.provider ?? "",
      isBot: Boolean(agent?.labels?.[BOT_LABEL]),
      outcome: event.outcome.kind,
      startedAt,
      endedAt,
      durationMs: startedAt === null ? null : endedAt - startedAt,
      inputTokens: usage?.inputTokens ?? null,
      cachedInputTokens: usage?.cachedInputTokens ?? null,
      outputTokens: usage?.outputTokens ?? null,
      ...(await this.turnCost(event.agent.id, usage?.totalCostUsd ?? null)),
      contextUsedTokens: usage?.contextWindowUsedTokens ?? null,
      contextMaxTokens: usage?.contextWindowMaxTokens ?? null,
      ...toolSummary(items),
      error: event.outcome.kind === "failed" ? redactSecrets(event.outcome.error.message).slice(0, 500) : null,
    };
    stats.failures = stats.failures.map((failure) => ({ ...failure, error: redactSecrets(failure.error) }));
    await this.append(stats);
    return stats;
  }

  /** The cost of this turn from the session's running total; unknown for the first turn seen of a session. */
  private async turnCost(agentId: string, total: number | null): Promise<{ costUsd: number | null; costTotalUsd: number | null }> {
    if (total === null) return { costUsd: null, costTotalUsd: null };
    let previous = this.costTotals.get(agentId);
    if (previous === undefined) {
      const earlier = (await this.read(this.now() - 2 * 86_400_000).catch(() => [])).filter((row) => row.agentId === agentId && typeof row.costTotalUsd === "number");
      previous = earlier.at(-1)?.costTotalUsd ?? undefined;
    }
    if (this.costTotals.size > 2_000) this.costTotals.clear();
    this.costTotals.set(agentId, total);
    // A lower total means the session started over (a new provider session).
    const cost = previous === undefined ? null : total >= previous ? total - previous : total;
    return { costUsd: cost === null ? null : Math.round(cost * 10_000) / 10_000, costTotalUsd: total };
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

import { z } from "zod";
import { aggregate, statsLine } from "../../shared/telemetry";
import type { TurnTelemetry } from "../telemetry";
import { defineTool } from "./mcp";

// Where time, tokens and tool failures go across the user's sessions.

let telemetry: TurnTelemetry | null = null;

export function setTelemetry(next: TurnTelemetry | null): void {
  telemetry = next;
}

export const sessionStatsTool = defineTool({
  name: "session_stats",
  description:
    "Measured data for the user's Paseo sessions on this host: per session, turns, running time, tokens in and out, cost, tool calls and failures, and the most frequent tool failures. Pass session_id for that session's turns one by one. Use it to find what wastes time or tokens and what keeps failing.",
  input: z.object({
    since_hours: z.number().min(0.25).max(720).optional().describe("How far back, in hours. Defaults to 24."),
    session_id: z.string().max(200).optional(),
    include_bots: z.boolean().optional().describe("Include bot chats, such as yours."),
  }),
  async run({ since_hours = 24, session_id, include_bots = false }) {
    if (!telemetry) throw new Error("Session data isn't being recorded yet. Try again shortly.");
    const since = Date.now() - since_hours * 3_600_000;
    const rows = await telemetry.read(since);
    if (!session_id) return aggregate(rows, { sinceMs: since, includeBots: include_bots });
    const turns = rows.filter((row) => row.agentId === session_id);
    if (!turns.length) return "No recorded turns for that session in this period.";
    return [
      `${turns[0]!.title} | ${turns[0]!.cwd} | ${turns.length} turns`,
      ...turns.map((row) => {
        const when = new Date(row.endedAt).toLocaleString("zh-CN", { hour12: false });
        const failures = row.failures.map((failure) => `    ✗ ${failure.tool}: ${failure.error}`).join("\n");
        return `- ${when} ${row.outcome}${row.error ? ` (${row.error})` : ""} | ${statsLine(row) || "no data"}${row.costUsd === "unknown" ? ` | cost unknown: ${row.costUnknownReason ?? "not reported"}` : ""}${failures ? `\n${failures}` : ""}`;
      }),
    ].join("\n");
  },
});

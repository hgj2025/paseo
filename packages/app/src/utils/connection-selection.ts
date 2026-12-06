import { parseHostPort } from "@getpaseo/protocol/daemon-endpoints";
import type { HostConnection } from "@/types/host-connection";

export interface ConnectionCandidate {
  connectionId: string;
  connection: HostConnection;
}

export type ConnectionProbeState =
  | { status: "pending"; latencyMs: null }
  | { status: "unavailable"; latencyMs: null }
  | { status: "available"; latencyMs: number };

export interface SelectBestConnectionInput {
  candidates: ConnectionCandidate[];
  probeByConnectionId: Map<string, ConnectionProbeState>;
}

const IPV4_LOOPBACK_PATTERN = /^127(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;

function isLoopbackHost(host: string): boolean {
  const normalized = host
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "");
  if (!normalized) return false;
  return (
    normalized === "localhost" ||
    normalized.endsWith(".localhost") ||
    normalized === "::1" ||
    IPV4_LOOPBACK_PATTERN.test(normalized)
  );
}

export function isLocalDirectConnection(connection: HostConnection): boolean {
  if (connection.type === "directSocket" || connection.type === "directPipe") {
    return true;
  }
  if (connection.type !== "directTcp") {
    return false;
  }
  try {
    return isLoopbackHost(parseHostPort(connection.endpoint).host);
  } catch {
    return false;
  }
}

function getAvailableLatency(input: {
  connectionId: string;
  probeByConnectionId: Map<string, ConnectionProbeState>;
}): number | null {
  const probe = input.probeByConnectionId.get(input.connectionId);
  return probe?.status === "available" ? probe.latencyMs : null;
}

function pickLowestLatencyCandidate(
  candidates: readonly ConnectionCandidate[],
  probeByConnectionId: Map<string, ConnectionProbeState>,
): string | null {
  let bestConnectionId: string | null = null;
  let bestLatency: number | null = null;

  for (const candidate of candidates) {
    const latencyMs = getAvailableLatency({
      connectionId: candidate.connectionId,
      probeByConnectionId,
    });
    if (latencyMs === null) {
      continue;
    }
    if (bestLatency === null || latencyMs < bestLatency) {
      bestConnectionId = candidate.connectionId;
      bestLatency = latencyMs;
    }
  }

  return bestConnectionId;
}

export function selectBestConnection(input: SelectBestConnectionInput): string | null {
  const { candidates, probeByConnectionId } = input;
  if (candidates.length === 0) {
    return null;
  }

  const localCandidates = candidates.filter((candidate) =>
    isLocalDirectConnection(candidate.connection),
  );
  if (localCandidates.length > 0) {
    const localBest = pickLowestLatencyCandidate(localCandidates, probeByConnectionId);
    if (localBest) {
      return localBest;
    }
  }

  return pickLowestLatencyCandidate(candidates, probeByConnectionId);
}

import { describe, expect, it } from "vitest";
import type { HostConnection } from "@/types/host-connection";
import {
  isLocalDirectConnection,
  selectBestConnection,
  type ConnectionCandidate,
  type ConnectionProbeState,
} from "./connection-selection";

function makeDirect(id: string, endpoint: string): HostConnection {
  return { id, type: "directTcp", endpoint };
}

function makeRelay(id: string, relayEndpoint: string, daemonPublicKeyB64 = "abc"): HostConnection {
  return { id, type: "relay", relayEndpoint, daemonPublicKeyB64 };
}

function probes(input: Record<string, ConnectionProbeState>): Map<string, ConnectionProbeState> {
  return new Map(Object.entries(input));
}

describe("selectBestConnection", () => {
  it("picks the available connection with lowest latency regardless of transport", () => {
    const candidates: ConnectionCandidate[] = [
      { connectionId: "direct:a", connection: makeDirect("direct:a", "a:6767") },
      {
        connectionId: "relay:b",
        connection: makeRelay("relay:b", "relay.example:443"),
      },
    ];

    const selected = selectBestConnection({
      candidates,
      probeByConnectionId: probes({
        "direct:a": { status: "available", latencyMs: 84 },
        "relay:b": { status: "available", latencyMs: 34 },
      }),
    });

    expect(selected).toBe("relay:b");
  });

  it("picks the lowest-latency connection among mixed transport candidates", () => {
    const candidates: ConnectionCandidate[] = [
      { connectionId: "direct:a", connection: makeDirect("direct:a", "a:6767") },
      { connectionId: "direct:c", connection: makeDirect("direct:c", "c:6767") },
      {
        connectionId: "relay:b",
        connection: makeRelay("relay:b", "relay.example:443"),
      },
    ];

    const selected = selectBestConnection({
      candidates,
      probeByConnectionId: probes({
        "direct:a": { status: "available", latencyMs: 84 },
        "direct:c": { status: "available", latencyMs: 41 },
        "relay:b": { status: "available", latencyMs: 12 },
      }),
    });

    expect(selected).toBe("relay:b");
  });

  it("ignores unavailable and pending probes", () => {
    const candidates: ConnectionCandidate[] = [
      { connectionId: "direct:a", connection: makeDirect("direct:a", "a:6767") },
      {
        connectionId: "relay:b",
        connection: makeRelay("relay:b", "relay.example:443"),
      },
      { connectionId: "direct:c", connection: makeDirect("direct:c", "c:6767") },
    ];

    const selected = selectBestConnection({
      candidates,
      probeByConnectionId: probes({
        "direct:a": { status: "pending", latencyMs: null },
        "relay:b": { status: "unavailable", latencyMs: null },
        "direct:c": { status: "available", latencyMs: 41 },
      }),
    });

    expect(selected).toBe("direct:c");
  });

  it("returns null when no candidates are available", () => {
    const candidates: ConnectionCandidate[] = [
      { connectionId: "direct:a", connection: makeDirect("direct:a", "a:6767") },
      {
        connectionId: "relay:b",
        connection: makeRelay("relay:b", "relay.example:443"),
      },
    ];

    const selected = selectBestConnection({
      candidates,
      probeByConnectionId: probes({
        "direct:a": { status: "pending", latencyMs: null },
        "relay:b": { status: "unavailable", latencyMs: null },
      }),
    });

    expect(selected).toBeNull();
  });

  it("returns null when no probes are available even if candidates exist", () => {
    const candidates: ConnectionCandidate[] = [
      { connectionId: "direct:a", connection: makeDirect("direct:a", "a:6767") },
      {
        connectionId: "relay:b",
        connection: makeRelay("relay:b", "relay.example:443"),
      },
    ];

    const selected = selectBestConnection({
      candidates,
      probeByConnectionId: probes({
        "direct:a": { status: "unavailable", latencyMs: null },
        "relay:b": { status: "pending", latencyMs: null },
      }),
    });

    expect(selected).toBeNull();
  });

  it("prefers an available local loopback direct connection over a relay even with higher probe latency", () => {
    const candidates: ConnectionCandidate[] = [
      {
        connectionId: "relay:b",
        connection: makeRelay("relay:b", "relay.example:443"),
      },
      {
        connectionId: "direct:127.0.0.1:6767",
        connection: makeDirect("direct:127.0.0.1:6767", "127.0.0.1:6767"),
      },
    ];

    const selected = selectBestConnection({
      candidates,
      probeByConnectionId: probes({
        "relay:b": { status: "available", latencyMs: 5 },
        "direct:127.0.0.1:6767": { status: "available", latencyMs: 20 },
      }),
    });

    expect(selected).toBe("direct:127.0.0.1:6767");
  });

  it("falls back to relay when the local direct connection is unavailable", () => {
    const candidates: ConnectionCandidate[] = [
      {
        connectionId: "direct:127.0.0.1:6767",
        connection: makeDirect("direct:127.0.0.1:6767", "127.0.0.1:6767"),
      },
      {
        connectionId: "relay:b",
        connection: makeRelay("relay:b", "relay.example:443"),
      },
    ];

    const selected = selectBestConnection({
      candidates,
      probeByConnectionId: probes({
        "direct:127.0.0.1:6767": { status: "unavailable", latencyMs: null },
        "relay:b": { status: "available", latencyMs: 25 },
      }),
    });

    expect(selected).toBe("relay:b");
  });
});

describe("isLocalDirectConnection", () => {
  it("classifies loopback directTcp, sockets, and pipes as local direct", () => {
    expect(isLocalDirectConnection(makeDirect("direct:127.0.0.1:6767", "127.0.0.1:6767"))).toBe(
      true,
    );
    expect(isLocalDirectConnection(makeDirect("direct:localhost:6767", "localhost:6767"))).toBe(
      true,
    );
    expect(
      isLocalDirectConnection({ id: "socket:x", type: "directSocket", path: "/tmp/p.sock" }),
    ).toBe(true);
    expect(isLocalDirectConnection(makeDirect("direct:lan:6767", "10.0.0.5:6767"))).toBe(false);
    expect(isLocalDirectConnection(makeRelay("relay:b", "relay.example:443"))).toBe(false);
  });
});

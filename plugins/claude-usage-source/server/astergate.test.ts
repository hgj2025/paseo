import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { clearAsterGateCacheForTests } from "./astergate.js";
import { discover, fetchUsage } from "./usage.js";
import type { UsageInput } from "../shared/input.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("claude AsterGate gateway usage", () => {
  const dirs: string[] = [];

  afterEach(() => {
    clearAsterGateCacheForTests();
    for (const dir of dirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function createHome(): string {
    const dir = mkdtempSync(join(tmpdir(), "astergate-home-"));
    dirs.push(dir);
    return dir;
  }

  it("discovers multi-account AsterGate /me/usage, applies statusline-accounts.json, groups Kiro credits, and strips /v1", async () => {
    const home = createHome();
    const claudeDir = join(home, ".claude");
    mkdirSync(claudeDir, { recursive: true });
    writeFileSync(
      join(claudeDir, "statusline-accounts.json"),
      JSON.stringify({
        "acct-alpha-1234": "主号",
      }),
    );

    const now = Date.parse("2026-11-30T10:00:00Z");
    const fetchMock = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      expect(url.toString()).toBe("https://gateway.internal.test/me/usage");
      expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer ag_secret_token");
      return jsonResponse({
        accounts: [
          {
            account_id: "acct-beta-9999",
            label: "beta@example.com",
            provider: "claude",
            plan: "max",
            plan_raw: "default_claude_max_5x",
            current: false,
            state: "cooling",
            available_at: "2026-11-30T12:30:00Z",
            windows: [
              {
                kind: "five_hour",
                used_ratio: 0.92,
                resets_at: "2026-11-30T12:00:00Z",
                checked_at: "2026-11-30T09:59:00Z",
              },
            ],
          },
          {
            account_id: "acct-alpha-1234-full",
            label: "alpha@example.com",
            provider: "claude",
            plan: "max",
            plan_raw: "default_claude_max_20x",
            current: true,
            state: "available",
            windows: [
              {
                kind: "five_hour",
                used_ratio: 0.42,
                resets_at: "2026-11-30T14:00:00Z",
                checked_at: "2026-11-30T09:59:00Z",
              },
              {
                kind: "weekly",
                used_ratio: 0.65,
                resets_at: "2026-12-03T00:00:00Z",
                checked_at: "2026-11-30T09:59:00Z",
              },
              {
                kind: "weekly_opus",
                scope: "model",
                scoped_model: "Opus",
                used_ratio: 0.25,
                resets_at: "2026-12-03T00:00:00Z",
                checked_at: "2026-11-30T09:59:00Z",
              },
              {
                kind: "five_hour_expired",
                scope: "model",
                scoped_model: "Sonnet",
                used_ratio: 1,
                resets_at: "2026-11-30T09:00:00Z",
                checked_at: "2026-11-30T08:00:00Z",
              },
            ],
          },
          {
            account_id: "kiro-1",
            label: "k1",
            provider: "kiro",
            current: false,
            windows: [
              { kind: "monthly", limit: 1000, remaining: 750, checked_at: "2026-11-30T09:59:00Z" },
            ],
          },
          {
            account_id: "kiro-2",
            label: "k2",
            provider: "kiro",
            current: false,
            windows: [
              { kind: "monthly", limit: 1000, remaining: 500, checked_at: "2026-11-30T09:59:00Z" },
            ],
          },
        ],
      });
    }) as unknown as typeof fetch;

    const accounts = await discover(
      {
        kind: "session",
        provider: "claude",
        env: {
          HOME: home,
          ANTHROPIC_BASE_URL: "https://gateway.internal.test/v1",
          ANTHROPIC_AUTH_TOKEN: "ag_secret_token",
        },
      },
      { home, now: () => now },
      fetchMock,
    );

    // Current account sorted first, then beta, then grouped Kiro ×2.
    expect(accounts.map((a) => a.label)).toEqual(["主号", "beta", "Kiro ×2"]);
    // Secrets never leak into UsageInput.
    expect(JSON.stringify(accounts)).not.toContain("ag_secret_token");

    const reports = await Promise.all(
      accounts.map((account) =>
        fetchUsage(account.input as UsageInput, fetchMock, { now: () => now }),
      ),
    );
    // Discovery + 3 fetches share one cached /me/usage request.
    expect(fetchMock).toHaveBeenCalledTimes(1);

    expect(reports[0]).toMatchObject({
      status: "available",
      planLabel: "Ultra",
      windows: [
        { id: "five_hour", shortLabel: "5h", usedPct: 42, summary: true },
        { id: "weekly", shortLabel: "7d", usedPct: 65, summary: true },
        { id: "weekly_model_opus", shortLabel: "Opus", usedPct: 25 },
      ],
      details: [{ id: "astergate_current", label: "Session", value: "Current" }],
    });
    expect(reports[1]).toMatchObject({
      status: "available",
      planLabel: "Max",
      details: [
        {
          id: "astergate_state",
          label: "Status",
          value: "Cooldown until 2026-11-30T12:30:00.000Z",
          tone: "warning",
        },
      ],
    });
    expect(reports[2]).toMatchObject({
      status: "available",
      windows: [],
      balances: [{ id: "credits", used: 750, remaining: 1250, limit: 2000, unit: "credits" }],
      details: [{ id: "astergate_group_count", label: "Accounts", value: "2" }],
    });
  });

  it("silently returns no accounts when a non-AsterGate relay responds 404 on /me/usage", async () => {
    const home = createHome();
    const fetchMock = vi.fn(
      async () => new Response("404 page not found", { status: 404 }),
    ) as unknown as typeof fetch;

    const accounts = await discover(
      {
        kind: "session",
        provider: "claude",
        env: {
          HOME: home,
          ANTHROPIC_BASE_URL: "https://relay.example.com",
          ANTHROPIC_AUTH_TOKEN: "relay_token",
        },
      },
      { home },
      fetchMock,
    );

    expect(accounts).toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("ignores BigModel and Z.ai endpoints so zai-usage-source owns them", async () => {
    const home = createHome();
    const fetchMock = vi.fn() as unknown as typeof fetch;

    const accounts = await discover(
      {
        kind: "session",
        provider: "claude",
        env: {
          HOME: home,
          ANTHROPIC_BASE_URL: "https://open.bigmodel.cn/api/anthropic",
          ANTHROPIC_AUTH_TOKEN: "glm_token",
        },
      },
      { home },
      fetchMock,
    );

    expect(accounts).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

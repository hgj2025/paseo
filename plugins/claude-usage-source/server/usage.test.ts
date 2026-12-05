import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { clearAsterGateCacheForTests } from "./astergate.js";
import { discover, fetchUsage } from "./usage.js";
import { inputSchema, type UsageInput } from "../shared/input.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("claude relay-only usage source", () => {
  const dirs: string[] = [];

  afterEach(() => {
    clearAsterGateCacheForTests();
    for (const dir of dirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function createHome(): string {
    const dir = mkdtempSync(join(tmpdir(), "claude-relay-home-"));
    dirs.push(dir);
    return dir;
  }

  it("ignores local official Claude OAuth credentials, api.anthropic.com, and env OAuth tokens", async () => {
    const home = createHome();
    const claudeDir = join(home, ".claude");
    mkdirSync(claudeDir, { recursive: true });
    writeFileSync(
      join(claudeDir, ".credentials.json"),
      JSON.stringify({
        claudeAiOauth: {
          accessToken: "sk-ant-oat01-official",
          refreshToken: "rt_official",
          subscriptionType: "max",
          rateLimitTier: "default_5x",
        },
      }),
    );

    const fetchMock = vi.fn() as unknown as typeof fetch;

    expect(await discover({ kind: "global" }, { home, env: { HOME: home } }, fetchMock)).toEqual(
      [],
    );
    expect(
      await discover(
        {
          kind: "session",
          provider: "claude",
          env: { HOME: home, CLAUDE_CONFIG_DIR: claudeDir },
        },
        { home },
        fetchMock,
      ),
    ).toEqual([]);
    expect(
      await discover(
        {
          kind: "session",
          provider: "claude",
          env: {
            HOME: home,
            ANTHROPIC_BASE_URL: "https://api.anthropic.com",
            ANTHROPIC_AUTH_TOKEN: "official-token",
          },
        },
        { home },
        fetchMock,
      ),
    ).toEqual([]);
    expect(
      await discover(
        {
          kind: "session",
          provider: "claude",
          env: {
            HOME: home,
            CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-token",
          },
        },
        { home },
        fetchMock,
      ),
    ).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("discovers and fetches gateway accounts in global launch scope and session scope", async () => {
    const home = createHome();
    const now = Date.parse("2026-11-30T10:00:00Z");
    const fetchMock = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      expect(url.toString()).toBe("https://relay.example.test/me/usage");
      expect(new Headers(init?.headers).get("x-api-key")).toBe("sk-relay-key");
      return jsonResponse({
        accounts: [
          {
            account_id: "acct-1",
            label: "primary@example.com",
            provider: "claude",
            plan: "max",
            plan_raw: "default_claude_max_20x",
            current: true,
            state: "available",
            windows: [
              {
                kind: "five_hour",
                used_ratio: 0.35,
                resets_at: "2026-11-30T13:00:00Z",
                checked_at: "2026-11-30T09:59:00Z",
              },
              {
                kind: "weekly",
                used_ratio: 0.62,
                resets_at: "2026-12-03T00:00:00Z",
                checked_at: "2026-11-30T09:59:00Z",
              },
            ],
          },
        ],
      });
    }) as unknown as typeof fetch;

    const accounts = await discover(
      {
        kind: "global",
        launch: {
          command: "claude",
          args: [],
          env: {
            HOME: home,
            ANTHROPIC_BASE_URL: "https://relay.example.test/v1",
            ANTHROPIC_API_KEY: "sk-relay-key",
          },
        },
      },
      { home, now: () => now },
      fetchMock,
    );

    expect(accounts).toHaveLength(1);
    const parsedInput: UsageInput = inputSchema.parse(accounts[0]!.input);
    const report = await fetchUsage(parsedInput, fetchMock, { now: () => now });
    expect(report).toMatchObject({
      status: "available",
      planLabel: "Ultra",
      windows: [
        { id: "five_hour", shortLabel: "5h", usedPct: 35, summary: true },
        { id: "weekly", shortLabel: "7d", usedPct: 62, summary: true },
      ],
    });
  });

  it.each([401, 403])("reports rejected status when gateway returns HTTP %i", async (status) => {
    const home = createHome();
    const fetchMock = vi.fn(
      async () => new Response("unauthorized", { status }),
    ) as unknown as typeof fetch;

    const accounts = await discover(
      {
        kind: "session",
        provider: "claude",
        env: {
          HOME: home,
          ANTHROPIC_BASE_URL: "https://relay.example.test",
          ANTHROPIC_AUTH_TOKEN: "bad-token",
        },
      },
      { home },
      fetchMock,
    );

    expect(accounts).toHaveLength(1);
    const report = await fetchUsage(inputSchema.parse(accounts[0]!.input), fetchMock);
    expect(report).toEqual({ status: "unavailable", problem: { kind: "rejected", status } });
  });
});

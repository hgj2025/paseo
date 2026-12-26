import { describe, expect, it } from "vitest";
import {
  buildStatusLineModel,
  conversationQuota,
  formatStatusPct,
  quotaTiming,
} from "./conversation-quota";
import type { UsageReportEntry, UsageWindow } from "./types";
const entry = (windows: UsageWindow[]): UsageReportEntry => ({
  id: "account",
  sourceId: "claude",
  sourceLabel: "Claude",
  account: {},
  fetchedAt: "2026-11-13T00:00:00Z",
  report: { status: "available", windows },
});
describe("conversation quota", () => {
  it("selects five-hour usage rather than weekly or token cost, including remaining-only reports", () => {
    const value = conversationQuota([
      entry([
        { id: "weekly", label: "Weekly", usedPct: 99 },
        { id: "five_hour", label: "Session", remainingPct: 28 },
      ]),
    ]);
    expect(value?.percent).toBe(72);
    expect(value?.window.id).toBe("five_hour");
  });
  it("shows the most restrictive quota and rejects missing/invalid readings", () => {
    expect(
      conversationQuota([
        entry([{ id: "five-hour", label: "Session", usedPct: 20 }]),
        entry([{ id: "five_hour", label: "Session", usedPct: 100 }]),
      ])?.percent,
    ).toBe(100);
    expect(
      conversationQuota([
        entry([
          { id: "five_hour", label: "Session" },
          { id: "five_hour", label: "Session", usedPct: NaN },
        ]),
      ]),
    ).toBeNull();
    expect(conversationQuota([])).toBeNull();
  });
  it("counts down without turning an expired window into a false zero reading", () => {
    const window = {
      id: "five_hour",
      label: "Session",
      usedPct: 100,
      resetsAt: "2026-11-13T00:05:00Z",
    };
    expect(quotaTiming("2026-11-13T00:00:00Z", window, Date.parse("2026-11-13T00:02:00Z"))).toEqual(
      { ageMinutes: 2, resetMinutes: 3, stale: false },
    );
    expect(
      quotaTiming("2026-11-13T00:00:00Z", window, Date.parse("2026-11-13T00:06:00Z")),
    ).toMatchObject({ resetMinutes: 0, stale: true });
    expect(quotaTiming("invalid", { id: "five_hour", label: "Session" }, Date.now())).toMatchObject(
      { resetMinutes: null, ageMinutes: null, stale: true },
    );
  });

  it("formats status percentages without falsely rounding 99.6% up to 100%", () => {
    expect(formatStatusPct(0)).toBe("0%");
    expect(formatStatusPct(99.6)).toBe("99%");
    expect(formatStatusPct(100)).toBe("100%");
  });

  it("builds GLM 5H and 7D status line with reset times shown only from 50% and deduplicated when shared", () => {
    const now = Date.parse("2026-11-30T10:00:00Z");
    const model = buildStatusLineModel(
      [
        {
          id: "zai:glm-1",
          sourceId: "zai",
          sourceLabel: "Z.ai",
          account: { label: "GLM" },
          fetchedAt: "2026-11-30T09:59:00Z",
          report: {
            status: "available",
            planLabel: "GLM Coding Pro",
            windows: [
              {
                id: "five_hour",
                label: "Session",
                shortLabel: "5h",
                usedPct: 100,
                resetsAt: "2026-11-30T14:00:00Z",
              },
              {
                id: "weekly",
                label: "Weekly",
                shortLabel: "7d",
                usedPct: 47,
                resetsAt: "2026-12-03T10:00:00Z",
              },
            ],
          },
        },
      ],
      { now },
    );
    expect(model).not.toBeNull();
    expect(model?.primary.name).toBe("GLM");
    expect(model?.primary.tier).toBe("GLM Coding Pro");
    expect(model?.primary.windows.map((w) => [w.label, w.pctText, Boolean(w.resetClock)])).toEqual([
      ["5H", "100%", true],
      ["7D", "47%", false],
    ]);
  });

  it("builds multi-account AsterGate status line with current account first, model-scoped filter, held account, and credit group summary", () => {
    const now = Date.parse("2026-11-30T10:00:00Z");
    const reports: UsageReportEntry[] = [
      {
        id: "claude:ag-beta",
        sourceId: "claude",
        sourceLabel: "Claude",
        account: { label: "beta" },
        fetchedAt: "2026-11-30T09:59:00Z",
        report: {
          status: "available",
          planLabel: "Max",
          windows: [
            { id: "five_hour", label: "Session", usedPct: 95, resetsAt: "2026-11-30T12:00:00Z" },
          ],
          details: [
            {
              id: "astergate_state",
              label: "Status",
              value: "Cooldown until 2026-11-30T12:30:00.000Z",
            },
          ],
        },
      },
      {
        id: "claude:ag-alpha",
        sourceId: "claude",
        sourceLabel: "Claude",
        account: { label: "主号" },
        fetchedAt: "2026-11-30T09:59:00Z",
        report: {
          status: "available",
          planLabel: "Ultra",
          windows: [
            { id: "five_hour", label: "Session", usedPct: 60, resetsAt: "2026-11-30T14:00:00Z" },
            { id: "weekly", label: "Weekly", usedPct: 72, resetsAt: "2026-11-30T14:00:10Z" },
            {
              id: "weekly_model_opus",
              label: "Weekly · Opus",
              shortLabel: "Opus",
              usedPct: 30,
              resetsAt: "2026-12-03T00:00:00Z",
            },
            {
              id: "weekly_model_sonnet",
              label: "Weekly · Sonnet",
              shortLabel: "Sonnet",
              usedPct: 80,
              resetsAt: "2026-12-03T00:00:00Z",
            },
          ],
          details: [{ id: "astergate_current", label: "Session", value: "Current" }],
        },
      },
      {
        id: "claude:ag-kiro",
        sourceId: "claude",
        sourceLabel: "Claude",
        account: { label: "Kiro ×2" },
        fetchedAt: "2026-11-30T09:59:00Z",
        report: {
          status: "available",
          windows: [],
          balances: [
            {
              id: "credits",
              label: "Credits",
              used: 750,
              remaining: 1250,
              limit: 2000,
              unit: "credits",
            },
          ],
          details: [{ id: "astergate_group_count", label: "Accounts", value: "2" }],
        },
      },
    ];

    const model = buildStatusLineModel(reports, { model: "claude-opus-4-6[1m]", now });
    expect(model?.primary.name).toBe("主号");
    expect(model?.primary.isCurrent).toBe(true);
    expect(model?.primary.tier).toBe("Ultra");
    // 5H and 7D share the same reset clock (within 60s), so only 7D shows the clock; Opus included, Sonnet filtered out.
    expect(model?.primary.windows.map((w) => [w.label, w.pctText, Boolean(w.resetClock)])).toEqual([
      ["5H", "60%", false],
      ["7D", "72%", true],
      ["Opus", "30%", false],
    ]);
    expect(model?.others).toMatchObject([
      { name: "beta", tier: "Max", held: true },
      { name: "Kiro ×2", held: false, pctText: "38%" },
    ]);
    expect(model?.others[0]?.heldClock).toBeTruthy();
  });
});

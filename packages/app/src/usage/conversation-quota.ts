import { resolveUsageSnapshot, usedPercent } from "./model";
import { clampPct } from "./format";
import type { UsageBalance, UsageReportEntry, UsageWindow } from "./types";

/** Usage threshold above which a window shows its reset clock (matching statusline). */
export const STATUS_RESET_FROM_PCT = 50;
const SAME_RESET_MS = 60_000;
const STALE_AFTER_MS = 6 * 60_000;
const MAX_SUMMARY_ACCOUNTS = 3;

export type StatusBarTone = "low" | "mid" | "warn" | "high" | "critical";

export interface StatusWindowItem {
  id: string;
  label: string;
  pct: number;
  pctText: string;
  tone: StatusBarTone;
  resetsAtMs: number | null;
  resetClock: string | null;
}

export interface StatusCreditItem {
  pct: number;
  pctText: string;
  tone: StatusBarTone;
  leftText: string;
  limitText: string;
}

export interface StatusAccountItem {
  id: string;
  name: string;
  tier: string;
  isCurrent: boolean;
  windows: StatusWindowItem[];
  credit: StatusCreditItem | null;
  /** Present when an AsterGate account is held/cooling (`null` when resume time is unknown). */
  heldUntilMs?: number | null;
  heldClock: string | null;
  stale: boolean;
  fetchedAt: string;
}

export interface StatusSummaryAccount {
  id: string;
  name: string;
  tier: string;
  held: boolean;
  heldClock: string | null;
  windowLabel: string | null;
  pct: number | null;
  pctText: string | null;
  tone: StatusBarTone;
  resetClock: string | null;
}

export interface StatusLineModel {
  primary: StatusAccountItem;
  others: StatusSummaryAccount[];
  overflowCount: number;
  stale: boolean;
  ageMinutes: number | null;
}

/** Agent-scoped reports only; never substitute a different host/account's report. */
export function conversationQuota(reports: readonly UsageReportEntry[]) {
  const candidates = reports.flatMap((entry) =>
    entry.report.status === "available"
      ? entry.report.windows
          .filter((window) => /^(five[_-]hour|5h)$/.test(window.id) || window.shortLabel === "5h")
          .flatMap((window) => {
            const percent = usedPercent(window);
            return percent !== null && Number.isFinite(percent)
              ? [{ entry, window, percent: clampPct(percent) }]
              : [];
          })
      : [],
  );
  // If an agent reports several quotas, show the most restrictive instead of hiding it.
  return candidates.sort((a, b) => b.percent - a.percent)[0] ?? null;
}

export function quotaTiming(fetchedAt: string, window: UsageWindow, now: number) {
  const fetched = Date.parse(fetchedAt);
  const reset = window.resetsAt ? Date.parse(window.resetsAt) : NaN;
  return {
    ageMinutes: Number.isFinite(fetched) ? Math.max(0, Math.floor((now - fetched) / 60_000)) : null,
    resetMinutes: Number.isFinite(reset) ? Math.max(0, Math.ceil((reset - now) / 60_000)) : null,
    stale:
      !Number.isFinite(fetched) ||
      now - fetched > STALE_AFTER_MS ||
      (Number.isFinite(reset) && reset <= now),
  };
}

/** Whole percentage; 100% only when the window is actually spent (matching astergate-cc-mods). */
export function formatStatusPct(pct: number): string {
  const clamped = clampPct(pct);
  return `${clamped >= 100 ? 100 : Math.min(99, Math.round(clamped))}%`;
}

/** Five-step usage color ramp matching astergate-cc-mods thresholds. */
export function statusBarTone(pct: number): StatusBarTone {
  if (pct >= 95) return "critical";
  if (pct >= 88) return "high";
  if (pct >= 70) return "warn";
  if (pct >= 45) return "mid";
  return "low";
}

/** Local clock string: 'HH:MM' on the same day as `now`, otherwise 'MM-DD HH:MM'. */
export function formatStatusClock(atMs: number, now: number): string {
  const date = new Date(atMs);
  const today = new Date(now);
  const pad = (value: number) => String(value).padStart(2, "0");
  const time = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  const sameDay =
    date.getFullYear() === today.getFullYear() &&
    date.getMonth() === today.getMonth() &&
    date.getDate() === today.getDate();
  return sameDay ? time : `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${time}`;
}

function slug(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function scopedModelSlug(window: UsageWindow): string | null {
  const match = /^(?:weekly|five_hour)_model_(.+)$/.exec(window.id);
  if (match?.[1]) return slug(match[1]);
  const legacy = /^seven_day_([a-z0-9_-]+)$/i.exec(window.id);
  if (legacy?.[1]) return slug(legacy[1]);
  return null;
}

function windowAppliesToModel(window: UsageWindow, model: string | null | undefined): boolean {
  if (window.id.startsWith("weekly_surface_")) return false;
  const target = scopedModelSlug(window);
  if (!target) return true;
  if (!model) return false;
  return `-${slug(model.replace(/\[.*$/, ""))}-`.includes(`-${target}-`);
}

function windowShortTitle(window: UsageWindow): string {
  const id = window.id.toLowerCase();
  if (/^(five[_-]hour|5h)$/.test(id) || window.shortLabel?.toLowerCase() === "5h") return "5H";
  if (
    id === "weekly" ||
    id === "seven_day" ||
    window.shortLabel?.toLowerCase() === "wk" ||
    window.shortLabel?.toLowerCase() === "7d"
  ) {
    return "7D";
  }
  if (id === "monthly" || window.shortLabel?.toLowerCase() === "mo") return "MO";
  const raw = (window.shortLabel ?? window.label).trim();
  if (raw.toLowerCase().startsWith("wk ")) return raw.slice(3).trim();
  return raw;
}

function windowRank(window: UsageWindow): number {
  const title = windowShortTitle(window);
  if (title === "5H") return 0;
  if (title === "7D") return 1;
  if (title === "MO") return 2;
  return 3;
}

function formatCredits(value: number): string {
  return Math.round(value).toLocaleString("en-US");
}

function resolveCredit(balances: readonly UsageBalance[] | undefined): StatusCreditItem | null {
  const credit = balances?.find(
    (item) => item.unit === "credits" && typeof item.limit === "number" && item.limit > 0,
  );
  if (!credit || typeof credit.limit !== "number" || credit.limit <= 0) return null;
  let remaining: number | null = null;
  if (typeof credit.remaining === "number") {
    remaining = Math.max(0, Math.min(credit.limit, credit.remaining));
  } else if (typeof credit.used === "number") {
    remaining = Math.max(0, credit.limit - credit.used);
  }
  if (remaining === null) return null;
  const pct = clampPct((1 - remaining / credit.limit) * 100);
  return {
    pct,
    pctText: formatStatusPct(pct),
    tone: statusBarTone(pct),
    leftText: formatCredits(remaining),
    limitText: formatCredits(credit.limit),
  };
}

function parseHeldState(entry: UsageReportEntry): { held: boolean; heldUntilMs: number | null } {
  const snapshot = resolveUsageSnapshot(entry);
  const stateDetail = snapshot?.report.details?.find((detail) => detail.id === "astergate_state");
  if (!stateDetail) return { held: false, heldUntilMs: null };
  const match = /^Cooldown until (.+)$/.exec(stateDetail.value.trim());
  if (match?.[1]) {
    const parsed = Date.parse(match[1]);
    return { held: true, heldUntilMs: Number.isNaN(parsed) ? null : parsed };
  }
  return { held: true, heldUntilMs: null };
}

function isCurrentGatewayAccount(entry: UsageReportEntry): boolean {
  const snapshot = resolveUsageSnapshot(entry);
  return Boolean(snapshot?.report.details?.some((detail) => detail.id === "astergate_current"));
}

function groupMemberCount(entry: UsageReportEntry): number {
  const snapshot = resolveUsageSnapshot(entry);
  const detail = snapshot?.report.details?.find((item) => item.id === "astergate_group_count");
  const count = detail ? Number(detail.value) : NaN;
  return Number.isFinite(count) && count > 0 ? Math.floor(count) : 1;
}

function displayAccountName(
  entry: UsageReportEntry,
  planLabel: string | undefined,
): {
  name: string;
  tier: string;
} {
  const rawAccount = entry.account.label?.trim();
  if (rawAccount) {
    const at = rawAccount.indexOf("@");
    const clean = at > 0 ? rawAccount.slice(0, at) : rawAccount;
    return { name: clean, tier: planLabel?.trim() ?? "" };
  }
  if (planLabel?.trim()) {
    return { name: planLabel.trim(), tier: "" };
  }
  return { name: entry.sourceLabel, tier: "" };
}

function buildAccountItem(
  entry: UsageReportEntry,
  model: string | null | undefined,
  now: number,
): StatusAccountItem | null {
  const snapshot = resolveUsageSnapshot(entry);
  if (!snapshot) return null;

  const live = snapshot.report.windows
    .filter((window) => {
      if (!windowAppliesToModel(window, model)) return false;
      const pct = usedPercent(window);
      if (pct === null || !Number.isFinite(pct)) return false;
      const resetMs = window.resetsAt ? Date.parse(window.resetsAt) : NaN;
      if (Number.isFinite(resetMs) && resetMs <= now) return false;
      return true;
    })
    .sort((left, right) => windowRank(left) - windowRank(right));

  const timed = live.map((window) => {
    const pct = clampPct(usedPercent(window) ?? 0);
    const resetMs = window.resetsAt ? Date.parse(window.resetsAt) : NaN;
    return Number.isFinite(resetMs) && pct >= STATUS_RESET_FROM_PCT ? resetMs : null;
  });

  const windows: StatusWindowItem[] = live.map((window, index) => {
    const pct = clampPct(usedPercent(window) ?? 0);
    const resetMs = window.resetsAt ? Date.parse(window.resetsAt) : NaN;
    const validResetMs = Number.isFinite(resetMs) ? resetMs : null;
    const myTimed = timed[index];
    const sharedWithLater =
      myTimed !== null &&
      timed.some(
        (other, otherIndex) =>
          otherIndex > index && other !== null && Math.abs(other - myTimed) < SAME_RESET_MS,
      );
    return {
      id: window.id,
      label: windowShortTitle(window),
      pct,
      pctText: formatStatusPct(pct),
      tone: statusBarTone(pct),
      resetsAtMs: validResetMs,
      resetClock: myTimed !== null && !sharedWithLater ? formatStatusClock(myTimed, now) : null,
    };
  });

  const credit = windows.length === 0 ? resolveCredit(snapshot.report.balances) : null;
  const { held, heldUntilMs } = parseHeldState(entry);
  const isCurrent = isCurrentGatewayAccount(entry);

  if (windows.length === 0 && !credit && !held) return null;

  const fetchedMs = Date.parse(snapshot.successfulAt);
  const stale =
    snapshot.retained || !Number.isFinite(fetchedMs) || now - fetchedMs > STALE_AFTER_MS;
  const { name, tier } = displayAccountName(entry, snapshot.report.planLabel);

  return {
    id: entry.id,
    name,
    tier,
    isCurrent,
    windows,
    credit,
    ...(held ? { heldUntilMs } : {}),
    heldClock:
      held && heldUntilMs !== null && heldUntilMs > now
        ? formatStatusClock(heldUntilMs, now)
        : null,
    stale,
    fetchedAt: snapshot.successfulAt,
  };
}

/** The window nearest its limit, breaking ties toward the longer window (7D over 5H). */
function tightestWindow(windows: readonly StatusWindowItem[]): StatusWindowItem | undefined {
  return windows.reduce<StatusWindowItem | undefined>(
    (best, candidate) => (best && best.pct > candidate.pct ? best : candidate),
    undefined,
  );
}

function toSummaryAccount(account: StatusAccountItem): StatusSummaryAccount {
  if (account.heldUntilMs !== undefined) {
    return {
      id: account.id,
      name: account.name,
      tier: account.tier,
      held: true,
      heldClock: account.heldClock,
      windowLabel: null,
      pct: null,
      pctText: null,
      tone: "low",
      resetClock: null,
    };
  }
  if (account.credit) {
    return {
      id: account.id,
      name: account.name,
      tier: account.tier,
      held: false,
      heldClock: null,
      windowLabel: null,
      pct: account.credit.pct,
      pctText: account.credit.pctText,
      tone: account.credit.tone,
      resetClock: null,
    };
  }
  const tightest = tightestWindow(account.windows);
  return {
    id: account.id,
    name: account.name,
    tier: account.tier,
    held: false,
    heldClock: null,
    windowLabel: tightest?.label ?? null,
    pct: tightest?.pct ?? null,
    pctText: tightest?.pctText ?? null,
    tone: tightest?.tone ?? "low",
    resetClock: tightest?.resetClock ?? null,
  };
}

/**
 * Build the astergate-cc-mods-inspired status bar model from an agent's usage reports:
 * current/primary account in full (`5H`, `7D`, active model window, or credits), followed
 * by a compact summary of any additional gateway pool accounts.
 */
export function buildStatusLineModel(
  reports: readonly UsageReportEntry[],
  options: { model?: string | null; now?: number } = {},
): StatusLineModel | null {
  const now = options.now ?? Date.now();
  const entriesWithAccounts: Array<{ entry: UsageReportEntry; account: StatusAccountItem }> = [];
  for (const entry of reports) {
    const account = buildAccountItem(entry, options.model, now);
    if (account) entriesWithAccounts.push({ entry, account });
  }
  if (entriesWithAccounts.length === 0) return null;

  // Current gateway account first; otherwise preserve discovery order (most restrictive 5h first if single source).
  entriesWithAccounts.sort((a, b) => Number(b.account.isCurrent) - Number(a.account.isCurrent));

  const primary = entriesWithAccounts[0]!.account;
  const remaining = entriesWithAccounts.slice(1);
  const visibleOthers = remaining
    .slice(0, MAX_SUMMARY_ACCOUNTS)
    .map(({ account }) => toSummaryAccount(account));
  const overflowCount = remaining
    .slice(MAX_SUMMARY_ACCOUNTS)
    .reduce((sum, { entry }) => sum + groupMemberCount(entry), 0);

  const fetchedMs = Date.parse(primary.fetchedAt);
  const ageMinutes = Number.isFinite(fetchedMs)
    ? Math.max(0, Math.floor((now - fetchedMs) / 60_000))
    : null;

  return {
    primary,
    others: visibleOthers,
    overflowCount,
    stale: primary.stale,
    ageMinutes,
  };
}

import { promises as fs } from "node:fs";
import http from "node:http";
import https from "node:https";
import { homedir } from "node:os";
import { join } from "node:path";
import tls from "node:tls";
import {
  hashAccountKey,
  toneFromUsedPct,
  unavailable,
  windowFromUsedPct,
  type UsageAccount,
  type UsageBalance,
  type UsageDetail,
  type UsageReport,
  type UsageWindow,
} from "@getpaseo/plugin/server/usage";

const BIGMODEL_HOST_SUFFIX = "bigmodel.cn";
const ZAI_HOST_SUFFIX = "z.ai";
const REPORT_CACHE_MS = 15_000;
const NEGATIVE_PROBE_CACHE_MS = 60_000;
const REQUEST_TIMEOUT_MS = 10_000;
const CREDIT_KINDS = new Set(["monthly", "kiro_free_trial", "kiro_bonus"]);

export interface AsterGateWindow {
  kind: string;
  label: string;
  model: string | null;
  pct: number;
  resetsAt: number | null;
  durationSeconds?: number;
}

export interface AsterGateCredit {
  left: number;
  limit: number;
}

export interface AsterGateAccount {
  id: string;
  name: string;
  tier: string;
  isCurrent: boolean;
  windows: AsterGateWindow[];
  provider: string;
  credit: AsterGateCredit | null;
  heldUntil?: number | null;
}

export type AsterGateRow =
  | { kind: "account"; rowKey: string; account: AsterGateAccount }
  | {
      kind: "group";
      rowKey: string;
      provider: string;
      count: number;
      credit: AsterGateCredit;
      isCurrent: boolean;
      current: string | null;
    };

interface GatewayConfig {
  url: string;
  headers: Record<string, string>;
  proxyUrl: string | null;
  namesPaths: string[];
}

type GatewayFetchOutcome =
  | { kind: "rows"; rows: AsterGateRow[] }
  | { kind: "rejected"; status: number }
  | { kind: "unsupported" }
  | { kind: "error"; message: string };

const gatewayConfigs = new Map<string, GatewayConfig>();
const gatewayCache = new Map<string, { at: number; ttlMs: number; outcome: GatewayFetchOutcome }>();
const gatewayInflight = new Map<string, Promise<GatewayFetchOutcome>>();

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function clamp(value: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, value));
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function finiteNumber(value: unknown): number | null {
  let parsed = NaN;
  if (typeof value === "number") parsed = value;
  else if (typeof value === "string" && value.trim()) parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function slug(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function matchesHost(hostname: string, suffix: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === suffix || lower.endsWith(`.${suffix}`);
}

function parseTimestampMs(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value > 1e12 ? value : value * 1000;
  }
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? null : parsed;
  }
  return null;
}

function resolveGatewayAuth(
  env: NodeJS.ProcessEnv,
): { headers: Record<string, string>; fingerprint: string } | null {
  const headers: Record<string, string> = { Accept: "application/json" };
  const authToken = (env.ANTHROPIC_AUTH_TOKEN ?? "").trim();
  if (authToken) {
    headers["Authorization"] = `Bearer ${authToken}`;
    return { headers, fingerprint: `bearer:${authToken}` };
  }
  const apiKey = (env.ANTHROPIC_API_KEY ?? "").trim();
  if (apiKey) {
    headers["x-api-key"] = apiKey;
    return { headers, fingerprint: `apikey:${apiKey}` };
  }
  return null;
}

function resolveGatewayProxy(
  protocol: string,
  hostname: string,
  env: NodeJS.ProcessEnv,
): string | null {
  const schemeProxy =
    protocol === "https:" ? env.HTTPS_PROXY || env.https_proxy : env.HTTP_PROXY || env.http_proxy;
  const candidate = (schemeProxy || env.ALL_PROXY || env.all_proxy || "").trim();
  const noProxy = env.NO_PROXY || env.no_proxy || "";
  return candidate && !isBypassedByNoProxy(hostname, noProxy) ? candidate : null;
}

function resolveNamesPaths(env: NodeJS.ProcessEnv, home: string): string[] {
  const paths: string[] = [];
  const configDir = env.CLAUDE_CONFIG_DIR?.trim();
  if (configDir) paths.push(join(configDir, "statusline-accounts.json"));
  const defaultPath = join(home, ".claude", "statusline-accounts.json");
  if (!paths.includes(defaultPath)) paths.push(defaultPath);
  return paths;
}

/** Resolve an AsterGate-compatible `GET /me/usage` endpoint from Claude launch env. */
export function resolveAsterGateGateway(
  env: NodeJS.ProcessEnv,
  home: string = env.HOME || env.USERPROFILE || homedir(),
): (GatewayConfig & { gatewayKey: string }) | null {
  let base = (env.ANTHROPIC_BASE_URL ?? "").trim().replace(/\/+$/, "");
  if (!base) return null;
  let parsed: URL;
  try {
    parsed = new URL(base);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
  const hostname = parsed.hostname.toLowerCase();
  if (
    hostname === "api.anthropic.com" ||
    matchesHost(hostname, BIGMODEL_HOST_SUFFIX) ||
    matchesHost(hostname, ZAI_HOST_SUFFIX)
  ) {
    return null;
  }
  const auth = resolveGatewayAuth(env);
  if (!auth) return null;
  if (/\/v1$/i.test(base)) base = base.slice(0, -3);
  const url = `${base}/me/usage`;
  const proxyUrl = resolveGatewayProxy(parsed.protocol, hostname, env);
  const namesPaths = resolveNamesPaths(env, home);
  const gatewayKey = hashAccountKey(`${url}\0${auth.fingerprint}\0${proxyUrl ?? ""}`);
  return { gatewayKey, url, headers: auth.headers, proxyUrl, namesPaths };
}

function isBypassedByNoProxy(hostname: string, noProxy: string): boolean {
  const lower = hostname.toLowerCase();
  for (const rawEntry of noProxy.split(",")) {
    const entry = rawEntry.trim().toLowerCase().replace(/:\d+$/, "");
    if (!entry) continue;
    if (entry === "*") return true;
    const normalized = entry.startsWith(".") ? entry.slice(1) : entry;
    if (lower === normalized || lower.endsWith(`.${normalized}`)) return true;
  }
  return false;
}

/** Parse `~/.claude/statusline-accounts.json` overrides (`{ accountIdOrPrefix: displayName }`). */
export function parseAccountNames(rawText: string): Record<string, string> {
  let raw: unknown;
  try {
    raw = JSON.parse(rawText);
  } catch {
    return {};
  }
  if (!isRecord(raw)) return {};
  const names: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) {
    let resolved = "";
    if (typeof value === "string") resolved = value.trim();
    else if (typeof value === "number" && Number.isFinite(value)) resolved = String(value);
    if (resolved) names[key.trim().toLowerCase()] = resolved;
  }
  return names;
}

async function loadAccountNames(paths: readonly string[]): Promise<Record<string, string>> {
  for (const filePath of paths) {
    try {
      const content = await fs.readFile(filePath, "utf8");
      const parsed = parseAccountNames(content);
      if (Object.keys(parsed).length > 0) return parsed;
    } catch {
      // Missing or unreadable optional overrides file.
    }
  }
  return {};
}

function resolveAccountDisplayName(
  names: Record<string, string>,
  accountId: string,
  label: string,
): string {
  const key = accountId.trim().toLowerCase();
  let chosen = names[key];
  if (!chosen) {
    for (const [prefix, name] of Object.entries(names)) {
      if (prefix.length >= 8 && key.startsWith(prefix)) {
        chosen = name;
        break;
      }
    }
  }
  const resolved = chosen || label.trim() || key.slice(0, 8) || "?";
  const atIndex = resolved.indexOf("@");
  return atIndex > 0 ? resolved.slice(0, atIndex) : resolved;
}

export function normalizePlanTier(
  provider: string,
  plan: string,
  planRaw: string,
  planDisplayName: string,
): string {
  if (!provider || provider === "claude") {
    const combined = `${planRaw} ${planDisplayName}`.toLowerCase();
    const multiplier = /(\d+)\s*x(?![a-z0-9])/.exec(combined)?.[1];
    if (multiplier === "20" || combined.includes("ultra")) return "Ultra";
    if (multiplier === "5") return "Max";
  }
  const clean = plan.trim();
  return clean ? clean[0]!.toUpperCase() + clean.slice(1) : "";
}

interface CheckedReading {
  checked: string;
  at: number;
}

function notNewer(a: CheckedReading, b: CheckedReading): boolean {
  if (Number.isNaN(a.at) !== Number.isNaN(b.at)) return Number.isNaN(a.at);
  return Number.isNaN(a.at) ? a.checked <= b.checked : a.at <= b.at;
}

function describeGatewayWindow(
  raw: Record<string, unknown>,
): { label: string; model: string | null; rank: number; durationSeconds?: number } | null {
  const kind = String(raw.kind ?? "");
  const scoped = typeof raw.scoped_model === "string" ? raw.scoped_model.trim() : "";
  if (!scoped && raw.scope !== "model") {
    if (kind === "five_hour")
      return { label: "5H", model: null, rank: 0, durationSeconds: 5 * 3600 };
    if (kind === "weekly") return { label: "7D", model: null, rank: 1, durationSeconds: 7 * 86400 };
    return null;
  }
  const model = slug(scoped);
  if (!model) return null;
  if (kind.startsWith("weekly_"))
    return { label: scoped, model, rank: 3, durationSeconds: 7 * 86400 };
  if (kind.startsWith("five_hour_"))
    return { label: `${scoped} 5H`, model, rank: 2, durationSeconds: 5 * 3600 };
  return null;
}

function parseAccountWindows(rawWindows: unknown): AsterGateWindow[] {
  const picked = new Map<string, CheckedReading & { rank: number; window: AsterGateWindow }>();
  for (const raw of Array.isArray(rawWindows) ? rawWindows : []) {
    if (!isRecord(raw) || raw.used_ratio == null) continue;
    const named = describeGatewayWindow(raw);
    if (!named) continue;
    const kind = String(raw.kind);
    const checked = String(raw.checked_at || "");
    const reading: CheckedReading = { checked, at: Date.parse(checked) };
    const held = picked.get(kind);
    if (held && notNewer(reading, held)) continue;
    const ratio = finiteNumber(raw.used_ratio);
    if (ratio === null) continue;
    picked.set(kind, {
      ...reading,
      rank: named.rank,
      window: {
        kind,
        label: named.label,
        model: named.model,
        pct: clamp(ratio * 100, 0, 100),
        resetsAt: parseTimestampMs(raw.resets_at),
        durationSeconds: named.durationSeconds,
      },
    });
  }
  return [...picked.values()].sort((a, b) => a.rank - b.rank).map((entry) => entry.window);
}

function parseCreditAllowance(
  raw: Record<string, unknown>,
  kind: string,
  now: number,
): AsterGateCredit | null {
  const limit = finiteNumber(raw.limit);
  const left = finiteNumber(raw.remaining);
  const ends = parseTimestampMs(raw.resets_at);
  const expired = kind !== "monthly" && ends !== null && ends <= now;
  if (limit === null || limit <= 0 || left === null || expired) return null;
  return { left: clamp(left, 0, limit), limit };
}

function parseAccountCredit(rawWindows: unknown, now: number): AsterGateCredit | null {
  const picked = new Map<string, CheckedReading & { credit: AsterGateCredit | null }>();
  for (const raw of Array.isArray(rawWindows) ? rawWindows : []) {
    if (!isRecord(raw) || raw.scope === "model" || raw.scoped_model) continue;
    const kind = String(raw.kind ?? "");
    if (!CREDIT_KINDS.has(kind)) continue;
    const checked = String(raw.checked_at || "");
    const reading: CheckedReading = { checked, at: Date.parse(checked) };
    const held = picked.get(kind);
    if (held && notNewer(reading, held)) continue;
    picked.set(kind, { ...reading, credit: parseCreditAllowance(raw, kind, now) });
  }
  let left = 0;
  let limit = 0;
  for (const entry of picked.values()) {
    if (!entry.credit) continue;
    left += entry.credit.left;
    limit += entry.credit.limit;
  }
  return limit > 0 ? { left, limit } : null;
}

function providerDisplayLabel(provider: string): string {
  return provider ? provider[0]!.toUpperCase() + provider.slice(1) : "?";
}

export function parseAsterGateRows(
  payload: unknown,
  names: Record<string, string>,
  now = Date.now(),
): AsterGateRow[] | null {
  if (!isRecord(payload) || !Array.isArray(payload.accounts)) return null;
  const accounts: AsterGateAccount[] = payload.accounts.map((entry, index) => {
    const e = isRecord(entry) ? entry : {};
    const provider = text(e.provider).toLowerCase();
    const state = text(e.state).toLowerCase();
    const back = parseTimestampMs(text(e.available_at));
    const rawId = text(e.account_id) || text(e.label) || `acct-${index}`;
    return {
      id: rawId,
      name: resolveAccountDisplayName(names, rawId, text(e.label)),
      tier: normalizePlanTier(provider, text(e.plan), text(e.plan_raw), text(e.plan_display_name)),
      isCurrent: e.current === true,
      windows: parseAccountWindows(e.windows),
      provider,
      credit: parseAccountCredit(e.windows, now),
      ...(state && state !== "available" ? { heldUntil: back } : {}),
    };
  });

  const creditless = (account: AsterGateAccount) =>
    account.windows.length === 0 && Boolean(account.provider);
  const members = new Map<string, AsterGateAccount[]>();
  for (const account of accounts) {
    if (!creditless(account)) continue;
    const list = members.get(account.provider) ?? [];
    list.push(account);
    members.set(account.provider, list);
  }
  const grouped = new Set(
    [...members]
      .filter(([, group]) => group.length >= 2 && group.some((account) => account.credit))
      .map(([provider]) => provider),
  );

  const rows: AsterGateRow[] = [];
  const seenRowKeys = new Set<string>();
  const uniqueRowKey = (base: string) => {
    const clean = base.replace(/[^A-Za-z0-9._-]/g, "-").slice(0, 48) || "acct";
    if (!seenRowKeys.has(clean)) {
      seenRowKeys.add(clean);
      return clean;
    }
    let suffix = 2;
    while (seenRowKeys.has(`${clean}-${suffix}`)) suffix += 1;
    const next = `${clean}-${suffix}`;
    seenRowKeys.add(next);
    return next;
  };

  for (const account of accounts) {
    if (!creditless(account) || !grouped.has(account.provider)) {
      rows.push({
        kind: "account",
        rowKey: uniqueRowKey(`acct-${hashAccountKey(account.id).slice(0, 12)}`),
        account,
      });
      continue;
    }
    if (rows.some((row) => row.kind === "group" && row.provider === account.provider)) continue;
    const group = members.get(account.provider)!;
    const current = group.find((item) => item.isCurrent);
    rows.push({
      kind: "group",
      rowKey: uniqueRowKey(`grp-${slug(account.provider) || "pool"}`),
      provider: account.provider,
      count: group.length,
      credit: group.reduce(
        (acc, item) =>
          item.credit
            ? { left: acc.left + item.credit.left, limit: acc.limit + item.credit.limit }
            : acc,
        { left: 0, limit: 0 },
      ),
      isCurrent: Boolean(current),
      current: current?.name ?? null,
    });
  }

  return rows.sort((a, b) => {
    const aCurrent = a.kind === "account" ? a.account.isCurrent : a.isCurrent;
    const bCurrent = b.kind === "account" ? b.account.isCurrent : b.isCurrent;
    return Number(bCurrent) - Number(aCurrent);
  });
}

function rowToUsageReport(row: AsterGateRow, now: number): UsageReport {
  if (row.kind === "group") {
    const balances: UsageBalance[] = [];
    if (row.credit.limit > 0) {
      const used = Math.max(0, row.credit.limit - row.credit.left);
      balances.push({
        id: "credits",
        label: "Credits",
        used,
        remaining: row.credit.left,
        limit: row.credit.limit,
        unit: "credits",
        tone: toneFromUsedPct((used / row.credit.limit) * 100),
      });
    }
    const details: UsageDetail[] = [
      { id: "astergate_group_count", label: "Accounts", value: String(row.count) },
    ];
    if (row.isCurrent) {
      details.push({
        id: "astergate_current",
        label: "Session",
        value: row.current ?? "Current",
      });
    }
    return {
      status: "available",
      windows: [],
      balances,
      details,
    };
  }

  const { account } = row;
  const windows: UsageWindow[] = [];
  for (const w of account.windows) {
    // Filter out expired readings so stale windows never remain stuck.
    if (w.resetsAt !== null && w.resetsAt <= now) continue;
    const resetsAt = w.resetsAt !== null ? new Date(w.resetsAt).toISOString() : null;
    if (w.kind === "five_hour") {
      windows.push(
        windowFromUsedPct({
          id: "five_hour",
          label: "Session",
          shortLabel: "5h",
          summary: true,
          utilizationPct: w.pct,
          durationSeconds: 5 * 3600,
          resetsAt,
          tone: toneFromUsedPct(w.pct),
        }),
      );
    } else if (w.kind === "weekly") {
      windows.push(
        windowFromUsedPct({
          id: "weekly",
          label: "Weekly",
          shortLabel: "7d",
          summary: true,
          utilizationPct: w.pct,
          durationSeconds: 7 * 86400,
          resetsAt,
          tone: toneFromUsedPct(w.pct),
        }),
      );
    } else if (w.model) {
      const isFiveHour = w.kind.startsWith("five_hour_");
      windows.push(
        windowFromUsedPct({
          id: `${isFiveHour ? "five_hour" : "weekly"}_model_${w.model}`,
          label: `${isFiveHour ? "5h" : "Weekly"} · ${w.label}`,
          shortLabel: w.label,
          summary: false,
          utilizationPct: w.pct,
          durationSeconds: w.durationSeconds,
          resetsAt,
          tone: toneFromUsedPct(w.pct),
        }),
      );
    }
  }

  const balances: UsageBalance[] = [];
  if (account.credit && account.credit.limit > 0) {
    const used = Math.max(0, account.credit.limit - account.credit.left);
    balances.push({
      id: "credits",
      label: "Credits",
      used,
      remaining: account.credit.left,
      limit: account.credit.limit,
      unit: "credits",
      tone: toneFromUsedPct((used / account.credit.limit) * 100),
    });
  }

  const details: UsageDetail[] = [];
  if (account.isCurrent) {
    details.push({ id: "astergate_current", label: "Session", value: "Current" });
  }
  if (account.heldUntil !== undefined) {
    details.push({
      id: "astergate_state",
      label: "Status",
      value:
        account.heldUntil !== null
          ? `Cooldown until ${new Date(account.heldUntil).toISOString()}`
          : "Unavailable",
      tone: "warning",
    });
  }

  return {
    status: "available",
    planLabel: account.tier || undefined,
    windows,
    balances,
    details,
  };
}

function resolvePort(url: URL): number {
  if (url.port) return Number(url.port);
  return url.protocol === "https:" ? 443 : 80;
}

function fetchViaHttpProxy(
  targetUrl: string,
  headers: Record<string, string>,
  proxyUrl: string,
): Promise<{ status: number; body: string }> {
  const target = new URL(targetUrl);
  const proxy = new URL(proxyUrl);
  const proxyPort = resolvePort(proxy);
  const targetPort = resolvePort(target);

  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (err: Error | null, result?: { status: number; body: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(result!);
    };
    const timer = setTimeout(
      () => finish(new Error("Gateway usage request timed out")),
      REQUEST_TIMEOUT_MS,
    );

    const proxyAuth =
      proxy.username || proxy.password
        ? `Basic ${Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString("base64")}`
        : undefined;

    if (target.protocol === "http:") {
      const req = http.request(
        {
          host: proxy.hostname,
          port: proxyPort,
          method: "GET",
          path: target.href,
          headers: {
            ...headers,
            Host: target.host,
            ...(proxyAuth ? { "Proxy-Authorization": proxyAuth } : {}),
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk: Buffer) => chunks.push(chunk));
          res.on("end", () =>
            finish(null, {
              status: res.statusCode ?? 0,
              body: Buffer.concat(chunks).toString("utf8"),
            }),
          );
          res.on("error", (err) => finish(err));
        },
      );
      req.on("error", (err) => finish(err));
      req.end();
      return;
    }

    const connectReq = http.request({
      host: proxy.hostname,
      port: proxyPort,
      method: "CONNECT",
      path: `${target.hostname}:${targetPort}`,
      headers: {
        Host: `${target.hostname}:${targetPort}`,
        ...(proxyAuth ? { "Proxy-Authorization": proxyAuth } : {}),
      },
    });
    connectReq.on("connect", (res, socket) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        finish(new Error(`Proxy CONNECT failed with status ${res.statusCode ?? 0}`));
        return;
      }
      const tlsSocket = tls.connect({
        socket,
        servername: target.hostname,
      });
      const req = https.request(
        {
          hostname: target.hostname,
          port: targetPort,
          path: `${target.pathname}${target.search}`,
          method: "GET",
          headers,
          createConnection: () => tlsSocket,
        },
        (upstreamRes) => {
          const chunks: Buffer[] = [];
          upstreamRes.on("data", (chunk: Buffer) => chunks.push(chunk));
          upstreamRes.on("end", () =>
            finish(null, {
              status: upstreamRes.statusCode ?? 0,
              body: Buffer.concat(chunks).toString("utf8"),
            }),
          );
          upstreamRes.on("error", (err) => finish(err));
        },
      );
      req.on("error", (err) => finish(err));
      req.end();
    });
    connectReq.on("error", (err) => finish(err));
    connectReq.end();
  });
}

async function fetchGatewayOutcome(
  gatewayKey: string,
  config: GatewayConfig,
  fetchApi: typeof fetch,
  now: () => number,
  bypassCache = false,
): Promise<GatewayFetchOutcome> {
  const currentNow = now();
  const cached = gatewayCache.get(gatewayKey);
  if (!bypassCache && cached && currentNow - cached.at < cached.ttlMs) {
    return cached.outcome;
  }
  const inflight = gatewayInflight.get(gatewayKey);
  if (inflight) return inflight;

  const task = (async (): Promise<GatewayFetchOutcome> => {
    try {
      let status: number;
      let rawText: string;
      const shouldUseCustomProxy =
        fetchApi === fetch && config.proxyUrl !== null && /^https?:\/\//i.test(config.proxyUrl);

      if (shouldUseCustomProxy) {
        const proxied = await fetchViaHttpProxy(config.url, config.headers, config.proxyUrl!);
        status = proxied.status;
        rawText = proxied.body;
      } else {
        const res = await fetchApi(config.url, {
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
          headers: config.headers,
        });
        status = res.status;
        rawText = await res.text();
      }

      if (status === 401 || status === 403) {
        const outcome: GatewayFetchOutcome = { kind: "rejected", status };
        gatewayCache.set(gatewayKey, { at: now(), ttlMs: REPORT_CACHE_MS, outcome });
        return outcome;
      }
      if (status === 404 || status === 405 || status === 501) {
        const outcome: GatewayFetchOutcome = { kind: "unsupported" };
        gatewayCache.set(gatewayKey, { at: now(), ttlMs: NEGATIVE_PROBE_CACHE_MS, outcome });
        return outcome;
      }
      if (status < 200 || status >= 300) {
        return { kind: "error", message: `Gateway usage API returned ${status}` };
      }

      let body: unknown;
      try {
        body = JSON.parse(rawText);
      } catch {
        const outcome: GatewayFetchOutcome = { kind: "unsupported" };
        gatewayCache.set(gatewayKey, { at: now(), ttlMs: NEGATIVE_PROBE_CACHE_MS, outcome });
        return outcome;
      }
      const names = await loadAccountNames(config.namesPaths);
      const rows = parseAsterGateRows(body, names, now());
      if (!rows) {
        const outcome: GatewayFetchOutcome = { kind: "unsupported" };
        gatewayCache.set(gatewayKey, { at: now(), ttlMs: NEGATIVE_PROBE_CACHE_MS, outcome });
        return outcome;
      }
      const outcome: GatewayFetchOutcome = { kind: "rows", rows };
      gatewayCache.set(gatewayKey, { at: now(), ttlMs: REPORT_CACHE_MS, outcome });
      return outcome;
    } catch (error) {
      return {
        kind: "error",
        message: error instanceof Error ? error.message : String(error),
      };
    }
  })();

  gatewayInflight.set(gatewayKey, task);
  try {
    return await task;
  } finally {
    if (gatewayInflight.get(gatewayKey) === task) gatewayInflight.delete(gatewayKey);
  }
}

export async function discoverAsterGateAccounts(
  env: NodeJS.ProcessEnv,
  home: string,
  fetchApi: typeof fetch = fetch,
  now: () => number = Date.now,
): Promise<UsageAccount[]> {
  const gateway = resolveAsterGateGateway(env, home);
  if (!gateway) return [];
  const { gatewayKey, ...config } = gateway;
  gatewayConfigs.set(gatewayKey, config);

  const outcome = await fetchGatewayOutcome(gatewayKey, config, fetchApi, now);
  if (outcome.kind === "unsupported") return [];
  if (outcome.kind === "rejected" || outcome.kind === "error") {
    return [
      {
        key: `ag-${gatewayKey.slice(0, 12)}`,
        label: new URL(config.url).hostname,
        harness: "Claude",
        provider: "claude",
        input: { route: { store: "astergate", gatewayKey, rowKey: "__gateway__" } },
      },
    ];
  }
  return outcome.rows.map((row) => ({
    key: `ag-${gatewayKey.slice(0, 8)}-${row.rowKey}`,
    label:
      row.kind === "account"
        ? row.account.name
        : `${providerDisplayLabel(row.provider)} ×${row.count}`,
    harness: "Claude",
    provider: "claude",
    input: { route: { store: "astergate", gatewayKey, rowKey: row.rowKey } },
  }));
}

export async function fetchAsterGateUsage(
  route: { store: "astergate"; gatewayKey: string; rowKey: string },
  fetchApi: typeof fetch = fetch,
  now: () => number = Date.now,
): Promise<UsageReport> {
  const config = gatewayConfigs.get(route.gatewayKey);
  if (!config) throw new Error("AsterGate gateway configuration is no longer active");
  const outcome = await fetchGatewayOutcome(route.gatewayKey, config, fetchApi, now);
  if (outcome.kind === "rejected") {
    return unavailable({ kind: "rejected", status: outcome.status });
  }
  if (outcome.kind === "unsupported") {
    return unavailable({ kind: "no_quota", detail: "Gateway does not expose /me/usage" });
  }
  if (outcome.kind === "error") {
    throw new Error(outcome.message);
  }
  const row = outcome.rows.find((candidate) => candidate.rowKey === route.rowKey);
  if (!row) {
    return unavailable({ kind: "no_quota", detail: "Account no longer reported by gateway" });
  }
  return rowToUsageReport(row, now());
}

/** Test helper to clear module-level AsterGate caches between isolated unit tests. */
export function clearAsterGateCacheForTests(): void {
  gatewayConfigs.clear();
  gatewayCache.clear();
  gatewayInflight.clear();
}

import type { UsageInput } from "../shared/input.js";
import { promises as fs } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import {
  hashAccountKey,
  toneFromUsedPct,
  unavailable,
  windowFromReportedDuration,
  windowFromUsedPct,
  type UsageAccount,
  type UsageScope,
  type UsageReport,
  type UsageDetail,
  type UsageWindow,
} from "@getpaseo/plugin/server/usage";

const DEFAULT_ZAI_ORIGIN = "https://api.z.ai";
const BIGMODEL_HOST_SUFFIX = "bigmodel.cn";
const ZAI_HOST_SUFFIX = "z.ai";

const ApiOptionalStringSchema = z.preprocess(
  (value) => (value == null ? undefined : value),
  z.coerce.string().optional(),
);

const ApiNumberSchema = z.coerce.number().finite();

const ZaiUsageResponseSchema = z.object({
  data: z
    .array(
      z.object({
        productName: ApiOptionalStringSchema,
        status: ApiOptionalStringSchema,
        purchaseTime: ApiOptionalStringSchema,
        valid: ApiOptionalStringSchema,
      }),
    )
    .optional(),
});

const ZaiQuotaLimitItemSchema = z.object({
  type: ApiOptionalStringSchema,
  unit: ApiNumberSchema.optional(),
  number: ApiNumberSchema.optional(),
  usage: ApiNumberSchema.optional(),
  currentValue: ApiNumberSchema.optional(),
  remaining: ApiNumberSchema.optional(),
  percentage: ApiNumberSchema.optional(),
  nextResetTime: ApiNumberSchema.optional(),
});

const ZaiQuotaLimitResponseSchema = z.object({
  code: ApiNumberSchema.optional(),
  success: z.boolean().optional(),
  data: z
    .object({
      limits: z.array(ZaiQuotaLimitItemSchema).optional(),
      level: ApiOptionalStringSchema,
    })
    .nullish(),
});

type ZaiQuotaLimitItem = z.infer<typeof ZaiQuotaLimitItemSchema>;

/** The credentials file the `glm-acp-agent` CLI writes. */
const ZaiCredentialsSchema = z.object({
  z_ai_api_key: z.string().optional(),
});

/**
 * In-memory credential map for gateway-discovered GLM / Z.ai accounts so raw tokens
 * never enter `UsageInput` or daemon cache keys.
 */
const gatewayTokenStore = new Map<string, { token: string; origin: string }>();

function matchesHost(hostname: string, suffix: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === suffix || lower.endsWith(`.${suffix}`);
}

export function resolveGlmOrigin(baseUrl: string | undefined): string | null {
  const trimmed = baseUrl?.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    if (
      matchesHost(parsed.hostname, BIGMODEL_HOST_SUFFIX) ||
      matchesHost(parsed.hostname, ZAI_HOST_SUFFIX)
    ) {
      return parsed.origin;
    }
    return null;
  } catch {
    return null;
  }
}

function durationSecondsForLimit(
  unit: number | undefined,
  count: number | undefined,
): number | null {
  if (typeof unit !== "number" || typeof count !== "number" || count <= 0) return null;
  switch (unit) {
    case 5:
      return count * 60;
    case 3:
      return count * 3600;
    case 1:
      return count * 86400;
    case 6:
      return count * 7 * 86400;
    default:
      return null;
  }
}

function usedPctForLimit(item: ZaiQuotaLimitItem): number | null {
  if (typeof item.percentage === "number" && Number.isFinite(item.percentage)) {
    return Math.max(0, Math.min(100, item.percentage));
  }
  if (typeof item.usage === "number" && item.usage > 0) {
    let used: number | null = null;
    if (typeof item.currentValue === "number") {
      used = item.currentValue;
    } else if (typeof item.remaining === "number") {
      used = item.usage - item.remaining;
    }
    if (used !== null && Number.isFinite(used)) {
      return Math.max(0, Math.min(100, (used / item.usage) * 100));
    }
  }
  return null;
}

function resetIsoFromEpochMs(value: number | undefined): string | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return null;
  return new Date(value).toISOString();
}

function formatCreditCount(value: number): string {
  return Math.round(value).toLocaleString("en-US");
}

function buildLimitWindow(
  item: ZaiQuotaLimitItem,
  usedPct: number,
  resetsAt: string | null,
  tone: UsageWindow["tone"],
): { rank: number; window: UsageWindow; detailLabelPrefix: string } {
  const rawType = item.type?.toUpperCase() ?? "CREDIT_LIMIT";
  const isPrimaryCredit = rawType === "CREDIT_LIMIT" || rawType === "TOKENS_LIMIT";
  const durationSeconds = durationSecondsForLimit(item.unit, item.number);

  if (isPrimaryCredit && durationSeconds === 18_000) {
    return {
      rank: 0,
      detailLabelPrefix: "5h",
      window: windowFromUsedPct({
        id: "five_hour",
        label: "Session",
        shortLabel: "5h",
        summary: true,
        utilizationPct: usedPct,
        durationSeconds,
        resetsAt,
        tone,
      }),
    };
  }
  if (isPrimaryCredit && durationSeconds === 604_800) {
    return {
      rank: 1,
      detailLabelPrefix: "Weekly",
      window: windowFromUsedPct({
        id: "weekly",
        label: "Weekly",
        shortLabel: "7d",
        summary: true,
        utilizationPct: usedPct,
        durationSeconds,
        resetsAt,
        tone,
      }),
    };
  }
  if (isPrimaryCredit && item.unit === 2 && item.number === 1) {
    return {
      rank: 2,
      detailLabelPrefix: "Monthly",
      window: windowFromUsedPct({
        id: "monthly",
        label: "Monthly",
        shortLabel: "mo",
        summary: true,
        utilizationPct: usedPct,
        resetsAt,
        tone,
      }),
    };
  }
  const scopeId = isPrimaryCredit ? undefined : rawType.toLowerCase();
  const scopeLabel = rawType === "TIME_LIMIT" ? "MCP" : rawType;
  const window = windowFromReportedDuration({
    durationSeconds,
    ...(scopeId ? { scope: { id: scopeId, label: scopeLabel } } : {}),
    unknown: { id: scopeId ?? "quota", label: scopeLabel, shortLabel: "" },
    utilizationPct: usedPct,
    resetsAt,
    summary: isPrimaryCredit,
    tone,
  });
  return {
    rank: isPrimaryCredit ? 3 : 4,
    detailLabelPrefix: window.shortLabel || window.label,
    window,
  };
}

function makeUniqueWindowId(candidate: string, seenIds: Set<string>): string {
  if (!seenIds.has(candidate)) {
    seenIds.add(candidate);
    return candidate;
  }
  let suffix = 2;
  while (seenIds.has(`${candidate}_${suffix}`)) suffix += 1;
  const unique = `${candidate}_${suffix}`;
  seenIds.add(unique);
  return unique;
}

function buildCreditDetail(
  windowId: string,
  labelPrefix: string,
  item: ZaiQuotaLimitItem,
): UsageDetail | undefined {
  if (
    typeof item.usage !== "number" ||
    item.usage <= 0 ||
    typeof item.currentValue !== "number" ||
    !Number.isFinite(item.currentValue)
  ) {
    return undefined;
  }
  return {
    id: `${windowId}_usage`,
    label: `${labelPrefix} credits`,
    value: `${formatCreditCount(item.currentValue)} / ${formatCreditCount(item.usage)}`,
  };
}

function parseQuotaLimits(limits: readonly ZaiQuotaLimitItem[]): {
  windows: UsageWindow[];
  details: UsageDetail[];
} {
  const entries: Array<{ rank: number; window: UsageWindow; detail?: UsageDetail }> = [];
  const seenIds = new Set<string>();

  for (const item of limits) {
    const usedPct = usedPctForLimit(item);
    if (usedPct === null) continue;
    const built = buildLimitWindow(
      item,
      usedPct,
      resetIsoFromEpochMs(item.nextResetTime),
      toneFromUsedPct(usedPct),
    );
    const id = makeUniqueWindowId(built.window.id, seenIds);
    const window = id === built.window.id ? built.window : { ...built.window, id };
    entries.push({
      rank: built.rank,
      window,
      detail: buildCreditDetail(id, built.detailLabelPrefix, item),
    });
  }

  entries.sort((left, right) => left.rank - right.rank);
  return {
    windows: entries.map((entry) => entry.window),
    details: entries.flatMap((entry) => (entry.detail ? [entry.detail] : [])),
  };
}

function formatPlanFromLevel(level: string | undefined): string | undefined {
  const trimmed = level?.trim();
  if (!trimmed) return undefined;
  return `GLM ${trimmed[0]!.toUpperCase()}${trimmed.slice(1)}`;
}

type EndpointOutcome = { ok: true; data: unknown } | { ok: false; status?: number; error: Error };

function rejectedStatusOf(outcome: EndpointOutcome): number | undefined {
  if (outcome.ok) return undefined;
  return outcome.status === 401 || outcome.status === 403 ? outcome.status : undefined;
}

function parseQuotaOutcome(outcome: EndpointOutcome): {
  hasPayload: boolean;
  windows: UsageWindow[];
  details: UsageDetail[];
  levelPlan?: string;
} {
  if (!outcome.ok) return { hasPayload: false, windows: [], details: [] };
  const parsed = ZaiQuotaLimitResponseSchema.safeParse(outcome.data);
  if (!parsed.success || !parsed.data.data) {
    return { hasPayload: false, windows: [], details: [] };
  }
  const limits = parseQuotaLimits(parsed.data.data.limits ?? []);
  return {
    hasPayload: true,
    windows: limits.windows,
    details: limits.details,
    levelPlan: formatPlanFromLevel(parsed.data.data.level),
  };
}

function parseSubscriptionOutcome(outcome: EndpointOutcome) {
  if (!outcome.ok) return { hasPayload: false, sub: undefined };
  const parsed = ZaiUsageResponseSchema.safeParse(outcome.data);
  return parsed.success
    ? { hasPayload: true, sub: parsed.data.data?.[0] }
    : { hasPayload: false, sub: undefined };
}

async function fetchJsonEndpoint(
  url: string,
  token: string,
  fetchApi: typeof fetch,
): Promise<EndpointOutcome> {
  try {
    const res = await fetchApi(url, {
      signal: AbortSignal.timeout(15_000),
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/json",
      },
    });
    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        error: new Error(`Z.ai usage API returned ${res.status}`),
      };
    }
    return { ok: true, data: await res.json() };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error : new Error(String(error)),
    };
  }
}

function buildSubscriptionDetails(
  sub: NonNullable<z.infer<typeof ZaiUsageResponseSchema>["data"]>[number] | undefined,
): UsageDetail[] {
  const details: UsageDetail[] = [];
  if (sub?.status) details.push({ id: "status", label: "Status", value: sub.status });
  if (sub?.valid) details.push({ id: "valid", label: "Valid", value: sub.valid });
  if (sub?.purchaseTime) {
    details.push({ id: "purchase_time", label: "Purchased", value: sub.purchaseTime });
  }
  return details;
}

export async function fetchUsage(
  input: UsageInput,
  fetchApi: typeof fetch = fetch,
): Promise<UsageReport> {
  const resolved = await readAuth(input);
  if (!resolved) throw new Error("Z.ai login store no longer exists");
  const { token, origin } = resolved;

  const [quotaOutcome, subOutcome] = await Promise.all([
    fetchJsonEndpoint(`${origin}/api/monitor/usage/quota/limit`, token, fetchApi),
    fetchJsonEndpoint(`${origin}/api/biz/subscription/list`, token, fetchApi),
  ]);

  const rejectedStatus = rejectedStatusOf(subOutcome) ?? rejectedStatusOf(quotaOutcome);
  const quota = parseQuotaOutcome(quotaOutcome);
  const subscription = parseSubscriptionOutcome(subOutcome);

  if (!quota.hasPayload && !subscription.hasPayload) {
    if (rejectedStatus !== undefined) {
      return unavailable({ kind: "rejected", status: rejectedStatus });
    }
    if (!subOutcome.ok) throw subOutcome.error;
    if (!quotaOutcome.ok) throw quotaOutcome.error;
    throw new Error("Z.ai usage API returned an unrecognized payload");
  }

  const { sub } = subscription;
  if (quota.windows.length === 0 && !sub) {
    if (rejectedStatus !== undefined) {
      return unavailable({ kind: "rejected", status: rejectedStatus });
    }
    return unavailable({ kind: "no_quota", detail: "No active coding plan" });
  }

  return {
    status: "available",
    planLabel: sub?.productName || quota.levelPlan || undefined,
    windows: quota.windows,
    balances: [],
    details: [...quota.details, ...buildSubscriptionDetails(sub)],
  };
}

/**
 * The Z.AI / GLM API key comes from a gateway provider env (`ANTHROPIC_BASE_URL` +
 * `ANTHROPIC_AUTH_TOKEN`/`ANTHROPIC_API_KEY`), standard env vars (`Z_AI_API_KEY`,
 * `ZAI_API_KEY`, `GLM_API_KEY`), or the `glm-acp-agent` credentials file.
 */
async function readAuth(input: UsageInput): Promise<{ token: string; origin: string } | undefined> {
  if (input.store === "gateway") {
    return gatewayTokenStore.get(input.key);
  }
  const defaultOrigin =
    input.origin ??
    resolveGlmOrigin(
      process.env.ZAI_BASE_URL ?? process.env.GLM_BASE_URL ?? process.env.ANTHROPIC_BASE_URL,
    ) ??
    DEFAULT_ZAI_ORIGIN;
  if (input.store === "env") {
    const token = process.env[input.locator];
    return token ? { token, origin: defaultOrigin } : undefined;
  }
  try {
    const raw: unknown = JSON.parse(await fs.readFile(input.locator, "utf8"));
    const token = ZaiCredentialsSchema.parse(raw).z_ai_api_key;
    return token ? { token, origin: defaultOrigin } : undefined;
  } catch {
    return undefined;
  }
}

const OPENCODE_ZAI_PROVIDERS = new Set([
  "zai",
  "zai-coding-plan",
  "zhipuai",
  "zhipuai-coding-plan",
]);

function discoverGatewayAccount(env: NodeJS.ProcessEnv): UsageAccount | null {
  const origin = resolveGlmOrigin(env.ANTHROPIC_BASE_URL ?? env.ZAI_BASE_URL ?? env.GLM_BASE_URL);
  if (!origin) return null;
  const token = (
    env.ANTHROPIC_AUTH_TOKEN ??
    env.ANTHROPIC_API_KEY ??
    env.Z_AI_API_KEY ??
    env.ZAI_API_KEY ??
    env.GLM_API_KEY
  )?.trim();
  if (!token) return null;
  const key = hashAccountKey(`${origin}\0${token}`);
  gatewayTokenStore.set(key, { token, origin });
  const isBigModel = origin.includes(BIGMODEL_HOST_SUFFIX);
  return {
    key: `glm-${key.slice(0, 12)}`,
    label: isBigModel ? "GLM" : "Z.ai",
    harness: isBigModel ? "GLM" : "Z.ai",
    provider: "claude",
    input: { store: "gateway", key, origin },
  };
}

async function discoverFromEnv(
  env: NodeJS.ProcessEnv,
  { matchHostEnv = false }: { matchHostEnv?: boolean } = {},
): Promise<UsageAccount[]> {
  for (const locator of ["Z_AI_API_KEY", "ZAI_API_KEY", "GLM_API_KEY"]) {
    const value = env[locator];
    if (value && (!matchHostEnv || value === process.env[locator])) {
      return [{ key: "default", input: { store: "env", locator } }];
    }
  }
  // File store reflects the host CLI login (matching Host -> Usage).
  const home = matchHostEnv ? env.HOME || env.USERPROFILE || homedir() : homedir();
  const credentialsPath = join(
    env.XDG_CONFIG_HOME || join(home, ".config"),
    "glm-acp-agent",
    "credentials.json",
  );
  if (await readAuth({ store: "file", locator: credentialsPath })) {
    return [{ key: "default", input: { store: "file", locator: credentialsPath } }];
  }
  return [];
}

export async function discover(): Promise<UsageAccount[]> {
  return discoverFromEnv(process.env);
}

export async function discoverSession(
  scope: Extract<UsageScope, { kind: "session" }>,
): Promise<UsageAccount[]> {
  const gateway = discoverGatewayAccount(scope.env);
  if (gateway) return [gateway];
  const modelProvider = scope.model?.includes("/") ? scope.model.split("/", 1)[0] : undefined;
  const matches =
    scope.provider === "zai" ||
    (scope.provider === "opencode" && OPENCODE_ZAI_PROVIDERS.has(modelProvider ?? ""));
  if (!matches) return [];
  return discoverFromEnv(scope.env, { matchHostEnv: true });
}

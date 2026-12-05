import { homedir } from "node:os";
import type { UsageAccount, UsageReport, UsageScope } from "@getpaseo/plugin/server/usage";
import type { UsageInput } from "../shared/input.js";
import {
  discoverAsterGateAccounts,
  fetchAsterGateUsage,
  resolveAsterGateGateway,
} from "./astergate.js";

export interface ClaudeGatewayLookup {
  home?: string;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
}

function enabled(value: string | undefined): boolean {
  return value === "1" || value?.toLowerCase() === "true" || value?.toLowerCase() === "yes";
}

function isWrapperLaunch(
  launch: UsageScope["launch"] | undefined,
  expectedBinary: string,
): boolean {
  if (!launch) return false;
  if (launch.args.length > 0) return true;
  const command = launch.command.trim();
  if (!command) return false;
  const base = command.replaceAll("\\", "/").split("/").pop()?.toLowerCase() ?? "";
  const stem = base.replace(/\.(?:exe|cmd|bat|ps1)$/, "");
  return stem !== expectedBinary;
}

function usesCloudClaudeBackend(env: NodeJS.ProcessEnv): boolean {
  return (
    enabled(env.CLAUDE_CODE_USE_BEDROCK) ||
    enabled(env.CLAUDE_CODE_USE_VERTEX) ||
    enabled(env.CLAUDE_CODE_USE_FOUNDRY)
  );
}

/**
 * Discovers Claude relay/gateway accounts (`GET <ANTHROPIC_BASE_URL>/me/usage`).
 * Official Anthropic OAuth logins (Keychain, `~/.claude/.credentials.json`, and
 * `https://api.anthropic.com`) are intentionally unsupported.
 */
export async function discover(
  scope: UsageScope,
  lookup: ClaudeGatewayLookup = {},
  fetchApi: typeof fetch = fetch,
): Promise<UsageAccount[]> {
  const now = lookup.now ?? Date.now;
  if (scope.kind === "session") {
    if (
      scope.provider !== "claude" ||
      isWrapperLaunch(scope.launch, "claude") ||
      usesCloudClaudeBackend(scope.env)
    ) {
      return [];
    }
    const home = scope.env.HOME || scope.env.USERPROFILE || lookup.home || homedir();
    if (!resolveAsterGateGateway(scope.env, home)) return [];
    return discoverAsterGateAccounts(scope.env, home, fetchApi, now);
  }

  const globalEnv = scope.launch
    ? { ...lookup.env, ...scope.launch.env }
    : (lookup.env ?? process.env);
  const globalHome = globalEnv.HOME || globalEnv.USERPROFILE || lookup.home || homedir();
  if (
    isWrapperLaunch(scope.launch, "claude") ||
    usesCloudClaudeBackend(globalEnv) ||
    !resolveAsterGateGateway(globalEnv, globalHome)
  ) {
    return [];
  }
  return discoverAsterGateAccounts(globalEnv, globalHome, fetchApi, now);
}

export async function fetchUsage(
  input: UsageInput,
  fetchApi: typeof fetch = fetch,
  lookup: ClaudeGatewayLookup = {},
): Promise<UsageReport> {
  return fetchAsterGateUsage(input.route, fetchApi, lookup.now ?? Date.now);
}

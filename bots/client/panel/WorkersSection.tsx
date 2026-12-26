import { useRpc } from "@getpaseo/plugin/client";
import { SettingsCard, SettingsSection } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { workersListRpc } from "../../shared/rpc";
import { errorText } from "../native";
import type { PanelProps } from "./BotPanel";
import { CardNote, PressableRow, RowText, StatusBadge, type BadgeVariant } from "./controls";

/** The bot's coding workers, each a session in its own worktree that the person can open in Paseo. */
export function WorkersSection({ colors, bot, onOpenAgent }: Pick<PanelProps, "colors" | "bot" | "onOpenAgent">) {
  const list = useRpc(workersListRpc);
  const query = useQuery({ queryKey: ["paseo-bots", "workers", bot.id], queryFn: () => list({ botId: bot.id }), refetchInterval: 15_000 });
  const workers = query.data?.workers ?? [];
  return (
    <SettingsSection
      title="Workers"
      info="Coding sessions this bot started, each in a fresh git worktree on its own branch. They push their branch and open a pull request, and report back to the chat that asked. Open one to follow along or finish it yourself."
    >
      <SettingsCard>
        {query.isError ? <CardNote colors={colors} text={errorText(query.error)} /> : null}
        {!query.isError && workers.length === 0 ? <CardNote colors={colors} text={query.isLoading ? "Loading..." : "No workers yet. Ask the bot for a code change and it starts one."} /> : null}
        {workers.map((worker) => {
          const badge = workerBadge(worker.status, worker.waitingForPermission);
          return (
            <PressableRow key={worker.id} colors={colors} accessibilityLabel={`Open ${worker.title} in Paseo`} onPress={() => onOpenAgent?.(worker.id)}>
              {() => (
                <>
                  <RowText colors={colors} label={worker.title} hint={[worker.branch, worker.cwd].filter(Boolean).join(" · ")} hintLines={2} />
                  <StatusBadge colors={colors} label={badge.label} variant={badge.variant} />
                </>
              )}
            </PressableRow>
          );
        })}
      </SettingsCard>
    </SettingsSection>
  );
}

function workerBadge(status: string, waiting: boolean): { label: string; variant: BadgeVariant } {
  if (waiting) return { label: "Needs you", variant: "warning" };
  if (status === "running" || status === "initializing") return { label: "Working", variant: "muted" };
  if (status === "error") return { label: "Error", variant: "error" };
  return { label: "Done", variant: "success" };
}

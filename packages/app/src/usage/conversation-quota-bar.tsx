import { Fragment, useCallback, useEffect, useMemo, useState } from "react";
import { Text, View, type LayoutChangeEvent, type PressableStateCallbackType } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import { useRetainedPanelActive } from "@/components/retained-panel";
import { AdaptiveModalSheet } from "@/components/adaptive-modal-sheet";
import { PressHighlight } from "@/components/ui/press-highlight";
import { useIsCompactFormFactor } from "@/constants/layout";
import { useAgentUsage } from "./queries";
import { AgentUsage } from "./agent-usage";
import {
  buildStatusLineModel,
  type StatusBarTone,
  type StatusSummaryAccount,
  type StatusWindowItem,
} from "./conversation-quota";

interface ResponsiveDetail {
  barWidth: number;
  showReset: boolean;
  showName: boolean;
  showTier: boolean;
  showOthers: boolean;
}

function resolveResponsiveDetail(width: number | null, isCompact: boolean): ResponsiveDetail {
  if (width === null) {
    return isCompact
      ? { barWidth: 0, showReset: true, showName: false, showTier: false, showOthers: false }
      : { barWidth: 44, showReset: true, showName: true, showTier: true, showOthers: true };
  }
  if (width >= 500) {
    return { barWidth: 44, showReset: true, showName: true, showTier: true, showOthers: true };
  }
  if (width >= 380) {
    return { barWidth: 28, showReset: true, showName: true, showTier: false, showOthers: true };
  }
  if (width >= 260) {
    return { barWidth: 0, showReset: true, showName: false, showTier: false, showOthers: true };
  }
  return { barWidth: 0, showReset: false, showName: false, showTier: false, showOthers: false };
}

function pctToneStyle(tone: StatusBarTone, stale: boolean) {
  if (stale) return styles.pctStale;
  switch (tone) {
    case "critical":
      return styles.pctCritical;
    case "high":
      return styles.pctHigh;
    case "warn":
      return styles.pctWarn;
    case "mid":
      return styles.pctMid;
    default:
      return styles.pctLow;
  }
}

function barFillToneStyle(tone: StatusBarTone, stale: boolean) {
  if (stale) return styles.barFillStale;
  switch (tone) {
    case "critical":
      return styles.barFillCritical;
    case "high":
      return styles.barFillHigh;
    case "warn":
      return styles.barFillWarn;
    case "mid":
      return styles.barFillMid;
    default:
      return styles.barFillLow;
  }
}

function triggerStyle({ hovered }: PressableStateCallbackType & { hovered?: boolean }) {
  return [styles.trigger, hovered && styles.triggerHovered];
}

function StatusMiniBar({
  pct,
  tone,
  stale,
  width,
}: {
  pct: number;
  tone: StatusBarTone;
  stale: boolean;
  width: number;
}) {
  const clamped = Math.max(0, Math.min(100, pct));
  return (
    <View style={[styles.barTrack, { width }]} accessibilityElementsHidden>
      <View style={[styles.barFill, barFillToneStyle(tone, stale), { width: `${clamped}%` }]} />
    </View>
  );
}

function StatusWindowGauge({
  window,
  stale,
  barWidth,
  showReset,
}: {
  window: StatusWindowItem;
  stale: boolean;
  barWidth: number;
  showReset: boolean;
}) {
  const { t } = useTranslation();
  return (
    <View style={styles.gauge} testID={`conversation-quota-window-${window.id}`}>
      <Text style={styles.windowLabel} numberOfLines={1}>
        {window.label}
      </Text>
      {barWidth > 0 ? (
        <StatusMiniBar pct={window.pct} tone={window.tone} stale={stale} width={barWidth} />
      ) : null}
      <Text style={[styles.pctText, pctToneStyle(window.tone, stale)]} numberOfLines={1}>
        {window.pctText}
      </Text>
      {showReset && window.resetClock ? (
        <Text style={styles.resetText} numberOfLines={1}>
          {t("conversationQuota.resetAt", { time: window.resetClock })}
        </Text>
      ) : null}
    </View>
  );
}

function StatusSummaryValue({
  account,
  showReset,
}: {
  account: StatusSummaryAccount;
  showReset: boolean;
}) {
  const { t } = useTranslation();
  if (account.held) {
    return (
      <Text style={styles.summaryMeta} numberOfLines={1}>
        {account.heldClock
          ? t("conversationQuota.resumesAt", { time: account.heldClock })
          : t("conversationQuota.accountUnavailable")}
      </Text>
    );
  }
  if (account.pctText === null) {
    return (
      <Text style={styles.summaryMeta} numberOfLines={1}>
        --
      </Text>
    );
  }
  return (
    <>
      {account.windowLabel ? (
        <Text style={styles.summaryMeta} numberOfLines={1}>
          {account.windowLabel}
        </Text>
      ) : null}
      <Text style={[styles.summaryPct, pctToneStyle(account.tone, false)]} numberOfLines={1}>
        {account.pctText}
      </Text>
      {showReset && account.resetClock ? (
        <Text style={styles.summaryMeta} numberOfLines={1}>
          {t("conversationQuota.resetAt", { time: account.resetClock })}
        </Text>
      ) : null}
    </>
  );
}

function StatusSummaryEntry({
  account,
  showReset,
  showTier,
}: {
  account: StatusSummaryAccount;
  showReset: boolean;
  showTier: boolean;
}) {
  return (
    <View style={styles.summaryItem}>
      <Text style={styles.summaryName} numberOfLines={1}>
        {account.name}
      </Text>
      {showTier && account.tier ? (
        <Text style={styles.summaryMeta} numberOfLines={1}>
          {account.tier}
        </Text>
      ) : null}
      <StatusSummaryValue account={account} showReset={showReset} />
    </View>
  );
}

function PrimaryAccountMetrics({
  statusLine,
  detail,
}: {
  statusLine: NonNullable<ReturnType<typeof buildStatusLineModel>>;
  detail: ResponsiveDetail;
}) {
  const { t } = useTranslation();
  const { primary, stale } = statusLine;
  if (primary.heldUntilMs !== undefined) {
    return (
      <Text style={styles.resetText} numberOfLines={1}>
        {primary.heldClock
          ? t("conversationQuota.resumesAt", { time: primary.heldClock })
          : t("conversationQuota.accountUnavailable")}
      </Text>
    );
  }
  if (primary.windows.length > 0) {
    return primary.windows.map((window, index) => (
      <Fragment key={window.id}>
        {index > 0 ? <Text style={styles.sep}>·</Text> : null}
        <StatusWindowGauge
          window={window}
          stale={stale}
          barWidth={detail.barWidth}
          showReset={detail.showReset}
        />
      </Fragment>
    ));
  }
  if (primary.credit) {
    return (
      <View style={styles.gauge}>
        <Text style={styles.windowLabel} numberOfLines={1}>
          {t("conversationQuota.credits")}
        </Text>
        {detail.barWidth > 0 ? (
          <StatusMiniBar
            pct={primary.credit.pct}
            tone={primary.credit.tone}
            stale={stale}
            width={detail.barWidth}
          />
        ) : null}
        <Text style={[styles.pctText, pctToneStyle(primary.credit.tone, stale)]} numberOfLines={1}>
          {primary.credit.pctText}
        </Text>
        {detail.showReset ? (
          <Text style={styles.resetText} numberOfLines={1}>
            {t("conversationQuota.creditsLeft", {
              left: primary.credit.leftText,
              limit: primary.credit.limitText,
            })}
          </Text>
        ) : null}
      </View>
    );
  }
  return (
    <Text style={styles.resetText} numberOfLines={1}>
      {t("conversationQuota.noReading")}
    </Text>
  );
}

function buildAccessibleSummary(
  statusLine: ReturnType<typeof buildStatusLineModel>,
  t: ReturnType<typeof useTranslation>["t"],
): string {
  if (!statusLine) return t("conversationQuota.unavailable");
  const { primary } = statusLine;
  const parts: string[] = [];
  if (primary.name) {
    parts.push(primary.tier ? `${primary.name} ${primary.tier}` : primary.name);
  }
  if (primary.heldUntilMs !== undefined) {
    parts.push(
      primary.heldClock
        ? t("conversationQuota.resumesAt", { time: primary.heldClock })
        : t("conversationQuota.accountUnavailable"),
    );
  } else if (primary.windows.length > 0) {
    for (const w of primary.windows) {
      const piece = `${w.label} ${t("conversationQuota.used", { percent: w.pctText })}`;
      parts.push(
        w.resetClock ? `${piece} ${t("conversationQuota.resetAt", { time: w.resetClock })}` : piece,
      );
    }
  } else if (primary.credit) {
    parts.push(
      `${t("conversationQuota.credits")} ${primary.credit.pctText} ${t("conversationQuota.creditsLeft", { left: primary.credit.leftText, limit: primary.credit.limitText })}`,
    );
  }
  if (statusLine.stale) parts.push(t("conversationQuota.stale"));
  return parts.join(" · ");
}

export function ConversationQuotaBar({
  serverId,
  agentId,
  model,
}: {
  serverId: string;
  agentId: string;
  model?: string | null;
  /** Retained for call-site compatibility; the status strip sizes itself to its container. */
  size?: number;
}) {
  const active = useRetainedPanelActive();
  const isCompact = useIsCompactFormFactor();
  const view = useAgentUsage(serverId, agentId, { active, poll: true });
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [width, setWidth] = useState<number | null>(null);
  const [now, setNow] = useState(Date.now);

  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, [active]);

  const handleLayout = useCallback((event: LayoutChangeEvent) => {
    const next = Math.round(event.nativeEvent.layout.width);
    setWidth((prev) => (prev === next ? prev : next));
  }, []);

  const header = useMemo(() => ({ title: t("conversationQuota.details") }), [t]);
  const accessibilityState = useMemo(() => ({ expanded: open }), [open]);
  const close = useCallback(() => setOpen(false), []);
  const show = useCallback(() => setOpen(true), []);

  const statusLine = useMemo(
    () => (view.kind === "ready" ? buildStatusLineModel(view.reports, { model, now }) : null),
    [view, model, now],
  );

  const detail = resolveResponsiveDetail(width, isCompact);
  const summary = useMemo(
    () =>
      view.kind === "error"
        ? t("conversationQuota.unavailable")
        : buildAccessibleSummary(statusLine, t),
    [statusLine, t, view.kind],
  );

  if (view.kind === "none" || view.kind === "loading") return null;

  if (
    view.kind === "ready" &&
    !statusLine &&
    view.reports.every((entry) => entry.report.status === "available")
  ) {
    return null;
  }

  return (
    <>
      <View style={styles.container} onLayout={handleLayout}>
        <PressHighlight
          onPress={show}
          accessibilityRole="button"
          accessibilityState={accessibilityState}
          accessibilityLabel={summary}
          style={triggerStyle}
          highlightStyle={styles.triggerPressed}
          testID="conversation-quota-status-bar"
        >
          {statusLine ? (
            <View style={styles.lines}>
              <View style={styles.primaryRow}>
                {detail.showName && statusLine.primary.name ? (
                  <View style={styles.accountHead}>
                    <Text
                      style={
                        statusLine.primary.isCurrent
                          ? styles.accountNameCurrent
                          : styles.accountName
                      }
                      numberOfLines={1}
                    >
                      {statusLine.primary.isCurrent
                        ? `▶ ${statusLine.primary.name}`
                        : statusLine.primary.name}
                    </Text>
                    {detail.showTier && statusLine.primary.tier ? (
                      <Text style={styles.tierText} numberOfLines={1}>
                        {statusLine.primary.tier}
                      </Text>
                    ) : null}
                  </View>
                ) : null}

                <PrimaryAccountMetrics statusLine={statusLine} detail={detail} />

                {statusLine.stale ? (
                  <>
                    <Text style={styles.sep}>·</Text>
                    <Text style={styles.staleBadge} numberOfLines={1}>
                      {t("conversationQuota.stale")}
                    </Text>
                  </>
                ) : null}
              </View>

              {detail.showOthers && statusLine.others.length > 0 ? (
                <View style={styles.summaryRow} testID="conversation-quota-others">
                  {statusLine.others.map((other, index) => (
                    <Fragment key={other.id}>
                      {index > 0 ? <Text style={styles.sep}>·</Text> : null}
                      <StatusSummaryEntry
                        account={other}
                        showReset={detail.showReset}
                        showTier={detail.showTier}
                      />
                    </Fragment>
                  ))}
                  {statusLine.overflowCount > 0 ? (
                    <Text style={styles.summaryMeta} numberOfLines={1}>
                      {`+${statusLine.overflowCount}`}
                    </Text>
                  ) : null}
                </View>
              ) : null}
            </View>
          ) : (
            <View style={styles.primaryRow}>
              <Text style={styles.unavailableText} numberOfLines={1}>
                {t("conversationQuota.unavailable")}
              </Text>
            </View>
          )}
        </PressHighlight>
      </View>

      {open ? (
        <AdaptiveModalSheet
          header={header}
          visible={open}
          onClose={close}
          desktopMaxWidth={640}
          contextBridge={null}
          testID="conversation-quota-details"
        >
          <View style={styles.details}>
            {statusLine?.ageMinutes != null ? (
              <Text style={styles.detailAge}>
                {t("conversationQuota.updated", { minutes: statusLine.ageMinutes })}
              </Text>
            ) : null}
            <AgentUsage serverId={serverId} agentId={agentId} refreshable />
          </View>
        </AdaptiveModalSheet>
      ) : null}
    </>
  );
}

const styles = StyleSheet.create((theme) => ({
  container: {
    width: "100%",
    paddingTop: 2,
    paddingBottom: theme.spacing[1],
  },
  trigger: {
    width: "100%",
    paddingHorizontal: theme.spacing[2],
    paddingVertical: theme.spacing[1],
    borderRadius: theme.borderRadius.md,
  },
  triggerHovered: {
    backgroundColor: theme.colors.surface2,
  },
  triggerPressed: {
    backgroundColor: theme.colors.surface3,
  },
  lines: {
    gap: 3,
  },
  primaryRow: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    columnGap: theme.spacing[2],
    rowGap: 2,
  },
  accountHead: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
    marginRight: theme.spacing[1],
    flexShrink: 1,
  },
  accountName: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.medium,
  },
  accountNameCurrent: {
    color: theme.colors.palette.blue[400],
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.semibold,
  },
  tierText: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  gauge: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1.5],
  },
  windowLabel: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.medium,
  },
  barTrack: {
    height: 5,
    borderRadius: 2.5,
    backgroundColor: theme.colors.surface3,
    overflow: "hidden",
  },
  barFill: {
    height: "100%",
    borderRadius: 2.5,
  },
  barFillLow: {
    backgroundColor: theme.colors.foregroundMuted,
  },
  barFillMid: {
    backgroundColor: theme.colors.foreground,
  },
  barFillWarn: {
    backgroundColor: theme.colors.palette.amber[500],
  },
  barFillHigh: {
    backgroundColor: theme.colors.palette.orange[500],
  },
  barFillCritical: {
    backgroundColor: theme.colors.statusDanger,
  },
  barFillStale: {
    backgroundColor: theme.colors.surface4,
  },
  pctText: {
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.semibold,
    fontVariant: ["tabular-nums"],
  },
  pctLow: {
    color: theme.colors.foreground,
  },
  pctMid: {
    color: theme.colors.foreground,
  },
  pctWarn: {
    color: theme.colors.palette.amber[500],
  },
  pctHigh: {
    color: theme.colors.palette.orange[500],
  },
  pctCritical: {
    color: theme.colors.statusDanger,
  },
  pctStale: {
    color: theme.colors.foregroundMuted,
  },
  resetText: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    fontVariant: ["tabular-nums"],
  },
  staleBadge: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  sep: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    opacity: 0.6,
  },
  summaryRow: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    columnGap: theme.spacing[1.5],
    rowGap: 2,
    paddingLeft: theme.spacing[2],
  },
  summaryItem: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
  },
  summaryName: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.sm,
    opacity: 0.85,
  },
  summaryMeta: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    fontVariant: ["tabular-nums"],
  },
  summaryPct: {
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.semibold,
    fontVariant: ["tabular-nums"],
  },
  unavailableText: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  detailAge: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  details: {
    padding: theme.spacing[3],
    gap: theme.spacing[2],
  },
}));

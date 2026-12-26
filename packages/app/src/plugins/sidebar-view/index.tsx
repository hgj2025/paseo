import { useTranslation } from "react-i18next";
import { SidebarViewFrame } from "./frame";
import type { PluginSidebarViewProps } from "@getpaseo/plugin/client";
import type { PluginTheme } from "@getpaseo/plugin";
import { router } from "expo-router";
import { useMemo, useCallback, useState, useSyncExternalStore, type ReactNode } from "react";
import { ScrollView, Text, View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { MarkdownOccurrenceContext } from "@/components/markdown/occurrence-context";
import { useSidebarListBottomInsets } from "@/components/sidebar/sidebar-list-scroll";
import { Button } from "@/components/ui/button";
import { PressHighlight } from "@/components/ui/press-highlight";
import { useIsCompactFormFactor } from "@/constants/layout";
import { useToast } from "@/contexts/toast-context";
import { getHostRuntimeStore, useHostRegistryLoaded, useHosts } from "@/runtime/host-runtime";
import {
  navigateToWorkspace,
  useActiveWorkspaceSelection,
} from "@/stores/navigation-active-workspace-store";
import { useSessionStore } from "@/stores/session-store";
import { inlineUnistylesStyle } from "@/styles/unistyles-inline-style";
import { buildNewWorkspaceRoute } from "@/utils/host-routes";
import type { Theme } from "@/styles/theme";
import { createPluginClientStateSource } from "../client-state/source";
import { entityRefs } from "../client-state/refs";
import { PluginEnvironmentProvider } from "../popover";
import { resolvePluginPlatform } from "../platform";
import { pluginRegistry, useInstalledPlugins } from "../registry";
import { SurfaceErrorBoundary } from "../surface-error-boundary";
import { toPluginTheme } from "../theme";
import {
  hasLoadingPluginCatalog,
  sidebarViews,
  sidebarViewsForPlugin,
  type SidebarViewEntry,
} from "./catalog";
import { useSidebarViewSelection } from "./selection";

const source = createPluginClientStateSource();
const themeMapping = (theme: Theme) => ({ theme: toPluginTheme(theme) });

function useHasLoadingPluginCatalog(active: boolean): boolean {
  const hostRegistryLoaded = useHostRegistryLoaded();
  const hosts = useHosts();
  const subscribe = useCallback(
    (listener: () => void) => {
      if (!active) return () => {};
      const stopRegistry = pluginRegistry.subscribe(listener);
      const stopRuntime = getHostRuntimeStore().subscribeAll(listener);
      return () => {
        stopRegistry();
        stopRuntime();
      };
    },
    [active],
  );
  const getSnapshot = useCallback(() => {
    if (!active) return false;
    const store = getHostRuntimeStore();
    return hasLoadingPluginCatalog({
      hosts,
      hostRegistryLoaded,
      getConnectionStatus: (serverId) =>
        store.getSnapshot(serverId)?.connectionStatus ?? "connecting",
      getCatalogStatus: (serverId) => pluginRegistry.getCatalogStatus(serverId),
    });
  }, [active, hostRegistryLoaded, hosts]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

function useResolvedSidebarView() {
  const { t } = useTranslation();
  const installed = useInstalledPlugins();
  const { state, reload, setSelection, pending, error } = useSidebarViewSelection();
  const restoreDefault = useCallback(() => setSelection("default"), [setSelection]);
  const entry =
    state.status === "ready"
      ? sidebarViews(installed).find((view) => view.id === state.selection)
      : undefined;
  const waitingForCatalog = useHasLoadingPluginCatalog(
    state.status === "ready" && state.selection !== "default" && !entry,
  );
  const showingDefault = state.status === "ready" && !entry && !waitingForCatalog;
  return {
    t,
    state,
    reload,
    restoreDefault,
    pending,
    error,
    entry,
    waitingForCatalog,
    showingDefault,
  };
}

/** Whether the sidebar is rendering the default Workspaces list rather than a plugin view or load state. */
export function useIsDefaultSidebarViewShown(): boolean {
  return useResolvedSidebarView().showingDefault;
}

/**
 * Embeds a specific plugin-registered sidebar view inline across every connected host that
 * installs it (for example the Bot-primary cockpit across Mac + cloud devboxes), falling back
 * cleanly when the plugin is not installed or fails to render.
 */
export function PluginSidebarViewEmbed({
  pluginId,
  viewId,
  dismiss,
  children,
}: {
  pluginId: string;
  viewId?: string;
  dismiss(): void;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  const installed = useInstalledPlugins();
  const hosts = useHosts();
  const [selectedHostId, setSelectedHostId] = useState<string | null>(null);

  const hostOrder = useMemo(() => hosts.map((host) => host.serverId), [hosts]);
  const hostLabelById = useMemo(
    () => new Map(hosts.map((host) => [host.serverId, host.label || host.serverId])),
    [hosts],
  );
  const entries = useMemo(
    () => sidebarViewsForPlugin(installed, pluginId, viewId, hostOrder),
    [installed, pluginId, viewId, hostOrder],
  );

  const activeSelection =
    selectedHostId && entries.some((entry) => entry.plugin.serverId === selectedHostId)
      ? selectedHostId
      : null;

  const renderError = useCallback(() => children, [children]);
  const renderHostError = useCallback(() => null, []);
  const selectAllHosts = useCallback(() => setSelectedHostId(null), []);

  if (entries.length === 0) {
    return children;
  }

  if (entries.length === 1) {
    const only = entries[0]!;
    return (
      <View style={styles.content} testID={`plugin-sidebar-embed-${pluginId}`}>
        <SurfaceErrorBoundary
          installation={only.plugin}
          Surface={only.view.Component}
          renderError={renderError}
        >
          <ThemedSidebarView entry={only} dismiss={dismiss} uniProps={themeMapping} />
        </SurfaceErrorBoundary>
      </View>
    );
  }

  const singleEntry = activeSelection
    ? entries.find((entry) => entry.plugin.serverId === activeSelection)
    : undefined;

  return (
    <View style={styles.content} testID={`plugin-sidebar-embed-${pluginId}`}>
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        style={styles.hostStrip}
        contentContainerStyle={styles.hostStripContent}
      >
        <HostFilterPill
          label={t("mobileHome.allHosts")}
          selected={activeSelection === null}
          onPress={selectAllHosts}
        />
        {entries.map((entry) => (
          <HostFilterPill
            key={entry.plugin.serverId}
            label={hostLabelById.get(entry.plugin.serverId) ?? entry.plugin.serverId}
            selected={activeSelection === entry.plugin.serverId}
            hostId={entry.plugin.serverId}
            onSelectHost={setSelectedHostId}
          />
        ))}
      </ScrollView>

      {singleEntry ? (
        <View style={styles.content}>
          <SurfaceErrorBoundary
            installation={singleEntry.plugin}
            Surface={singleEntry.view.Component}
            renderError={renderError}
          >
            <ThemedSidebarView entry={singleEntry} dismiss={dismiss} uniProps={themeMapping} />
          </SurfaceErrorBoundary>
        </View>
      ) : (
        <ScrollView style={styles.content} contentContainerStyle={styles.multiHostStack}>
          {entries.map((entry) => (
            <View key={entry.plugin.serverId} style={styles.multiHostSection}>
              <SurfaceErrorBoundary
                installation={entry.plugin}
                Surface={entry.view.Component}
                renderError={renderHostError}
              >
                <ThemedSidebarView
                  entry={entry}
                  dismiss={dismiss}
                  embedded
                  hostLabel={hostLabelById.get(entry.plugin.serverId) ?? entry.plugin.serverId}
                  uniProps={themeMapping}
                />
              </SurfaceErrorBoundary>
            </View>
          ))}
        </ScrollView>
      )}
    </View>
  );
}

function HostFilterPill({
  label,
  selected,
  hostId,
  onPress,
  onSelectHost,
}: {
  label: string;
  selected: boolean;
  hostId?: string;
  onPress?: () => void;
  onSelectHost?: (hostId: string) => void;
}) {
  const handlePress = useCallback(() => {
    if (hostId && onSelectHost) {
      onSelectHost(hostId);
    } else {
      onPress?.();
    }
  }, [hostId, onPress, onSelectHost]);
  return (
    <PressHighlight
      accessibilityRole="tab"
      aria-selected={selected}
      onPress={handlePress}
      style={[styles.hostPill, selected && styles.hostPillSelected]}
    >
      <Text
        numberOfLines={1}
        style={[styles.hostPillText, selected && styles.hostPillTextSelected]}
      >
        {label}
      </Text>
    </PressHighlight>
  );
}

export function SidebarViewSlot({
  children,
  dismiss,
  aboveReplacement,
}: {
  children: ReactNode;
  dismiss(): void;
  /** Drawn above whatever stands in for the default list: a plugin's view or its load states. */
  aboveReplacement?: ReactNode;
}) {
  const { t, state, reload, restoreDefault, pending, error, entry, waitingForCatalog } =
    useResolvedSidebarView();
  const bottomInsets = useSidebarListBottomInsets();
  const contentStyle = useMemo(
    () =>
      bottomInsets.toasts > 0
        ? [styles.content, inlineUnistylesStyle({ paddingBottom: bottomInsets.toasts })]
        : styles.content,
    [bottomInsets.toasts],
  );
  const renderError = useCallback(
    () => (
      <View style={styles.placeholder}>
        <Text style={styles.text}>{t("sidebar.view.failed")}</Text>
        <Button onPress={restoreDefault} disabled={pending}>
          {t("sidebar.view.useDefault")}
        </Button>
        {error ? <Text style={styles.text}>{error.message}</Text> : null}
      </View>
    ),
    [restoreDefault, pending, error, t],
  );
  const view = entry ? (
    <View style={contentStyle} testID="plugin-sidebar-view">
      <View style={styles.content}>
        <SurfaceErrorBoundary
          installation={entry.plugin}
          Surface={entry.view.Component}
          renderError={renderError}
        >
          <ThemedSidebarView entry={entry} dismiss={dismiss} uniProps={themeMapping} />
        </SurfaceErrorBoundary>
      </View>
    </View>
  ) : null;
  return (
    <SidebarViewFrame
      state={state}
      loading={waitingForCatalog}
      fallback={children}
      reload={reload}
      aboveReplacement={aboveReplacement}
    >
      {view}
    </SidebarViewFrame>
  );
}

function SidebarView({
  entry,
  dismiss,
  theme,
  embedded,
  hostLabel,
}: {
  entry: SidebarViewEntry;
  dismiss(): void;
  theme: PluginTheme;
  embedded?: boolean;
  hostLabel?: string;
}) {
  const { t } = useTranslation();
  const toast = useToast();
  const compact = useIsCompactFormFactor();
  const selection = useActiveWorkspaceSelection();
  const focusedAgentId = useSessionStore((state) =>
    selection ? (state.sessions[selection.serverId]?.focusedAgentId ?? null) : null,
  );
  const activeWorkspace = selection
    ? entityRefs.workspace(selection.serverId, selection.workspaceId)
    : null;
  const activeAgent =
    selection && focusedAgentId ? entityRefs.agent(selection.serverId, focusedAgentId) : null;
  const environment = useMemo(
    () => ({ installation: entry.plugin, state: source, toast }),
    [entry.plugin, toast],
  );
  const navigation = useMemo<PluginSidebarViewProps["navigation"]>(
    () => ({
      openWorkspace(ref) {
        navigateToWorkspace({ serverId: ref.hostId, workspaceId: ref.id });
        dismiss();
      },
      openAgent(ref) {
        const agent = source.getAgent(ref);
        if (!agent) {
          toast.error(t("sidebar.view.agentUnavailable"));
          return;
        }
        navigateToWorkspace({
          serverId: ref.hostId,
          workspaceId: agent.workspace.id,
          target: { kind: "agent", agentId: ref.id },
        });
        dismiss();
      },
      openTerminal(ref) {
        const terminal = source.getTerminal(ref);
        if (!terminal) {
          toast.error(t("sidebar.view.terminalUnavailable"));
          return;
        }
        navigateToWorkspace({
          serverId: ref.hostId,
          workspaceId: terminal.workspace.id,
          target: { kind: "terminal", terminalId: ref.id },
        });
        dismiss();
      },
      openProject(ref) {
        const project = source.getProject(ref);
        if (!project) {
          toast.error(t("sidebar.view.projectUnavailable"));
          return;
        }
        router.push(
          buildNewWorkspaceRoute({
            serverId: ref.hostId,
            projectId: ref.id,
            sourceDirectory: project.rootPath,
            displayName: project.displayName,
          }),
        );
        dismiss();
      },
    }),
    [dismiss, toast, t],
  );
  const layout = useMemo(
    () => ({
      compact,
      platform: resolvePluginPlatform(),
      ...(embedded ? { embedded: true, hostLabel } : {}),
    }),
    [compact, embedded, hostLabel],
  );
  const active = useMemo(
    () => ({ workspace: activeWorkspace, agent: activeAgent }),
    [activeWorkspace, activeAgent],
  );
  const occurrenceContext = useMemo(
    () => ({
      occurrenceKey: `plugin-sidebar-view:${entry.plugin.serverId}:${entry.plugin.id}:${entry.view.id}`,
      ephemeral: true,
    }),
    [entry.plugin.id, entry.plugin.serverId, entry.view.id],
  );
  const Component = entry.view.Component;
  return (
    <PluginEnvironmentProvider environment={environment}>
      <MarkdownOccurrenceContext.Provider value={occurrenceContext}>
        <Component
          theme={theme}
          layout={layout}
          active={active}
          navigation={navigation}
          dismiss={dismiss}
        />
      </MarkdownOccurrenceContext.Provider>
    </PluginEnvironmentProvider>
  );
}
const ThemedSidebarView = withUnistyles(SidebarView);

const styles = StyleSheet.create((theme) => ({
  content: { flex: 1, minHeight: 0 },
  hostStrip: {
    flexGrow: 0,
    flexShrink: 0,
    borderBottomWidth: 1,
    borderBottomColor: theme.colors.border,
  },
  hostStripContent: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: theme.spacing[2],
    paddingVertical: 6,
  },
  hostPill: {
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 999,
    backgroundColor: theme.colors.surface1,
  },
  hostPillSelected: {
    backgroundColor: theme.colors.surface2,
  },
  hostPillText: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
  },
  hostPillTextSelected: {
    color: theme.colors.foreground,
    fontWeight: theme.fontWeight.medium,
  },
  multiHostStack: {
    paddingBottom: theme.spacing[3],
  },
  multiHostSection: {
    borderBottomWidth: 1,
    borderBottomColor: theme.colors.border,
    paddingBottom: theme.spacing[1],
  },
  placeholder: { padding: theme.spacing[4], gap: theme.spacing[3] },
  text: { color: theme.colors.foreground },
}));

export { SidebarViewPicker } from "./picker";

import AsyncStorage from "@react-native-async-storage/async-storage";
import { create } from "zustand";
import { persist } from "zustand/middleware";
import { z } from "zod";
import { createValidatedPersistStorage } from "@/storage/validated-persist-storage";
import {
  assignPaneColors,
  PANE_COLOR_NAMES,
  type PaneAppearance,
  type PaneColorChoice,
} from "@/styles/pane-colors";

interface State {
  workspaces: Record<string, Record<string, PaneAppearance>>;
  syncPanes(workspace: string, paneIds: readonly string[]): void;
  setColor(workspace: string, paneId: string, choice: PaneColorChoice): void;
}

const paneAppearanceSchema = z.object({
  workspaces: z.record(
    z.string(),
    z.record(
      z.string(),
      z.object({
        automatic: z.enum(PANE_COLOR_NAMES),
        choice: z.enum(["auto", "theme", ...PANE_COLOR_NAMES]),
      }),
    ),
  ),
});

export const usePaneAppearanceStore = create<State>()(
  persist(
    (set) => ({
      workspaces: {},
      syncPanes: (workspace, paneIds) =>
        set((state) => {
          const previous = state.workspaces[workspace] ?? {};
          const next = assignPaneColors(previous, paneIds);
          if (next === previous) return state;
          return { workspaces: { ...state.workspaces, [workspace]: next } };
        }),
      setColor: (workspace, paneId, choice) =>
        set((state) => {
          const panes = state.workspaces[workspace];
          const pane = panes?.[paneId];
          if (!pane || pane.choice === choice) return state;
          return {
            workspaces: {
              ...state.workspaces,
              [workspace]: { ...panes, [paneId]: { ...pane, choice } },
            },
          };
        }),
    }),
    {
      name: "workspace-pane-appearance",
      version: 1,
      migrate: (persistedState) => {
        const saved = paneAppearanceSchema.parse(persistedState);
        return {
          workspaces: Object.fromEntries(
            Object.entries(saved.workspaces).map(([key, panes]) => [
              key,
              Object.fromEntries(
                Object.entries(panes).map(([id, pane]) => [
                  id,
                  { ...pane, choice: pane.choice === "auto" ? "theme" : pane.choice },
                ]),
              ),
            ]),
          ),
        };
      },
      storage: createValidatedPersistStorage(AsyncStorage, paneAppearanceSchema),
      partialize: (state) => ({ workspaces: state.workspaces }),
    },
  ),
);

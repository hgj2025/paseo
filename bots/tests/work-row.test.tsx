import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, describe, expect, it, vi } from "vitest";
import { newLane } from "../shared/pipeline";
import type { WorkItem } from "../shared/work";

vi.mock("react-native", () => ({ Platform: { OS: "ios" }, Pressable: "Pressable", Text: "Text", View: "View" }));
vi.mock("../client/typography", () => ({ ui: (size: number) => size }));
vi.mock("@getpaseo/plugin/client", () => ({ useRpc: () => vi.fn() }));
vi.mock("@getpaseo/plugin/client/ui", () => ({ ExternalLink: "ExternalLink", Icon: "Icon", Modal: "Modal", SettingsCard: "SettingsCard", SettingsSection: "SettingsSection" }));
vi.mock("@tanstack/react-query", () => ({ useMutation: () => ({ mutate: vi.fn(), isPending: false, isError: false }), useQueryClient: () => ({ invalidateQueries: vi.fn() }) }));
vi.mock("../client/native", () => ({ confirmDialog: vi.fn(), errorText: String, useHover: () => ({ hovered: false, hoverProps: {} }) }));
vi.mock("../client/panel/controls", () => ({
  Button: "Button", DrillRow: "DrillRow", FormTextArea: "FormTextArea", RowText: "RowText", StatusBadge: "StatusBadge",
  PressableRow: ({ children }: { children(state: { hovered: boolean }): unknown }) => children({ hovered: false }),
}));
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { WorkRow } = await import("../client/WorkPipeline");
const colors = new Proxy({}, { get: () => "#000" }) as never;
const AT = "2027-01-01T08:00:00.000Z";
const SHA = "abcdef0123456789abcdef0123456789abcdef01";

let root: ReactTestRenderer | undefined;
afterEach(async () => { if (root) await act(async () => root!.unmount()); root = undefined; });

describe("a work row", () => {
  it("shows its pull request, branch and commit, the pipeline status, and opens the worker", async () => {
    const item: WorkItem = {
      id: "w-1", title: "修登录", goal: "", status: "done", note: "", workers: ["worker-1"], links: ["https://github.com/getpaseo/paseo/pull/812"],
      history: [], decisions: [], briefed: {}, createdAt: AT, updatedAt: AT,
      lanes: [{ ...newLane({ worker: "worker-1", repo: "/r", branch: "bots/fix" }, AT), stage: "done", target: { sha: SHA, patch: "p", files: 1 }, landed: { at: AT, note: "merged" } }],
    };
    const onOpenAgent = vi.fn();
    await act(async () => { root = create(<WorkRow colors={colors} botId="bot" item={item} onOpenAgent={onOpenAgent} />); });
    const link = root!.root.findByType("ExternalLink" as never);
    expect(link.props.href).toBe("https://github.com/getpaseo/paseo/pull/812");
    expect(link.props.children).toBe("PR #812");
    expect(root!.root.findByType("StatusBadge" as never).props.label).toBe("已落地");
    const text = JSON.stringify(root!.toJSON());
    expect(text).toContain("bots/fix · abcdef0");
    await act(async () => { root!.root.findByProps({ accessibilityLabel: "打开做这项的会话，可在里面继续跟进" }).props.onPress(); });
    expect(onOpenAgent).toHaveBeenCalledWith("worker-1");
  });
});

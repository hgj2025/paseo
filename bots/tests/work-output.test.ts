import { describe, expect, it } from "vitest";
import { newLane, type Lane } from "../shared/pipeline";
import type { WorkItem, WorkStatus } from "../shared/work";
import { hasOutput, laneStatus, pullRequests, workOutput } from "../shared/work-output";

const AT = "2027-01-01T08:00:00.000Z";
const SHA = "0123456789abcdef0123456789abcdef01234567";

function lane(patch: Partial<Lane> = {}): Lane {
  return { ...newLane({ worker: "worker-1", repo: "/r", branch: "bots/paseo/fix-login" }, AT), ...patch };
}

function item(status: WorkStatus, patch: Partial<WorkItem> = {}): WorkItem {
  return { id: "w-1", title: "修登录", goal: "", status, note: "", workers: [], links: [], history: [], decisions: [], briefed: {}, createdAt: AT, updatedAt: AT, ...patch };
}

const target = { sha: SHA, patch: "p1", files: 3 };
const passed = { result: "PASS", sha: SHA, patch: "p1", by: "verifier", summary: "ok", at: AT, session: "verifier-1" };

describe("a work item's result row", () => {
  it("takes the pull request, branch, short commit, status and session from the board item", () => {
    const output = workOutput(item("doing", {
      workers: ["worker-1"],
      links: ["https://github.com/getpaseo/paseo/pull/812", "https://example.com/notes", "https://github.com/getpaseo/paseo/pull/812"],
      lanes: [lane({ stage: "land", target, verdict: passed })],
    }));
    expect(output).toEqual({
      pullRequests: [{ url: "https://github.com/getpaseo/paseo/pull/812", label: "PR #812" }],
      branch: "bots/paseo/fix-login",
      sha: "0123456",
      status: { label: "已通过，等你同意", tone: "warning" },
      sessionId: "worker-1",
    });
    expect(hasOutput(output)).toBe(true);
  });

  it("says where the change is in the pipeline", () => {
    expect(laneStatus(lane({ stage: "verify", target })).label).toBe("验收中");
    expect(laneStatus(lane({ stage: "land", target, verdict: passed, approved: { patch: "p1", at: AT } })).label).toBe("落地中");
    expect(laneStatus(lane({ stage: "live", landed: { at: AT, note: "merged" } }))).toEqual({ label: "已落地，待你确认可用", tone: "warning" });
    expect(laneStatus(lane({ stage: "done" }))).toEqual({ label: "已落地", tone: "success" });
    expect(laneStatus(lane({ stage: "verify", stuck: { kind: "verifier", text: "x", at: AT } })).tone).toBe("error");
  });

  it("reads a finished item from its landed lane, and opens the worker even after it's archived", () => {
    const output = workOutput(item("done", {
      workers: ["worker-0", "worker-1"],
      lanes: [
        lane({ worker: "worker-0", branch: "old", stage: "dropped", updatedAt: "2027-01-01T09:00:00.000Z" }),
        lane({ stage: "done", target, verdict: passed, landed: { at: AT, note: "merged" } }),
      ],
    }));
    expect(output).toMatchObject({ branch: "bots/paseo/fix-login", sha: "0123456", status: { label: "已落地" }, sessionId: "worker-1" });
  });

  it("falls back to the verified commit, and to the item's latest worker without a lane", () => {
    expect(workOutput(item("doing", { lanes: [lane({ stage: "build", round: 1, verdict: { ...passed, result: "ISSUES" } })] })).sha).toBe("0123456");
    const plain = workOutput(item("done", { workers: ["a", "b"], links: ["https://gitlab.com/g/p/-/merge_requests/9"] }));
    expect(plain).toEqual({ pullRequests: [{ url: "https://gitlab.com/g/p/-/merge_requests/9", label: "PR #9" }], branch: null, sha: null, status: null, sessionId: "b" });
  });

  it("doesn't claim progress for an item closed before its change landed", () => {
    expect(workOutput(item("dropped", { lanes: [lane({ stage: "build" })] })).status).toBeNull();
    expect(workOutput(item("done", { lanes: [lane({ stage: "verify", target })] })).status).toBeNull();
  });

  it("shows nothing for an item with no output yet", () => {
    expect(hasOutput(workOutput(item("todo")))).toBe(false);
    expect(pullRequests(["https://github.com/a/b/issues/3", "not a url", " https://github.com/a/b/pull/4/files "])).toEqual([{ url: "https://github.com/a/b/pull/4/files", label: "PR #4" }]);
  });
});

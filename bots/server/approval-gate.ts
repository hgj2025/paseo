import { toolEditEffects } from "../shared/coordination";
import { DANGER_LABELS, type DangerClass, type GateNote, gatePlan } from "../shared/danger";
import type { Effect } from "../shared/effects";
import { paseoTool } from "../shared/person-only";
import { approvalEffects, type PermissionSubject, type Workspace } from "../shared/rules";
import { Snapshots } from "./snapshots";

// Decides a bot session's request the rules didn't already let through: it goes
// through unless it's one of the classes in shared/danger.ts, once what it would
// delete outside the workspace has been copied. See docs/approvals.md.

type EditRequest = Parameters<typeof toolEditEffects>[0];

/** What the approval log keeps about the gate's decision. */
export interface PolicyLogField {
  verdict: "allow" | "ask";
  /** The classes that asked. */
  danger?: DangerClass[];
  /** One line: why it asked, or what let it through. */
  why: string;
  /** What the daily report lists it under. */
  notes?: GateNote[];
  /** What the rules found it changes outside the workspace. */
  effects?: string[];
  /** The copy taken before it went through, or why there couldn't be one. */
  snapshot?: { dir: string | null; paths: string[]; ms: number } | { error: string };
  /** The hourly snapshot that holds what it deletes at paths it can't place. */
  hourly?: string | null;
}

export interface GateDecision {
  decision: "allow" | "ask";
  /** For the approval log's `category`, on an ask. */
  category?: Effect["kind"];
  /** What the person is told, on an ask. */
  label?: string;
  policy: PolicyLogField;
}

const CATEGORY: Record<DangerClass, Effect["kind"]> = {
  release: "release",
  credential: "credential",
  database: "delete",
  "remote-delete": "delete",
  snapshot: "delete",
  daemon: "write",
  approvals: "unclear",
};

const SHOWN = 160;

function cut(text: string): string {
  return text.length > SHOWN ? `${text.slice(0, SHOWN - 1)}…` : text;
}

export class ApprovalGate {
  constructor(readonly snapshots = new Snapshots(), private readonly daemonPid: number = process.pid) {}

  async decide(input: { request: EditRequest & { kind?: string; input?: unknown }; subject: PermissionSubject; workspace: Workspace; home: string; label: Record<string, unknown> }): Promise<GateDecision> {
    const { request, subject, workspace, home } = input;
    const effects = [...approvalEffects(subject, workspace), ...toolEditEffects(request, subject, workspace, home)];
    const plan = gatePlan(effects, {
      ...(subject.kind === "command" ? { command: subject.command } : { tool: subject.tool, paseoTool: paseoTool(request) !== null }),
      daemonPid: this.daemonPid,
      backups: this.snapshots.folders(),
    });
    const base = {
      ...(plan.notes.length ? { notes: [...new Set(plan.notes.map((entry) => entry.note))] } : {}),
      ...(effects.length ? { effects: [...new Set(effects.map((effect) => cut(effect.reason)))].slice(0, 8) } : {}),
    };
    const ask = (danger: DangerClass[], why: string, extra: Partial<PolicyLogField> = {}): GateDecision => ({
      decision: "ask",
      category: CATEGORY[danger[0]!],
      label: [...new Set(danger.map((entry) => DANGER_LABELS[entry]))].join("、"),
      policy: { verdict: "ask", danger, why: cut(why), ...base, ...extra },
    });
    if (plan.asks.length) return ask([...new Set(plan.asks.map((entry) => entry.danger))], plan.asks[0]!.reason);

    let hourly: string | null | undefined;
    if (plan.unplaced.length) {
      const status = this.snapshots.hourly();
      if (!status.fresh) {
        return ask(["snapshot"], `${plan.unplaced[0]}; the hourly snapshot ${status.at ? `is from ${status.at}` : "hasn't run"}, so nothing holds it`);
      }
      hourly = status.snapshot;
    }
    const repos = [...plan.repos, ...(plan.repoHere ? [subject.cwd] : [])];
    if (plan.paths.length || repos.length) {
      const taken = await this.snapshots.take({ paths: plan.paths, repos, label: input.label });
      if (!taken.ok) return ask(["snapshot"], `couldn't copy what it deletes first: ${taken.error}`, { snapshot: { error: cut(taken.error) }, ...(hourly !== undefined ? { hourly } : {}) });
      return {
        decision: "allow",
        policy: { verdict: "allow", why: taken.dir ? `copied first to ${taken.dir}` : "what it deletes isn't there", ...base, snapshot: { dir: taken.dir, paths: taken.items.map((item) => item.path), ms: taken.ms }, ...(hourly !== undefined ? { hourly } : {}) },
      };
    }
    if (hourly !== undefined) return { decision: "allow", policy: { verdict: "allow", why: `held by the hourly snapshot ${hourly ?? ""}`.trim(), ...base, hourly } };
    const unreadable = plan.notes.find((entry) => entry.note === "unreadable");
    return { decision: "allow", policy: { verdict: "allow", why: unreadable ? `not one of the classes that ask; the rules can't read it (${cut(unreadable.reason)})` : "not one of the classes that ask", ...base } };
  }
}

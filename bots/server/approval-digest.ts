import { existsSync } from "node:fs";
import { readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ApprovalEntry } from "./approval-log";
import { pluginDataPath } from "./bot-home";
import { backupsHome } from "./snapshots";

// The daily approval report: once a day, approvals/digest-YYYY-MM-DD.md next to
// that day's log, about the day before. It lists what the person may want to look
// over, since the gate (server/approval-gate.ts) lets it through without asking:
// deletes outside the workspace and the copies taken first, writes on other
// machines and services, commands the rules couldn't read, and the snapshots.
// Nothing is sent: the report waits in the folder.

/** Lines per section; the rest is counted and left to the log. */
const SECTION_LINES = 15;
const LINE_CHARS = 140;
/** When yesterday's report is written: a little after midnight, so the day's last lines are in. */
const WRITE_AFTER_MINUTES = 10;
const CHECK_EVERY_MS = 30 * 60_000;

export interface HourlyRun {
  time: string;
  snapshot?: string;
  ok: boolean;
  seconds?: number;
  errors?: string;
}

function localDay(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function clock(time: string): string {
  return /T(\d{2}:\d{2})/.exec(time)?.[1] ?? time;
}

function short(text: string): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > LINE_CHARS ? `${line.slice(0, LINE_CHARS - 1)}…` : line;
}

function section(title: string, lines: string[]): string[] {
  if (!lines.length) return [];
  const shown = lines.slice(0, SECTION_LINES);
  return [`## ${title}（${lines.length}）`, "", ...shown, ...(lines.length > shown.length ? [`- ……另有 ${lines.length - shown.length} 条，见当天的 jsonl`] : []), ""];
}

const SESSION: Record<string, string> = { main: "主对话", worker: "Worker", routine: "例行任务", channel: "频道", handoff: "转交", chat: "对话" };

/** The report for one day, from its approval log and the hourly snapshot runs. */
export function digestMarkdown(day: string, entries: readonly ApprovalEntry[], hourly: readonly HourlyRun[] = []): string {
  const answers = new Map(entries.filter((entry) => entry.decided_by === "person" && entry.requestId).map((entry) => [entry.requestId!, entry.decision]));
  const requests = entries.filter((entry) => entry.decided_by !== "person");
  const asked = requests.filter((entry) => entry.decision === "ask");
  const allowed = requests.filter((entry) => entry.decision === "allow");
  const denied = requests.filter((entry) => entry.decision === "deny");
  const who = (entry: ApprovalEntry) => `${clock(entry.time)} ${SESSION[entry.session] ?? entry.session}`;
  const has = (entry: ApprovalEntry, note: string) => entry.policy?.notes?.includes(note as never) ?? false;

  const askedLines = asked.map((entry) => {
    const answer = entry.requestId ? answers.get(entry.requestId) : undefined;
    const danger = entry.policy?.danger?.join("、") ?? entry.category ?? "其他";
    return `- ${who(entry)} [${danger}] \`${short(entry.summary)}\` → ${answer === "allow" ? "你允许了" : answer === "deny" ? "你拒绝了" : "没有回答"}`;
  });
  const deletes = allowed.filter((entry) => has(entry, "outside-delete")).map((entry) => {
    const snapshot = entry.policy?.snapshot;
    const held = snapshot && "dir" in snapshot ? (snapshot.dir ? `快照 ${snapshot.dir}` : "要删的不存在") : entry.policy?.hourly !== undefined ? `每小时快照 ${entry.policy.hourly ?? ""}`.trim() : "容器或可重建";
    return `- ${who(entry)} \`${short(entry.summary)}\` — ${held}`;
  });
  const remote = allowed.filter((entry) => has(entry, "remote-write")).map((entry) => `- ${who(entry)} \`${short(entry.summary)}\``);
  const checkout = allowed.filter((entry) => has(entry, "checkout-write")).map((entry) => `- ${who(entry)} \`${short(entry.summary)}\``);
  // Unreadable commands, grouped by why, the biggest groups first.
  const groups = new Map<string, ApprovalEntry[]>();
  for (const entry of allowed.filter((item) => has(item, "unreadable"))) {
    const why = (entry.policy?.why ?? "").replace(/^not one of the classes that ask; the rules can't read it \((.*)\)$/, "$1");
    // Names of files and variables differ from one command to the next; the reason around them is the group.
    const key = short(why.replace(/\([^)]*\)|[^\s,]*[./$][^\s,]*/g, "…"));
    groups.set(key, [...(groups.get(key) ?? []), entry]);
  }
  const unreadable = [...groups.entries()].sort((a, b) => b[1].length - a[1].length).map(([why, items]) => `- ${items.length} 次：${why}。例：\`${short(items[0]!.summary)}\``);

  const copies = allowed.filter((entry) => entry.policy?.snapshot && "dir" in entry.policy.snapshot && entry.policy.snapshot.dir);
  const failed = asked.filter((entry) => entry.policy?.snapshot && "error" in entry.policy.snapshot);
  const runs = hourly.filter((run) => run.time.startsWith(day));
  const okRuns = runs.filter((run) => run.ok);
  const lastOk = okRuns.at(-1);
  const snapshotLines = [
    `- 删除前快照：${copies.length} 次${failed.length ? `，${failed.length} 次失败后问了你` : ""}（~/Backups/paseo-bots/before-delete，留 48 小时）`,
    runs.length
      ? `- 每小时快照：成功 ${okRuns.length} 次，失败 ${runs.length - okRuns.length} 次${lastOk ? `；最后一次 ${clock(lastOk.time)}，${lastOk.seconds ?? "?"} 秒，${lastOk.snapshot ?? ""}` : ""}`
      : "- 每小时快照：这天没有运行记录（没装，或没在运行）。路径看不清的删除在它不新鲜时会问你",
    ...runs.filter((run) => !run.ok).slice(0, 5).map((run) => `  - ${clock(run.time)} 失败：${short(run.errors ?? "")}`),
  ];

  return [
    `# 审批日报 ${day}`,
    "",
    `Bot 会话共 ${requests.length} 个请求：放行 ${allowed.length}，问了你 ${asked.length}，拒绝 ${denied.length}。`,
    "",
    ...section("问了你的", askedLines),
    ...section("放行的工作区外删除", deletes),
    ...section("放行的远程写入", remote),
    ...section("Worker 写了项目本身的 checkout", checkout),
    ...section("放行的、规则看不懂的命令（按原因归类）", unreadable),
    "## 快照",
    "",
    ...snapshotLines,
    "",
  ].join("\n");
}

function parseLines<T>(text: string): T[] {
  return text.split("\n").flatMap((line) => {
    if (!line.trim()) return [];
    try {
      return [JSON.parse(line) as T];
    } catch {
      return [];
    }
  });
}

export class ApprovalDigest {
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<string | null> | null = null;

  constructor(private readonly options: { dir?: () => string; hourlyLog?: () => string; now?: () => Date } = {}) {}

  private dir(): string {
    return this.options.dir?.() ?? join(pluginDataPath(), "approvals");
  }

  start(): void {
    const tick = () => void this.writeDue().catch((error: unknown) => console.error("paseo-bots: couldn't write the approval report", error));
    tick();
    this.timer = setInterval(tick, CHECK_EVERY_MS);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Writes yesterday's report if it's due and not there yet; the path written, or null. */
  writeDue(): Promise<string | null> {
    this.running ??= (async () => {
      const now = this.options.now?.() ?? new Date();
      if (now.getHours() * 60 + now.getMinutes() < WRITE_AFTER_MINUTES) return null;
      const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1, 12);
      return this.write(localDay(yesterday));
    })().finally(() => { this.running = null; });
    return this.running;
  }

  /** Writes one day's report unless it exists or the day has no log; the path written, or null. */
  async write(day: string, overwrite = false): Promise<string | null> {
    const path = join(this.dir(), `digest-${day}.md`);
    if (!overwrite && existsSync(path)) return null;
    const log = await readFile(join(this.dir(), `${day}.jsonl`), "utf8").catch(() => null);
    if (log === null) return null;
    const hourly = await readFile(this.options.hourlyLog?.() ?? join(backupsHome(), "paseo-snapshots", "snapshots.jsonl"), "utf8").catch(() => "");
    const text = digestMarkdown(day, parseLines<ApprovalEntry>(log), parseLines<HourlyRun>(hourly));
    await writeFile(`${path}.tmp`, text);
    await rename(`${path}.tmp`, path);
    return path;
  }
}

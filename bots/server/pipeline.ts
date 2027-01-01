import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Bot } from "../shared/bot";
import { cleared, docsOnly, fixMessage, isApproved, judgeLane, setStuck, submitLane, verifierPrompt, verifierResult, workerResult, type Lane } from "../shared/pipeline";
import type { WorkItem } from "../shared/work";
import { VERIFIER_METADATA, VERIFIER_PROVIDER_METADATA, WORKER_LABEL } from "../shared/workers";
import { pluginDataPath } from "./bot-home";
import { atomicWrite, readRegularText } from "./files";
import type { BotsHost } from "./host";
import { snapshotLane } from "./lane-git";
import type { PaseoApi } from "./paseo";
import { landedIn } from "./tidy";
import type { WorkBoard } from "./work-board";
import { startVerifier, type WorkerReports } from "./workers";

// Moves workers' changes along: a handed-in commit gets a verifier, findings go back to the author,
// a pass waits for the person. Driven by turns ending, with a sweep for the events a reload loses.

/** What a finished turn meant. Quiet means the bot has nothing to do about it. */
export interface TurnStep {
  quiet: boolean;
  lines: string[];
  passed?: Lane;
}

export type LaneAction = "approve" | "return" | "retry" | "landed" | "confirm" | "broken" | "waive" | "drop";

interface Turn {
  agent: { id: string; metadata?: Record<string, unknown> | null };
  botId: string;
  chatId: string;
  reply: string;
  failed: string | null;
  /** Follow-ups queued for the session. */
  waiting: number;
}

const INSTRUCTION_BYTES = 256 * 1024;
const INSTRUCTION_CHARS = 30_000;
/** A session idle this long with its lane unmoved lost its event. */
const LOST_MS = 3 * 60_000;

/** What a worker was told, kept for its verifier: the first task and each follow-up. */
export class Instructions {
  constructor(private readonly directory: () => string = () => join(pluginDataPath(), "work", "instructions")) {}

  private path(workerId: string): string {
    if (!/^[\w-]{1,200}$/.test(workerId)) throw new Error("Invalid worker id.");
    return join(this.directory(), `${workerId}.md`);
  }

  async read(workerId: string): Promise<string> {
    return (await readRegularText(this.path(workerId), INSTRUCTION_BYTES)) ?? "";
  }

  async add(workerId: string, text: string): Promise<void> {
    const before = await this.read(workerId);
    const all = before ? `${before}\n\n[Follow-up]\n${text.trim()}` : text.trim();
    // The task itself stays; the oldest follow-ups go first.
    const kept = all.length <= INSTRUCTION_CHARS ? all : `${all.slice(0, INSTRUCTION_CHARS / 2)}\n[…]\n${all.slice(-INSTRUCTION_CHARS / 2)}`;
    await atomicWrite(this.path(workerId), kept);
  }
}

/** The end of a reply, where the question or reason is. */
const ending = (reply: string) => reply.replace(/^.*RESULT\W.*$/gim, "").trim().slice(-280) || "没有说明原因。";

export class Pipeline {
  constructor(
    private readonly host: BotsHost,
    private readonly board: WorkBoard,
    private readonly reports: Pick<WorkerReports, "enqueue" | "flushQueue" | "notice" | "finished">,
    readonly instructions = new Instructions(),
    private readonly deps = { snapshot: snapshotLane, landed: landedIn, startVerifier },
  ) {}

  async turnEnded(turn: Turn, paseo: PaseoApi): Promise<TurnStep | null> {
    const found = await this.board.laneOf(turn.botId, turn.agent.id);
    // A verifier its lane has moved on from: what it says is about work that changed since.
    if (found?.role !== "verifier" && turn.agent.metadata?.[VERIFIER_METADATA]) return { quiet: true, lines: [] };
    if (!found) return null;
    try {
      return found.role === "verifier" ? await this.judged(turn, found.item, found.lane, paseo) : await this.worked(turn, found.item, found.lane, paseo);
    } catch (error) {
      console.error("paseo-bots: couldn't move a change along", error);
      const why = error instanceof Error ? error.message : String(error);
      await this.board.stick(turn.botId, found.lane.worker, found.role === "verifier" ? "verifier" : "error", `流水线出错：${why}`);
      return this.stuck(found.lane, `Paseo couldn't move this change along: ${why.slice(0, 500)}`);
    }
  }

  /** Someone stopped the session. */
  async turnStopped(agent: { id: string; metadata?: Record<string, unknown> | null }): Promise<void> {
    for (const bot of await this.bots()) {
      const found = await this.board.laneOf(bot.id, agent.id);
      if (!found || (found.lane.stage !== "build" && found.lane.stage !== "verify")) continue;
      if (found.role === "worker" && found.lane.stage === "verify") continue;
      await this.board.stick(bot.id, found.lane.worker, "stopped", found.role === "verifier" ? "验收被停止了。" : "开发被停止了。");
    }
  }

  private stuck(lane: Pick<Lane, "branch" | "worker">, why: string): TurnStep {
    return { quiet: false, lines: [`Pipeline: the change on ${lane.branch} (worker ${lane.worker}) is stuck. ${why} Unblock it: answer or correct the worker with message_worker, call work_step with submit to hand the commit in again, or drop it. Ask the user only for what's theirs to decide.`] };
  }

  /** The author's turn ended. */
  private async worked(turn: Turn, item: WorkItem, lane: Lane, paseo: PaseoApi): Promise<TurnStep | null> {
    const building = lane.stage === "build";
    if (turn.failed !== null) {
      if (!building) return null;
      await this.board.stick(turn.botId, lane.worker, "error", `开发会话出错：${turn.failed}`);
      return this.stuck(lane, "Its session stopped with an error.");
    }
    // It's about to be told more, so this isn't its last word.
    if (turn.waiting) return null;
    const result = workerResult(turn.reply);
    // Chatting with the author doesn't restart a check of the very same change.
    const checking = lane.stage === "verify" && !lane.stuck;
    if (result === "DONE" && lane.stage !== "live" && !(checking && (await this.deps.snapshot(await this.folder(paseo, lane), lane)).patch === lane.target?.patch)) return this.submit(turn.botId, turn.chatId, lane.worker, paseo);
    if (building) {
      await this.board.stick(turn.botId, lane.worker, "question", result === "BLOCKED" ? ending(turn.reply) : `没有说明是否完成：${ending(turn.reply)}`);
      return this.stuck(lane, result === "BLOCKED" ? "The worker says it's blocked; see its reply." : "The worker ended without saying RESULT: DONE. If its reply shows the work is finished and committed, call work_step with submit.");
    }
    // Someone talked to it while its change was being checked or waited to land.
    if (lane.stage === "live") return null;
    const now = await this.deps.snapshot(await this.folder(paseo, lane), lane);
    if (!now.patch || now.patch === lane.target?.patch) return null;
    await this.board.stick(turn.botId, lane.worker, "question", "验收之后分支又改了，需要重新提交验收。");
    return this.stuck(lane, `Its branch changed after it was handed in for "${item.title}".`);
  }

  private async folder(paseo: PaseoApi, lane: Pick<Lane, "worker">): Promise<string> {
    const cwd = (await paseo.agents.ref(lane.worker).refresh())?.agent?.cwd;
    if (!cwd || !existsSync(cwd)) throw new Error("这个 worker 的工作目录已经不在了。");
    return cwd;
  }

  /** Takes what the branch holds as the change to check. */
  private async submit(botId: string, chatId: string, workerId: string, paseo: PaseoApi): Promise<TurnStep | null> {
    const before = await this.board.laneOf(botId, workerId);
    if (!before) return null;
    const { lane } = before;
    const cwd = await this.folder(paseo, lane);
    const now = await this.deps.snapshot(cwd, lane);
    if (now.uncommitted.length) {
      await this.board.stick(botId, workerId, "uncommitted", `有 ${now.uncommitted.length} 个文件改了但没提交：${now.uncommitted.slice(0, 3).join("、")}`);
      return this.stuck(lane, `It left uncommitted changes: ${now.uncommitted.slice(0, 10).join(", ")}.`);
    }
    const passed = lane.target !== null && cleared(lane, lane.target.patch);
    // Landed: nothing is left that the base doesn't have.
    if (passed && isApproved(lane) && (!now.patch || now.patch === lane.target!.patch)) {
      const where = await this.deps.landed(cwd, lane.base || undefined);
      if (where || !now.patch) return this.land(botId, workerId, where);
    }
    if (!now.patch) {
      await this.board.stick(botId, workerId, "no_change", "说完成了，但分支上没有新提交。");
      return this.stuck(lane, "It said it's done, but its branch has no change against its base.");
    }
    const moved = await this.board.moveLane(botId, workerId, "pipeline", (entry, at) => submitLane(entry, { sha: now.sha, patch: now.patch, files: now.files.length }, docsOnly(now.files), at));
    if (!moved) return null;
    if (moved.result === "land") return this.waitsToLand(moved.lane);
    if (moved.result === "rounds") return this.stuck(moved.lane, "Verification failed too many times; the user has to decide, on the work board. Tell them what's still in dispute.");
    await this.verify(botId, chatId, moved.item, moved.lane, { cwd, from: now.from }, paseo);
    return { quiet: true, lines: [] };
  }

  private async verify(botId: string, chatId: string, item: WorkItem, lane: Lane, at: { cwd: string; from: string; own?: boolean }, paseo: PaseoApi): Promise<void> {
    const bot = await this.host.bot(botId);
    if (!bot) throw new Error("这个 bot 已经不在了。");
    const verifier = await this.deps.startVerifier(paseo, bot, {
      chatId, workerId: lane.worker, cwd: at.cwd, repo: lane.repo,
      title: `验收：${item.title}`,
      own: at.own,
      key: JSON.stringify([item.id, lane.worker, lane.target!.sha, lane.updatedAt]),
      prompt: verifierPrompt({
        botName: bot.name, title: item.title, goal: item.goal, decisions: item.decisions.map((decision) => decision.text),
        instructions: await this.instructions.read(lane.worker), cwd: at.cwd, branch: lane.branch, from: at.from, target: lane.target!,
        verifyCommand: bot.repos.find((repo) => repo.path.trim() === lane.repo)?.verifyCommand,
        again: lane.verdict?.result === "ISSUES",
      }),
    });
    await this.board.moveLane(botId, lane.worker, "pipeline", (entry) => {
      if (entry.stage === "verify" && entry.target?.sha === lane.target!.sha) entry.verifier = verifier.id;
    });
  }

  /** The verifier's turn ended. */
  private async judged(turn: Turn, item: WorkItem, lane: Lane, paseo: PaseoApi): Promise<TurnStep | null> {
    const result = turn.failed === null ? verifierResult(turn.reply) : null;
    if (result !== "PASS" && result !== "ISSUES") {
      const asked = turn.agent.metadata?.[VERIFIER_PROVIDER_METADATA];
      // A provider out of quota or signed out can end its turn normally, with only that notice as its reply.
      if (result === null && typeof asked === "string") {
        console.error(`paseo-bots: the verifier on ${asked} gave no verdict; using the bot's own model: ${(turn.failed ?? turn.reply).slice(-300)}`);
        const cwd = await this.folder(paseo, lane);
        const now = await this.deps.snapshot(cwd, lane);
        if (now.patch !== lane.target?.patch || now.uncommitted.length) return this.submit(turn.botId, turn.chatId, lane.worker, paseo);
        await this.verify(turn.botId, turn.chatId, item, lane, { cwd, from: now.from, own: true }, paseo);
        return { quiet: true, lines: [] };
      }
      const why = turn.failed !== null ? `验收会话出错：${turn.failed}` : result === "BLOCKED" ? `没法验收：${ending(turn.reply.replace(/^.*VERDICT\W.*$/gim, ""))}` : `验收会话没有给出结论：${ending(turn.reply)}`;
      await this.board.stick(turn.botId, lane.worker, "verifier", why);
      return this.stuck(lane, "Its verifier didn't reach a verdict; see its reply. The change itself may be fine.");
    }
    const now = await this.deps.snapshot(await this.folder(paseo, lane), lane);
    // The verdict is about a patch the branch no longer holds.
    if (now.patch !== lane.target?.patch || now.uncommitted.length) return this.submit(turn.botId, turn.chatId, lane.worker, paseo);
    const agent = (await paseo.agents.ref(turn.agent.id).refresh().catch(() => null))?.agent as { model?: string | null; provider?: string } | undefined;
    const moved = await this.board.moveLane(turn.botId, lane.worker, "pipeline", (entry, at) => judgeLane(entry, { result, by: agent?.model || agent?.provider || "", session: turn.agent.id, summary: turn.reply.replace(/^.*VERDICT\W.*$/gim, "").trim() }, at));
    if (!moved) return { quiet: true, lines: [] };
    if (moved.result === "land") return this.waitsToLand(moved.lane);
    if (moved.result === "rounds") return this.stuck(moved.lane, `It failed verification ${moved.lane.round} times. The user has to decide, on the work board. Tell them what's still in dispute.`);
    const findings = fixMessage({ round: moved.lane.round, findings: turn.reply });
    await this.instructions.add(lane.worker, findings);
    await this.tell(paseo, turn.botId, turn.chatId, lane.worker, findings);
    return { quiet: true, lines: [] };
  }

  private waitsToLand(lane: Lane): TurnStep {
    if (isApproved(lane)) return { quiet: false, lines: [this.landNote(lane)] };
    const how = lane.verdict?.result === "SKIPPED" ? "only changes documents, so it needed no verification" : "passed independent verification";
    return { quiet: false, passed: lane, lines: [`Pipeline: the change on ${lane.branch} (worker ${lane.worker}, commit ${lane.target!.sha.slice(0, 12)}) ${how}. It now waits for the user to approve landing on the work board; you can't approve it for them, and nothing may be merged or installed before. Tell them in a sentence or two what it changes and that it's ready under 需要你.`] };
  }

  private landNote(lane: Lane): string {
    return `Pipeline: the user approved landing ${lane.branch} at commit ${lane.target!.sha} (worker ${lane.worker}, repository ${lane.repo}). Land exactly that commit the way this repository does it; if it has to change for that, it's verified again first. Then check it's in place and call work_step with landed and what you checked.`;
  }

  private async land(botId: string, workerId: string, where: "remote" | "local" | null): Promise<TurnStep | null> {
    const moved = await this.board.moveLane(botId, workerId, "pipeline", (lane, at) => Object.assign(lane, { stage: "live", stuck: null, verifier: null, updatedAt: at, landed: { at, note: where === "local" ? "已进本地目标分支，还没推送" : "已进目标分支" } }));
    return moved ? { quiet: false, lines: [`Pipeline: the change on ${moved.lane.branch} is in its base branch${where === "local" ? " in this clone, not on the remote" : ""}. Check it works where it runs, and tell the user what you checked; they confirm it on the work board.`] } : null;
  }

  /** Sends a worker more to do, behind whatever it's busy with. */
  private async tell(paseo: PaseoApi, botId: string, chatId: string, workerId: string, message: string): Promise<void> {
    const agent = (await paseo.agents.ref(workerId).refresh().catch(() => null))?.agent;
    if (!agent || !existsSync(agent.cwd)) throw new Error("这个 worker 的工作目录已经不在了。");
    if (agent.archivedAt) await (paseo.agents.ref(workerId) as unknown as { unarchive(): Promise<void> }).unarchive();
    await this.reports.enqueue(workerId, { botId, chatId, message });
    await this.reports.flushQueue(paseo, workerId);
  }

  // ------------------------------------------------------------ the person, and the bot

  private async lane(botId: string, workId: string, workerId: string) {
    const found = await this.board.laneOf(botId, workerId);
    if (!found || found.role !== "worker" || found.item.id !== workId) throw new Error("这项改动已经结束，或不在看板上了。");
    return found;
  }

  /** A button on the work board. Only the app reaches this; bots have step(). */
  async act(paseo: PaseoApi, input: { botId: string; workId: string; workerId: string; action: LaneAction; text?: string; patch?: string }): Promise<WorkItem> {
    const { botId, workerId, action } = input;
    const { item, lane } = await this.lane(botId, input.workId, workerId);
    const text = input.text?.trim() ?? "";
    const chatId = await this.chatOf(paseo, lane);
    // The screen may be behind: a decision is about the patch the person was looking at.
    if (input.patch !== undefined && input.patch !== (lane.target?.patch ?? "")) throw new Error("这项改动刚刚变了，请看过最新内容再决定。");
    const expect = (ok: boolean) => { if (!ok) throw new Error("这项改动已经不在这一步了，请刷新后再试。"); };
    const move = async (change: (entry: Lane, at: string) => void) => {
      const moved = await this.board.moveLane(botId, workerId, "user", (entry, at) => {
        if (entry.updatedAt !== lane.updatedAt) throw new Error("这项改动刚刚变了，请看过最新内容再决定。");
        change(entry, at);
        entry.updatedAt = at;
      });
      if (!moved) throw new Error("这项改动已经结束，或不在看板上了。");
      return moved;
    };
    switch (action) {
      case "approve": {
        expect(lane.stage === "land" && !lane.stuck && lane.target !== null && cleared(lane, lane.target.patch));
        const now = await this.deps.snapshot(await this.folder(paseo, lane), lane);
        if (now.patch !== lane.target!.patch || now.uncommitted.length) {
          await this.board.stick(botId, workerId, "question", "验收之后分支又改了，需要重新提交验收。");
          throw new Error("验收之后分支又改了，不能直接落地。请先重新验收。");
        }
        const moved = await move((entry, at) => { entry.approved = { patch: entry.target!.patch, at }; });
        await this.reports.notice(paseo, botId, JSON.stringify(["approve", workerId, moved.lane.approved!.at]), `[Update from Paseo. The user pressed 同意落地 on the work board.]\n\nWork item: ${item.title} (id ${item.id}).\n${this.landNote(moved.lane)}`);
        return moved.item;
      }
      case "return": {
        if (!text) throw new Error("请写下要改什么。");
        expect(lane.stuck !== null || lane.stage === "land");
        // Before anything moves: without its worktree the author can't go on.
        await this.folder(paseo, lane);
        const moved = await move((entry) => { Object.assign(entry, { stage: "build", round: 0, stuck: null, approved: null, waived: null, verdict: null }); });
        await this.instructions.add(workerId, `From the user: ${text}`);
        await this.tell(paseo, botId, chatId, workerId, `The user looked at your change and wants this changed:\n\n${text}\n\nMake the change on your branch, verify and commit as before, and end with RESULT: DONE or RESULT: BLOCKED alone on the last line.`);
        return moved.item;
      }
      case "retry": {
        expect(lane.stuck !== null);
        await move((entry) => { entry.round = 0; });
        await this.submit(botId, chatId, workerId, paseo);
        break;
      }
      case "waive": {
        if (!text) throw new Error("请写下为什么不用验收。");
        const now = await this.deps.snapshot(await this.folder(paseo, lane), lane);
        if (!now.patch || now.uncommitted.length) throw new Error("分支上没有可落地的提交，或还有没提交的改动。");
        expect(lane.stuck !== null);
        return (await move((entry, at) => { Object.assign(entry, { stage: "land", stuck: null, verifier: null, target: { sha: now.sha, patch: now.patch, files: now.files.length }, waived: { patch: now.patch, reason: text.slice(0, 300), at } }); })).item;
      }
      case "landed":
        expect(lane.stage === "land" && !lane.stuck);
        return (await move((entry, at) => { Object.assign(entry, { stage: "live", approved: entry.approved ?? { patch: entry.target!.patch, at }, landed: { at, note: "你标记为已落地" } }); })).item;
      case "confirm":
        expect(lane.stage === "live");
        await move((entry) => { entry.stage = "done"; });
        return this.finish(botId, item.id, "你确认线上正常。");
      case "broken": {
        if (!text) throw new Error("请写下哪里不对。");
        expect(lane.stage === "live");
        const gone = await this.folder(paseo, lane).then(() => false, () => true);
        // A landed change that doesn't work is a new change: nothing decided about the old one carries over.
        const moved = await move((entry, at) => {
          Object.assign(entry, { stage: "build", round: 0, stuck: null, approved: null, waived: null, verdict: null, verifier: null });
          if (gone) setStuck(entry, "stopped", `复验发现问题，但原来的工作目录已经不在了：${text}`, at);
        });
        await this.board.update(botId, item.id, { decision: `复验发现问题：${text}` });
        await this.instructions.add(workerId, `From the user, after it landed: ${text}`);
        if (!gone) await this.tell(paseo, botId, chatId, workerId, `Your change landed, but the user found a problem with it where it runs:\n\n${text}\n\nReproduce it first. Fix it with new commits on your branch, on top of the current base branch. If your pull request was merged, open a new one. Verify as before, and end with RESULT: DONE or RESULT: BLOCKED alone on the last line.`);
        await this.reports.notice(paseo, botId, JSON.stringify(["broken", workerId, moved.lane.updatedAt]), `[Update from Paseo. The user pressed 有问题 on the work board.]\n\nWork item: ${item.title} (id ${item.id}).\nThe change on ${lane.branch} has landed, but the user says:\n~~~user\n${text.replaceAll("~~~", "~ ~ ~")}\n~~~\n${gone ? `Its worktree is gone, so start a new worker on this item to fix it, with replaces set to ${workerId}.` : `Worker ${workerId} was sent this to fix, and the fix goes through the pipeline again; don't send it yourself.`} If it does harm until then, propose rolling back to the user.`);
        return this.board.require(botId, item.id);
      }
      case "drop":
        await move((entry) => { Object.assign(entry, { stage: "dropped", stuck: null, verifier: null }); });
        return this.finish(botId, item.id, null);
    }
    return (await this.board.require(botId, item.id));
  }

  /** Closes an item whose every change is live and confirmed. Dropping the last one leaves the item to the bot. */
  private async finish(botId: string, itemId: string, note: string | null): Promise<WorkItem> {
    const item = await this.board.require(botId, itemId);
    if (note === null || item.lanes?.some((lane) => lane.stage !== "done" && lane.stage !== "dropped")) return item;
    return this.board.update(botId, itemId, { status: "done", note: [item.note, note].filter(Boolean).join("\n").slice(-2_000) });
  }

  /** What the bot itself may do to a lane. Approving and skipping verification aren't among them. */
  async step(paseo: PaseoApi, input: { botId: string; chatId: string; workId: string; workerId: string; action: "submit" | "landed" | "drop"; note: string }): Promise<string> {
    const { botId, workerId } = input;
    const { lane } = await this.lane(botId, input.workId, workerId);
    if (input.action === "drop") {
      await this.board.moveLane(botId, workerId, "pipeline", (entry, at) => Object.assign(entry, { stage: "dropped", stuck: null, verifier: null, updatedAt: at }));
      return `Dropped ${lane.branch} from the item.`;
    }
    if (input.action === "landed") {
      if (lane.stage !== "land" || !isApproved(lane)) throw new Error("The user hasn't approved landing this change. They do that on the work board.");
      await this.board.moveLane(botId, workerId, "pipeline", (entry, at) => Object.assign(entry, { stage: "live", updatedAt: at, landed: { at, note: input.note.slice(0, 300) } }));
      return `Recorded. ${lane.branch} now waits for the user to confirm it works, on the work board.`;
    }
    if (lane.stage === "live") throw new Error("That change has landed.");
    if (lane.stage === "verify" && !lane.stuck) throw new Error("That change is being verified already.");
    const agent = (await paseo.agents.ref(workerId).refresh().catch(() => null))?.agent;
    if (agent?.status === "running" || agent?.status === "initializing") throw new Error("That worker is still working.");
    const step = await this.submit(botId, input.chatId, workerId, paseo);
    return step?.quiet ? "Handed in. An independent verifier is checking it; you'll hear when it passes or gets stuck." : (step?.lines.join("\n") ?? "Nothing to hand in.");
  }

  private async chatOf(paseo: PaseoApi, lane: Lane): Promise<string> {
    const agent = (await paseo.agents.ref(lane.worker).refresh().catch(() => null))?.agent;
    const origin = agent?.metadata?.["paseo-bots.worker"] as { chatId?: string } | undefined;
    return origin?.chatId ?? "";
  }

  private async bots(): Promise<Bot[]> {
    return (await this.host.bots()).filter((bot) => !bot.archived && !bot.hostId);
  }

  // ------------------------------------------------------------ sweep

  /** Picks up changes whose event never came, such as a turn that ended while the plugin reloaded. */
  sweep(paseo: PaseoApi, options: { merged?: boolean } = {}): Promise<void> {
    // One at a time: two at once could each start a verifier for the same change.
    const next = this.sweeping.then(() => this.sweepNow(paseo, options));
    this.sweeping = next.catch(() => {});
    return next;
  }

  private sweeping: Promise<void> = Promise.resolve();

  private async sweepNow(paseo: PaseoApi, options: { merged?: boolean }): Promise<void> {
    for (const bot of await this.bots()) {
      for (const item of await this.board.list(bot.id)) {
        for (const lane of item.lanes ?? []) {
          await this.check(paseo, bot, item, lane, options).catch((error: unknown) => console.error(`paseo-bots: couldn't check on ${lane.branch}`, error));
        }
      }
    }
  }

  private async check(paseo: PaseoApi, bot: Bot, item: WorkItem, lane: Lane, options: { merged?: boolean }): Promise<void> {
    if (lane.stuck) return;
    if (lane.stage === "land") {
      const where = isApproved(lane) ? await this.deps.landed(await this.folder(paseo, lane), lane.base || undefined, options.merged ?? false) : null;
      if (where) {
        const step = await this.land(bot.id, lane.worker, where);
        if (step) await this.reports.notice(paseo, bot.id, JSON.stringify(["landed", lane.worker, lane.approved!.at]), `[Update from Paseo, not from your user.]\n\nWork item: ${item.title} (id ${item.id}).\n${step.lines.join("\n")}`);
      }
      return;
    }
    if (lane.stage !== "build" && lane.stage !== "verify") return;
    const old = (at: string | undefined) => Date.now() - (Date.parse(at ?? "") || 0) > LOST_MS;
    if (!old(lane.updatedAt)) return;
    if (lane.stage === "verify" && !lane.verifier) {
      await this.submit(bot.id, await this.chatOf(paseo, lane), lane.worker, paseo);
      return;
    }
    const id = lane.stage === "verify" ? lane.verifier! : lane.worker;
    // A daemon that can't answer isn't a session that's gone.
    const agent = (await paseo.agents.ref(id).refresh())?.agent;
    const gone = lane.stage === "verify" ? "验收会话已经不在了。" : "开发会话已经不在了。";
    if (!agent || agent.archivedAt || agent.status === "closed") return this.lost(paseo, bot.id, item, lane, gone);
    if (agent.labels?.[WORKER_LABEL] !== bot.id || agent.status === "running" || agent.status === "initializing" || agent.pendingPermissions?.length || !old(agent.updatedAt)) return;
    const tail = await paseo.agents.ref(id).timeline.refetch({ direction: "tail", projection: "projected", limit: 1, wholeTurns: true }).catch(() => null);
    const turnId = tail?.entries.at(-1)?.turnId ?? null;
    if (turnId) {
      const outcome = agent.status === "error" ? { kind: "failed" as const, error: { message: (agent as { lastError?: string | null }).lastError ?? "unknown error" } } : { kind: "completed" as const };
      await this.reports.finished({ agent: { id, title: agent.title, metadata: agent.metadata }, turnId, outcome }, paseo);
    }
    const after = (await this.board.require(bot.id, item.id)).lanes?.find((entry) => entry.worker === lane.worker);
    if (after && after.updatedAt === lane.updatedAt && !after.stuck) await this.lost(paseo, bot.id, item, lane, "会话停了，但没有交出结果。");
  }

  private async lost(paseo: PaseoApi, botId: string, item: WorkItem, lane: Lane, why: string): Promise<void> {
    await this.board.stick(botId, lane.worker, "stopped", why);
    await this.reports.notice(paseo, botId, JSON.stringify(["lost", lane.worker, lane.updatedAt]), `[Update from Paseo, not from your user.]\n\nWork item: ${item.title} (id ${item.id}).\n${this.stuck(lane, why).lines.join("\n")}`);
  }
}

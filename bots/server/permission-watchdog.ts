import { BOT_LABEL } from "../shared/bot";
import type { BotsHost } from "./host";
import type { PaseoApi } from "./paseo";

/** Send one reminder if a bot permission request stays unanswered this long. */
export const PERMISSION_REMIND_AFTER_MS = 10 * 60_000;

interface PendingRecord {
  agentId: string;
  botId: string;
  title: string;
  what: string;
  firstSeenAt: number;
  remindedAt: number | null;
}

export interface WatchdogNotify {
  /** To the app, and as a push to the phone; `open` opens the session on tap. */
  desktop: (title: string, body: string, open?: { agentId: string; key: string }) => void;
  channel: (botId: string, text: string, key: string) => Promise<void>;
}

/**
 * Watches background and foreground bot chats for unanswered permission requests.
 * Alerts once when a request arrives (only when not auto-approved), and sends a
 * follow-up reminder after 10 minutes so background bots cannot sit frozen for days.
 */
export class PermissionWatchdog {
  private readonly tracked = new Map<string, PendingRecord>();
  private readonly initialNotified = new Set<string>();

  constructor(
    private readonly host: BotsHost,
    private readonly notify: WatchdogNotify,
    private readonly now: () => number = () => Date.now(),
    private readonly remindAfterMs = PERMISSION_REMIND_AFTER_MS,
  ) {}

  /** `notice.danger` names what the approval gate asked about (server/approval-gate.ts), `notice.detail` the command or file. */
  async onPermission(event: { agent: { id: string; title?: string | null }; request: { id: string; title?: string; name?: string } }, notice?: { danger: string; detail: string }): Promise<void> {
    const chat = await this.host.chatOf(event.agent.id);
    if (!chat) return;
    const bot = await this.host.bot(chat.botId);
    const botName = bot?.name ?? chat.botId;
    const title = event.agent.title?.trim() || chat.title?.trim() || "Bot 会话";
    const what = event.request.title || event.request.name || "工具调用";
    if (!this.tracked.has(event.request.id)) {
      this.tracked.set(event.request.id, {
        agentId: event.agent.id,
        botId: chat.botId,
        title,
        what,
        firstSeenAt: this.now(),
        remindedAt: null,
      });
    }
    if (!this.initialNotified.has(event.request.id)) {
      this.initialNotified.add(event.request.id);
      const detail = notice?.detail ? (notice.detail.length > 200 ? `${notice.detail.slice(0, 199)}…` : notice.detail) : what;
      this.notify.desktop(notice ? `需要你批准 · ${notice.danger} · ${botName}` : `Bot 等待审批 · ${botName}`, `「${title}」需要确认：${detail}`, { agentId: event.agent.id, key: `permission:${event.request.id}` });
    }
  }

  /** Scans live non-archived bot chats and reminds once for any permission stuck past the threshold. */
  async check(paseo: PaseoApi): Promise<string[]> {
    const page = await paseo.agents.list({ filter: { includeArchived: false, includeBackground: true }, page: { limit: 200 } });
    const now = this.now();
    const activeIds = new Set<string>();
    const overdue: Array<{ id: string; record: PendingRecord; botName: string; waitedMinutes: number }> = [];

    for (const { agent } of page.entries) {
      const botId = agent.labels?.[BOT_LABEL];
      if (!botId) continue;
      const pending = agent.pendingPermissions ?? [];
      if (!pending.length) continue;
      const bot = await this.host.bot(botId);
      const botName = bot?.name ?? botId;
      const title = agent.title?.trim() || "Bot 会话";
      const updatedMs = Date.parse(agent.updatedAt ?? "");
      for (const req of pending) {
        activeIds.add(req.id);
        let record = this.tracked.get(req.id);
        if (!record) {
          const what = req.title || req.name || "工具调用";
          // If the request pre-dates this process start, fall back to updatedAt so stuck sessions still trigger reminders.
          const firstSeenAt = Number.isFinite(updatedMs) && updatedMs < now ? updatedMs : now;
          record = { agentId: agent.id, botId, title, what, firstSeenAt, remindedAt: null };
          this.tracked.set(req.id, record);
        }
        const waitedMs = now - record.firstSeenAt;
        if (record.remindedAt === null && waitedMs >= this.remindAfterMs) {
          overdue.push({ id: req.id, record, botName, waitedMinutes: Math.max(1, Math.round(waitedMs / 60_000)) });
        }
      }
    }

    // Prune resolved or archived requests.
    for (const id of [...this.tracked.keys()]) {
      if (!activeIds.has(id)) {
        this.tracked.delete(id);
        this.initialNotified.delete(id);
      }
    }

    if (!overdue.length) return [];

    const remindedIds: string[] = [];
    const lines: string[] = [];
    for (const item of overdue) {
      item.record.remindedAt = now;
      remindedIds.push(item.id);
      lines.push(`- ${item.botName}「${item.record.title}」等审批已 ${item.waitedMinutes} 分钟：${item.record.what}`);
    }
    const body = `有 ${overdue.length} 个 Bot 审批长时间未处理，已暂停执行：\n${lines.join("\n")}`;
    this.notify.desktop("Bot 审批超时提醒", lines.slice(0, 3).join("\n"));

    const byBot = new Map<string, string[]>();
    for (const item of overdue) {
      const list = byBot.get(item.record.botId) ?? [];
      list.push(item.id);
      byBot.set(item.record.botId, list);
    }
    const key = `watchdog:${remindedIds.sort().join(",")}`;
    // Try notifying via any affected bot's enabled channel (or fallback via first bot's channel if mapped).
    for (const botId of byBot.keys()) {
      await this.notify.channel(botId, body, key).catch((error: unknown) =>
        console.error("paseo-bots: couldn't send overdue permission reminder", error),
      );
    }
    return remindedIds;
  }
}

import type { Routine, RoutineSchedule } from "./bot";
import { nextRun } from "./routines";

// The "自动化" list on a bot's home: each routine's name and when it runs next.

export interface AutomationRow {
  id: string;
  name: string;
  /** "周三 08:06", "已暂停", "收到事件时", "不再运行". */
  when: string;
  next: Date | null;
}

const WEEKDAYS = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
const pad = (value: number) => String(value).padStart(2, "0");

/** "今天 08:06", "明天 08:06", within the week "周三 08:06", later "1月5日 08:06"; in the viewer's local time. */
export function nextRunLabel(at: Date, now: Date): string {
  const time = `${pad(at.getHours())}:${pad(at.getMinutes())}`;
  const day = new Date(at.getFullYear(), at.getMonth(), at.getDate()).getTime();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const offset = Math.round((day - today) / 86_400_000);
  if (offset === 0) return `今天 ${time}`;
  if (offset === 1) return `明天 ${time}`;
  if (offset > 1 && offset < 7) return `${WEEKDAYS[at.getDay()]} ${time}`;
  return `${at.getMonth() + 1}月${at.getDate()}日 ${time}`;
}

/**
 * One row per routine, soonest first, paused and finished ones last. `lastRunAt` and the
 * host's time zone come from the scheduler's status, as in the routines tab.
 */
export function automationRows(
  routines: readonly Routine[],
  lastRunAt: (routineId: string) => string | null | undefined,
  hostTimeZone: string,
  now: Date,
): AutomationRow[] {
  const rows = routines.map((routine): AutomationRow => {
    const schedule: RoutineSchedule = routine.schedule.kind === "daily" || routine.schedule.kind === "cron" ? { ...routine.schedule, timeZone: routine.schedule.timeZone ?? hostTimeZone } : routine.schedule;
    const next = routine.enabled ? nextRun(schedule, new Date(lastRunAt(routine.id) ?? routine.createdAt), now) : null;
    const name = routine.name.trim() || "未命名任务";
    if (!routine.enabled) return { id: routine.id, name, when: "已暂停", next };
    if (routine.schedule.kind === "webhook") return { id: routine.id, name, when: "收到事件时", next };
    return { id: routine.id, name, when: next ? nextRunLabel(next, now) : "不再运行", next };
  });
  const rank = (row: AutomationRow) => (row.next ? row.next.getTime() : Number.MAX_SAFE_INTEGER);
  return rows.sort((a, b) => rank(a) - rank(b));
}

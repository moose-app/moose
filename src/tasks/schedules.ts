import { CronExpressionParser } from "cron-parser";
import type { Config } from "../config/index.js";
import { formatPeriod, isScheduled } from "../routines/schedule.js";

// When each routine fires next, read as its CronJob reads it (src/routines/schedule.ts).

/** The next time the schedule fires after `now`; null when none is found. */
export function nextFiring(trigger: { schedule: string; timeZone: string }, now = Date.now()): string | null {
  const times = CronExpressionParser.parse(trigger.schedule, { tz: trigger.timeZone, currentDate: new Date(now) });
  // A wall-clock time a DST change skips is no firing.
  for (let i = 0; i < 1000; i++) {
    const period = formatPeriod(times.next().getTime());
    if (isScheduled(trigger.schedule, trigger.timeZone, period)) return period;
  }
  return null;
}

export function routineSchedules(routines: Config["routines"], now = Date.now()) {
  return Object.entries(routines).map(([name, r]) => ({
    name,
    schedule: r.trigger.schedule,
    timeZone: r.trigger.timeZone,
    enabled: r.enabled,
    nextRunAt: r.enabled ? nextFiring(r.trigger, now) : null,
    owner: r.owner.slack,
    targets: [...r.delivery.slack.map((t) => `slack:${t.channel}`), ...(r.delivery.confluence ? [`confluence:${r.delivery.confluence.space}`] : [])],
  }));
}

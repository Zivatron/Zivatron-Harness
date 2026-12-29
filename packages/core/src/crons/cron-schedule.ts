import type { CronScheduleMode } from "./types.js";

export interface ParsedCronSchedule {
  expression: string;
  minutes: Set<number>;
  hours: Set<number>;
  daysOfMonth: Set<number>;
  months: Set<number>;
  daysOfWeek: Set<number>;
  dayOfMonthWildcard: boolean;
  dayOfWeekWildcard: boolean;
}

const DAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;

function parseField(
  raw: string,
  min: number,
  max: number,
  label: string,
  allowSevenAsZero = false
): { values: Set<number>; wildcard: boolean } {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error(`Invalid cron expression: empty ${label} field.`);
  }

  const values = new Set<number>();
  const wildcard = trimmed === "*";

  const parts = trimmed.split(",");
  for (const part of parts) {
    const seg = part.trim();
    if (!seg) {
      throw new Error(`Invalid cron expression: malformed ${label} field "${raw}".`);
    }

    const slashParts = seg.split("/");
    if (slashParts.length > 2) {
      throw new Error(`Invalid cron expression: malformed step in ${label} field "${seg}".`);
    }

    const rangeExpr = slashParts[0];
    const step = slashParts.length === 2 ? Number(slashParts[1]) : 1;
    if (!Number.isInteger(step) || step <= 0) {
      throw new Error(`Invalid cron expression: invalid step in ${label} field "${seg}".`);
    }

    let start = min;
    let end = max;

    if (rangeExpr === "*") {
      start = min;
      end = max;
    } else if (rangeExpr.includes("-")) {
      const bounds = rangeExpr.split("-");
      if (bounds.length !== 2) {
        throw new Error(`Invalid cron expression: invalid range in ${label} field "${seg}".`);
      }
      start = Number(bounds[0]);
      end = Number(bounds[1]);
      if (!Number.isInteger(start) || !Number.isInteger(end)) {
        throw new Error(`Invalid cron expression: non-integer range in ${label} field "${seg}".`);
      }
      if (allowSevenAsZero && end === 7) {
        // Handle e.g. 1-7 or 5-7 cleanly by including 0
        if (start < min || start > 7) {
          throw new Error(`Invalid cron expression: ${label} out of range in "${seg}".`);
        }
        for (let v = start; v <= 7; v += step) {
          values.add(v === 7 ? 0 : v);
        }
        continue;
      }
      if (start < min || end > max || start > end) {
        throw new Error(`Invalid cron expression: ${label} range out of bounds in "${seg}".`);
      }
    } else {
      const single = Number(rangeExpr);
      if (!Number.isInteger(single)) {
        throw new Error(`Invalid cron expression: non-integer value in ${label} field "${seg}".`);
      }
      const normalized = allowSevenAsZero && single === 7 ? 0 : single;
      if (normalized < min || normalized > max) {
        throw new Error(`Invalid cron expression: ${label} value ${single} out of range (${min}-${max}).`);
      }
      if (slashParts.length === 2) {
        start = normalized;
        end = max;
      } else {
        values.add(normalized);
        continue;
      }
    }

    for (let v = start; v <= end; v += step) {
      values.add(allowSevenAsZero && v === 7 ? 0 : v);
    }
  }

  if (values.size === 0) {
    throw new Error(`Invalid cron expression: ${label} field matched no values.`);
  }

  return { values, wildcard };
}

export function parseCronExpression(expression: string): ParsedCronSchedule {
  const normalized = expression.trim().replace(/\s+/g, " ");
  const fields = normalized.split(" ");
  if (fields.length !== 5) {
    throw new Error(
      `Invalid 5-field cron expression "${expression}". Expected "minute hour day-of-month month day-of-week".`
    );
  }

  const minute = parseField(fields[0], 0, 59, "minute");
  const hour = parseField(fields[1], 0, 23, "hour");
  const dayOfMonth = parseField(fields[2], 1, 31, "day-of-month");
  const month = parseField(fields[3], 1, 12, "month");
  const dayOfWeek = parseField(fields[4], 0, 6, "day-of-week", true);

  return {
    expression: normalized,
    minutes: minute.values,
    hours: hour.values,
    daysOfMonth: dayOfMonth.values,
    months: month.values,
    daysOfWeek: dayOfWeek.values,
    dayOfMonthWildcard: dayOfMonth.wildcard,
    dayOfWeekWildcard: dayOfWeek.wildcard
  };
}

export function buildCronExpressionFromPreset(input: {
  mode: CronScheduleMode;
  minute?: number;
  hour?: number;
  daysOfWeek?: number[];
  rawExpression?: string;
}): string {
  if (input.mode === "raw") {
    return parseCronExpression(input.rawExpression ?? "").expression;
  }

  const minute = Math.max(0, Math.min(59, Math.floor(input.minute ?? 0)));
  const hour = Math.max(0, Math.min(23, Math.floor(input.hour ?? 8)));

  if (input.mode === "hourly") {
    return `${minute} * * * *`;
  }

  if (input.mode === "daily") {
    return `${minute} ${hour} * * *`;
  }

  const days = Array.from(
    new Set(
      (input.daysOfWeek ?? [1, 2, 3, 4, 5])
        .map((d) => Number(d))
        .filter((d) => Number.isInteger(d) && d >= 0 && d <= 6)
    )
  ).sort((a, b) => a - b);

  if (days.length === 0) {
    throw new Error("Select at least one day of the week for a Days-of-Week schedule.");
  }

  return `${minute} ${hour} * * ${days.join(",")}`;
}

export function computeNextRunAt(cronExpression: string, afterMs: number): number {
  const parsed = parseCronExpression(cronExpression);

  // Start at the next whole minute strictly after afterMs
  const candidate = new Date(afterMs);
  candidate.setSeconds(0, 0);
  candidate.setMinutes(candidate.getMinutes() + 1);

  // Scan up to 4 years (~2.1M minutes; fast-forward by month/day/hour when possible)
  const maxIterations = 60 * 24 * 366 * 4;
  let guard = 0;

  while (guard < maxIterations) {
    guard += 1;

    const month = candidate.getMonth() + 1;
    if (!parsed.months.has(month)) {
      candidate.setMonth(candidate.getMonth() + 1, 1);
      candidate.setHours(0, 0, 0, 0);
      continue;
    }

    const dom = candidate.getDate();
    const dow = candidate.getDay();
    const dayMatches =
      parsed.dayOfMonthWildcard && parsed.dayOfWeekWildcard
        ? true
        : parsed.dayOfMonthWildcard
          ? parsed.daysOfWeek.has(dow)
          : parsed.dayOfWeekWildcard
            ? parsed.daysOfMonth.has(dom)
            : parsed.daysOfMonth.has(dom) || parsed.daysOfWeek.has(dow);

    if (!dayMatches) {
      candidate.setDate(candidate.getDate() + 1);
      candidate.setHours(0, 0, 0, 0);
      continue;
    }

    const hour = candidate.getHours();
    if (!parsed.hours.has(hour)) {
      candidate.setHours(hour + 1, 0, 0, 0);
      continue;
    }

    const minute = candidate.getMinutes();
    if (!parsed.minutes.has(minute)) {
      candidate.setMinutes(minute + 1, 0, 0);
      continue;
    }

    return candidate.getTime();
  }

  throw new Error(`Unable to compute next scheduled run for cron expression "${cronExpression}".`);
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

export function describeCronSchedule(
  cronExpression: string,
  scheduleMode?: CronScheduleMode
): string {
  try {
    const parsed = parseCronExpression(cronExpression);
    const fields = parsed.expression.split(" ");
    const [minField, hourField, domField, monField, dowField] = fields;

    const singleMin = /^\d+$/.test(minField) ? Number(minField) : null;
    const singleHour = /^\d+$/.test(hourField) ? Number(hourField) : null;

    if (
      (scheduleMode === "hourly" || (hourField === "*" && domField === "*" && monField === "*" && dowField === "*")) &&
      singleMin !== null
    ) {
      return singleMin === 0
        ? "Hourly on the hour"
        : `Hourly at :${pad2(singleMin)}`;
    }

    if (
      singleMin !== null &&
      singleHour !== null &&
      domField === "*" &&
      monField === "*" &&
      dowField === "*"
    ) {
      return `Daily at ${pad2(singleHour)}:${pad2(singleMin)}`;
    }

    if (
      singleMin !== null &&
      singleHour !== null &&
      domField === "*" &&
      monField === "*" &&
      dowField !== "*"
    ) {
      const sortedDays = Array.from(parsed.daysOfWeek).sort((a, b) => a - b);
      const dayLabel =
        sortedDays.join(",") === "1,2,3,4,5"
          ? "Weekdays"
          : sortedDays.join(",") === "0,6"
            ? "Weekends"
            : sortedDays.map((d) => DAY_NAMES[d]).join(", ");
      return `${dayLabel} at ${pad2(singleHour)}:${pad2(singleMin)}`;
    }

    return `Cron (${parsed.expression})`;
  } catch {
    return cronExpression;
  }
}

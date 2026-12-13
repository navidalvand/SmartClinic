import { Temporal } from "@js-temporal/polyfill";
import { z } from "zod";
import { ApiError } from "./http";

export const uuidSchema = z
  .string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i)
  .transform((value) => value.toLowerCase());
export const instantSchema = z
  .string()
  .max(40)
  .datetime({ offset: true, precision: undefined })
  .refine((value) => !/\.\d{4,}/u.test(value))
  .transform((value, ctx) => {
    try {
      return new Date(Temporal.Instant.from(value).epochMilliseconds).toISOString();
    } catch {
      ctx.addIssue({ code: "custom", message: "Use a valid date and time with a UTC offset." });
      return z.NEVER;
    }
  });
export const minuteTime = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/u);
export const minuteEnd = z.union([minuteTime, z.literal("24:00")]);
export type Rule = { localWeekday: number; localStart: string; localEnd: string };
export type Span = { startAt: Date; endAt: Date };
export type ScheduleConfig = {
  timezone: string;
  increment: number;
  horizonDays: number;
  minimumNoticeMinutes: number;
};

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

export function wallMinute(text: string): number {
  const [hours, minutes] = text.split(":").map(Number);
  return hours * 60 + minutes;
}
function wallText(minutes: number): string {
  return `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
}
export function localDateTime(ms: number, timezone: string): Temporal.ZonedDateTime {
  return Temporal.Instant.fromEpochMilliseconds(ms).toZonedDateTimeISO(timezone);
}
export function exactWallTime(date: Temporal.PlainDate, minutes: number, timezone: string): number | null {
  const day = minutes === 1440 ? date.add({ days: 1 }) : date;
  const text = wallText(minutes === 1440 ? 0 : minutes);
  try {
    return Temporal.PlainDateTime.from(`${day}T${text}`).toZonedDateTime(timezone, {
      disambiguation: "reject",
    }).epochMilliseconds;
  } catch (e) {
    if (e instanceof RangeError) return null;
    throw e;
  }
}
function candidate(
  date: Temporal.PlainDate,
  startMinute: number,
  durationMinutes: number,
  timezone: string,
): Span | null {
  const start = exactWallTime(date, startMinute, timezone);
  const end = exactWallTime(date, startMinute + durationMinutes, timezone);
  // A candidate cannot use a nonexistent/ambiguous clock label, nor straddle a
  // clock change that would make its elapsed duration differ from the booked visit.
  if (start === null || end === null || end - start !== durationMinutes * MINUTE) return null;
  return { startAt: new Date(start), endAt: new Date(end) };
}
export function overlaps(a: Span, b: Span): boolean {
  return a.startAt < b.endAt && b.startAt < a.endAt;
}
function bookingStartAllowed(ms: number, now: number, config: ScheduleConfig): boolean {
  if (ms <= now || ms < now + config.minimumNoticeMinutes * MINUTE) return false;
  const latestDate = localDateTime(now, config.timezone).toPlainDate().add({ days: config.horizonDays });
  return Temporal.PlainDate.compare(localDateTime(ms, config.timezone).toPlainDate(), latestDate) <= 0;
}

export function fitsWeeklyRules(
  span: Span,
  rules: Rule[],
  durationMinutes: number,
  config: ScheduleConfig,
): boolean {
  const localStart = localDateTime(span.startAt.getTime(), config.timezone);
  const minutes = localStart.hour * 60 + localStart.minute;
  const dow = localStart.dayOfWeek % 7;
  if (minutes % config.increment !== 0) return false;
  if (
    !rules.some(
      (rule) =>
        rule.localWeekday === dow &&
        wallMinute(rule.localStart) <= minutes &&
        minutes + durationMinutes <= wallMinute(rule.localEnd),
    )
  )
    return false;
  const expected = candidate(localStart.toPlainDate(), minutes, durationMinutes, config.timezone);
  return (
    expected !== null &&
    expected.startAt.getTime() === span.startAt.getTime() &&
    expected.endAt.getTime() === span.endAt.getTime()
  );
}

export function allowedBooking(
  span: Span,
  rules: Rule[],
  durationMinutes: number,
  config: ScheduleConfig,
  now: number,
): boolean {
  return (
    bookingStartAllowed(span.startAt.getTime(), now, config) &&
    fitsWeeklyRules(span, rules, durationMinutes, config)
  );
}

export function generateSlots(
  range: Span,
  rules: Rule[],
  durationMinutes: number,
  occupied: Span[],
  config: ScheduleConfig,
  now: number,
  cap = 120,
): Span[] {
  const zone = config.timezone;
  const last = localDateTime(range.endAt.getTime(), zone).toPlainDate();
  const first = localDateTime(Math.max(range.startAt.getTime(), now), zone).toPlainDate();
  const results: Span[] = [];
  for (let day = first; Temporal.PlainDate.compare(day, last) <= 0; day = day.add({ days: 1 })) {
    const dow = day.dayOfWeek % 7;
    const intervals = rules
      .filter((rule) => rule.localWeekday === dow)
      .sort((a, b) => a.localStart.localeCompare(b.localStart));
    for (const rule of intervals) {
      const firstGrid = Math.ceil(wallMinute(rule.localStart) / config.increment) * config.increment;
      const end = wallMinute(rule.localEnd);
      for (let minute = firstGrid; minute + durationMinutes <= end; minute += config.increment) {
        const span = candidate(day, minute, durationMinutes, zone);
        if (
          !span ||
          span.startAt < range.startAt ||
          span.endAt > range.endAt ||
          !bookingStartAllowed(span.startAt.getTime(), now, config)
        )
          continue;
        if (!occupied.some((entry) => overlaps(entry, span))) results.push(span);
        if (results.length >= cap) return results;
      }
    }
  }
  return results;
}

export function parseRange(from: string, to: string, maxCalendarDays: number): Span {
  const startAt = new Date(instantSchema.parse(from));
  const endAt = new Date(instantSchema.parse(to));
  if (endAt <= startAt || endAt.getTime() - startAt.getTime() > maxCalendarDays * DAY + 2 * 60 * MINUTE) {
    throw new ApiError(400, "INVALID_RANGE", "Choose a valid, shorter date range.");
  }
  return { startAt, endAt };
}

export function normalizeRules(raw: Rule[], increment: number): Rule[] {
  const ordered = [...raw].sort(
    (a, b) => a.localWeekday - b.localWeekday || a.localStart.localeCompare(b.localStart),
  );
  const counts = new Map<number, number>();
  let previous: Rule | undefined;
  for (const rule of ordered) {
    const start = wallMinute(rule.localStart),
      end = wallMinute(rule.localEnd);
    const count = (counts.get(rule.localWeekday) ?? 0) + 1;
    counts.set(rule.localWeekday, count);
    if (
      start >= end ||
      start % increment !== 0 ||
      end % increment !== 0 ||
      count > 8 ||
      (previous?.localWeekday === rule.localWeekday && wallMinute(previous.localEnd) > start)
    ) {
      throw new ApiError(
        400,
        "INVALID_RULES",
        "Use up to eight nonoverlapping same-day intervals per day, aligned to the slot increment.",
      );
    }
    previous = rule;
  }
  return ordered;
}

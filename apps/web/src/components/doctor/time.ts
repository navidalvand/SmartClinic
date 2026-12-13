import { DateTime } from "luxon";

export type CalendarView = "day" | "week" | "agenda";
export type CalendarDate = { date: string; view: CalendarView };
export type CalendarRange = {
  from: string;
  to: string;
  start: DateTime;
  end: DateTime;
};

export const weekdays = [1, 2, 3, 4, 5, 6, 0].map((day, index) => ({
  day,
  label: ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"][index]!,
}));
const calendarDay = /^\d{4}-\d{2}-\d{2}$/;

export const isCalendarView = (value: string | null | undefined): value is CalendarView =>
  value === "day" || value === "week" || value === "agenda";

export function parseDate(value: string | undefined | null, zone: string): DateTime | null {
  if (!value || !calendarDay.test(value)) return null;
  const parsed = DateTime.fromISO(value, { zone });
  return parsed.isValid && parsed.toISODate() === value ? parsed : null;
}

function utc(value: DateTime): string {
  const result = value.toUTC().toISO();
  if (!result) throw new Error("Invalid calendar boundary");
  return result;
}

export function asRange(start: DateTime, end: DateTime): CalendarRange {
  return { from: utc(start), to: utc(end), start, end };
}

export function clinicToday(zone: string) {
  return DateTime.now().setZone(zone).startOf("day");
}

export function calendarRange(date: DateTime, view: CalendarView): CalendarRange {
  const focus = date.startOf("day");
  const start = view === "day" ? focus : focus.startOf("week");
  return asRange(start, start.plus({ days: view === "day" ? 1 : 7 }));
}

export function rangeLabel(range: CalendarRange, view: CalendarView) {
  if (view === "day") return range.start.setLocale("en").toFormat("EEEE, dd LLL yyyy");
  const inclusiveEnd = range.end.minus({ days: 1 });
  if (range.start.hasSame(inclusiveEnd, "month")) {
    return `${range.start.day}–${inclusiveEnd.setLocale("en").toFormat("dd LLL yyyy")}`;
  }
  if (range.start.hasSame(inclusiveEnd, "year")) {
    return `${range.start.setLocale("en").toFormat("dd LLL")} – ${inclusiveEnd.setLocale("en").toFormat("dd LLL yyyy")}`;
  }
  return `${range.start.setLocale("en").toFormat("dd LLL yyyy")} – ${inclusiveEnd.setLocale("en").toFormat("dd LLL yyyy")}`;
}

export function calendarHref(state?: CalendarDate, eventId?: string) {
  if (!state || !calendarDay.test(state.date) || !isCalendarView(state.view)) return "/doctor/calendar";
  const query = new URLSearchParams({ date: state.date, view: state.view });
  if (eventId && /^[a-f0-9-]{36}$/i.test(eventId)) query.set("focus", eventId);
  return `/doctor/calendar?${query}`;
}

export function appointmentHref(eventId: string, state?: CalendarDate) {
  const pathname = `/doctor/appointments/${encodeURIComponent(eventId)}`;
  if (!state) return pathname;
  return `${pathname}?${new URLSearchParams({ date: state.date, view: state.view })}`;
}

export function instantInput(timestamp: string, zone: string): string {
  return DateTime.fromISO(timestamp, { zone }).toFormat("yyyy-MM-dd'T'HH:mm");
}

export function exactInstant(draft: string, zone: string): { at: string } | { error: string } {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(draft)) {
    return { error: "Enter a date and time." } as const;
  }
  const time = DateTime.fromISO(draft, { zone });
  if (!time.isValid || time.toFormat("yyyy-MM-dd'T'HH:mm") !== draft) {
    return { error: "This local time does not exist. Choose a different time." } as const;
  }
  if (time.getPossibleOffsets().length !== 1) {
    return { error: "This local time occurs twice when clocks change. Choose a different time." } as const;
  }
  return { at: utc(time) } as const;
}

export function defaultBlock(zone: string, date: DateTime, increment: number) {
  const step = Math.max(1, Math.min(60, increment));
  const now = DateTime.now().setZone(zone);
  const localStart = date.startOf("day").plus({ hours: 9 });
  const next = now.startOf("minute").plus({ minutes: step - (now.minute % step) });
  const start = localStart > next ? localStart : next;
  return {
    start: start.toFormat("yyyy-MM-dd'T'HH:mm"),
    end: start.plus({ minutes: 30 }).toFormat("yyyy-MM-dd'T'HH:mm"),
  };
}

export function timeOnly(timestamp: string, zone: string) {
  return DateTime.fromISO(timestamp, { zone }).setLocale("en").toFormat("HH:mm");
}

export function dateOnly(timestamp: string, zone: string) {
  return DateTime.fromISO(timestamp, { zone }).setLocale("en").toFormat("EEEE, dd LLL yyyy");
}

export function intervalLabel(startAt: string, endAt: string, zone: string) {
  const start = DateTime.fromISO(startAt, { zone }).setLocale("en");
  const end = DateTime.fromISO(endAt, { zone }).setLocale("en");
  const ambiguous =
    start.offset !== end.offset ||
    start.getPossibleOffsets().length > 1 ||
    end.getPossibleOffsets().length > 1;
  const time = ambiguous ? "HH:mm 'UTC'ZZ" : "HH:mm";
  const endFormat = start.hasSame(end, "day") ? time : `ccc, dd LLL yyyy, ${time}`;
  return `${start.toFormat(`ccc, dd LLL yyyy, ${time}`)}–${end.toFormat(endFormat)}`;
}

export function intervalTime(startAt: string, endAt: string, zone: string) {
  const start = DateTime.fromISO(startAt, { zone }).setLocale("en");
  const end = DateTime.fromISO(endAt, { zone }).setLocale("en");
  const ambiguous =
    start.offset !== end.offset ||
    start.getPossibleOffsets().length > 1 ||
    end.getPossibleOffsets().length > 1;
  const time = ambiguous ? "HH:mm 'UTC'ZZ" : "HH:mm";
  return `${start.toFormat(time)}–${end.toFormat(start.hasSame(end, "day") ? time : `ccc dd LLL, ${time}`)}`;
}

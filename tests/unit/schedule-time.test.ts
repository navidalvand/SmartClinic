import assert from "node:assert/strict";
import { test } from "node:test";
import {
  allowedBooking,
  fitsWeeklyRules,
  generateSlots,
  instantSchema,
  normalizeRules,
  overlaps,
  parseRange,
  type ScheduleConfig,
  type Span,
} from "../../apps/api/src/schedule-time";

const span = (start: string, end: string): Span => ({ startAt: new Date(start), endAt: new Date(end) });
const config: ScheduleConfig = {
  timezone: "Asia/Tehran",
  increment: 15,
  horizonDays: 30,
  minimumNoticeMinutes: 0,
};

test("DB-07 accepts exact offset instants, rejects uninferred local times and excessive precision", () => {
  assert.equal(instantSchema.parse("2027-01-03T08:30:00+03:30"), "2027-01-03T05:00:00.000Z");
  for (const invalid of [
    "2027-01-03T08:30:00",
    "2027-02-29T08:30:00Z",
    "2027-01-03T08:30:00.0001Z",
    "2027-01-03T25:30:00Z",
  ]) {
    assert.equal(instantSchema.safeParse(invalid).success, false);
  }
  assert.throws(() => parseRange("2027-01-04T00:00:00Z", "2027-01-03T00:00:00Z", 31));
  assert.throws(() => parseRange("2027-01-04T00:00:00Z", "2028-01-03T00:00:00Z", 31));
});

test("DB-07 handles 24:00 only as a boundary; offset, duration and first instant are exact", () => {
  const window = span("2027-01-02T18:00:00Z", "2027-01-02T20:30:00Z");
  const rules = [{ localWeekday: 6, localStart: "22:00", localEnd: "24:00" }];
  const slots = generateSlots(window, rules, 30, [], config, Date.parse("2027-01-02T19:58:00Z"));
  assert.deepEqual(slots, [span("2027-01-02T20:00:00Z", "2027-01-02T20:30:00Z")]);
  assert.ok(fitsWeeklyRules(slots[0], rules, 30, config));
  assert.equal(
    fitsWeeklyRules(span("2027-01-02T20:15:00Z", "2027-01-02T20:45:00Z"), rules, 30, config),
    false,
  );
  assert.equal(
    fitsWeeklyRules(span("2027-01-02T19:59:00Z", "2027-01-02T20:29:00Z"), rules, 30, config),
    false,
  );
  assert.equal(
    fitsWeeklyRules(span("2027-01-02T20:00:00.001Z", "2027-01-02T20:30:00.001Z"), rules, 30, config),
    false,
  );
});

test("DB-07 skips nonexistent spring and ambiguous fall wall times in named timezone", () => {
  const ny = { ...config, timezone: "America/New_York" };
  const sunday = [{ localWeekday: 0, localStart: "00:00", localEnd: "05:00" }];
  const spring = generateSlots(
    span("2027-03-14T05:00:00Z", "2027-03-14T09:00:00Z"),
    sunday,
    30,
    [],
    ny,
    Date.parse("2027-03-13"),
  );
  assert.ok(spring.some((slot) => slot.startAt.toISOString() === "2027-03-14T06:00:00.000Z"));
  assert.ok(spring.some((slot) => slot.startAt.toISOString() === "2027-03-14T07:00:00.000Z"));
  assert.ok(
    !spring.some(
      (slot) =>
        +slot.startAt >= Date.parse("2027-03-14T06:30:00Z") &&
        +slot.startAt < Date.parse("2027-03-14T07:00:00Z"),
    ),
  );
  const fall = generateSlots(
    span("2027-11-07T04:00:00Z", "2027-11-07T10:00:00Z"),
    sunday,
    30,
    [],
    ny,
    Date.parse("2027-11-06"),
  );
  assert.ok(
    !fall.some(
      (slot) =>
        +slot.startAt >= Date.parse("2027-11-07T04:30:00Z") &&
        +slot.startAt < Date.parse("2027-11-07T07:00:00Z"),
    ),
  );
  assert.ok(fall.some((slot) => slot.startAt.toISOString() === "2027-11-07T07:00:00.000Z"));
});

test("DB-07 strictly future, configurable notice, clinic calendar days and half-open overlap", () => {
  const now = Date.parse("2027-01-02T05:00:00Z");
  const today = [{ localWeekday: 6, localStart: "08:30", localEnd: "11:00" }];
  assert.equal(
    allowedBooking(span("2027-01-02T05:00:00Z", "2027-01-02T05:30:00Z"), today, 30, config, now),
    false,
  );
  assert.equal(
    allowedBooking(
      span("2027-01-02T05:15:00Z", "2027-01-02T05:45:00Z"),
      today,
      30,
      { ...config, minimumNoticeMinutes: 16 },
      now,
    ),
    false,
  );
  assert.equal(
    allowedBooking(
      span("2027-01-02T05:15:00Z", "2027-01-02T05:45:00Z"),
      today,
      30,
      { ...config, minimumNoticeMinutes: 15 },
      now,
    ),
    true,
  );
  const close = Date.parse("2027-01-02T20:29:59Z");
  const allDays = Array.from({ length: 7 }, (_, localWeekday) => ({
    localWeekday,
    localStart: "00:00",
    localEnd: "24:00",
  }));
  assert.equal(
    allowedBooking(
      span("2027-01-03T20:00:00Z", "2027-01-03T20:30:00Z"),
      allDays,
      30,
      { ...config, horizonDays: 1 },
      close,
    ),
    true,
  );
  assert.equal(
    allowedBooking(
      span("2027-01-03T20:30:00Z", "2027-01-03T21:00:00Z"),
      allDays,
      30,
      { ...config, horizonDays: 1 },
      close,
    ),
    false,
  );
  assert.equal(
    overlaps(
      span("2027-01-03T20:00:00Z", "2027-01-03T20:30:00Z"),
      span("2027-01-03T20:30:00Z", "2027-01-03T21:00:00Z"),
    ),
    false,
  );
  assert.equal(
    overlaps(
      span("2027-01-03T20:00:00Z", "2027-01-03T20:30:00Z"),
      span("2027-01-03T20:29:59Z", "2027-01-03T21:00:00Z"),
    ),
    true,
  );
});

test("normalizes weekly rules, admitting adjacent intervals only", () => {
  const first = { localWeekday: 6, localStart: "09:00", localEnd: "10:00" };
  const second = { localWeekday: 6, localStart: "10:00", localEnd: "24:00" };
  assert.deepEqual(normalizeRules([second, first], 15), [first, second]);
  assert.throws(() => normalizeRules([first, { ...second, localStart: "09:45" }], 15));
  assert.throws(() => normalizeRules([{ ...first, localStart: "09:03" }], 15));
  assert.throws(() => normalizeRules([{ ...first, localEnd: "08:00" }], 15));
});

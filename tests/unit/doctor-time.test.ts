import { test } from "node:test";
import assert from "node:assert/strict";
import {
  calendarHref,
  calendarRange,
  exactInstant,
  intervalLabel,
  intervalTime,
  parseDate,
} from "../../apps/web/src/components/doctor/time";

test("FE-27 calendar uses exact clinic-local DST boundaries and Monday week start", () => {
  const local = parseDate("2026-03-08", "America/New_York");
  assert.ok(local);
  const day = calendarRange(local, "day");
  assert.equal(day.from, "2026-03-08T05:00:00.000Z");
  assert.equal(day.to, "2026-03-09T04:00:00.000Z");
  assert.equal(Date.parse(day.to) - Date.parse(day.from), 23 * 60 * 60 * 1000);
  const week = calendarRange(local, "week");
  assert.equal(week.start.toISODate(), "2026-03-02");
  assert.equal(week.end.toISODate(), "2026-03-09");
});

test("FE-27 clinic-local time fields reject DST gaps and folds and label repeated instants", () => {
  assert.match(
    (exactInstant("2026-03-08T02:30", "America/New_York") as { error: string }).error,
    /does not exist/,
  );
  assert.match(
    (exactInstant("2026-11-01T01:30", "America/New_York") as { error: string }).error,
    /occurs twice/,
  );
  assert.deepEqual(exactInstant("2026-12-13T10:00", "Asia/Tehran"), { at: "2026-12-13T06:30:00.000Z" });
  assert.match(
    intervalTime("2026-11-01T05:30:00Z", "2026-11-01T06:30:00Z", "America/New_York"),
    /01:30 UTC-04:00–01:30 UTC-05:00/,
  );
  assert.match(
    intervalLabel("2026-12-12T20:20:00Z", "2026-12-12T20:40:00Z", "Asia/Tehran"),
    /12 Dec 2026, 23:50.*13 Dec 2026, 00:10/,
  );
});

test("FE-27 valid leap-day handling and safe calendar deep links", () => {
  assert.equal(parseDate("2024-02-29", "Asia/Tehran")?.toISODate(), "2024-02-29");
  assert.equal(parseDate("2026-02-29", "Asia/Tehran"), null);
  assert.equal(calendarHref({ date: "https://example.test", view: "day" }), "/doctor/calendar");
  assert.equal(
    calendarHref({ date: "2026-12-13", view: "agenda" }),
    "/doctor/calendar?date=2026-12-13&view=agenda",
  );
});

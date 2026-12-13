import assert from "node:assert/strict";
import test from "node:test";
import { intervalText, telephoneHref } from "../../apps/web/src/lib/types";
import { readUi } from "../../apps/web/src/features/patient/contracts";
import { ApiError, attemptIsUnknown } from "../../apps/web/src/lib/api";

const identifiers = {
  actionId: "2a31bca3-ee42-4adb-89ba-94b6eddd6363",
  doctorId: "4bf00a58-f8cf-4785-b55d-1eaed0aacd4e",
};
const times = {
  doctorName: "Dr. Synthetic",
  startAt: "2027-01-13T10:00:00Z",
  endAt: "2027-01-13T10:30:00Z",
  expiresAt: "2027-01-13T08:30:00Z",
  timezone: "Asia/Tehran",
};

test("FE-13/29 actionable renderer accepts only recognized payload and display fields", () => {
  const valid = { type: "CONFIRM_ACTION", kind: "BOOK", ...identifiers, ...times };
  const expected = readUi(valid);
  assert.equal(expected?.type, "CONFIRM_ACTION");
  const extra = readUi({ ...valid, href: "untrusted string", privileged: true });
  assert.deepEqual(extra, expected);
  assert.equal(readUi({ ...valid, actionId: "not-an-id" }), null);
  assert.equal(readUi({ ...valid, endAt: "2027-01-13T10:30" }), null);
  assert.equal(readUi({ ...valid, timezone: "Unknown/Zone" }), null);
  assert.equal(readUi({ ...valid, type: "CLIENT_COMPONENT" }), null);
});

test("FE-27 renders clinic-local date including midnight and repeated DST time", () => {
  const tehran = intervalText("2027-01-13T20:45:00Z", "2027-01-13T21:15:00Z", "Asia/Tehran");
  assert.match(tehran.date, /14 Jan 2027/);
  assert.equal(tehran.time, "00:15–00:45");
  const fold = intervalText("2026-11-01T08:50:00Z", "2026-11-01T09:10:00Z", "America/Los_Angeles");
  assert.match(fold.time, /01:50 GMT-7–01:10 GMT-8/);
});

test("FE-29 clinic callback href admits only configured telephone-shaped values", () => {
  assert.equal(telephoneHref("tel:5551234567"), undefined);
  assert.equal(telephoneHref(" https://example.test "), undefined);
  assert.equal(telephoneHref("+1 (555) 123-4567"), "tel:+15551234567");
});

test("FE-12 unknown writes distinguish transport or malformed response from authoritative conflict", () => {
  assert.equal(attemptIsUnknown(new ApiError(0, "NETWORK", "Offline")), true);
  assert.equal(attemptIsUnknown(new ApiError(502, "INVALID_RESPONSE", "Invalid")), true);
  assert.equal(attemptIsUnknown(new ApiError(409, "SLOT_CONFLICT", "Unavailable")), false);
});

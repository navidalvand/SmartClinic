import "reflect-metadata";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { after, before, describe, test } from "node:test";
import { Module, type INestApplication } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { Pool, type PoolClient } from "pg";
import type { Actor } from "../../apps/api/src/auth";
import type { hashPassword as hashPasswordType } from "../../apps/api/src/auth-password";
import type {
  Appointment,
  applyProposal as applyProposalType,
  getPatientAppointment as getPatientAppointmentType,
  availableSlots as availableSlotsType,
} from "../../apps/api/src/schedule";

const dsn = process.env.SCHEDULE_TEST_DATABASE_URL ?? process.env.TEST_DATABASE_URL;
const origin = "http://localhost:3000";
const prefix = `schedule-spec-${randomBytes(8).toString("hex")}`;
const trace = () => randomUUID();
const elapsed = (ms: number) => new Date(ms).toISOString();
// Whole UTC hours always fit a default 30-minute Tehran visit, including
// the local 23:30–24:00 interval. Avoid wall-clock-dependent midnight failures.
const grid = (hoursAhead = 48) => Math.ceil((Date.now() + hoursAhead * 3600_000) / 3600_000) * 3600_000;
const times = (at: number) => ({ startAt: elapsed(at), endAt: elapsed(at + 1800_000) });
const reason = (error: unknown, code: string) =>
  typeof error === "object" && error !== null && "code" in error && error.code === code;

type Physician = { email: string; password: string; id: string; userId: string; name: string };
type Patient = { actor: Actor; conversationId: string };
type Booking = { doctorId: string; startAt: string; endAt: string };

describe("Production migrations, scheduling and doctor HTTP (real PostgreSQL)", { skip: !dsn }, () => {
  let pool: Pool;
  let appDb: Pool;
  let app: INestApplication;
  let base: string;
  let sequence = 0;
  let hashPassword: typeof hashPasswordType;
  let applyProposal: typeof applyProposalType;
  let getPatientAppointment: typeof getPatientAppointmentType;
  let availableSlots: typeof availableSlotsType;
  before(async () => {
    process.env.DATABASE_URL = dsn;
    process.env.NODE_ENV = "test";
    process.env.APP_ORIGIN = origin;
    process.env.SESSION_COOKIE_SECURE = "false";
    process.env.SLOT_INCREMENT_MINUTES = "15";
    process.env.BOOKING_MIN_NOTICE_MINUTES = "0";
    pool = new Pool({ connectionString: dsn, max: 24 });
    const { ScheduleController, ...schedule } = await import("../../apps/api/src/schedule.js");
    ({ applyProposal, getPatientAppointment, availableSlots } = schedule);
    ({ db: appDb } = await import("../../apps/api/src/db.js"));
    ({ hashPassword } = await import("../../apps/api/src/auth-password.js"));
    const { AuthController } = await import("../../apps/api/src/auth.js");
    const { SafeExceptionFilter } = await import("../../apps/api/src/http.js");
    @Module({ controllers: [ScheduleController, AuthController] })
    class ScheduleHarness {}
    app = await NestFactory.create(ScheduleHarness, { logger: false, abortOnError: false });
    app.setGlobalPrefix("api/v1");
    app.useGlobalFilters(new SafeExceptionFilter());
    await app.listen(0, "127.0.0.1");
    base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}/api/v1`;
  });
  after(async () => {
    // Data contains only random synthetic identifiers; the runner uses a disposable test DB.
    // Avoid deleting rows or disabling immutable history restrictions just to clean up fixtures.
    if (app) await app.close();
    if (appDb) await appDb.end();
    if (pool) await pool.end();
  });
  async function doctor(label: string): Promise<Physician> {
    const email = `${prefix}-doctor-${++sequence}@example.test`;
    const password = randomBytes(24).toString("base64url");
    const name = `Dr. Synthetic ${label}`;
    const {
      rows: [account],
    } = await pool.query<{ id: string }>(
      `INSERT INTO users(normalized_email,password_hash,role,display_name)
      VALUES($1,$2,'DOCTOR',$3) RETURNING id`,
      [email, await hashPassword(password), name],
    );
    const {
      rows: [entry],
    } = await pool.query<{ id: string }>(
      `INSERT INTO doctors(user_id,specialty) VALUES($1,'General Practice') RETURNING id`,
      [account.id],
    );
    await pool.query(
      `INSERT INTO availability_rules(doctor_id,local_weekday,local_start,local_end)
      SELECT $1,dow,'00:00'::time,'24:00'::time FROM generate_series(0,6) AS dow`,
      [entry.id],
    );
    return { email, password, userId: account.id, id: entry.id, name };
  }
  async function patient(): Promise<Patient> {
    const email = `${prefix}-patient-${++sequence}@example.test`;
    const {
      rows: [account],
    } = await pool.query<{ id: string }>(
      `INSERT INTO users(normalized_email,password_hash,role,display_name)
      VALUES($1,'not-a-login-enabled-hash','PATIENT','Synthetic Patient') RETURNING id`,
      [email],
    );
    await pool.query("INSERT INTO patient_safety_states(patient_id) VALUES($1)", [account.id]);
    const {
      rows: [conversation],
    } = await pool.query<{ id: string }>("INSERT INTO conversations(patient_id) VALUES($1) RETURNING id", [
      account.id,
    ]);
    const {
      rows: [turn],
    } = await pool.query<{ id: string }>(
      `INSERT INTO chat_turns(conversation_id,client_message_id,status)
      VALUES($1,$2,'SUCCEEDED') RETURNING id`,
      [conversation.id, randomUUID()],
    );
    await pool.query(
      `INSERT INTO messages(conversation_id,turn_id,role,content,sequence)
      VALUES($1,$2,'USER','Synthetic appointment request.',1)`,
      [conversation.id, turn.id],
    );
    return {
      actor: { userId: account.id, role: "PATIENT", displayName: "Synthetic Patient" },
      conversationId: conversation.id,
    };
  }
  async function tx<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await pool.connect();
    try {
      await client.query("BEGIN; SET LOCAL statement_timeout='5s'; SET LOCAL lock_timeout='3s'");
      const result = await fn(client);
      await client.query("COMMIT");
      return result;
    } catch (e) {
      await client.query("ROLLBACK");
      throw e;
    } finally {
      client.release();
    }
  }
  function book(patient: Patient, args: Booking): Promise<Appointment> {
    return tx((client) =>
      applyProposal(
        client,
        patient.actor,
        {
          kind: "BOOK",
          args,
          conversationId: patient.conversationId,
          sourceStartSequence: 1,
          sourceCutoffSequence: 1,
          safetyVersion: 0,
        },
        trace(),
      ),
    );
  }
  function move(
    patient: Patient,
    args: Booking & { appointmentId: string },
    expectedVersion: number,
  ): Promise<Appointment> {
    return tx((client) =>
      applyProposal(
        client,
        patient.actor,
        {
          kind: "RESCHEDULE",
          args,
          expectedVersion,
          conversationId: patient.conversationId,
          safetyVersion: 0,
        },
        trace(),
      ),
    );
  }
  function rawVisit(d: Physician, p: Patient, when: { startAt: string; endAt: string }) {
    return pool.query<{ id: string }>(
      `INSERT INTO calendar_entries(doctor_id,kind,patient_id,start_at,end_at)
      VALUES($1,'APPOINTMENT',$2,$3,$4) RETURNING id`,
      [d.id, p.actor.userId, when.startAt, when.endAt],
    );
  }
  async function clinicianSession(doc: Physician) {
    const login = await fetch(base + "/auth/login", {
      method: "POST",
      headers: { Origin: origin, "Content-Type": "application/json" },
      body: JSON.stringify({ email: doc.email, password: doc.password }),
    });
    assert.equal(login.status, 200);
    const cookie = login.headers.get("set-cookie")?.split(";")[0];
    assert.ok(cookie);
    const csrf = await fetch(base + "/auth/csrf", { headers: { Cookie: cookie } });
    assert.equal(csrf.status, 200);
    const { token: csrfToken } = (await csrf.json()) as { token: string };
    assert.ok(csrfToken);
    return { cookie, csrfToken };
  }
  function http(
    path: string,
    session: { cookie: string; csrfToken: string },
    method = "GET",
    body?: unknown,
    key = randomUUID(),
  ) {
    return fetch(base + path, {
      method,
      headers: {
        Origin: origin,
        Cookie: session.cookie,
        "X-CSRF-Token": session.csrfToken,
        "Idempotency-Key": key,
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }

  test("DB-01: 20 independent patients compete for one interval; exactly one appointment and one summary job commit", async () => {
    const d = await doctor("Race");
    const occupants = await Promise.all(Array.from({ length: 20 }, patient));
    const args = { doctorId: d.id, ...times(grid()) };
    const results = await Promise.allSettled(occupants.map((p) => book(p, args)));
    assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
    for (const result of results)
      if (result.status === "rejected")
        assert.ok(reason(result.reason, "SLOT_CONFLICT"), String(result.reason));
    const { rows } = await pool.query<{ id: string }>(
      `SELECT id FROM calendar_entries
      WHERE doctor_id=$1 AND kind='APPOINTMENT' AND status='CONFIRMED'`,
      [d.id],
    );
    assert.equal(rows.length, 1);
    const jobs = await pool.query(
      "SELECT id FROM jobs WHERE payload->>'appointmentId'=$1 AND type='GENERATE_SUMMARY'",
      [rows[0].id],
    );
    assert.equal(jobs.rowCount, 1);
  });

  test("DB-02/03: direct SQL exclusion covers both kinds; adjacency, other doctors and cancellation reuse", async () => {
    const [d, other, p] = await Promise.all([doctor("Constraint"), doctor("Adjacent"), patient()]);
    const at = grid(),
      first = await rawVisit(d, p, times(at));
    await assert.rejects(rawVisit(d, p, times(at + 900_000)), (e) => reason(e, "23P01"));
    await assert.rejects(
      pool.query(
        `INSERT INTO calendar_entries(doctor_id,kind,start_at,end_at)
      VALUES($1,'BLOCK',$2,$3)`,
        [d.id, times(at).startAt, times(at).endAt],
      ),
      (e) => reason(e, "23P01"),
    );
    assert.equal((await rawVisit(d, p, times(at + 1800_000))).rowCount, 1);
    assert.equal((await rawVisit(other, p, times(at))).rowCount, 1);
    await pool.query("UPDATE calendar_entries SET status='CANCELED',version=version+1 WHERE id=$1", [
      first.rows[0].id,
    ]);
    assert.equal((await rawVisit(d, p, times(at))).rowCount, 1);
    await assert.rejects(
      pool.query("UPDATE calendar_entries SET status='CONFIRMED' WHERE id=$1", [first.rows[0].id]),
      (e) => reason(e, "23514"),
    );
  });

  test("SAFE-03/07: the transaction service refuses blocked, in-flight and stale safety state", async () => {
    const [d, p] = await Promise.all([doctor("Safety Gate"), patient()]);
    const args = { doctorId: d.id, ...times(grid()) };
    async function setSafety(status: "SAFE" | "EMERGENCY", version: number, activeAssessments: number) {
      await pool.query(
        "UPDATE patient_safety_states SET status=$2,version=$3,active_assessments=$4 WHERE patient_id=$1",
        [p.actor.userId, status, version, activeAssessments],
      );
    }
    await setSafety("SAFE", 0, 1);
    await assert.rejects(book(p, args), (e) => reason(e, "SCHEDULING_RESTRICTED"));
    await setSafety("EMERGENCY", 0, 0);
    await assert.rejects(book(p, args), (e) => reason(e, "SCHEDULING_RESTRICTED"));
    await setSafety("SAFE", 1, 0);
    await assert.rejects(book(p, args), (e) => reason(e, "SCHEDULING_RESTRICTED"));
    assert.equal(
      (await pool.query("SELECT id FROM calendar_entries WHERE doctor_id=$1", [d.id])).rowCount,
      0,
    );
  });

  test("DB-04: direct SQL/service reject past; a naturally elapsed entry is readable and can complete", async () => {
    const [d, p] = await Promise.all([doctor("Past"), patient()]);
    const past = times(grid(-72));
    await assert.rejects(rawVisit(d, p, past), (e) => reason(e, "23514"));
    await assert.rejects(book(p, { doctorId: d.id, ...past }), (e) => reason(e, "PAST_SLOT"));
    const at = grid(),
      {
        rows: [future],
      } = await rawVisit(d, p, times(at));
    await assert.rejects(
      pool.query("UPDATE calendar_entries SET start_at=$2,end_at=$3 WHERE id=$1", [
        future.id,
        past.startAt,
        past.endAt,
      ]),
      (e) => reason(e, "23514"),
    );
    const {
      rows: [short],
    } = await pool.query<{ id: string }>(
      `INSERT INTO calendar_entries(doctor_id,kind,patient_id,start_at,end_at)
      VALUES($1,'APPOINTMENT',$2,clock_timestamp()+interval '400 milliseconds',clock_timestamp()+interval '600 milliseconds') RETURNING id`,
      [d.id, p.actor.userId],
    );
    await pool.query("SELECT pg_sleep(0.7)");
    const history = await getPatientAppointment(p.actor.userId, short.id);
    assert.equal(history.canModify, false);
    assert.equal(history.status, "CONFIRMED");
    const session = await clinicianSession(d);
    const complete = await http(`/doctor/appointments/${short.id}/complete`, session, "POST", {
      expectedVersion: 1,
    });
    assert.equal(complete.status, 200);
    const receipt = (await complete.json()) as Appointment;
    assert.equal(receipt.status, "COMPLETED");
    assert.equal(receipt.version, 2);
  });

  test("DB-05/E2E-06: authenticated block and rule writes serialize against booking, never cancel a visit", async () => {
    const [d, rulesDoctor, p, another] = await Promise.all([
      doctor("Block"),
      doctor("Rules"),
      patient(),
      patient(),
    ]);
    const [blocksSession, rulesSession] = await Promise.all([
      clinicianSession(d),
      clinicianSession(rulesDoctor),
    ]);
    const initialRules = await http("/doctor/availability-rules", rulesSession);
    assert.equal(initialRules.status, 200);
    const initial = (await initialRules.json()) as {
      revision: number;
      rules: { localStart: string; localEnd: string }[];
    };
    assert.equal(initial.revision, 1);
    assert.equal(initial.rules.length, 7);
    assert.ok(initial.rules.every((rule) => rule.localStart === "00:00" && rule.localEnd === "24:00"));
    const at = grid(),
      when = times(at);
    const [block, booking] = await Promise.all([
      http("/doctor/blocks", blocksSession, "POST", when),
      book(p, { doctorId: d.id, ...when }).then(
        (value) => ({ value }),
        (error) => ({ error }),
      ),
    ]);
    if ("value" in booking) assert.equal(block.status, 409);
    else {
      assert.ok(reason(booking.error, "SLOT_CONFLICT"));
      assert.equal(block.status, 201);
    }
    const occupied = await pool.query(
      `SELECT kind FROM calendar_entries WHERE doctor_id=$1 AND status='CONFIRMED'`,
      [d.id],
    );
    assert.equal(occupied.rowCount, 1);
    const [replacement, newBooking] = await Promise.all([
      http("/doctor/availability-rules", rulesSession, "PUT", { revision: 1, rules: [] }),
      book(another, { doctorId: rulesDoctor.id, ...when }).then(
        (value) => ({ value }),
        (error) => ({ error }),
      ),
    ]);
    if ("value" in newBooking) {
      assert.equal(replacement.status, 409);
      const envelope = (await replacement.json()) as {
        error: { code: string; details: { conflicts: { startAt: string; endAt: string }[] } };
      };
      assert.equal(envelope.error.code, "RULES_CONFLICT");
      assert.deepEqual(envelope.error.details.conflicts, [when]);
      assert.equal(
        (await getPatientAppointment(another.actor.userId, newBooking.value.id)).status,
        "CONFIRMED",
      );
    } else {
      assert.equal(replacement.status, 200);
      assert.ok(reason(newBooking.error, "SLOT_UNAVAILABLE"));
      const activeRules = await http("/doctor/availability-rules", rulesSession);
      assert.equal(activeRules.status, 200);
      assert.deepEqual(await activeRules.json(), await replacement.json());
    }
  });

  test("DB-06: failed reschedule preserves original, stale version rejects, and same doctor key replays lost response", async () => {
    const [d, p, other] = await Promise.all([doctor("Stable"), patient(), patient()]);
    const at = grid();
    const [original, occupied] = await Promise.all([
      book(p, { doctorId: d.id, ...times(at) }),
      book(other, { doctorId: d.id, ...times(at + 3600_000) }),
    ]);
    await assert.rejects(
      move(p, { doctorId: d.id, appointmentId: original.id, ...times(at + 3600_000) }, 1),
      (e) => reason(e, "SLOT_CONFLICT"),
    );
    await assert.rejects(
      move(p, { doctorId: d.id, appointmentId: original.id, ...times(at + 7200_000) }, 2),
      (e) => reason(e, "STALE_VERSION"),
    );
    assert.deepEqual(await getPatientAppointment(p.actor.userId, original.id), original);
    await assert.rejects(getPatientAppointment(p.actor.userId, occupied.id), (e) => reason(e, "NOT_FOUND"));
    const session = await clinicianSession(d);
    const operationId = randomUUID();
    const when = times(at + 3 * 3600_000);
    const accepted = await http(
      "/doctor/blocks",
      session,
      "POST",
      { ...when, reason: "Synthetic closure" },
      operationId,
    );
    assert.equal(accepted.status, 201);
    // Simulate client losing the body after the server commits; recover by replaying the key.
    await accepted.body?.cancel();
    const retried = await http(
      "/doctor/blocks",
      session,
      "POST",
      { ...when, reason: "Synthetic closure" },
      operationId,
    );
    assert.equal(retried.status, 201);
    const block = (await retried.json()) as { id: string; version: number };
    assert.equal(
      (
        await pool.query(
          "SELECT id FROM appointment_events WHERE appointment_id=$1 AND action='BLOCK_CREATE'",
          [block.id],
        )
      ).rowCount,
      1,
    );
    const mismatched = await http(
      "/doctor/blocks",
      session,
      "POST",
      { ...when, reason: "Changed" },
      operationId,
    );
    assert.equal(mismatched.status, 409);
    const editing = await http(`/doctor/blocks/${block.id}`, session, "PATCH", {
      ...when,
      reason: "Revised closure",
      expectedVersion: 1,
    });
    assert.equal(editing.status, 200);
    const response = (await editing.json()) as { version: number; reason: string };
    assert.deepEqual(
      { version: response.version, reason: response.reason },
      { version: 2, reason: "Revised closure" },
    );
    const stale = await http(`/doctor/blocks/${block.id}`, session, "DELETE", { expectedVersion: 1 });
    assert.equal(stale.status, 409);
    const removed = await http(`/doctor/blocks/${block.id}`, session, "DELETE", { expectedVersion: 2 });
    assert.equal(removed.status, 200);
    assert.equal(((await removed.json()) as { status: string }).status, "CANCELED");
    assert.ok(
      (await availableSlots(d.id, when.startAt, when.endAt)).some((slot) => slot.startAt === when.startAt),
    );
    const cancel = await tx((client) =>
      applyProposal(
        client,
        p.actor,
        {
          kind: "CANCEL",
          args: { appointmentId: original.id },
          expectedVersion: 1,
          conversationId: p.conversationId,
          safetyVersion: 0,
        },
        trace(),
      ),
    );
    assert.equal(cancel.status, "CANCELED");
    assert.equal(cancel.version, 2);
    assert.ok(
      (await availableSlots(d.id, original.startAt, original.endAt)).some(
        (slot) => slot.startAt === original.startAt,
      ),
    );
  });

  test("DB-08/SEC-02: reverse cross-doctor moves complete with stable ID; old doctor loses visibility", async () => {
    const [a, b, p, q] = await Promise.all([
      doctor("Reassign A"),
      doctor("Reassign B"),
      patient(),
      patient(),
    ]);
    const first = times(grid()),
      later = times(grid() + 3600_000);
    const [aVisit, bVisit] = await Promise.all([
      book(p, { doctorId: a.id, ...first }),
      book(q, { doctorId: b.id, ...first }),
    ]);
    const results = await Promise.all([
      move(p, { doctorId: b.id, appointmentId: aVisit.id, ...later }, 1),
      move(q, { doctorId: a.id, appointmentId: bVisit.id, ...later }, 1),
    ]);
    assert.deepEqual(
      results.map((x) => [x.id, x.doctorId, x.version]),
      [
        [aVisit.id, b.id, 2],
        [bVisit.id, a.id, 2],
      ],
    );
    assert.equal(
      (
        await pool.query(
          "SELECT id FROM jobs WHERE payload->>'appointmentId'=$1 AND type='GENERATE_SUMMARY' AND status='SUPERSEDED'",
          [aVisit.id],
        )
      ).rowCount,
      1,
    );
    const [aSession, bSession] = await Promise.all([clinicianSession(a), clinicianSession(b)]);
    assert.equal((await http(`/appointments/${aVisit.id}`, aSession)).status, 404);
    assert.equal((await http(`/appointments/${aVisit.id}`, bSession)).status, 200);
    const calendar = await http(
      `/doctor/calendar?from=${encodeURIComponent(first.startAt)}&to=${encodeURIComponent(later.endAt)}`,
      bSession,
    );
    assert.equal(calendar.status, 200);
    const { events } = (await calendar.json()) as { events: { id: string; doctorId: string }[] };
    assert.deepEqual(
      events.map((x) => x.id),
      [aVisit.id],
    );
    assert.ok(events.every((e) => e.doctorId === b.id));
  });
});

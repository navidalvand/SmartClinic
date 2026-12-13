import "reflect-metadata";
import assert from "node:assert/strict";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { randomBytes, randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { after, before, describe, test } from "node:test";
import { Module, type INestApplication } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { Pool } from "pg";
import type { PoolClient } from "pg";
import { ProviderError } from "../../packages/ai-provider/src/index";
import type * as Database from "../../apps/api/src/db";
import type * as WorkerJobs from "../../apps/api/src/worker-jobs";
import type * as Worker from "../../apps/api/src/worker";
import type * as SummaryModel from "../../apps/api/src/summary-model";
import type * as Ledger from "../../apps/api/src/telemetry";

const testDsn = process.env.WORKER_TEST_DATABASE_URL ?? process.env.TEST_DATABASE_URL;
const origin = "http://localhost:3000";
const marker = "private-fixture-synthetic-marker";

describe(
  "Durable worker and doctor scope on PostgreSQL [E2E-07, EXT-02/03, OBS-01/02, SEC-01/02/07]",
  {
    skip: !testDsn,
  },
  () => {
    const schema = "worker_test_" + randomBytes(8).toString("hex");
    let provision: Pool;
    let db: Pool;
    let transaction: typeof Database.transaction;
    let enqueueForAppointment: typeof WorkerJobs.enqueueForAppointment;
    let workOnce: typeof Worker.workOnce;
    let claimJob: typeof Worker.claimJob;
    let processLeasedJob: typeof Worker.processLeasedJob;
    let generateSummary: typeof SummaryModel.generateSummary;
    let writeAiStep: typeof Ledger.writeAiStep;
    let parsePriceBook: typeof Ledger.parsePriceBook;
    const fixturePassword = randomBytes(28).toString("base64url");
    let fixtureHash: string;
    let app: INestApplication;
    let base: string;

    before(async () => {
      assert.ok(testDsn);
      const isolated = new URL(testDsn);
      // Only the explicit test DB is eligible. Unique disposable schema keeps this
      // worker's global claim query isolated from other suites and demo fixtures.
      provision = new Pool({ connectionString: isolated.toString() });
      await provision.query(`CREATE SCHEMA "${schema}"`);
      isolated.searchParams.set("options", `-c search_path=${schema},public`);
      process.env.DATABASE_URL = isolated.toString();
      process.env.APP_ORIGIN = origin;
      process.env.SESSION_COOKIE_SECURE = "false";
      process.env.NODE_ENV = "test";
      process.env.AI_PROVIDER = "mock";
      delete process.env.AI_PRICE_CONFIG_PATH;

      ({ db, transaction } = await import("../../apps/api/src/db.js"));
      await db.query(
        await readFile("packages/database/prisma/migrations/20261213000000_initial/migration.sql", "utf8"),
      );
      ({ enqueueForAppointment } = await import("../../apps/api/src/worker-jobs.js"));
      ({ workOnce, claimJob, processLeasedJob } = await import("../../apps/api/src/worker.js"));
      ({ generateSummary } = await import("../../apps/api/src/summary-model.js"));
      ({ writeAiStep, parsePriceBook } = await import("../../apps/api/src/telemetry.js"));
      const { hashPassword } = await import("../../apps/api/src/auth-password.js");
      fixtureHash = await hashPassword(fixturePassword);
      const { SummaryController } = await import("../../apps/api/src/summary.js");
      const { AuthController } = await import("../../apps/api/src/auth.js");
      const { SafeExceptionFilter } = await import("../../apps/api/src/http.js");

      @Module({ controllers: [SummaryController, AuthController] })
      class WorkerHarness {}
      app = await NestFactory.create(WorkerHarness, { logger: false, abortOnError: false });
      app.setGlobalPrefix("api/v1");
      app.useGlobalFilters(new SafeExceptionFilter());
      await app.listen(0, "127.0.0.1");
      base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}/api/v1`;
    });

    after(async () => {
      if (app) await app.close();
      if (db) await db.end();
      if (provision) {
        try {
          await provision.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
        } finally {
          await provision.end();
        }
      }
    });

    async function createUser(role: "PATIENT" | "DOCTOR", reminders = true) {
      const id = randomUUID();
      const email = id + "@example.test";
      // Random one-time fixture credential; real HTTP login still verifies Argon2id.
      const password = fixturePassword;
      await db.query(
        `INSERT INTO users (id,normalized_email,password_hash,role,display_name,reminders_opt_in)
       VALUES ($1,$2,$3,$4,$5,$6)`,
        [id, email, fixtureHash, role, role === "DOCTOR" ? "Dr. Synthetic" : "Synthetic Patient", reminders],
      );
      return { id, email, password };
    }

    async function createDoctor() {
      const account = await createUser("DOCTOR");
      const doctorId = randomUUID();
      await db.query("INSERT INTO doctors (id, user_id, specialty) VALUES ($1,$2,$3)", [
        doctorId,
        account.id,
        "General medicine",
      ]);
      return { ...account, doctorId };
    }

    async function login(account: Awaited<ReturnType<typeof createUser>>) {
      const response = await fetch(base + "/auth/login", {
        method: "POST",
        headers: { Origin: origin, "Content-Type": "application/json" },
        body: JSON.stringify({ email: account.email, password: account.password }),
      });
      assert.ok(response.status === 200 || response.status === 201, "real authentication did not succeed");
      const cookie = response.headers.get("set-cookie")?.split(";")[0];
      assert.ok(cookie);
      return cookie;
    }

    async function createConversation(
      patientId: string,
      lines: { role: "USER" | "ASSISTANT"; text: string }[],
    ) {
      const conversationId = randomUUID();
      const ids: string[] = [];
      await transaction(async (client) => {
        await client.query("INSERT INTO conversations (id, patient_id) VALUES ($1,$2)", [
          conversationId,
          patientId,
        ]);
        for (const [index, item] of lines.entries()) {
          const turnId = randomUUID();
          const messageId = randomUUID();
          await client.query(
            `
          INSERT INTO chat_turns (id,conversation_id,client_message_id,status) VALUES ($1,$2,$3,'SUCCEEDED')
        `,
            [turnId, conversationId, randomUUID()],
          );
          await client.query(
            "INSERT INTO messages (id,conversation_id,turn_id,role,content,sequence) VALUES ($1,$2,$3,$4,$5,$6)",
            [messageId, conversationId, turnId, item.role, item.text, index + 1],
          );
          ids.push(messageId);
        }
      });
      return { conversationId, ids };
    }

    type AppointmentInput = {
      appointmentId: string;
      patientId: string;
      doctorId: string;
      traceId: string;
      offset?: string;
      conversationId?: string;
      window?: readonly [number, number];
    };
    async function writeAppointment(client: PoolClient, input: AppointmentInput) {
      const { appointmentId, patientId, doctorId, conversationId, window, traceId } = input;
      await client.query(
        `
      INSERT INTO calendar_entries
        (id, kind, patient_id, doctor_id, start_at, end_at, conversation_id, source_start_sequence, source_cutoff_sequence)
      VALUES ($1, 'APPOINTMENT', $2, $3, statement_timestamp() + $4::interval,
        statement_timestamp() + $4::interval + interval '30 minutes', $5, $6, $7)
    `,
        [
          appointmentId,
          patientId,
          doctorId,
          input.offset ?? "2 hours",
          conversationId ?? null,
          window?.[0] ?? null,
          window?.[1] ?? null,
        ],
      );
      await enqueueForAppointment(client, appointmentId, traceId);
    }

    async function createAppointment(values: Partial<AppointmentInput> = {}) {
      const patientId = values.patientId ?? (await createUser("PATIENT")).id;
      const doctorId = values.doctorId ?? (await createDoctor()).doctorId;
      const appointmentId = randomUUID();
      const traceId = randomUUID();
      const input = { ...values, patientId, doctorId, appointmentId, traceId };
      await transaction((client) => writeAppointment(client, input));
      return input;
    }

    async function jobState(id: string, type = "GENERATE_SUMMARY") {
      const result = await db.query(
        `SELECT id,status,attempts,last_error_code,fencing_version,payload,run_at FROM jobs
       WHERE payload->>'appointmentId' = $1 AND type = $2 ORDER BY created_at DESC LIMIT 1`,
        [id, type],
      );
      return result.rows[0];
    }

    const get = (id: string, cookie?: string) =>
      fetch(base + "/doctor/appointments/" + id + "/summary", { headers: cookie ? { Cookie: cookie } : {} });

    test("EXT-03 rollback removes appointment, job, pending summary and reminder receipt together", async () => {
      const patientId = (await createUser("PATIENT")).id;
      const doctorId = (await createDoctor()).doctorId;
      const appointmentId = randomUUID();
      const traceId = randomUUID();
      const failure = new Error("forced rollback fixture");
      await assert.rejects(
        transaction(async (client) => {
          await writeAppointment(client, { patientId, doctorId, appointmentId, traceId });
          throw failure;
        }),
        failure,
      );
      const result = await db.query(
        `
      SELECT
        (SELECT count(*) FROM calendar_entries WHERE id = $1) AS appointments,
        (SELECT count(*) FROM jobs WHERE payload->>'appointmentId' = $1::text) AS jobs,
        (SELECT count(*) FROM appointment_summaries WHERE appointment_id = $1) AS summaries,
        (SELECT count(*) FROM notification_deliveries WHERE appointment_id = $1) AS reminders
    `,
        [appointmentId],
      );
      assert.deepEqual(result.rows[0], { appointments: "0", jobs: "0", summaries: "0", reminders: "0" });
    });

    test("E2E-07 owner-bound excerpt survives worker and scoped API; no transcript access or raw log", async () => {
      const patient = await createUser("PATIENT");
      const assigned = await createDoctor();
      const bystander = await createDoctor();
      const source = await createConversation(patient.id, [
        { role: "USER", text: "I have a toothache." },
        { role: "USER", text: "I have a headache for two days." },
        { role: "ASSISTANT", text: "I have fatigue." },
        { role: "USER", text: "Book this appointment." },
        { role: "USER", text: "I have wrist pain. " + marker },
      ]);
      const appt = await createAppointment({
        patientId: patient.id,
        doctorId: assigned.doctorId,
        conversationId: source.conversationId,
        window: [2, 4],
      });
      assert.equal((await get(appt.appointmentId)).status, 401);
      assert.equal((await get(appt.appointmentId, await login(patient))).status, 403);
      assert.equal((await get(appt.appointmentId, await login(bystander))).status, 404);
      const assignedCookie = await login(assigned);
      const pending = await get(appt.appointmentId, assignedCookie);
      assert.equal(pending.status, 200);
      assert.equal((await pending.json()).status, "PENDING");

      assert.equal(await workOnce(), true);
      const ready = await get(appt.appointmentId, assignedCookie);
      assert.equal(ready.status, 200);
      const body = await ready.json();
      assert.equal(body.status, "READY");
      assert.equal(body.mode, "mock");
      assert.equal(body.sourceScope, "BOOKING_CONVERSATION");
      assert.deepEqual(body.summary.reportedSymptoms, ["headache"]);
      assert.equal(body.summary.reportedOnsetOrDuration, "for two days");
      assert.doesNotMatch(
        JSON.stringify(body),
        /toothache|wrist pain|fatigue|sourceMessageIds|private-fixture-synthetic-marker/,
      );
      assert.ok(!JSON.stringify(body).includes(source.ids[1]!));
      const saved = await db.query(
        "SELECT structured_summary FROM appointment_summaries WHERE appointment_id = $1",
        [appt.appointmentId],
      );
      assert.deepEqual(saved.rows[0].structured_summary.sourceMessageIds, [source.ids[1]]);
      const audits = await db.query(
        "SELECT doctor_id,source_revision FROM summary_access_events WHERE appointment_id = $1",
        [appt.appointmentId],
      );
      assert.deepEqual(audits.rows, [{ doctor_id: assigned.doctorId, source_revision: 1 }]);
      const telemetry = await db.query(
        `
      SELECT ai_steps.* FROM ai_steps JOIN ai_runs ON ai_runs.id = run_id WHERE trace_id = $1
    `,
        [appt.traceId],
      );
      assert.equal(telemetry.rowCount, 1);
      assert.equal(telemetry.rows[0].status, "SUCCEEDED");
      assert.equal(telemetry.rows[0].cost_usd, null);
      assert.doesNotMatch(JSON.stringify(telemetry.rows), /headache|private-fixture/);
    });

    test("EXT-03 a recovered lease fences the obsolete worker; only one ready revision publishes", async () => {
      const appt = await createAppointment();
      const old = await claimJob();
      assert.ok(old);
      let entered!: () => void;
      let release!: () => void;
      const begun = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const pause = new Promise<void>((resolve) => {
        release = resolve;
      });
      const stale = processLeasedJob(old, {
        summarize: async () => {
          entered();
          await pause;
          return generateSummary([{ id: randomUUID(), text: "I have a mock headache." }]);
        },
      });
      try {
        await Promise.race([
          begun,
          stale.then(() => {
            throw new Error("test worker did not start");
          }),
        ]);
        await db.query(
          "UPDATE jobs SET lease_until = clock_timestamp() - interval '1 second' WHERE id = $1",
          [old.id],
        );
        const current = await claimJob();
        assert.ok(current);
        assert.equal(current.id, old.id);
        assert.ok(current.fencing_version > old.fencing_version);
        await processLeasedJob(current);
        assert.equal((await jobState(appt.appointmentId)).attempts, 2);
      } finally {
        release();
        await stale;
      }
      const result = await db.query(
        "SELECT status,structured_summary FROM appointment_summaries WHERE appointment_id = $1",
        [appt.appointmentId],
      );
      assert.equal(result.rowCount, 1);
      assert.equal(result.rows[0].status, "READY");
      assert.equal(result.rows[0].structured_summary.mode, "deterministic");
      assert.deepEqual(result.rows[0].structured_summary.reportedSymptoms, []);
    });

    test("EXT-03 reassign increments source revision and revokes previous doctor; stale work cannot publish", async () => {
      const first = await createDoctor(),
        second = await createDoctor();
      const appt = await createAppointment({ doctorId: first.doctorId });
      const old = await claimJob();
      assert.ok(old);
      let entered!: () => void;
      let release!: () => void;
      const begun = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const pause = new Promise<void>((resolve) => {
        release = resolve;
      });
      const stale = processLeasedJob(old, {
        summarize: async () => {
          entered();
          await pause;
          return generateSummary([]);
        },
      });
      try {
        await Promise.race([
          begun,
          stale.then(() => {
            throw new Error("test worker did not start");
          }),
        ]);
        await transaction(async (client) => {
          await client.query(
            `
          UPDATE calendar_entries SET doctor_id = $2, version = version + 1, source_revision = source_revision + 1
          WHERE id = $1
        `,
            [appt.appointmentId, second.doctorId],
          );
          await enqueueForAppointment(client, appt.appointmentId, randomUUID());
        });
        assert.equal(await workOnce(), true);
      } finally {
        release();
        await stale;
      }
      const claimedByFirst = await get(appt.appointmentId, await login(first));
      assert.equal(claimedByFirst.status, 404);
      const latest = await get(appt.appointmentId, await login(second));
      assert.equal(latest.status, 200);
      const body = await latest.json();
      assert.equal(body.sourceRevision, 2);
      assert.equal(body.status, "READY");
      const rows = await db.query(
        "SELECT source_revision, status FROM appointment_summaries WHERE appointment_id=$1 ORDER BY source_revision",
        [appt.appointmentId],
      );
      assert.deepEqual(rows.rows, [
        { source_revision: 1, status: "PENDING" },
        { source_revision: 2, status: "READY" },
      ]);
      assert.equal(
        (await db.query("SELECT status FROM jobs WHERE id = $1", [old.id])).rows[0].status,
        "SUPERSEDED",
      );
    });

    test("EXT-03 transient failures retry boundedly and failing summary never undoes appointment", async () => {
      const doctor = await createDoctor();
      const appt = await createAppointment({ doctorId: doctor.doctorId });
      const run = async () => {
        throw new ProviderError("PROVIDER_TIMEOUT", "test-double", {
          inputTokens: 7,
          outputTokens: 1,
          cachedInputTokens: 0,
        });
      };
      for (let attempt = 1; attempt <= 3; attempt += 1) {
        assert.equal(await workOnce({ summarize: run }), true);
        const job = await jobState(appt.appointmentId);
        assert.equal(job.attempts, attempt);
        assert.equal(job.last_error_code, "PROVIDER_TIMEOUT");
        assert.equal(job.status, attempt < 3 ? "RETRY" : "DEAD");
        if (attempt < 3) {
          assert.ok(job.run_at.getTime() > Date.now() - 1500);
          await db.query("UPDATE jobs SET run_at = clock_timestamp() WHERE id = $1", [job.id]);
        }
      }
      const read = await get(appt.appointmentId, await login(doctor));
      assert.equal(read.status, 200);
      const brief = await read.json();
      assert.equal(brief.status, "FAILED");
      assert.equal(brief.summary, null);
      assert.equal(
        (await db.query("SELECT status FROM calendar_entries WHERE id = $1", [appt.appointmentId])).rows[0]
          .status,
        "CONFIRMED",
      );
    });

    test("EXT-02 24-hour mock only, version and preference rechecked, duplicates and obsolete reminders suppressed", async () => {
      const near = await createAppointment();
      assert.equal(await workOnce(), true);
      assert.equal(
        (
          await db.query("SELECT status FROM notification_deliveries WHERE appointment_id = $1", [
            near.appointmentId,
          ])
        ).rows[0].status,
        "SKIPPED_TOO_SOON",
      );

      const optedIn = await createUser("PATIENT");
      const optingOut = await createUser("PATIENT", false);
      const firstDoctor = await createDoctor();
      const excludedDoctor = await createDoctor();
      const late = await createAppointment({ offset: "48 hours" });
      const first = await createAppointment({
        offset: "24 hours 2 seconds",
        patientId: optedIn.id,
        doctorId: firstDoctor.doctorId,
      });
      const excluded = await createAppointment({
        offset: "24 hours 2 seconds",
        patientId: optingOut.id,
        doctorId: excludedDoctor.doctorId,
      });
      const oldReminder = await jobState(late.appointmentId, "REMINDER");
      await transaction(async (client) => {
        await client.query(
          `
        UPDATE calendar_entries SET start_at = start_at + interval '1 hour', end_at = end_at + interval '1 hour',
          version = version + 1 WHERE id = $1
      `,
          [late.appointmentId],
        );
        await enqueueForAppointment(client, late.appointmentId, randomUUID());
      });
      const newReminder = await jobState(late.appointmentId, "REMINDER");
      assert.equal(newReminder.payload.version, 2);
      assert.equal(
        (await db.query("SELECT status FROM jobs WHERE id = $1", [oldReminder.id])).rows[0].status,
        "SUPERSEDED",
      );
      await transaction(async (client) => {
        await client.query("UPDATE calendar_entries SET status='CANCELED', version=version+1 WHERE id=$1", [
          late.appointmentId,
        ]);
        await enqueueForAppointment(client, late.appointmentId, randomUUID());
      });
      assert.equal(
        (await db.query("SELECT status FROM jobs WHERE id = $1", [newReminder.id])).rows[0].status,
        "SUPERSEDED",
      );
      assert.equal(
        (
          await db.query("SELECT count(*) FROM notification_deliveries WHERE appointment_id = $1", [
            late.appointmentId,
          ])
        ).rows[0].count,
        "0",
      );

      const original = console.info;
      const stdout: unknown[] = [];
      console.info = (input: unknown) => {
        stdout.push(input);
      };
      try {
        const limit = Date.now() + 10000;
        let complete = false;
        while (Date.now() < limit) {
          if (!(await workOnce())) await sleep(80);
          if (
            (await jobState(first.appointmentId, "REMINDER")).status === "SUCCEEDED" &&
            (await jobState(excluded.appointmentId, "REMINDER")).status === "SUCCEEDED"
          ) {
            complete = true;
            break;
          }
        }
        assert.ok(complete, "both due reminders must settle");
        const statuses = await db.query(
          "SELECT appointment_id, status FROM notification_deliveries WHERE appointment_id = ANY ($1::uuid[])",
          [[first.appointmentId, excluded.appointmentId]],
        );
        const byAppt = new Map(statuses.rows.map((row) => [row.appointment_id, row.status]));
        assert.equal(byAppt.get(first.appointmentId), "MOCK_ACCEPTED");
        assert.equal(byAppt.get(excluded.appointmentId), "SKIPPED_PREFERENCE");
        const firstJob = await jobState(first.appointmentId, "REMINDER");
        // Deliberate duplicate reclaim of a known completed test job to exercise
        // stored dedupe even if a future retry implementation requeues a result.
        await db.query("UPDATE jobs SET status='RETRY', run_at=clock_timestamp() WHERE id=$1", [firstJob.id]);
        assert.equal(await workOnce(), true);
        assert.equal(
          (
            await db.query("SELECT count(*) FROM notification_deliveries WHERE appointment_id=$1", [
              first.appointmentId,
            ])
          ).rows[0].count,
          "1",
        );
        assert.equal(stdout.length, 1);
        const logged = String(stdout[0]);
        assert.match(logged, /mock_notification_accepted/);
        assert.ok(!logged.includes(first.patientId));
        assert.ok(!logged.includes(first.appointmentId));
        assert.doesNotMatch(logged, /@example|private-fixture|Bearer|password/i);
      } finally {
        console.info = original;
      }
    });

    test("OBS-01 known usage and observable failures persist as decimal or unknown, never payloads", async () => {
      const traceId = randomUUID();
      const book = parsePriceBook({
        effectiveDate: "2000-01-01",
        revision: "fixture-v1",
        currency: "USD",
        sourceUrl: "https://example.invalid",
        rates: [
          {
            model: "fixture-mini",
            inputPerMillion: "0.75",
            cachedInputPerMillion: "0.075",
            outputPerMillion: "4.50",
          },
        ],
      });
      await writeAiStep(
        {
          traceId,
          stage: "summary",
          provider: "openai",
          model: "fixture-mini",
          status: "SUCCEEDED",
          durationMs: 42,
          attempt: 1,
          inputTokens: 640,
          outputTokens: 20,
          cachedInputTokens: 128,
        },
        book,
      );
      await writeAiStep(
        {
          traceId,
          stage: "safety",
          provider: "openai",
          model: "fixture-mini",
          status: "FAILED",
          durationMs: 3,
          attempt: 1,
          errorCode: marker,
        },
        book,
      );
      const result = await db.query(
        `
      SELECT r.trace_id,s.stage,s.latency_ms,s.cached_input_tokens,s.cost_kind,s.cost_usd,s.error_code
      FROM ai_steps s JOIN ai_runs r ON r.id=s.run_id WHERE trace_id=$1 ORDER BY stage DESC
    `,
        [traceId],
      );
      assert.equal(result.rowCount, 2);
      assert.deepEqual(result.rows[0], {
        trace_id: traceId,
        stage: "summary",
        latency_ms: 42,
        cached_input_tokens: 128,
        cost_kind: "ESTIMATED",
        cost_usd: "0.000483600000000000",
        error_code: null,
      });
      assert.equal(result.rows[1].cost_usd, null);
      assert.equal(result.rows[1].cost_kind, "UNKNOWN");
      assert.equal(result.rows[1].error_code, "UNCLASSIFIED_ERROR");
      assert.doesNotMatch(JSON.stringify(result.rows), /private-fixture/);
    });

    test("EXT-03 actual worker CLI heartbeat appears and stops cleanly", async () => {
      const child = spawn(process.execPath, ["--import", "tsx", "apps/api/src/worker.ts"], {
        env: { ...process.env, WORKER_POLL_INTERVAL_MS: "100" },
        stdio: ["ignore", "pipe", "pipe"],
      });
      const onExit = once(child, "exit");
      let ready = false;
      child.stdout.on("data", (data: Buffer) => {
        if (data.toString().includes("worker_ready")) ready = true;
      });
      try {
        const by = Date.now() + 30000;
        while (!ready && Date.now() < by && child.exitCode === null && child.signalCode === null)
          await sleep(50);
        assert.ok(ready, "worker CLI should start and emit sanitized ready event");
        assert.equal((await db.query("SELECT count(*) FROM worker_heartbeats")).rows[0].count, "1");
      } finally {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
        const exit = await Promise.race([onExit, sleep(12000, undefined, { ref: false }).then(() => null)]);
        if (!exit) child.kill("SIGKILL");
        if (ready) assert.deepEqual(exit, [0, null], "worker CLI should drain and exit normally");
      }
      assert.equal((await db.query("SELECT count(*) FROM worker_heartbeats")).rows[0].count, "0");
    });
  },
);

import { randomUUID } from "node:crypto";
import { basename } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { performance } from "node:perf_hooks";
import type { PoolClient } from "pg";
import { z } from "zod";
import { assertProviderConfig, ProviderError, providerMode } from "../../../packages/ai-provider/src/index";
import { readConfig } from "./config";
import { db, one, transaction } from "./db";
import { LoggingNotificationProvider, type NotificationProvider } from "./notifications";
import { generateSummary, sourceLimit, SummaryError, type SourceMessage } from "./summary-model";
import { configuredPriceBook, recordAiStep } from "./telemetry";
import { reminderKey, summaryKey } from "./worker-jobs";

const leaseSeconds = 32;
const maxAttempts = 3;
const summaryPayload = z
  .object({
    appointmentId: z.string().uuid(),
    sourceRevision: z.number().int().positive(),
    sourceCutoff: z.number().int().nonnegative().nullable(),
  })
  .strict();
const reminderPayload = z
  .object({ appointmentId: z.string().uuid(), version: z.number().int().positive() })
  .strict();
type SummaryJob = z.infer<typeof summaryPayload>;
type ReminderJob = z.infer<typeof reminderPayload>;

export type LeasedJob = {
  id: string;
  type: "GENERATE_SUMMARY" | "REMINDER";
  payload: unknown;
  dedupe_key: string;
  attempts: number;
  fencing_version: number;
  trace_id: string;
};

type ScopedAppointment = {
  id: string;
  status: "CONFIRMED" | "CANCELED" | "COMPLETED";
  conversation_id: string | null;
  patient_id: string;
  source_revision: number;
  source_start_sequence: number | null;
  source_cutoff_sequence: number | null;
  version: number;
  is_future: boolean;
  reminder_is_due: boolean;
  reminder_at: Date;
};

type SummaryResult = Awaited<ReturnType<typeof generateSummary>>;
type SettleOutcome = "SUCCEEDED" | "FAILED" | "SKIPPED";
type WorkerOptions = {
  summarize?: (source: readonly SourceMessage[]) => Promise<SummaryResult>;
  // Hook for synthetic failure tests only. No real notification implementation exists.
  notifications?: NotificationProvider;
};

export async function claimJob(): Promise<LeasedJob | undefined> {
  return one<LeasedJob>(
    db,
    `
    WITH due AS (
      SELECT id FROM jobs
      WHERE (status IN ('PENDING','RETRY') AND run_at <= clock_timestamp())
         OR (status = 'RUNNING' AND lease_until <= clock_timestamp())
      ORDER BY run_at, id
      FOR UPDATE SKIP LOCKED LIMIT 1
    )
    UPDATE jobs j SET status = 'RUNNING', attempts = attempts + 1,
      lease_until = clock_timestamp() + $1::integer * interval '1 second',
      fencing_version = fencing_version + 1, updated_at = clock_timestamp()
    FROM due WHERE j.id = due.id
    RETURNING j.id, j.type, j.payload, j.dedupe_key, j.attempts, j.fencing_version, j.trace_id
  `,
    [leaseSeconds],
  );
}

function readAppointment(client: typeof db | PoolClient, appointmentId: string, lock = false) {
  return one<ScopedAppointment>(
    client,
    `
    SELECT id, status, conversation_id, patient_id, source_revision,
      source_start_sequence, source_cutoff_sequence, version,
      start_at > clock_timestamp() AS is_future,
      start_at - interval '24 hours' <= clock_timestamp() AS reminder_is_due,
      start_at - interval '24 hours' AS reminder_at
    FROM calendar_entries WHERE id = $1 AND kind = 'APPOINTMENT'
    ${lock ? "FOR UPDATE" : ""}
  `,
    [appointmentId],
  );
}

function eligibleSummary(
  appointment: ScopedAppointment | undefined,
  payload: SummaryJob,
): appointment is ScopedAppointment {
  return (
    !!appointment &&
    appointment.status !== "CANCELED" &&
    appointment.source_revision === payload.sourceRevision &&
    appointment.source_cutoff_sequence === payload.sourceCutoff
  );
}

// Queue claims commit separately. For applying results, obey appointment-row
// then job lock ordering, matching the scheduling transaction’s order.
async function stillOwnsLease(client: PoolClient, job: LeasedJob): Promise<boolean> {
  const state = await one<{ is_current: boolean }>(
    client,
    `
      WITH locked AS MATERIALIZED (
        SELECT lease_until FROM jobs WHERE id = $1 AND fencing_version = $2
          AND status = 'RUNNING' FOR UPDATE
      )
      SELECT lease_until > clock_timestamp() AS is_current FROM locked
    `,
    [job.id, job.fencing_version],
  );
  return state?.is_current === true;
}

async function settle(
  client: PoolClient,
  job: LeasedJob,
  status: "SUCCEEDED" | "RETRY" | "DEAD" | "SUPERSEDED",
  lastErrorCode: string | null = null,
  retrySeconds = 0,
) {
  await client.query(
    `
    UPDATE jobs SET status = $3, last_error_code = $4, lease_until = NULL,
      run_at = CASE WHEN $3 = 'RETRY'
        THEN clock_timestamp() + $5::integer * interval '1 second' ELSE run_at END,
      updated_at = clock_timestamp()
    WHERE id = $1 AND fencing_version = $2 AND status = 'RUNNING'
  `,
    [job.id, job.fencing_version, status, lastErrorCode, retrySeconds],
  );
}

async function recordSummary(
  job: LeasedJob,
  payload: SummaryJob,
  value: SummaryResult,
): Promise<SettleOutcome> {
  return transaction(async (client) => {
    const appointment = await readAppointment(client, payload.appointmentId, true);
    if (!(await stillOwnsLease(client, job))) return "SKIPPED";
    if (!eligibleSummary(appointment, payload)) {
      await settle(client, job, "SUPERSEDED", "JOB_STALE");
      return "SKIPPED";
    }
    await client.query(
      `
      INSERT INTO appointment_summaries
        (appointment_id, source_revision, source_cutoff, structured_summary, status, model_id)
      VALUES ($1, $2, $3, $4::jsonb, 'READY', $5)
      ON CONFLICT (appointment_id, source_revision) DO UPDATE SET
        structured_summary = excluded.structured_summary, status = 'READY',
        model_id = excluded.model_id, updated_at = clock_timestamp()
      WHERE appointment_summaries.status = 'PENDING'
    `,
      [
        payload.appointmentId,
        payload.sourceRevision,
        payload.sourceCutoff,
        JSON.stringify(value.document),
        value.model,
      ],
    );
    await settle(client, job, "SUCCEEDED");
    return "SUCCEEDED";
  });
}

const retryableProviderError = (error: unknown) =>
  error instanceof ProviderError &&
  ["PROVIDER_TIMEOUT", "PROVIDER_TRANSPORT", "PROVIDER_RATE_LIMIT", "PROVIDER_UNAVAILABLE"].includes(
    error.code,
  );

async function recordFailure(
  job: LeasedJob,
  payload: SummaryJob | undefined,
  code: string,
  retryable: boolean,
): Promise<SettleOutcome> {
  return transaction(async (client) => {
    const appointment = payload ? await readAppointment(client, payload.appointmentId, true) : undefined;
    if (!(await stillOwnsLease(client, job))) return "SKIPPED";
    if (payload && !eligibleSummary(appointment, payload)) {
      await settle(client, job, "SUPERSEDED", "JOB_STALE");
      return "SKIPPED";
    }
    if (retryable && job.attempts < maxAttempts) {
      // Bound retry delay and jitter. No provider retry loops in an open transaction.
      await settle(
        client,
        job,
        "RETRY",
        code,
        Math.min(20, 2 ** job.attempts) + Math.floor(Math.random() * 2),
      );
    } else {
      if (payload) {
        await client.query(
          `
          UPDATE appointment_summaries SET status = 'FAILED', updated_at = clock_timestamp()
          WHERE appointment_id = $1 AND source_revision = $2 AND status = 'PENDING'
        `,
          [payload.appointmentId, payload.sourceRevision],
        );
      }
      await settle(client, job, "DEAD", code);
    }
    return "FAILED";
  });
}

async function loadScope(appointment: ScopedAppointment): Promise<SourceMessage[]> {
  if (!appointment.conversation_id) return [];
  const from = appointment.source_start_sequence;
  const to = appointment.source_cutoff_sequence;
  if (from === null || to === null || from < 0 || to < from) throw new SummaryError("SUMMARY_SOURCE_INVALID");
  // Load only patient-authored messages inside the booking's explicitly
  // committed segment and owner relationship. No assistant content is included.
  const messages = await db.query<SourceMessage>(
    `
    SELECT m.id, m.content AS text FROM messages m
    JOIN conversations c ON c.id = m.conversation_id
    WHERE c.id = $1 AND c.patient_id = $2
      AND m.sequence BETWEEN $3 AND $4 AND m.role = 'USER'
    ORDER BY m.sequence
    LIMIT $5
  `,
    [appointment.conversation_id, appointment.patient_id, from, to, sourceLimit + 1],
  );
  return messages.rows;
}

async function processSummary(job: LeasedJob, options: WorkerOptions): Promise<void> {
  const start = performance.now();
  const payload = summaryPayload.safeParse(job.payload);
  if (
    !payload.success ||
    job.dedupe_key !== summaryKey(payload.data.appointmentId, payload.data.sourceRevision)
  ) {
    const outcome = await recordFailure(job, undefined, "SUMMARY_SOURCE_INVALID", false);
    await recordAiStep({
      traceId: job.trace_id,
      stage: "summary",
      provider: "system",
      status: outcome,
      durationMs: performance.now() - start,
      attempt: job.attempts,
      errorCode: "SUMMARY_SOURCE_INVALID",
    });
    return;
  }
  const row = await readAppointment(db, payload.data.appointmentId);
  if (!eligibleSummary(row, payload.data)) {
    const outcome = await recordFailure(job, payload.data, "JOB_STALE", false);
    await recordAiStep({
      traceId: job.trace_id,
      stage: "summary",
      provider: "system",
      status: outcome,
      durationMs: performance.now() - start,
      attempt: job.attempts,
      errorCode: "JOB_STALE",
    });
    return;
  }
  if (job.attempts > maxAttempts) {
    const outcome = await recordFailure(job, payload.data, "LEASE_EXHAUSTED", false);
    await recordAiStep({
      traceId: job.trace_id,
      stage: "summary",
      provider: "system",
      status: outcome,
      durationMs: performance.now() - start,
      attempt: job.attempts,
      errorCode: "LEASE_EXHAUSTED",
    });
    return;
  }

  let value: SummaryResult;
  let provider: "openai" | "mock" | "system" = "system";
  try {
    const source = await loadScope(row);
    provider = providerMode();
    value = await (options.summarize ?? generateSummary)(source);
  } catch (error) {
    const knownError = error instanceof ProviderError || error instanceof SummaryError;
    const code = knownError ? error.code : "JOB_ERROR";
    const outcome = await recordFailure(
      job,
      payload.data,
      code,
      !knownError || retryableProviderError(error),
    );
    await recordAiStep({
      traceId: job.trace_id,
      stage: "summary",
      provider,
      status: outcome,
      durationMs: performance.now() - start,
      attempt: job.attempts,
      errorCode: code,
      model: knownError ? error.model : null,
      ...(knownError ? error.usage : undefined),
      promptVersion: "summary-v1",
    });
    return;
  }
  const outcome = await recordSummary(job, payload.data, value);
  await recordAiStep({
    traceId: job.trace_id,
    stage: "summary",
    provider: value.document.mode === "deterministic" ? "system" : provider,
    status: outcome,
    durationMs: performance.now() - start,
    attempt: job.attempts,
    model: value.model,
    ...value.usage,
    promptVersion: "summary-v1",
    errorCode: outcome === "SKIPPED" ? "JOB_STALE" : null,
  });
}

type NotificationStatus = "MOCK_ACCEPTED" | "FAILED" | "SKIPPED_PREFERENCE";
async function processReminder(job: LeasedJob, options: WorkerOptions): Promise<void> {
  const start = performance.now();
  const parsed = reminderPayload.safeParse(job.payload);
  if (!parsed.success || job.dedupe_key !== reminderKey(parsed.data.appointmentId, parsed.data.version)) {
    const outcome = await recordFailure(job, undefined, "JOB_ERROR", false);
    await recordAiStep({
      traceId: job.trace_id,
      stage: "reminder",
      provider: "mock",
      status: outcome,
      durationMs: performance.now() - start,
      attempt: job.attempts,
      errorCode: "JOB_ERROR",
    });
    return;
  }
  const payload: ReminderJob = parsed.data;
  const result = await transaction(async (client) => {
    const row = await readAppointment(client, payload.appointmentId, true);
    if (!(await stillOwnsLease(client, job))) return { status: "SKIPPED" as const, code: "JOB_STALE" };
    if (!row) {
      await settle(client, job, "SUPERSEDED", "JOB_STALE");
      return { status: "SKIPPED" as const, code: "JOB_STALE" };
    }
    const key = reminderKey(payload.appointmentId, payload.version);
    const previous = await one<{ id: string }>(
      client,
      "SELECT id FROM notification_deliveries WHERE dedupe_key = $1",
      [key],
    );
    if (previous) {
      await settle(client, job, "SUCCEEDED");
      return { status: "SKIPPED" as const, code: null };
    }

    let delivery: NotificationStatus;
    const deliveryId = randomUUID();
    let errorCode = null;
    if (
      row.status !== "CONFIRMED" ||
      row.version !== payload.version ||
      !row.is_future ||
      !row.reminder_is_due
    ) {
      // No delivery is recorded against another revision’s schedule.
      await settle(client, job, "SUPERSEDED", "SKIPPED_STALE");
      return { status: "SKIPPED" as const, code: "SKIPPED_STALE" };
    }
    if (job.attempts > maxAttempts) {
      delivery = "FAILED";
      errorCode = "LEASE_EXHAUSTED";
    } else {
      const flags = await one<{ reminders_opt_in: boolean }>(
        client,
        "SELECT reminders_opt_in FROM users WHERE id = $1 AND active",
        [row.patient_id],
      );
      if (!flags?.reminders_opt_in) {
        delivery = "SKIPPED_PREFERENCE";
      } else {
        const provider = options.notifications ?? new LoggingNotificationProvider();
        // This is an in-process fake, with no network. Do NOT replace it with an
        // external provider here: use a fenced dispatch/outbox and idempotent API.
        let accepted = false;
        try {
          const answer = await provider.send({
            deliveryId,
            recipientRef: row.patient_id,
            template: "APPOINTMENT_REMINDER",
            locale: "en",
            variables: {},
            idempotencyKey: key,
          });
          accepted = answer.status === "accepted";
        } catch {
          /* Treat all fake-provider exceptions as opaque errors. */
        }
        if (!accepted && job.attempts < maxAttempts) {
          await settle(client, job, "RETRY", "MOCK_FAILURE", 2 ** job.attempts);
          return { status: "FAILED" as const, code: "MOCK_FAILURE" };
        }
        delivery = accepted ? "MOCK_ACCEPTED" : "FAILED";
        if (!accepted) errorCode = "MOCK_FAILURE";
      }
    }

    const inserted = await client.query(
      `
      INSERT INTO notification_deliveries
        (id, appointment_id, appointment_version, scheduled_at, channel, status, dedupe_key)
      VALUES ($1, $2, $3, $4, 'mock', $5, $6)
      ON CONFLICT (dedupe_key) DO NOTHING
    `,
      [deliveryId, payload.appointmentId, payload.version, row.reminder_at, delivery, key],
    );
    await settle(
      client,
      job,
      delivery === "FAILED" ? "DEAD" : "SUCCEEDED",
      errorCode ?? (delivery.startsWith("SKIPPED_") ? delivery : null),
    );
    return {
      status:
        delivery === "MOCK_ACCEPTED"
          ? ("SUCCEEDED" as const)
          : delivery === "FAILED"
            ? ("FAILED" as const)
            : ("SKIPPED" as const),
      code: errorCode ?? (delivery.startsWith("SKIPPED_") ? delivery : null),
      acceptedDeliveryId: delivery === "MOCK_ACCEPTED" && inserted.rowCount === 1 ? deliveryId : undefined,
    };
  });

  if (result.acceptedDeliveryId) LoggingNotificationProvider.recordAccepted(result.acceptedDeliveryId);
  await recordAiStep({
    traceId: job.trace_id,
    stage: "reminder",
    provider: "mock",
    status: result.status,
    durationMs: performance.now() - start,
    attempt: job.attempts,
    errorCode: result.code,
  });
}

export async function processLeasedJob(job: LeasedJob, options: WorkerOptions = {}): Promise<void> {
  if (job.type === "GENERATE_SUMMARY") await processSummary(job, options);
  else if (job.type === "REMINDER") await processReminder(job, options);
  else await recordFailure(job, undefined, "JOB_ERROR", false);
}

export async function workOnce(options: WorkerOptions = {}): Promise<boolean> {
  const job = await claimJob();
  if (!job) return false;
  await processLeasedJob(job, options);
  return true;
}

async function heartbeat(workerId: string) {
  await db.query(
    `
    INSERT INTO worker_heartbeats(worker_id, updated_at) VALUES ($1, clock_timestamp())
    ON CONFLICT (worker_id) DO UPDATE SET updated_at = excluded.updated_at
  `,
    [workerId],
  );
}

export async function runWorker(): Promise<void> {
  const config = readConfig();
  assertProviderConfig();
  configuredPriceBook(); // fail at boot for an explicitly malformed price source
  const stop = new AbortController();
  const shutdown = () => stop.abort();
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
  const workerId = randomUUID();
  await db.query("DELETE FROM worker_heartbeats WHERE updated_at < clock_timestamp() - interval '1 day'");
  await heartbeat(workerId);
  console.info(JSON.stringify({ event: "worker_ready", aiMode: config.AI_PROVIDER, notifications: "mock" }));
  try {
    while (!stop.signal.aborted) {
      let worked = false;
      try {
        await heartbeat(workerId);
        worked = await workOnce();
      } catch {
        // An interrupted process or a failed DB write leaves a fenced, expiring
        // lease. Do not mark the job succeeded, or emit raw exceptions.
        console.error(JSON.stringify({ event: "worker_iteration_failed" }));
      }
      if (!worked && !stop.signal.aborted) {
        await sleep(config.WORKER_POLL_INTERVAL_MS, undefined, { signal: stop.signal }).catch(
          () => undefined,
        );
      }
    }
  } finally {
    process.removeListener("SIGINT", shutdown);
    process.removeListener("SIGTERM", shutdown);
    await db.query("DELETE FROM worker_heartbeats WHERE worker_id = $1", [workerId]).catch(() => undefined);
    await db.end();
  }
}

if (/^worker\.(?:ts|js)$/.test(basename(process.argv[1] ?? ""))) {
  void runWorker().catch(async () => {
    console.error(JSON.stringify({ event: "worker_start_failed" }));
    await db.end().catch(() => undefined);
    process.exitCode = 1;
  });
}

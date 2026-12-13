import type { PoolClient } from "pg";
import { one } from "./db";

type AppointmentForJobs = {
  status: "CONFIRMED" | "COMPLETED" | "CANCELED";
  source_revision: number;
  source_cutoff_sequence: number | null;
  version: number;
  reminder_at: Date;
  reminder_due_after_commit: boolean;
};

export const summaryKey = (appointmentId: string, revision: number) => `summary:${appointmentId}:${revision}`;
export const reminderKey = (appointmentId: string, version: number) => `reminder:${appointmentId}:${version}`;

// Called by scheduling after its row write, inside that same transaction.
// Invalidates obsolete work without waiting for any network or worker call.
export async function enqueueForAppointment(
  client: PoolClient,
  appointmentId: string,
  traceId: string,
): Promise<void> {
  const appointment = await one<AppointmentForJobs>(
    client,
    `
    SELECT status, source_revision, source_cutoff_sequence, version,
      start_at - interval '24 hours' AS reminder_at,
      start_at - interval '24 hours' > clock_timestamp() AS reminder_due_after_commit
    FROM calendar_entries
    WHERE id = $1 AND kind = 'APPOINTMENT'
  `,
    [appointmentId],
  );
  if (!appointment) throw new Error("Missing appointment for job enqueue.");

  const summaryDedupe =
    appointment.status === "CANCELED" ? null : summaryKey(appointmentId, appointment.source_revision);
  const reminderDedupe =
    appointment.status === "CONFIRMED" ? reminderKey(appointmentId, appointment.version) : null;

  await client.query(
    `
    UPDATE jobs SET status = 'SUPERSEDED', lease_until = NULL,
      fencing_version = fencing_version + 1, updated_at = clock_timestamp()
    WHERE payload->>'appointmentId' = $1
      AND status IN ('PENDING','RUNNING','RETRY')
      AND dedupe_key IS DISTINCT FROM $2 AND dedupe_key IS DISTINCT FROM $3
  `,
    [appointmentId, summaryDedupe, reminderDedupe],
  );

  if (summaryDedupe && appointment.status === "CONFIRMED") {
    await client.query(
      `
      INSERT INTO jobs (type, dedupe_key, payload, run_at, trace_id)
      VALUES ('GENERATE_SUMMARY', $1, $2::jsonb, clock_timestamp(), $3)
      ON CONFLICT (dedupe_key) DO NOTHING
    `,
      [
        summaryDedupe,
        JSON.stringify({
          appointmentId,
          sourceRevision: appointment.source_revision,
          sourceCutoff: appointment.source_cutoff_sequence,
        }),
        traceId,
      ],
    );
    await client.query(
      `
      INSERT INTO appointment_summaries (appointment_id, source_revision, source_cutoff, status)
      VALUES ($1, $2, $3, 'PENDING')
      ON CONFLICT (appointment_id, source_revision) DO NOTHING
    `,
      [appointmentId, appointment.source_revision, appointment.source_cutoff_sequence],
    );
  }

  if (!reminderDedupe) return;
  if (!appointment.reminder_due_after_commit) {
    await client.query(
      `
      INSERT INTO notification_deliveries
        (appointment_id, appointment_version, scheduled_at, channel, status, dedupe_key)
      VALUES ($1, $2, $3, 'mock', 'SKIPPED_TOO_SOON', $4)
      ON CONFLICT (dedupe_key) DO NOTHING
    `,
      [appointmentId, appointment.version, appointment.reminder_at, reminderDedupe],
    );
    return;
  }

  await client.query(
    `
    INSERT INTO jobs (type, dedupe_key, payload, run_at, trace_id)
    VALUES ('REMINDER', $1, $2::jsonb, $3, $4)
    ON CONFLICT (dedupe_key) DO NOTHING
  `,
    [
      reminderDedupe,
      JSON.stringify({ appointmentId, version: appointment.version }),
      appointment.reminder_at,
      traceId,
    ],
  );
}

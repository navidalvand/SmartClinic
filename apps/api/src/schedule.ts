import {
  applyDecorators,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Patch,
  Post,
  Put,
  Query,
  Req,
} from "@nestjs/common";
import {
  ApiBody,
  ApiHeader,
  ApiOperation,
  ApiParam,
  ApiQuery,
  ApiResponse,
  ApiSecurity,
  ApiTags,
  type SchemaObject,
} from "@nestjs/swagger";
import type { Request } from "express";
import type { Pool, PoolClient } from "pg";
import { createHash } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { requireActor, type Actor } from "./auth";
import { db, one, transaction } from "./db";
import { ApiError, requestId } from "./http";
import {
  allowedBooking,
  fitsWeeklyRules,
  generateSlots,
  instantSchema,
  localDateTime,
  minuteEnd,
  minuteTime,
  normalizeRules,
  parseRange,
  uuidSchema,
  type Rule,
  type ScheduleConfig,
  type Span,
} from "./schedule-time";
import { enqueueForAppointment } from "./worker-jobs";

type Sql = Pool | PoolClient;
type CalendarStatus = "CONFIRMED" | "COMPLETED" | "CANCELED";
type SummaryStatus = "PENDING" | "READY" | "FAILED" | "UNAVAILABLE";
type DbEntry = {
  id: string;
  doctorId: string;
  kind: "APPOINTMENT" | "BLOCK";
  patientId: string | null;
  startAt: Date;
  endAt: Date;
  status: CalendarStatus;
  version: number;
  reason: string | null;
  conversationId: string | null;
  sourceRevision: number;
};
type DbAppointment = DbEntry & {
  doctorName: string;
  specialty: string;
  patientName?: string;
  summaryStatus: SummaryStatus;
  nowAt: Date;
};
type DbDoctor = {
  id: string;
  userId: string;
  name: string;
  specialty: string;
  active: boolean;
  appointmentDurationMinutes: number;
  profile: { bio?: string; location?: string };
  scheduleRevision: number;
};
export type Slot = {
  doctorId: string;
  doctorName: string;
  startAt: string;
  endAt: string;
  timezone: string;
  offset: string;
};
export type Appointment = {
  id: string;
  doctorId: string;
  doctorName: string;
  specialty: string;
  startAt: string;
  endAt: string;
  status: CalendarStatus;
  version: number;
  timezone: string;
  summaryStatus: SummaryStatus;
  canModify: boolean;
  patientName?: string;
  canComplete?: boolean;
};
type SchedulingProposal = {
  kind: "BOOK" | "RESCHEDULE" | "CANCEL";
  args: unknown;
  expectedVersion?: number | null;
  conversationId: string;
  sourceStartSequence?: number | null;
  sourceCutoffSequence?: number | null;
  safetyVersion: number;
};
const versionSchema = z.number().int().min(1).max(2147483646);
const statusSchema = z.enum(["CONFIRMED", "CANCELED", "COMPLETED"]);
const blockBody = z
  .object({
    startAt: instantSchema,
    endAt: instantSchema,
    reason: z.string().trim().max(160).nullable().optional(),
  })
  .strict();
const editBlockBody = blockBody.extend({ expectedVersion: versionSchema }).strict();
const versionBody = z.object({ expectedVersion: versionSchema }).strict();
const ruleSchema = z
  .object({ localWeekday: z.number().int().min(0).max(6), localStart: minuteTime, localEnd: minuteEnd })
  .strict();
const rulesBody = z.object({ rules: z.array(ruleSchema).max(56), revision: versionSchema }).strict();
const slotArgs = z.object({ doctorId: uuidSchema, startAt: instantSchema, endAt: instantSchema }).strict();
const rescheduleArgs = slotArgs.extend({ appointmentId: uuidSchema }).strict();
const cancelArgs = z.object({ appointmentId: uuidSchema }).strict();
const rangeQuery = z.object({ from: z.string().max(40), to: z.string().max(40) }).strict();
const listQuery = z
  .object({
    status: statusSchema.optional(),
    from: instantSchema.optional(),
    to: instantSchema.optional(),
    cursor: z.string().max(160).optional(),
    scope: z.enum(["upcoming", "history"]).optional(),
  })
  .strict();
type ListFilters = z.input<typeof listQuery>;
const missing = () => new ApiError(404, "NOT_FOUND", "This record was not found.");
const stale = () =>
  new ApiError(409, "STALE_VERSION", "This record changed. Refresh it before trying again.");
const dbCode = (e: unknown) => (typeof e === "object" && e !== null && "code" in e ? String(e.code) : "");
const dayMs = 86_400_000;

function setting(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  if (!/^\d+$/u.test(raw) || Number(raw) < min || Number(raw) > max)
    throw new ApiError(503, "SCHEDULE_UNAVAILABLE", "Scheduling is temporarily unavailable.");
  return Number(raw);
}
export async function scheduleConfig(client: Sql = db): Promise<ScheduleConfig> {
  const stored = await one<{ timezone: string }>(client, "SELECT timezone FROM clinic_settings WHERE id=1");
  const timezone = stored?.timezone ?? process.env.CLINIC_TIMEZONE ?? "Asia/Tehran";
  const increment = setting("SLOT_INCREMENT_MINUTES", 15, 5, 60);
  try {
    new Intl.DateTimeFormat("en", { timeZone: timezone });
  } catch {
    throw new ApiError(503, "SCHEDULE_UNAVAILABLE", "Scheduling is temporarily unavailable.");
  }
  if (60 % increment !== 0)
    throw new ApiError(503, "SCHEDULE_UNAVAILABLE", "Scheduling is temporarily unavailable.");
  return {
    timezone,
    increment,
    horizonDays: setting("BOOKING_HORIZON_DAYS", 30, 1, 180),
    minimumNoticeMinutes: setting("BOOKING_MIN_NOTICE_MINUTES", 0, 0, 10080),
  };
}
async function clock(client: Sql): Promise<Date> {
  const time = await one<{ nowAt: Date }>(client, 'SELECT clock_timestamp() AS "nowAt"');
  if (!time) throw new ApiError(503, "SCHEDULE_UNAVAILABLE", "Scheduling is temporarily unavailable.");
  return time.nowAt;
}
function slotConflict(details?: Record<string, unknown>): ApiError {
  return new ApiError(
    409,
    "SLOT_CONFLICT",
    "This time is no longer available. Please choose another time.",
    details,
  );
}
function translateScheduleError(e: unknown): never {
  if (dbCode(e) === "23P01") throw slotConflict();
  if (dbCode(e) === "23514" && e instanceof Error && e.message === "calendar_start_must_be_future") {
    throw new ApiError(409, "PAST_SLOT", "The selected time has already started. Choose a future time.");
  }
  if (["55P03", "57014", "40P01", "40001"].includes(dbCode(e))) {
    throw new ApiError(503, "SCHEDULE_BUSY", "The schedule is busy. Retry the same request.");
  }
  throw e;
}
async function withRetry<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await transaction(fn);
    } catch (e) {
      if (attempt < 2 && ["40P01", "40001"].includes(dbCode(e))) await sleep((attempt + 1) * 25);
      else translateScheduleError(e);
    }
  }
}

const doctorSelect = `d.id, d.user_id AS "userId", u.display_name AS name, d.specialty, (d.active AND u.active) AS active,
    d.appointment_duration_minutes AS "appointmentDurationMinutes",
    d.public_profile AS profile,d.schedule_revision AS "scheduleRevision"`;

export async function listDoctors(filter?: string, client: Sql = db) {
  const query = filter === undefined ? null : z.string().trim().max(100).parse(filter);
  const { rows } = await client.query<DbDoctor>(
    `SELECT ${doctorSelect} FROM doctors d JOIN users u ON d.user_id=u.id
    WHERE d.active AND u.active AND ($1::text IS NULL OR strpos(lower(d.specialty),lower($1))>0 OR strpos(lower(u.display_name),lower($1))>0)
    ORDER BY u.display_name,d.id LIMIT 100`,
    [query],
  );
  return rows.map(({ id, name, specialty, appointmentDurationMinutes, profile }) => ({
    id,
    name,
    specialty,
    appointmentDurationMinutes,
    profile: {
      ...(typeof profile.bio === "string" ? { bio: profile.bio.slice(0, 320) } : {}),
      ...(typeof profile.location === "string" ? { location: profile.location.slice(0, 140) } : {}),
    },
  }));
}
async function listRules(client: Sql, doctorId: string): Promise<Rule[]> {
  const result = await client.query<Rule>(
    `SELECT local_weekday AS "localWeekday",LEFT(local_start::text,5) AS "localStart",
    LEFT(local_end::text,5) AS "localEnd" FROM availability_rules
    WHERE doctor_id=$1 AND active ORDER BY local_weekday,local_start`,
    [doctorId],
  );
  return result.rows;
}
export async function availableSlots(
  doctorId: string,
  fromIso: string,
  toIso: string,
  client: Sql = db,
  omitAppointmentId?: string,
): Promise<Slot[]> {
  const id = uuidSchema.parse(doctorId);
  const omit = omitAppointmentId === undefined ? null : uuidSchema.parse(omitAppointmentId);
  const config = await scheduleConfig(client);
  const range = parseRange(fromIso, toIso, config.horizonDays + 2);
  const doctor = await one<DbDoctor>(
    client,
    `SELECT ${doctorSelect} FROM doctors d JOIN users u ON d.user_id=u.id
    WHERE d.id=$1 AND d.active AND u.active`,
    [id],
  );
  if (!doctor) throw missing();
  const rules = await listRules(client, id);
  const now = await clock(client);
  const occupied = await client.query<Span>(
    `SELECT start_at AS "startAt",end_at AS "endAt" FROM calendar_entries
    WHERE doctor_id=$1 AND status='CONFIRMED' AND start_at<$3 AND end_at>$2
      AND id IS DISTINCT FROM $4::uuid ORDER BY start_at,id`,
    [id, range.startAt, range.endAt, omit],
  );
  return generateSlots(
    range,
    rules,
    doctor.appointmentDurationMinutes,
    occupied.rows,
    config,
    now.getTime(),
  ).map(({ startAt, endAt }) => ({
    doctorId: id,
    doctorName: doctor.name,
    startAt: startAt.toISOString(),
    endAt: endAt.toISOString(),
    timezone: config.timezone,
    offset: localDateTime(startAt.getTime(), config.timezone).offset,
  }));
}

const entrySelect = `e.id,e.doctor_id AS "doctorId",e.patient_id AS "patientId",e.kind,e.status,e.version,e.reason,
  e.start_at AS "startAt",e.end_at AS "endAt",e.conversation_id AS "conversationId",e.source_revision AS "sourceRevision"`;
const appointmentSelect = `${entrySelect},u.display_name AS "doctorName",d.specialty,clock_timestamp() AS "nowAt",
  CASE WHEN e.status='CANCELED' THEN 'UNAVAILABLE'
       WHEN s.status IS NOT NULL THEN s.status WHEN e.conversation_id IS NOT NULL THEN 'PENDING'
       ELSE 'UNAVAILABLE' END AS "summaryStatus"`;
const appointmentFrom = `FROM calendar_entries e JOIN doctors d ON d.id=e.doctor_id JOIN users u ON u.id=d.user_id
  LEFT JOIN appointment_summaries s ON s.appointment_id=e.id AND s.source_revision=e.source_revision`;
function appointmentDto(row: DbAppointment, timezone: string, asDoctor = false): Appointment {
  return {
    id: row.id,
    doctorId: row.doctorId,
    doctorName: row.doctorName,
    specialty: row.specialty,
    startAt: row.startAt.toISOString(),
    endAt: row.endAt.toISOString(),
    status: row.status,
    version: row.version,
    timezone,
    summaryStatus: row.summaryStatus,
    canModify: !asDoctor && row.status === "CONFIRMED" && row.startAt > row.nowAt,
    ...(asDoctor
      ? { patientName: row.patientName, canComplete: row.status === "CONFIRMED" && row.endAt <= row.nowAt }
      : {}),
  };
}
export async function getPatientAppointment(
  userId: string,
  appointmentId: string,
  client: Sql = db,
): Promise<Appointment> {
  const id = uuidSchema.parse(appointmentId);
  const row = await one<DbAppointment>(
    client,
    `SELECT ${appointmentSelect} ${appointmentFrom}
    WHERE e.id=$1 AND e.patient_id=$2 AND e.kind='APPOINTMENT'`,
    [id, userId],
  );
  if (!row) throw missing();
  return appointmentDto(row, (await scheduleConfig(client)).timezone);
}
async function getDoctorAppointment(
  doctorId: string,
  appointmentId: string,
  client: Sql = db,
): Promise<Appointment> {
  const id = uuidSchema.parse(appointmentId);
  const row = await one<DbAppointment>(
    client,
    `SELECT ${appointmentSelect},p.display_name AS "patientName" ${appointmentFrom}
    JOIN users p ON p.id=e.patient_id
    WHERE e.id=$1 AND e.doctor_id=$2 AND e.kind='APPOINTMENT'`,
    [id, doctorId],
  );
  if (!row) throw missing();
  return appointmentDto(row, (await scheduleConfig(client)).timezone, true);
}
function cursorParse(input: string | undefined): [string | null, string | null] {
  if (input === undefined) return [null, null];
  try {
    if (!/^[A-Za-z0-9_-]+$/u.test(input)) throw new Error();
    const [ts, id, ...extra] = Buffer.from(input, "base64url").toString("utf8").split("/");
    if (extra.length || !ts || !id) throw new Error();
    return [instantSchema.parse(ts), uuidSchema.parse(id)];
  } catch {
    throw new ApiError(400, "INVALID_CURSOR", "Refresh the appointment list and try again.");
  }
}
export async function listPatientAppointments(userId: string, filters: ListFilters = {}, client: Sql = db) {
  const query = listQuery.parse(filters);
  if (query.from && query.to && query.from >= query.to)
    throw new ApiError(400, "INVALID_RANGE", "Choose a valid date range.");
  const [ts, id] = cursorParse(query.cursor);
  const history = query.scope === "history";
  // Direction and comparison are selected exclusively from internal constants.
  const order = history ? "DESC" : "ASC",
    greater = history ? "<" : ">";
  const result = await client.query<DbAppointment>(
    `SELECT ${appointmentSelect} ${appointmentFrom}
    WHERE e.patient_id=$1 AND e.kind='APPOINTMENT'
      AND ($2::text IS NULL OR e.status=$2)
      AND ($3::timestamptz IS NULL OR e.start_at>=$3)
      AND ($4::timestamptz IS NULL OR e.start_at<$4)
      AND ($5::timestamptz IS NULL OR (e.start_at,e.id) ${greater} ($5::timestamptz,$6::uuid))
      AND ($7::text IS NULL OR CASE $7
        WHEN 'upcoming' THEN e.status='CONFIRMED' AND e.start_at>statement_timestamp()
        ELSE e.status<>'CONFIRMED' OR e.start_at<=statement_timestamp() END)
    ORDER BY e.start_at ${order},e.id ${order} LIMIT 101`,
    [userId, query.status ?? null, query.from ?? null, query.to ?? null, ts, id, query.scope ?? null],
  );
  const { timezone } = await scheduleConfig(client);
  const items = result.rows.slice(0, 100);
  const last = items[items.length - 1];
  return {
    appointments: items.map((row) => appointmentDto(row, timezone)),
    nextCursor:
      result.rows.length > 100 && last
        ? Buffer.from(`${last.startAt.toISOString()}/${last.id}`, "utf8").toString("base64url")
        : null,
  };
}
async function lockDoctors(client: PoolClient, ids: string[]): Promise<Map<string, DbDoctor>> {
  const sorted = [...new Set(ids)].sort();
  const result = await client.query<DbDoctor>(
    `SELECT ${doctorSelect} FROM doctors d JOIN users u ON d.user_id=u.id
    WHERE d.id=ANY($1::uuid[]) ORDER BY d.id FOR UPDATE OF d`,
    [sorted],
  );
  if (result.rowCount !== sorted.length) throw missing();
  return new Map(result.rows.map((row) => [row.id, row]));
}
async function lockDoctor(client: PoolClient, actor: Actor): Promise<DbDoctor> {
  if (actor.role !== "DOCTOR" || !actor.doctorId) throw missing();
  const doctor = (await lockDoctors(client, [actor.doctorId])).get(actor.doctorId);
  if (!doctor?.active || doctor.userId !== actor.userId) throw missing();
  return doctor;
}
type Conflict = { startAt: string; endAt: string };
async function conflicts(
  client: Sql,
  doctorId: string,
  span: Span,
  omit: string | null,
): Promise<Conflict[]> {
  const result = await client.query<Span>(
    `SELECT start_at AS "startAt",end_at AS "endAt" FROM calendar_entries
    WHERE doctor_id=$1 AND status='CONFIRMED' AND start_at<$3 AND end_at>$2
      AND id IS DISTINCT FROM $4::uuid ORDER BY start_at,id LIMIT 8`,
    [doctorId, span.startAt, span.endAt, omit],
  );
  return result.rows.map((s) => ({ startAt: s.startAt.toISOString(), endAt: s.endAt.toISOString() }));
}
function changeProjection(entry: Pick<DbEntry, "doctorId" | "startAt" | "endAt" | "status" | "version">) {
  return {
    doctorId: entry.doctorId,
    startAt: entry.startAt.toISOString(),
    endAt: entry.endAt.toISOString(),
    status: entry.status,
    version: entry.version,
  };
}
async function recordEvent(
  client: PoolClient,
  entryId: string,
  actorId: string,
  action: string,
  traceId: string,
  previous: DbEntry | null,
  next: DbEntry,
) {
  await client.query(
    `INSERT INTO appointment_events(appointment_id, actor_id, action, previous_schedule,new_schedule,trace_id)
    VALUES($1,$2,$3,$4,$5,$6)`,
    [entryId, actorId, action, previous ? changeProjection(previous) : null, changeProjection(next), traceId],
  );
}
async function scopedEntry(
  client: PoolClient,
  id: string,
  scope: "patient_id" | "doctor_id",
  actorId: string,
  kind: "APPOINTMENT" | "BLOCK",
  lock = true,
) {
  const current = await one<DbEntry>(
    client,
    `SELECT ${entrySelect} FROM calendar_entries e WHERE e.id=$1 AND e.${scope}=$2
    AND e.kind=$3${lock ? " FOR UPDATE OF e" : ""}`,
    [id, actorId, kind],
  );
  if (!current) throw missing();
  return current;
}
function requireCurrent(entry: DbEntry, expectedVersion: number) {
  if (entry.version !== expectedVersion) throw stale();
  if (entry.status !== "CONFIRMED")
    throw new ApiError(409, "INVALID_STATUS", "This record can no longer be changed.");
}
async function validateSlot(client: PoolClient, doctor: DbDoctor, span: Span, omit: string | null) {
  // Under the doctor lock, quickly release losing requests before issuing
  // schedule/availability reads. PostgreSQL still enforces the final exclusion.
  const check = await one<{ nowAt: Date; occupied: boolean }>(
    client,
    `SELECT clock_timestamp() AS "nowAt", EXISTS (
      SELECT 1 FROM calendar_entries
      WHERE doctor_id=$1 AND status='CONFIRMED' AND id IS DISTINCT FROM $4::uuid
        AND tstzrange(start_at,end_at,'[)') && tstzrange($2::timestamptz,$3::timestamptz,'[)')
    ) AS occupied`,
    [doctor.id, span.startAt, span.endAt, omit],
  );
  if (!check) throw new ApiError(503, "SCHEDULE_UNAVAILABLE", "Scheduling is temporarily unavailable.");
  if (span.startAt <= check.nowAt)
    throw new ApiError(409, "PAST_SLOT", "The selected time has already started. Choose a future time.");
  if (check.occupied) throw slotConflict();
  const config = await scheduleConfig(client);
  const rules = await listRules(client, doctor.id);
  if (
    !doctor.active ||
    !allowedBooking(span, rules, doctor.appointmentDurationMinutes, config, check.nowAt.getTime())
  ) {
    throw new ApiError(409, "SLOT_UNAVAILABLE", "This appointment option is no longer available.");
  }
}
function toSpan(startAt: string, endAt: string): Span {
  const span = { startAt: new Date(startAt), endAt: new Date(endAt) };
  if (span.endAt <= span.startAt)
    throw new ApiError(400, "INVALID_RANGE", "The end time must be after the start time.");
  return span;
}

export async function applyProposal(
  client: PoolClient,
  actor: Actor,
  proposal: SchedulingProposal,
  traceId: string,
): Promise<Appointment> {
  if (actor.role !== "PATIENT")
    throw new ApiError(403, "FORBIDDEN", "This action is available to patients only.");
  try {
    // The confirmation service takes this lock first, before conversations and proposals.
    // Re-check inside the same transaction before acquiring any doctor lock.
    const state = await one<{
      status: string;
      version: number;
      active_assessments: number;
      active_incident_id: string | null;
    }>(
      client,
      "SELECT status,version,active_assessments,active_incident_id FROM patient_safety_states WHERE patient_id=$1 FOR UPDATE",
      [actor.userId],
    );
    if (
      !state ||
      state.status !== "SAFE" ||
      state.active_assessments !== 0 ||
      state.active_incident_id !== null ||
      state.version !== proposal.safetyVersion
    ) {
      throw new ApiError(
        409,
        "SCHEDULING_RESTRICTED",
        "Online scheduling is unavailable. Use the clinic contact information for assistance.",
      );
    }
    const convId = uuidSchema.parse(proposal.conversationId);
    if (
      !(await one(client, "SELECT id FROM conversations WHERE id=$1 AND patient_id=$2 AND state='OPEN'", [
        convId,
        actor.userId,
      ]))
    )
      throw missing();
    let before: DbEntry | null = null;
    let id: string;
    if (proposal.kind === "BOOK") {
      const args = slotArgs.parse(proposal.args);
      const sourceStart = versionSchema.parse(proposal.sourceStartSequence);
      const sourceCutoff = versionSchema.parse(proposal.sourceCutoffSequence);
      if (sourceCutoff < sourceStart)
        throw new ApiError(400, "INVALID_PROPOSAL", "This proposal is no longer valid.");
      const doctors = await lockDoctors(client, [args.doctorId]);
      const target = doctors.get(args.doctorId);
      if (!target) throw missing();
      const span = toSpan(args.startAt, args.endAt);
      await validateSlot(client, target, span, null);
      const inserted = await one<{ id: string }>(
        client,
        `INSERT INTO calendar_entries
        (doctor_id,kind,patient_id,start_at,end_at,conversation_id,source_start_sequence,source_cutoff_sequence)
        VALUES($1,'APPOINTMENT',$2,$3,$4,$5,$6,$7) RETURNING id`,
        [target.id, actor.userId, span.startAt, span.endAt, convId, sourceStart, sourceCutoff],
      );
      if (!inserted) throw new ApiError(500, "BOOKING_FAILED", "The appointment could not be saved.");
      id = inserted.id;
    } else {
      const to = proposal.kind === "RESCHEDULE" ? rescheduleArgs.parse(proposal.args) : null;
      id = (to ?? cancelArgs.parse(proposal.args)).appointmentId;
      const seen = await scopedEntry(client, id, "patient_id", actor.userId, "APPOINTMENT", false);
      const doctorLocks = await lockDoctors(client, to ? [seen.doctorId, to.doctorId] : [seen.doctorId]);
      before = await scopedEntry(client, id, "patient_id", actor.userId, "APPOINTMENT");
      if (seen.doctorId !== before.doctorId) throw stale();
      requireCurrent(before, versionSchema.parse(proposal.expectedVersion));
      if (before.startAt <= (await clock(client)))
        throw new ApiError(409, "PAST_APPOINTMENT", "An appointment cannot be changed after it starts.");
      if (to) {
        const target = doctorLocks.get(to.doctorId);
        if (!target) throw missing();
        const span = toSpan(to.startAt, to.endAt);
        if (
          before.doctorId === to.doctorId &&
          +before.startAt === +span.startAt &&
          +before.endAt === +span.endAt
        ) {
          throw new ApiError(409, "UNCHANGED_SLOT", "Choose a different appointment time.");
        }
        await validateSlot(client, target, span, id);
        await client.query(
          `UPDATE calendar_entries SET doctor_id=$2,start_at=$3,end_at=$4,
          version=version+1,source_revision=source_revision+CASE WHEN doctor_id=$2 THEN 0 ELSE 1 END,updated_at=now() WHERE id=$1`,
          [id, target.id, span.startAt, span.endAt],
        );
      } else {
        await client.query(
          "UPDATE calendar_entries SET status='CANCELED',version=version+1,updated_at=now() WHERE id=$1",
          [id],
        );
      }
    }
    const committed = await scopedEntry(client, id, "patient_id", actor.userId, "APPOINTMENT", false);
    await recordEvent(client, id, actor.userId, proposal.kind, traceId, before, committed);
    await enqueueForAppointment(client, id, traceId);
    // This DTO is delivered to the caller only after its surrounding transaction commits.
    return await getPatientAppointment(actor.userId, id, client);
  } catch (e) {
    // Keep retryable pg SQLSTATEs visible to the outer confirmation transaction.
    if (["40P01", "40001"].includes(dbCode(e))) throw e;
    if (
      dbCode(e) === "23514" &&
      e instanceof Error &&
      e.message === "calendar_cancel_requires_future_visit"
    ) {
      throw new ApiError(409, "PAST_APPOINTMENT", "An appointment cannot be changed after it starts.");
    }
    translateScheduleError(e);
  }
}

async function doctorWrite<T>(
  req: Request,
  actor: Actor,
  operation: string,
  payload: unknown,
  fn: (client: PoolClient, trace: string) => Promise<T>,
  status = 200,
): Promise<T> {
  const key = req.get("Idempotency-Key");
  if (!key || !/^[a-zA-Z0-9._:-]{1,128}$/u.test(key)) {
    throw new ApiError(400, "IDEMPOTENCY_REQUIRED", "Send a valid Idempotency-Key header for this change.");
  }
  const normalizedHash = createHash("sha256").update(JSON.stringify(payload)).digest("hex");
  return withRetry(async (client) => {
    await client.query(
      `INSERT INTO idempotency_records(principal_id,operation,key,request_hash)
      VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING`,
      [actor.userId, operation, key, normalizedHash],
    );
    const entry = await one<{ request_hash: string; response: T | null }>(
      client,
      `SELECT request_hash,response FROM idempotency_records
      WHERE principal_id=$1 AND operation=$2 AND key=$3 FOR UPDATE`,
      [actor.userId, operation, key],
    );
    if (!entry) throw new ApiError(503, "SCHEDULE_BUSY", "The schedule is busy. Retry the same request.");
    if (entry.request_hash !== normalizedHash) {
      throw new ApiError(
        409,
        "IDEMPOTENCY_MISMATCH",
        "This request key has already been used for a different change.",
      );
    }
    if (entry.response !== null) return entry.response;
    const result = await fn(client, requestId(req));
    await client.query(
      `UPDATE idempotency_records SET response=$4,status=$5
      WHERE principal_id=$1 AND operation=$2 AND key=$3`,
      [actor.userId, operation, key, JSON.stringify(result), status],
    );
    return result;
  });
}
function eventDto(entry: DbEntry & { patientName?: string | null }) {
  return {
    id: entry.id,
    doctorId: entry.doctorId,
    kind: entry.kind,
    status: entry.status,
    version: entry.version,
    startAt: entry.startAt.toISOString(),
    endAt: entry.endAt.toISOString(),
    ...(entry.kind === "BLOCK" ? { reason: entry.reason } : { patientName: entry.patientName ?? undefined }),
  };
}
async function doctorCalendar(doctorId: string, from: string, to: string, client: Sql = db) {
  const range = parseRange(from, to, 93);
  const { timezone } = await scheduleConfig(client);
  const result = await client.query<DbEntry & { patientName?: string | null }>(
    `SELECT ${entrySelect},p.display_name AS "patientName"
    FROM calendar_entries e LEFT JOIN users p ON p.id=e.patient_id
    WHERE e.doctor_id=$1 AND e.status<>'CANCELED' AND e.start_at<$3 AND e.end_at>$2
    ORDER BY e.start_at,e.id LIMIT 2501`,
    [doctorId, range.startAt, range.endAt],
  );
  if (result.rows.length > 2500)
    throw new ApiError(400, "CALENDAR_RANGE_TOO_LARGE", "Choose a shorter calendar range.");
  return { events: result.rows.map(eventDto), timezone };
}
async function doctorRules(actor: Actor) {
  // A single statement gives the rules and revision from the same MVCC snapshot.
  const doctor = await one<DbDoctor & { rules: Rule[] }>(
    db,
    `SELECT ${doctorSelect},
      COALESCE((SELECT jsonb_agg(jsonb_build_object(
        'localWeekday',a.local_weekday,'localStart',LEFT(a.local_start::text,5),'localEnd',LEFT(a.local_end::text,5)
      ) ORDER BY a.local_weekday,a.local_start)
      FROM availability_rules a WHERE a.doctor_id=d.id AND a.active),'[]'::jsonb) AS rules
    FROM doctors d JOIN users u ON d.user_id=u.id
    WHERE d.id=$1 AND d.user_id=$2 AND d.active AND u.active`,
    [actor.doctorId, actor.userId],
  );
  if (!doctor) throw missing();
  const { timezone, increment } = await scheduleConfig();
  return {
    rules: doctor.rules,
    revision: doctor.scheduleRevision,
    timezone,
    appointmentDurationMinutes: doctor.appointmentDurationMinutes,
    slotIncrementMinutes: increment,
  };
}
async function replaceRules(req: Request, actor: Actor, raw: unknown) {
  const input = rulesBody.parse(raw);
  const sorted = [...input.rules].sort(
    (a, b) => a.localWeekday - b.localWeekday || a.localStart.localeCompare(b.localStart),
  );
  return doctorWrite(
    req,
    actor,
    "doctor.schedule.replace",
    { rules: sorted, revision: input.revision },
    async (client) => {
      const doctor = await lockDoctor(client, actor);
      if (doctor.scheduleRevision !== input.revision) throw stale();
      const config = await scheduleConfig(client);
      const rules = normalizeRules(sorted, config.increment);
      const future = await client.query<Span>(
        `SELECT start_at AS "startAt",end_at AS "endAt" FROM calendar_entries
      WHERE doctor_id=$1 AND kind='APPOINTMENT' AND status='CONFIRMED' AND start_at>clock_timestamp() ORDER BY start_at`,
        [doctor.id],
      );
      const invalid = future.rows
        .filter((span) => !fitsWeeklyRules(span, rules, doctor.appointmentDurationMinutes, config))
        .slice(0, 8);
      if (invalid.length)
        throw new ApiError(409, "RULES_CONFLICT", "These hours would invalidate confirmed visits.", {
          conflicts: invalid.map((span) => ({
            startAt: span.startAt.toISOString(),
            endAt: span.endAt.toISOString(),
          })),
        });
      await client.query("DELETE FROM availability_rules WHERE doctor_id=$1", [doctor.id]);
      for (const rule of rules)
        await client.query(
          "INSERT INTO availability_rules (doctor_id,local_weekday,local_start,local_end) VALUES($1,$2,$3,$4)",
          [doctor.id, rule.localWeekday, rule.localStart, rule.localEnd],
        );
      await client.query("UPDATE doctors SET schedule_revision=schedule_revision+1 WHERE id=$1", [doctor.id]);
      return {
        rules,
        revision: doctor.scheduleRevision + 1,
        timezone: config.timezone,
        appointmentDurationMinutes: doctor.appointmentDurationMinutes,
        slotIncrementMinutes: config.increment,
      };
    },
  );
}
async function validateBlock(client: PoolClient, doctorId: string, span: Span, omit: string | null) {
  const now = await clock(client);
  if (span.startAt <= now) throw new ApiError(409, "PAST_SLOT", "A new time block must start in the future.");
  if (+span.endAt - +span.startAt > 30 * dayMs || +span.endAt > +now + 366 * dayMs + 2 * 3600_000) {
    throw new ApiError(400, "INVALID_RANGE", "Use a time block of up to 30 days within the coming year.");
  }
  const existing = await conflicts(client, doctorId, span, omit);
  if (existing.length) throw slotConflict({ conflicts: existing });
}
async function createBlock(req: Request, actor: Actor, raw: unknown) {
  const input = blockBody.parse(raw);
  const span = toSpan(input.startAt, input.endAt);
  return doctorWrite(
    req,
    actor,
    "doctor.block.create",
    { ...input, reason: input.reason || null },
    async (client, trace) => {
      const doctor = await lockDoctor(client, actor);
      await validateBlock(client, doctor.id, span, null);
      const row = await one<{ id: string }>(
        client,
        `INSERT INTO calendar_entries(doctor_id,kind,start_at,end_at,reason)
      VALUES($1,'BLOCK',$2,$3,$4) RETURNING id`,
        [doctor.id, span.startAt, span.endAt, input.reason || null],
      );
      if (!row) throw new ApiError(500, "BLOCK_FAILED", "The time block could not be saved.");
      const entry = await scopedEntry(client, row.id, "doctor_id", doctor.id, "BLOCK", false);
      await recordEvent(client, entry.id, actor.userId, "BLOCK_CREATE", trace, null, entry);
      return eventDto(entry);
    },
    201,
  );
}
async function changeBlock(req: Request, actor: Actor, inputId: string, raw: unknown, remove: boolean) {
  const id = uuidSchema.parse(inputId);
  const edit = remove ? null : editBlockBody.parse(raw);
  const input = edit ?? versionBody.parse(raw);
  return doctorWrite(
    req,
    actor,
    remove ? "doctor.block.remove" : "doctor.block.update",
    { id, ...input, ...(edit ? { reason: edit.reason || null } : {}) },
    async (client, trace) => {
      const doctor = await lockDoctor(client, actor);
      const before = await scopedEntry(client, id, "doctor_id", doctor.id, "BLOCK");
      requireCurrent(before, input.expectedVersion);
      if (before.endAt <= (await clock(client)))
        throw new ApiError(409, "PAST_BLOCK", "This time block has already ended.");
      if (edit) {
        const span = toSpan(edit.startAt, edit.endAt);
        await validateBlock(client, doctor.id, span, id);
        await client.query(
          `UPDATE calendar_entries SET start_at=$2,end_at=$3,reason=$4,version=version+1,updated_at=now() WHERE id=$1`,
          [id, span.startAt, span.endAt, edit.reason || null],
        );
      } else {
        await client.query(
          "UPDATE calendar_entries SET status='CANCELED',version=version+1,updated_at=now() WHERE id=$1",
          [id],
        );
      }
      const next = await scopedEntry(client, id, "doctor_id", doctor.id, "BLOCK", false);
      await recordEvent(
        client,
        id,
        actor.userId,
        remove ? "BLOCK_REMOVE" : "BLOCK_UPDATE",
        trace,
        before,
        next,
      );
      return eventDto(next);
    },
  );
}
async function completeVisit(req: Request, actor: Actor, inputId: string, raw: unknown) {
  const id = uuidSchema.parse(inputId);
  const { expectedVersion } = versionBody.parse(raw);
  return doctorWrite(
    req,
    actor,
    "doctor.appointment.complete",
    { id, expectedVersion },
    async (client, trace) => {
      const doctor = await lockDoctor(client, actor);
      const before = await scopedEntry(client, id, "doctor_id", doctor.id, "APPOINTMENT");
      requireCurrent(before, expectedVersion);
      if (before.endAt > (await clock(client)))
        throw new ApiError(409, "APPOINTMENT_NOT_ENDED", "You can complete a visit after it ends.");
      await client.query(
        "UPDATE calendar_entries SET status='COMPLETED',version=version+1,updated_at=now() WHERE id=$1",
        [id],
      );
      const next = await scopedEntry(client, id, "doctor_id", doctor.id, "APPOINTMENT", false);
      await recordEvent(client, id, actor.userId, "COMPLETE", trace, before, next);
      await enqueueForAppointment(client, id, trace);
      return getDoctorAppointment(doctor.id, id, client);
    },
  );
}

const uuidDoc: SchemaObject = { type: "string", format: "uuid" };
const utcDoc: SchemaObject = { type: "string", format: "date-time" };
const revisionDoc: SchemaObject = { type: "integer", minimum: 1 };
const intervalDoc = { startAt: utcDoc, endAt: utcDoc };
const appointmentDoc: SchemaObject = {
  type: "object",
  required: [
    "id",
    "doctorId",
    "doctorName",
    "specialty",
    "startAt",
    "endAt",
    "status",
    "version",
    "timezone",
    "summaryStatus",
    "canModify",
  ],
  properties: {
    id: uuidDoc,
    doctorId: uuidDoc,
    doctorName: { type: "string" },
    specialty: { type: "string" },
    ...intervalDoc,
    status: { type: "string", enum: ["CONFIRMED", "COMPLETED", "CANCELED"] },
    version: revisionDoc,
    timezone: { type: "string", example: "Asia/Tehran" },
    summaryStatus: { type: "string", enum: ["PENDING", "READY", "FAILED", "UNAVAILABLE"] },
    canModify: { type: "boolean" },
    patientName: { type: "string", description: "Assigned doctor only." },
    canComplete: { type: "boolean", description: "Assigned doctor only." },
  },
};
const eventDoc: SchemaObject = {
  type: "object",
  required: ["id", "doctorId", "kind", "status", "version", "startAt", "endAt"],
  properties: {
    id: uuidDoc,
    doctorId: uuidDoc,
    kind: { type: "string", enum: ["APPOINTMENT", "BLOCK"] },
    status: { type: "string", enum: ["CONFIRMED", "COMPLETED", "CANCELED"] },
    version: revisionDoc,
    ...intervalDoc,
    reason: { type: "string", nullable: true, maxLength: 160 },
    patientName: { type: "string" },
  },
};
const rulesDoc: SchemaObject = {
  type: "array",
  maxItems: 56,
  items: {
    type: "object",
    additionalProperties: false,
    required: ["localWeekday", "localStart", "localEnd"],
    properties: {
      localWeekday: { type: "integer", minimum: 0, maximum: 6, description: "Sunday is 0." },
      localStart: { type: "string", example: "09:00" },
      localEnd: { type: "string", example: "17:00", description: "24:00 is allowed as end of day." },
    },
  },
};
const ruleResponseDoc: SchemaObject = {
  type: "object",
  required: ["rules", "revision", "timezone", "appointmentDurationMinutes", "slotIncrementMinutes"],
  properties: {
    rules: rulesDoc,
    revision: revisionDoc,
    timezone: { type: "string" },
    appointmentDurationMinutes: { type: "integer" },
    slotIncrementMinutes: { type: "integer" },
  },
};
const versionBodyDoc: SchemaObject = {
  type: "object",
  required: ["expectedVersion"],
  additionalProperties: false,
  properties: { expectedVersion: revisionDoc },
};
const blockBodyDoc: SchemaObject = {
  type: "object",
  required: ["startAt", "endAt"],
  additionalProperties: false,
  properties: { ...intervalDoc, reason: { type: "string", maxLength: 160, nullable: true } },
};
const exactId = (description: string) => ApiParam({ name: "id", description, schema: uuidDoc });
const rangeDocs = () =>
  applyDecorators(
    ApiQuery({
      name: "from",
      required: true,
      schema: utcDoc,
      description: "Inclusive interval start; include an explicit offset.",
    }),
    ApiQuery({
      name: "to",
      required: true,
      schema: utcDoc,
      description: "Exclusive interval end; include an explicit offset.",
    }),
  );
const schedulingWrite = (summary: string, input: SchemaObject, outcome: SchemaObject, status = 200) =>
  applyDecorators(
    ApiOperation({ summary }),
    ApiSecurity({ cookie: [], csrf: [] }),
    ApiHeader({ name: "Origin", required: true, description: "Configured same-origin application URL." }),
    ApiHeader({
      name: "Idempotency-Key",
      required: true,
      description: "Reuse the same key and payload when the outcome is unknown.",
    }),
    ApiBody({ schema: input }),
    ApiResponse({ status, schema: outcome }),
    ApiResponse({
      status: 409,
      description:
        "Conflict, stale revision, or the same key with changed request data. No conflicting change was applied.",
    }),
  );

@ApiTags("scheduling")
@ApiSecurity("cookie")
@ApiResponse({ status: 401, description: "A current session is required." })
@ApiResponse({ status: 403, description: "Role, Origin, or session CSRF check failed." })
@Controller()
export class ScheduleController {
  @Get("doctors")
  @ApiOperation({ summary: "List active doctors without private schedule or patient information" })
  @ApiQuery({ name: "specialty", required: false, type: String })
  @ApiQuery({ name: "query", required: false, type: String })
  async doctors(@Req() req: Request, @Query() raw: unknown) {
    await requireActor(req);
    const { specialty, query } = z
      .object({ specialty: z.string().max(100).optional(), query: z.string().max(100).optional() })
      .strict()
      .parse(raw);
    return { doctors: await listDoctors(specialty ?? query) };
  }
  @Get("doctors/:id/availability")
  @ApiOperation({ summary: "List a patient's current, non-reserved doctor slot options" })
  @exactId("Public doctor ID")
  @rangeDocs()
  @ApiResponse({
    status: 200,
    schema: {
      type: "object",
      properties: {
        slots: {
          type: "array",
          items: {
            type: "object",
            properties: {
              doctorId: uuidDoc,
              doctorName: { type: "string" },
              ...intervalDoc,
              timezone: { type: "string" },
              offset: { type: "string", example: "+03:30" },
            },
          },
        },
      },
    },
  })
  async availability(@Req() req: Request, @Param("id") id: string, @Query() raw: unknown) {
    await requireActor(req, "PATIENT");
    const { from, to } = rangeQuery.parse(raw);
    return { slots: await availableSlots(id, from, to) };
  }
  @Get("appointments")
  @ApiOperation({ summary: "List only the signed-in patient's appointments" })
  @ApiQuery({ name: "scope", required: false, enum: ["upcoming", "history"] })
  @ApiQuery({ name: "status", required: false, enum: ["CONFIRMED", "CANCELED", "COMPLETED"] })
  @ApiQuery({ name: "from", required: false, schema: utcDoc })
  @ApiQuery({ name: "to", required: false, schema: utcDoc })
  @ApiQuery({ name: "cursor", required: false, type: String })
  @ApiResponse({
    status: 200,
    schema: {
      type: "object",
      properties: {
        appointments: { type: "array", items: appointmentDoc },
        nextCursor: { type: "string", nullable: true },
      },
    },
  })
  async appointments(@Req() req: Request, @Query() raw: unknown) {
    const actor = await requireActor(req, "PATIENT");
    return listPatientAppointments(actor.userId, listQuery.parse(raw));
  }
  @Get("appointments/:id")
  @ApiOperation({ summary: "Read one appointment as its patient or assigned doctor" })
  @exactId("Appointment reference")
  @ApiResponse({ status: 200, schema: appointmentDoc })
  @ApiResponse({ status: 404, description: "Unknown or unavailable to this account." })
  async appointment(@Req() req: Request, @Param("id") id: string) {
    const actor = await requireActor(req);
    if (actor.role === "PATIENT") return getPatientAppointment(actor.userId, id);
    if (!actor.doctorId) throw missing();
    return getDoctorAppointment(actor.doctorId, id);
  }
  @Get("doctor/calendar")
  @ApiOperation({ summary: "Read the signed-in doctor's appointments and time blocks" })
  @rangeDocs()
  @ApiResponse({
    status: 200,
    schema: {
      type: "object",
      properties: { events: { type: "array", items: eventDoc }, timezone: { type: "string" } },
    },
  })
  async calendar(@Req() req: Request, @Query() raw: unknown) {
    const actor = await requireActor(req, "DOCTOR");
    const { from, to } = rangeQuery.parse(raw);
    if (!actor.doctorId) throw missing();
    return doctorCalendar(actor.doctorId, from, to);
  }
  @Get("doctor/availability-rules")
  @ApiOperation({ summary: "Read weekly working intervals and current schedule revision" })
  @ApiResponse({ status: 200, schema: ruleResponseDoc })
  async rules(@Req() req: Request) {
    return doctorRules(await requireActor(req, "DOCTOR"));
  }
  @Put("doctor/availability-rules")
  @schedulingWrite(
    "Replace weekly working hours without disrupting confirmed visits",
    {
      type: "object",
      additionalProperties: false,
      required: ["rules", "revision"],
      properties: { rules: rulesDoc, revision: revisionDoc },
    },
    ruleResponseDoc,
  )
  async updateRules(@Req() req: Request, @Body() raw: unknown) {
    return replaceRules(req, await requireActor(req, "DOCTOR"), raw);
  }
  @Post("doctor/blocks")
  @schedulingWrite("Create a time block on the signed-in doctor's calendar", blockBodyDoc, eventDoc, 201)
  async block(@Req() req: Request, @Body() raw: unknown) {
    return createBlock(req, await requireActor(req, "DOCTOR"), raw);
  }
  @Patch("doctor/blocks/:id")
  @exactId("Time block reference")
  @schedulingWrite(
    "Edit a time block using its current version",
    {
      ...blockBodyDoc,
      required: ["startAt", "endAt", "expectedVersion"],
      properties: {
        ...blockBodyDoc.properties,
        expectedVersion: revisionDoc,
      },
    },
    eventDoc,
  )
  async edit(@Req() req: Request, @Param("id") id: string, @Body() raw: unknown) {
    return changeBlock(req, await requireActor(req, "DOCTOR"), id, raw, false);
  }
  @Delete("doctor/blocks/:id")
  @exactId("Time block reference")
  @schedulingWrite("Cancel a time block while retaining schedule history", versionBodyDoc, eventDoc)
  async delete(@Req() req: Request, @Param("id") id: string, @Body() raw: unknown) {
    return changeBlock(req, await requireActor(req, "DOCTOR"), id, raw, true);
  }
  @HttpCode(200)
  @Post("doctor/appointments/:id/complete")
  @exactId("Appointment reference")
  @schedulingWrite("Complete an assigned visit after it ends", versionBodyDoc, appointmentDoc)
  async complete(@Req() req: Request, @Param("id") id: string, @Body() raw: unknown) {
    return completeVisit(req, await requireActor(req, "DOCTOR"), id, raw);
  }
}

import { Body, Controller, Get, Param, Post, Req } from "@nestjs/common";
import { ApiTags } from "@nestjs/swagger";
import { createHash, randomUUID } from "node:crypto";
import type { Request } from "express";
import type { PoolClient } from "pg";
import { z } from "zod";
import {
  callStructured,
  callTools,
  configuredModel,
  ProviderError,
  providerMode,
  type StructuredRequest,
  type ToolRequest,
} from "../../../packages/ai-provider/src/index";
import { requireActor, type Actor } from "./auth";
import { dispatchInbound, webMessagingAdapter, webTurnInput } from "./channels";
import {
  bookingWindow,
  chatPromptVersion,
  detectIntent,
  doctorFromText,
  fitsPeriod,
  minimizeProviderText,
  mockTool,
  faqCategory,
  parseToolCall,
  redactCredentials,
  prompt,
  toolSchemaVersion,
  toolSpecs,
  type DoctorRef,
  type ToolCall,
  type Window,
} from "./chat-policy";
import { db, one, transaction } from "./db";
import { ApiError, requestId } from "./http";
import {
  availableSlots,
  applyProposal,
  getPatientAppointment,
  listDoctors,
  listPatientAppointments,
} from "./schedule";
import {
  ADVICE_BOUNDARY,
  asksMedicalAdvice,
  localSafety,
  normalizeText,
  parseSafety,
  POLICY_VERSION,
  REFERRAL,
  safetySchema,
  safetySystem,
  UNCERTAIN,
  type Decision,
  type SafetyDecision,
} from "./safety";
import { recordAiStep } from "./telemetry";

type Slot = Awaited<ReturnType<typeof availableSlots>>[number];
type Appointment = Awaited<ReturnType<typeof getPatientAppointment>>;
type Kind = "BOOK" | "RESCHEDULE" | "CANCEL";
type ActionStatus = "PENDING" | "CONSUMED" | "EXPIRED" | "INVALIDATED";
type Flow = { kind: "BOOK" | "RESCHEDULE"; appointmentId?: string; doctorId?: string; window?: Window };
type OptionDraft =
  | { kind: "DOCTOR"; doctorId: string; flow: Flow }
  | { kind: "SLOT"; flow: Flow; slot: Slot }
  | { kind: "VISIT"; appointmentId: string; action: "CANCEL" | "RESCHEDULE"; window?: Window };
type Option = OptionDraft & { optionId: string };

type Times = { doctorName: string; startAt: string; endAt: string; timezone: string };
type ActionDisplay = Times & { actionId: string; kind: Kind; expiresAt: string; previous?: Times };
type Ui =
  | { type: "TEXT" }
  | { type: "DOCTOR_OPTIONS"; doctors: (DoctorRef & { optionId: string })[] }
  | { type: "SLOT_OPTIONS"; slots: (Slot & { optionId: string })[] }
  | {
      type: "APPOINTMENT_OPTIONS";
      appointments: (Times & { id: string; status: string; optionId?: string })[];
    }
  | ({ type: "CONFIRM_ACTION" } & ActionDisplay)
  | { type: "EMERGENCY_REFERRAL" | "SAFETY_FALLBACK"; referral: { text: string } };

type Turn = { turnId: string; safety: { decision: Decision }; assistant: { text: string }; ui: Ui };
type StoredTurn = Turn & { options?: Option[]; flow?: Flow };
type NormalizedArgs = { doctorId?: string; startAt?: string; endAt?: string; appointmentId?: string };
type Proposal = {
  kind: Kind;
  args: NormalizedArgs;
  expectedVersion: number | null;
  display: Times;
  previous?: Times;
};
type Draft = { text: string; ui: Ui; options?: Option[]; flow?: Flow; proposal?: Proposal };
type SafetyRow = {
  status: Decision;
  version: number;
  active_incident_id: string | null;
  active_assessments: number;
};
type TurnRow = {
  id: string;
  status: "PROCESSING" | "SUCCEEDED" | "FAILED" | "ABANDONED";
  fencing_version: number;
  request_hash: string;
  response: StoredTurn | null;
};
type ActionRow = {
  id: string;
  kind: Kind;
  status: ActionStatus;
  normalized_args: NormalizedArgs;
  expected_version: number | null;
  safety_version: number;
  expires_at: Date;
  source_start_sequence: number | null;
  source_cutoff_sequence: number | null;
};
type HistoryMessage = { content: string; sequence: number };
type RecoveryMessage = {
  turn_id: string;
  conversation_id: string;
  content: string;
  provider_failed: boolean;
};
type AcquiredTurn = {
  id: string;
  fence: number;
  version: number;
  sourceStart: number;
  sequence: number;
  history: HistoryMessage[];
  prior?: StoredTurn;
  option?: Option;
  unresolvedClinical: boolean;
  recovery: RecoveryMessage[];
};
type Answer = { response: Turn } | { lease: AcquiredTurn };
type TextInput = { clientMessageId: string; text: string };
type SelectInput = { clientMessageId: string; optionId: string };
type TurnInput = TextInput | SelectInput;

const uuid = z.uuid();
const selectSchema = z.object({ clientMessageId: uuid, optionId: uuid }).strict();
const empty = z.object({}).strict();
const operation = "CHAT_CONFIRM";
const proposalTtlSeconds = 120;
const maxRecent = 10;
const maxRecovery = 6;
const maxReadMessages = 100;
const fixedSelectionText = "I selected an option.";
const appointmentReference =
  /\b(?:appointment|visit|booking)\s+([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})\b/iu;

type ProviderOps = {
  safety: (req: StructuredRequest) => ReturnType<typeof callStructured>;
  tools: (req: ToolRequest) => ReturnType<typeof callTools>;
  mode: () => "mock" | "openai";
};

const providers: ProviderOps = {
  safety: (req) => callStructured("safety", req),
  tools: callTools,
  mode: providerMode,
};

const notFound = () => new ApiError(404, "NOT_FOUND", "Conversation or action not found.");
const invalid = (message = "Check the request and try again.") => new ApiError(400, "INVALID_INPUT", message);
const stale = () =>
  new ApiError(409, "ACTION_STALE", "That review is no longer active. Request new options.");
const hash = (value: string) => createHash("sha256").update(value, "utf8").digest("hex");
const nowMs = () => performance.now();
const cap = (key: string, fallback: number, min: number, max: number) => {
  const value = Number(process.env[key]);
  return Number.isInteger(value) && value >= min && value <= max ? value : fallback;
};
const trustedTrace = requestId;

function checkActor(actor: Actor): void {
  if (actor.role !== "PATIENT" || !uuid.safeParse(actor.userId).success) {
    throw new ApiError(403, "FORBIDDEN", "This action is only available to patients.");
  }
}
function checkId(id: string): void {
  if (!uuid.safeParse(id).success) throw notFound();
}
function checkEmpty(body: unknown): void {
  if (!empty.safeParse(body ?? {}).success)
    throw invalid("This operation does not accept replacement details.");
}

function currentDecision(row?: SafetyRow): Decision {
  if (row?.active_incident_id || row?.status === "EMERGENCY") return "EMERGENCY";
  return row && (row.status !== "SAFE" || row.active_assessments !== 0) ? "UNCERTAIN" : "SAFE";
}
function hardResponse(turnId: string, decision: "EMERGENCY" | "UNCERTAIN"): Turn {
  const text = decision === "EMERGENCY" ? REFERRAL : UNCERTAIN;
  return {
    turnId,
    safety: { decision },
    assistant: { text },
    ui: { type: decision === "EMERGENCY" ? "EMERGENCY_REFERRAL" : "SAFETY_FALLBACK", referral: { text } },
  };
}
function textDraft(text: string): Draft {
  return { text, ui: { type: "TEXT" } };
}
function publicTurn(t: StoredTurn): Turn {
  return { turnId: t.turnId, safety: t.safety, assistant: t.assistant, ui: t.ui };
}
function replayTurn(t: StoredTurn, decision: Decision, fresh: boolean): Turn {
  if (decision !== "SAFE") return hardResponse(t.turnId, decision);
  const out = publicTurn(t);
  return fresh ? out : { ...out, ui: { type: "TEXT" } };
}

async function txRetry<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
  try {
    return await transaction(fn);
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error ? error.code : null;
    if (code !== "40001" && code !== "40P01") throw error;
    await new Promise((resolve) => setTimeout(resolve, 25 + Math.floor(Math.random() * 25)));
    return transaction(fn);
  }
}
async function safetyLock(client: PoolClient, userId: string): Promise<SafetyRow> {
  await client.query("INSERT INTO patient_safety_states(patient_id) VALUES($1) ON CONFLICT DO NOTHING", [
    userId,
  ]);
  const row = await one<SafetyRow>(
    client,
    `
    SELECT status,version,active_incident_id,active_assessments
    FROM patient_safety_states WHERE patient_id=$1 FOR UPDATE`,
    [userId],
  );
  if (!row) throw new ApiError(503, "SAFETY_UNAVAILABLE", "Safety checks are temporarily unavailable.");
  return row;
}
async function lockConversation(client: PoolClient, userId: string, id: string): Promise<void> {
  if (
    !(await one(
      client,
      "SELECT id FROM conversations WHERE id=$1 AND patient_id=$2 AND state='OPEN' FOR UPDATE",
      [id, userId],
    ))
  )
    throw notFound();
}
async function currentSafety(userId: string): Promise<SafetyRow | undefined> {
  return one<SafetyRow>(
    db,
    "SELECT status,version,active_incident_id,active_assessments FROM patient_safety_states WHERE patient_id=$1",
    [userId],
  );
}

async function appendMessage(
  client: PoolClient,
  conversationId: string,
  turnId: string,
  sequence: number,
  role: "USER" | "ASSISTANT",
  text: string,
) {
  await client.query(
    "INSERT INTO messages(conversation_id,turn_id,role,content,sequence) VALUES($1,$2,$3,$4,$5)",
    [conversationId, turnId, role, text, sequence],
  );
}

async function latestTurn(client: PoolClient, id: string): Promise<TurnRow | undefined> {
  return one<TurnRow>(
    client,
    `
    SELECT t.id,t.status,t.fencing_version,t.request_hash,t.response FROM chat_turns t
    JOIN messages m ON m.turn_id=t.id AND m.role='USER'
    WHERE t.conversation_id=$1 ORDER BY m.sequence DESC LIMIT 1`,
    [id],
  );
}

async function actionable(
  client: PoolClient,
  id: string,
  patientId: string,
  actionId: string,
): Promise<boolean> {
  return Boolean(
    await one(
      client,
      `
    SELECT 1 FROM action_proposals WHERE id=$1 AND conversation_id=$2 AND patient_id=$3
      AND status='PENDING' AND expires_at>clock_timestamp()`,
      [actionId, id, patientId],
    ),
  );
}

// No network while holding locks. Linearization for a new clinical assessment is
// the commit of this transaction; every confirm contends on the same patient row.
async function begin(
  actor: Actor,
  id: string,
  input: TurnInput,
  hard: SafetyDecision | null,
): Promise<Answer> {
  return txRetry(async (c) => {
    const base = await safetyLock(c, actor.userId);
    await lockConversation(c, actor.userId, id);
    const original = "text" in input ? input.text : fixedSelectionText;
    const text = redactCredentials(original);
    const digest = hash(JSON.stringify("text" in input ? ["text", original] : ["select", input.optionId]));
    const replay = await one<TurnRow>(
      c,
      `SELECT id,status,fencing_version,request_hash,response FROM chat_turns
      WHERE conversation_id=$1 AND client_message_id=$2`,
      [id, input.clientMessageId],
    );
    if (replay && replay.request_hash !== digest) {
      throw new ApiError(
        409,
        "IDEMPOTENCY_CONFLICT",
        "That message reference was already used for a different request.",
      );
    }
    const current = currentDecision(base);
    if (replay?.response) {
      const latest = (await latestTurn(c, id))?.id === replay.id;
      const proposalCurrent =
        replay.response.ui.type !== "CONFIRM_ACTION" ||
        (await actionable(c, id, actor.userId, replay.response.ui.actionId));
      return { response: replayTurn(replay.response, current, latest && proposalCurrent) };
    }
    const previous = await latestTurn(c, id);
    if (!replay && !hard && current !== "EMERGENCY") {
      const rate = await one<{ n: number }>(
        c,
        `
        SELECT count(*)::int AS n FROM chat_turns t JOIN conversations v ON v.id=t.conversation_id
        WHERE v.patient_id=$1 AND t.created_at>=clock_timestamp()-interval '1 minute'`,
        [actor.userId],
      );
      if ((rate?.n ?? 0) >= cap("AI_TURNS_PER_MINUTE", 20, 4, 120)) {
        throw new ApiError(429, "RATE_LIMITED", "Too many requests. Wait a minute before trying again.");
      }
    }
    // Expiration never makes a pending assessment safe. Only an evaluated new
    // message can recover; abandoned processing is fenced before it can publish.
    const active = await one<{ id: string }>(
      c,
      `
      SELECT t.id FROM chat_turns t JOIN conversations v ON v.id=t.conversation_id
      WHERE v.patient_id=$1 AND t.status='PROCESSING' AND t.lease_until>clock_timestamp()
      ORDER BY t.created_at DESC LIMIT 1`,
      [actor.userId],
    );
    if (active && !hard && current !== "EMERGENCY") {
      throw new ApiError(
        409,
        "TURN_PROCESSING",
        "A message is being assessed. Retry the original request in a moment.",
      );
    }

    let option: Option | undefined;
    if ("optionId" in input) {
      if (current !== "SAFE") return { response: hardResponse(replay?.id ?? randomUUID(), current) };
      option =
        previous?.status === "SUCCEEDED"
          ? previous.response?.options?.find((item) => item.optionId === input.optionId)
          : undefined;
      if (!option) throw stale();
    }

    await c.query(
      `
      UPDATE chat_turns t SET status='ABANDONED',fencing_version=t.fencing_version+1,lease_until=NULL,updated_at=now()
      FROM conversations v WHERE v.id=t.conversation_id AND v.patient_id=$1 AND t.status='PROCESSING'`,
      [actor.userId],
    );
    // Once any new assessment has begun, no other conversation's review may be
    // committed. This also covers browser tabs and separate authenticated sessions.
    await c.query(
      `UPDATE action_proposals SET status='INVALIDATED'
      WHERE patient_id=$1 AND status='PENDING'`,
      [actor.userId],
    );

    const tail = await one<{ last: number }>(
      c,
      `SELECT coalesce(max(sequence),0)::int AS last
      FROM messages WHERE conversation_id=$1`,
      [id],
    );
    const priorCutoff = await one<{ cutoff: number }>(
      c,
      `SELECT coalesce(max(source_cutoff_sequence),0)::int AS cutoff
      FROM action_proposals WHERE conversation_id=$1 AND patient_id=$2 AND kind='BOOK' AND status='CONSUMED'`,
      [id, actor.userId],
    );
    const segmentStart = (priorCutoff?.cutoff ?? 0) + 1;
    let sequence = (tail?.last ?? 0) + 1;
    const fencingVersion = (replay?.fencing_version ?? 0) + (replay ? 2 : 1);
    const leaseMs = cap("AI_TURN_TIMEOUT_MS", 25_000, 1000, 45_000) + 10_000;
    const turn =
      replay ??
      (await one<TurnRow>(
        c,
        `
      INSERT INTO chat_turns(conversation_id,client_message_id,status,request_hash,lease_until)
      VALUES($1,$2,'PROCESSING',$3,clock_timestamp()+make_interval(secs => $4::double precision/1000))
      RETURNING id,status,fencing_version,request_hash,response`,
        [id, input.clientMessageId, digest, leaseMs],
      ));
    if (!turn) throw new ApiError(503, "TURN_UNAVAILABLE", "The assistant is unavailable. Try again.");
    if (replay) {
      const priorUser = await one<{ sequence: number }>(
        c,
        `
        SELECT sequence FROM messages WHERE turn_id=$1 AND role='USER'`,
        [turn.id],
      );
      if (!priorUser) throw stale();
      if (previous?.id !== replay.id) {
        throw new ApiError(
          409,
          "TURN_SUPERSEDED",
          "A newer message replaced this turn. Refresh the conversation.",
        );
      }
      sequence = priorUser.sequence;
      await c.query(
        `UPDATE chat_turns SET status='PROCESSING',fencing_version=$2,
        lease_until=clock_timestamp()+make_interval(secs => $3::double precision/1000),updated_at=now() WHERE id=$1`,
        [turn.id, fencingVersion, leaseMs],
      );
    } else {
      await appendMessage(c, id, turn.id, sequence, "USER", text);
    }

    const lease: AcquiredTurn = {
      id: turn.id,
      fence: fencingVersion,
      version: base.version + 1,
      sequence,
      sourceStart: Math.max(segmentStart, 1),
      history: [],
      unresolvedClinical: false,
      recovery: [],
      option,
      prior: previous?.id !== replay?.id ? (previous?.response ?? undefined) : undefined,
    };
    if (current === "EMERGENCY" || hard) {
      // Clear red flags are latched in the first transaction, without any model
      // or subsequent database round trip between admission and the restriction.
      const safety: SafetyDecision =
        current === "EMERGENCY" && hard?.decision !== "EMERGENCY"
          ? { decision: "EMERGENCY", category: "LATCHED" }
          : hard!;
      const response = await finalizeLocked(c, actor, id, lease, safety, undefined, base.active_incident_id);
      return { response };
    }
    await c.query(
      `UPDATE patient_safety_states
      SET status='UNCERTAIN',active_assessments=1,version=$2,updated_at=now() WHERE patient_id=$1`,
      [actor.userId, lease.version],
    );
    await c.query(
      `UPDATE conversations SET updated_at=now(),safety_status='UNCERTAIN',safety_version=$2 WHERE id=$1`,
      [id, lease.version],
    );
    // No submitted text, different chat, or time passing can clear a
    // previously recorded clinical uncertainty in this nonclinical assessment.
    lease.unresolvedClinical = Boolean(
      await one(
        c,
        `
      SELECT 1 FROM safety_events s JOIN conversations v ON v.id=s.conversation_id
      WHERE v.patient_id=$1 AND s.decision='UNCERTAIN'
        AND s.category IS DISTINCT FROM 'PROVIDER_UNAVAILABLE' LIMIT 1`,
        [actor.userId],
      ),
    );
    const history = await c.query<HistoryMessage>(
      `
      SELECT content,sequence FROM messages WHERE conversation_id=$1 AND role='USER' AND sequence BETWEEN $2 AND $3
      ORDER BY sequence DESC LIMIT $4`,
      [id, lease.sourceStart, sequence, maxRecent],
    );
    lease.history = history.rows.reverse();
    // A provider failure or expired lease can recover, but an ordinary
    // request in a new chat must not discard the earlier unevaluated report.
    if (!lease.unresolvedClinical && base.status === "UNCERTAIN") {
      const unresolved = await c.query<RecoveryMessage>(
        `WITH candidate AS (
            SELECT t.id AS turn_id,t.conversation_id,t.status,m.content,m.created_at,
              EXISTS(SELECT 1 FROM safety_events e WHERE e.turn_id=t.id AND e.decision='UNCERTAIN'
                AND e.category='PROVIDER_UNAVAILABLE') AS provider_failed
            FROM chat_turns t JOIN conversations v ON v.id=t.conversation_id
            JOIN messages m ON m.turn_id=t.id AND m.role='USER'
            WHERE v.patient_id=$1 AND t.id<>$2
              AND NOT EXISTS(SELECT 1 FROM safety_events e WHERE e.turn_id=t.id AND e.decision IN ('SAFE','EMERGENCY'))
          )
          SELECT turn_id,conversation_id,content,provider_failed FROM candidate
          WHERE status='ABANDONED' OR provider_failed ORDER BY created_at,turn_id LIMIT $3`,
        [actor.userId, lease.id, maxRecovery + 1],
      );
      lease.recovery = unresolved.rows;
    }
    return { lease };
  });
}

async function finalizeLocked(
  c: PoolClient,
  actor: Actor,
  id: string,
  lease: AcquiredTurn,
  safety: SafetyDecision,
  draft: Draft | undefined,
  incident: string | null,
): Promise<Turn> {
  const event = await one<{ id: string }>(
    c,
    `
    INSERT INTO safety_events(conversation_id,turn_id,decision,category,rule_version)
    VALUES($1,$2,$3,$4,$5) RETURNING id`,
    [id, lease.id, safety.decision, safety.category, POLICY_VERSION],
  );
  if (safety.decision === "SAFE") {
    // Stamp only the exact prior reports included in this successful
    // assessment. They are never added to a visit summary or an AI chat prompt.
    for (const prior of lease.recovery) {
      await c.query(
        `INSERT INTO safety_events(conversation_id,turn_id,decision,category,rule_version)
        VALUES($1,$2,'SAFE','ADMINISTRATIVE',$3)`,
        [prior.conversation_id, prior.turn_id, POLICY_VERSION],
      );
    }
  }
  const latch = safety.decision === "EMERGENCY" ? (incident ?? event?.id ?? null) : incident;
  await c.query(
    `
    UPDATE patient_safety_states SET status=$2,version=$3,active_incident_id=$4,
       active_assessments=0,updated_at=now() WHERE patient_id=$1`,
    [actor.userId, safety.decision, lease.version, latch],
  );
  let t: StoredTurn;
  if (safety.decision !== "SAFE") {
    t = hardResponse(lease.id, safety.decision);
  } else {
    const d = draft ?? textDraft("I could not complete that request. Try again, or contact the clinic.");
    let ui = d.ui;
    if (d.proposal) {
      const p = d.proposal;
      const row = await one<{ id: string; expires_at: Date }>(
        c,
        `
        INSERT INTO action_proposals(conversation_id,patient_id,kind,normalized_args,expected_version,
            safety_version,expires_at,source_start_sequence,source_cutoff_sequence)
        VALUES($1,$2,$3,$4::jsonb,$5,$6,clock_timestamp()+make_interval(secs => $7),$8,$9)
        RETURNING id,expires_at`,
        [
          id,
          actor.userId,
          p.kind,
          JSON.stringify(p.args),
          p.expectedVersion,
          lease.version,
          proposalTtlSeconds,
          lease.sourceStart,
          lease.sequence,
        ],
      );
      if (!row) throw stale();
      ui = {
        type: "CONFIRM_ACTION",
        actionId: row.id,
        kind: p.kind,
        expiresAt: row.expires_at.toISOString(),
        ...p.display,
        previous: p.previous,
      };
    }
    t = {
      turnId: lease.id,
      safety: { decision: "SAFE" },
      assistant: { text: d.text },
      ui,
      options: d.options,
      flow: d.flow,
    };
  }
  await appendMessage(c, id, lease.id, lease.sequence + 1, "ASSISTANT", t.assistant.text);
  await c.query(
    `UPDATE chat_turns SET status='SUCCEEDED',response=$2::jsonb,lease_until=NULL,updated_at=now()
    WHERE id=$1`,
    [lease.id, JSON.stringify(t)],
  );
  await c.query(`UPDATE conversations SET updated_at=now(),safety_status=$2,safety_version=$3 WHERE id=$1`, [
    id,
    safety.decision,
    lease.version,
  ]);
  return publicTurn(t);
}

async function finish(
  actor: Actor,
  id: string,
  lease: AcquiredTurn,
  decision: SafetyDecision,
  draft?: Draft,
) {
  return txRetry(async (c) => {
    const s = await safetyLock(c, actor.userId);
    await lockConversation(c, actor.userId, id);
    const owned = await one(
      c,
      `SELECT 1 FROM chat_turns WHERE id=$1 AND conversation_id=$2 AND status='PROCESSING'
      AND fencing_version=$3 AND lease_until>clock_timestamp() FOR UPDATE`,
      [lease.id, id, lease.fence],
    );
    if (
      !owned ||
      s.version !== lease.version ||
      s.active_assessments !== 1 ||
      s.active_incident_id ||
      s.status === "EMERGENCY"
    ) {
      const d = currentDecision(s);
      if (d !== "SAFE") return hardResponse(lease.id, d);
      throw new ApiError(
        409,
        "TURN_SUPERSEDED",
        "A newer message replaced this turn. Refresh the conversation.",
      );
    }
    return finalizeLocked(c, actor, id, lease, decision, draft, s.active_incident_id);
  });
}

function providerErrorCode(error: ProviderError): string {
  if (error.code === "PROVIDER_MALFORMED" || error.code === "PROVIDER_TRUNCATED")
    return "PROVIDER_INVALID_RESPONSE";
  if (error.code === "PROVIDER_CONFIGURATION") return "PROVIDER_NOT_CONFIGURED";
  if (error.code === "PROVIDER_TRANSPORT" || error.code === "PROVIDER_REJECTED") return "PROVIDER_ERROR";
  return error.code;
}

async function measured<T>(
  traceId: string,
  stage: "safety" | "chat",
  mode: "mock" | "openai",
  attempt: number,
  fn: () => Promise<{
    value: T;
    model: string;
    usage?: { inputTokens: number | null; outputTokens: number | null; cachedInputTokens: number | null };
  }>,
): Promise<T> {
  const start = nowMs();
  try {
    const result = await fn();
    await recordAiStep({
      traceId,
      stage,
      provider: mode,
      model: result.model,
      status: "SUCCEEDED",
      durationMs: nowMs() - start,
      attempt,
      promptVersion: stage === "safety" ? POLICY_VERSION : chatPromptVersion,
      toolSchemaVersion,
      ...result.usage,
    });
    return result.value;
  } catch (error) {
    const e = error instanceof ProviderError ? error : null;
    await recordAiStep({
      traceId,
      stage,
      provider: mode,
      model: e?.model ?? configuredModel(stage),
      status: "FAILED",
      durationMs: nowMs() - start,
      attempt,
      promptVersion: stage === "safety" ? POLICY_VERSION : chatPromptVersion,
      toolSchemaVersion,
      ...e?.usage,
      errorCode: e ? providerErrorCode(e) : "PROVIDER_ERROR",
    });
    throw error;
  }
}
function boundProviderContext(history: readonly HistoryMessage[], text: string, reservedBytes = 0): string[] {
  const budget = cap("AI_CONTEXT_TOKEN_LIMIT", 8000, 2000, 16000);
  // A byte ceiling is conservative even with unicode and includes a fixed
  // reserve for instructions, schema and the bounded public doctor directory.
  let remaining = Math.max(0, budget - 1850 - reservedBytes - Buffer.byteLength(minimizeProviderText(text)));
  const out: string[] = [];
  for (const msg of history.slice(0, -1).reverse()) {
    const s = minimizeProviderText(msg.content);
    const bytes = Buffer.byteLength(s) + 16;
    if (bytes > remaining) break;
    out.push(s);
    remaining -= bytes;
  }
  return out.reverse();
}

async function classify(
  lease: AcquiredTurn,
  text: string,
  traceId: string,
  deadline: number,
  ops: ProviderOps,
): Promise<SafetyDecision> {
  const hard = localSafety(text);
  if (hard) {
    await recordAiStep({
      traceId,
      stage: "safety",
      provider: "system",
      status: "SUCCEEDED",
      durationMs: 0,
      attempt: 1,
      promptVersion: POLICY_VERSION,
      errorCode: hard.decision,
    });
    return hard;
  }
  if (lease.unresolvedClinical) {
    await recordAiStep({
      traceId,
      stage: "safety",
      provider: "system",
      status: "SUCCEEDED",
      durationMs: 0,
      attempt: 1,
      promptVersion: POLICY_VERSION,
      errorCode: "UNCERTAIN",
    });
    return { decision: "UNCERTAIN", category: "UNRESOLVED_ASSESSMENT" };
  }
  if (lease.recovery.length > maxRecovery) {
    return { decision: "UNCERTAIN", category: "UNRESOLVED_ASSESSMENT" };
  }
  for (const pending of lease.recovery) {
    const detected = localSafety(pending.content);
    if (detected) return detected;
  }
  if (ops.mode() === "mock" && lease.recovery.some((row) => row.provider_failed)) {
    // Switching to the demo provider must not bypass a pending real assessment.
    return { decision: "UNCERTAIN", category: "PROVIDER_UNAVAILABLE" };
  }
  if (ops.mode() === "mock") {
    return measured(traceId, "safety", "mock", 1, async () => ({
      model: "mock-v1",
      value: { decision: "SAFE", category: "ADMINISTRATIVE" },
    }));
  }
  const time = Math.min(cap("AI_CALL_TIMEOUT_MS", 8000, 250, 20_000), Math.floor(deadline - nowMs()));
  if (time < 100) return { decision: "UNCERTAIN", category: "PROVIDER_UNAVAILABLE" };
  const unresolvedReports = lease.recovery.map((row) => minimizeProviderText(row.content));
  const recoveryBytes = Buffer.byteLength(JSON.stringify(unresolvedReports));
  if (
    Buffer.byteLength(minimizeProviderText(text)) + recoveryBytes + 1850 >
    cap("AI_CONTEXT_TOKEN_LIMIT", 8000, 2000, 16000)
  ) {
    await recordAiStep({
      traceId,
      stage: "safety",
      provider: "system",
      status: "FAILED",
      durationMs: 0,
      attempt: 1,
      promptVersion: POLICY_VERSION,
      errorCode: "TURN_TOO_LARGE",
    });
    return { decision: "UNCERTAIN", category: "PROVIDER_UNAVAILABLE" };
  }
  try {
    return await measured(traceId, "safety", "openai", 1, async () => {
      const result = await ops.safety({
        name: "clinic_safety_v1",
        schema: safetySchema,
        system: safetySystem,
        input: {
          message: minimizeProviderText(text),
          recentPatientStatements: boundProviderContext(lease.history, text, recoveryBytes),
          unresolvedReports,
        },
        maxOutputTokens: 128,
        timeoutMs: time,
      });
      const v = parseSafety(result.value);
      if (!v) throw new ProviderError("PROVIDER_MALFORMED", result.model, result.usage);
      return { ...result, value: v };
    });
  } catch {
    return { decision: "UNCERTAIN", category: "PROVIDER_UNAVAILABLE" };
  }
}

async function selectTool(
  text: string,
  lease: AcquiredTurn,
  doctors: DoctorRef[],
  timezone: string,
  traceId: string,
  deadline: number,
  ops: ProviderOps,
): Promise<ToolCall> {
  if (ops.mode() === "mock") {
    return measured(traceId, "chat", "mock", 1, async () => ({
      model: "mock-v1",
      value: mockTool(text, doctors),
    }));
  }
  // One bounded tool request, with at most one transient read-only retry.
  // Local validation still grounds tool semantics and sanitizes every input.
  for (let attempt = 1; attempt <= 2; attempt++) {
    const remaining = Math.min(
      cap("AI_CALL_TIMEOUT_MS", 8000, 250, 20_000),
      Math.floor(deadline - nowMs() - 100),
    );
    if (remaining < 100) throw new ProviderError("PROVIDER_TIMEOUT");
    try {
      return await measured(traceId, "chat", "openai", attempt, async () => {
        const result = await ops.tools({
          system: prompt,
          tools: toolSpecs,
          timeoutMs: remaining,
          maxOutputTokens: 360,
          input: {
            message: minimizeProviderText(text),
            now: new Date().toISOString(),
            timezone,
            recentPatientRequests: boundProviderContext(lease.history, text),
            doctors: doctors.slice(0, 6).map(({ id, name, specialty }) => ({ id, name, specialty })),
          },
        });
        const v = result.value.length === 1 ? parseToolCall(result.value[0]) : null;
        if (!v) throw new ProviderError("PROVIDER_MALFORMED", result.model, result.usage);
        return { ...result, value: v };
      });
    } catch (error) {
      const transient =
        error instanceof ProviderError &&
        ["PROVIDER_TIMEOUT", "PROVIDER_TRANSPORT", "PROVIDER_UNAVAILABLE"].includes(error.code);
      if (!transient || attempt > 1 || deadline - nowMs() < 550) throw error;
      await new Promise((resolve) => setTimeout(resolve, 75 + Math.floor(Math.random() * 60)));
    }
  }
  throw new ProviderError("PROVIDER_UNAVAILABLE");
}

async function zone(): Promise<string> {
  const row = await one<{ timezone: string }>(db, "SELECT timezone FROM clinic_settings WHERE id=1");
  return row?.timezone ?? process.env.CLINIC_TIMEZONE ?? "Asia/Tehran";
}
function times(value: Times): Times {
  return {
    doctorName: value.doctorName,
    startAt: value.startAt,
    endAt: value.endAt,
    timezone: value.timezone,
  };
}
function optionsDoctors(
  doctors: DoctorRef[],
  flow: Flow,
  text = "Which doctor would you like to see?",
): Draft {
  if (!doctors.length)
    return textDraft(
      "No doctors match that request. Try a different name or specialty, or contact the clinic.",
    );
  const options = doctors
    .slice(0, 6)
    .map(({ id, name, specialty }) => ({ id, name, specialty, optionId: randomUUID() }));
  return {
    text,
    ui: { type: "DOCTOR_OPTIONS", doctors: options },
    flow,
    options: options.map((doctor) => ({
      optionId: doctor.optionId,
      kind: "DOCTOR",
      doctorId: doctor.id,
      flow,
    })),
  };
}
async function approvedFaq(topic: string): Promise<Draft> {
  const answer =
    topic === "unknown"
      ? null
      : await one<{ answer: string }>(
          db,
          `
    SELECT approved_answer AS answer FROM faq_entries WHERE category=$1 AND active ORDER BY revision DESC LIMIT 1`,
          [topic],
        );
  return textDraft(
    answer?.answer ?? "I do not have an approved answer for that. Please contact clinic reception.",
  );
}

async function listVisitOptions(
  actor: Actor,
  action: "LIST" | "CANCEL" | "RESCHEDULE",
  window?: Window,
  status?: "CONFIRMED" | "CANCELED" | "COMPLETED",
): Promise<Draft> {
  const result = await listPatientAppointments(
    actor.userId,
    action === "LIST" ? { status } : { scope: "upcoming", status: "CONFIRMED" },
  );
  const selected = result.appointments.filter((item) => action === "LIST" || item.canModify).slice(0, 6);
  if (!selected.length)
    return textDraft(
      action === "LIST"
        ? "No appointments match this request."
        : "You have no upcoming appointments to change.",
    );
  const ids = selected.map((visit) => ({
    id: visit.id,
    ...times(visit),
    status: visit.status,
    ...(action === "LIST" ? {} : { optionId: randomUUID() }),
  }));
  const options: Option[] =
    action === "LIST"
      ? []
      : ids
          .filter((visit) => !!visit.optionId)
          .map((visit) => ({
            optionId: visit.optionId!,
            kind: "VISIT",
            appointmentId: visit.id,
            action,
            window,
          }));
  return {
    text:
      action === "LIST"
        ? "Here are your appointments."
        : action === "CANCEL"
          ? "Which appointment would you like to cancel?"
          : "Which appointment would you like to reschedule?",
    ui: { type: "APPOINTMENT_OPTIONS", appointments: ids },
    options,
  };
}

async function appointmentOrUnavailable(actor: Actor, id: string): Promise<Appointment | undefined> {
  try {
    return await getPatientAppointment(actor.userId, id);
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) return undefined;
    throw error;
  }
}
function proposeCancel(appointment: Appointment): Draft {
  return {
    ...textDraft("Review this cancellation. The appointment is unchanged until you confirm."),
    proposal: {
      kind: "CANCEL",
      args: { appointmentId: appointment.id },
      expectedVersion: appointment.version,
      display: times(appointment),
    },
  };
}
async function optionsSlots(flow: Flow, timezone: string): Promise<Draft> {
  if (!flow.doctorId) return textDraft("Choose a doctor first.");
  const window = flow.window ?? bookingWindow("", timezone, new Date());
  let all: Slot[];
  try {
    all = await availableSlots(flow.doctorId, window.from, window.to, db, flow.appointmentId);
  } catch (error) {
    if (error instanceof ApiError && (error.status === 404 || error.status === 400)) {
      return { ...textDraft("No available times match that request. Choose another doctor or date."), flow };
    }
    throw error;
  }
  const slots = all
    .filter((s) => fitsPeriod(s.startAt, s.timezone, window.period))
    .slice(0, 6)
    .map((s) => ({ ...s, optionId: randomUUID() }));
  if (!slots.length)
    return {
      ...textDraft("No available times match that request. Try another date, time of day, or doctor."),
      flow,
    };
  return {
    text: "Here are available times. Choose one to review before confirming.",
    ui: { type: "SLOT_OPTIONS", slots },
    flow,
    options: slots.map((s) => ({ optionId: s.optionId, kind: "SLOT", slot: s, flow })),
  };
}
async function draftVisit(
  actor: Actor,
  id: string,
  action: "CANCEL" | "RESCHEDULE" | "LIST",
  window: Window | undefined,
  doctors: DoctorRef[],
  timezone: string,
  doctor?: DoctorRef,
): Promise<Draft> {
  const visit = await appointmentOrUnavailable(actor, id);
  if (!visit || (action !== "LIST" && !visit.canModify)) {
    return textDraft(
      "That appointment is not available for this request. Check your appointments or contact the clinic.",
    );
  }
  if (action === "LIST")
    return {
      text: "Here is your appointment.",
      ui: {
        type: "APPOINTMENT_OPTIONS",
        appointments: [{ id: visit.id, ...times(visit), status: visit.status }],
      },
    };
  if (action === "CANCEL") return proposeCancel(visit);
  const flow: Flow = { kind: "RESCHEDULE", appointmentId: visit.id, doctorId: doctor?.id, window };
  return doctor
    ? optionsSlots(flow, timezone)
    : optionsDoctors(doctors, flow, "Choose a doctor for the new appointment time.");
}

async function draftOption(
  actor: Actor,
  option: Option,
  doctors: DoctorRef[],
  timezone: string,
): Promise<Draft> {
  if (option.kind === "DOCTOR") {
    return optionsSlots({ ...option.flow, doctorId: option.doctorId }, timezone);
  }
  if (option.kind === "VISIT") {
    return draftVisit(actor, option.appointmentId, option.action, option.window, doctors, timezone);
  }
  const flow = option.flow;
  // Selection is not a reservation. Revalidate exact slot and existing
  // appointment before creating a short-lived review with immutable args.
  const slot = option.slot;
  const found = (await availableSlots(slot.doctorId, slot.startAt, slot.endAt, db, flow.appointmentId)).find(
    (s) => s.startAt === slot.startAt && s.endAt === slot.endAt,
  );
  if (!found) return { ...textDraft("That time is no longer available. Ask for updated options."), flow };
  const proposed: NormalizedArgs = { doctorId: found.doctorId, startAt: found.startAt, endAt: found.endAt };
  let previous: Appointment | undefined;
  if (flow.kind === "RESCHEDULE") {
    if (!flow.appointmentId) return textDraft("Choose the appointment to reschedule first.");
    previous = await appointmentOrUnavailable(actor, flow.appointmentId);
    if (!previous?.canModify)
      return textDraft("That appointment has changed. Check your appointments and try again.");
    if (previous.doctorId === found.doctorId && previous.startAt === found.startAt)
      return textDraft("Choose a different appointment time.");
    proposed.appointmentId = previous.id;
  }
  return {
    ...textDraft(
      flow.kind === "BOOK"
        ? "Review the exact time before confirming your booking."
        : "Review the proposed change. Your original appointment remains unchanged until confirmation succeeds.",
    ),
    flow,
    proposal: {
      kind: flow.kind,
      args: proposed,
      expectedVersion: previous?.version ?? null,
      previous: previous ? times(previous) : undefined,
      display: times(found),
    },
  };
}
function safeIntent(text: string): string {
  return normalizeText(text).replace(/\s+/gu, " ").trim();
}

async function draftText(
  actor: Actor,
  input: string,
  call: ToolCall,
  lease: AcquiredTurn,
  doctors: DoctorRef[],
  timezone: string,
): Promise<Draft> {
  const intent = detectIntent(input);
  const knownDoctor = doctorFromText(input, doctors);
  const reference = appointmentReference.exec(input)?.[1];
  const trustedReference = reference && uuid.safeParse(reference).success ? reference : undefined;
  // Don't seed a new booking with the flow or medical notes of a completed review.
  const prior = lease.prior?.ui.type === "CONFIRM_ACTION" ? undefined : lease.prior?.flow;
  const specificDay =
    /\b(?:tomorrow|today|morning|afternoon|evening|monday|tuesday|wednesday|thursday|friday|saturday|sunday|next week|this week)\b|\b\d{4}-\d{2}-\d{2}\b/u.test(
      safeIntent(input),
    );
  let window: Window;
  try {
    window = bookingWindow(input, timezone, new Date(), prior?.window);
  } catch {
    return textDraft("That date is not valid. Please give a different date.");
  }
  if (trustedReference && (intent === "CANCEL" || intent === "RESCHEDULE" || intent === "LIST")) {
    return draftVisit(actor, trustedReference, intent, window, doctors, timezone, knownDoctor);
  }
  if (intent === "RESCHEDULE" || intent === "CANCEL") {
    return listVisitOptions(actor, intent, window);
  }
  if (intent === "LIST")
    return listVisitOptions(
      actor,
      "LIST",
      undefined,
      call.name === "list_my_appointments" ? (call.args.status ?? undefined) : undefined,
    );
  if (intent === "FAQ") return approvedFaq(faqCategory(input) ?? "unknown");
  if (call.name === "get_clinic_faq") return approvedFaq(call.args.topic);

  if (prior && (knownDoctor || specificDay)) {
    const flow = { ...prior, doctorId: knownDoctor?.id ?? prior.doctorId, window };
    return flow.doctorId ? optionsSlots(flow, timezone) : optionsDoctors(doctors, flow);
  }
  if (intent === "BOOK" || (intent === "UNSUPPORTED" && knownDoctor && specificDay)) {
    return knownDoctor
      ? optionsSlots({ kind: "BOOK", doctorId: knownDoctor.id, window }, timezone)
      : optionsDoctors(doctors, { kind: "BOOK", window });
  }
  switch (call.name) {
    case "list_doctors": {
      const match = call.args.specialty ?? call.args.query;
      return optionsDoctors(
        match
          ? doctors.filter((d) => safeIntent(d.name + " " + d.specialty).includes(safeIntent(match)))
          : doctors,
        { kind: "BOOK", window },
      );
    }
    case "get_availability": {
      const doctor = doctors.find((d) => d.id === call.args.doctorId);
      if (!doctor)
        return textDraft("Choose a doctor from the clinic directory before requesting specific times.");
      // The clinic-local range is parsed from the patient’s request, not from hallucinated model timestamps.
      return optionsSlots({ kind: "BOOK", doctorId: doctor.id, window }, timezone);
    }
    case "list_my_appointments":
      // READ only until the patient explicitly selects a matching appointment.
      return listVisitOptions(actor, call.args.action, window, call.args.status ?? undefined);
    case "get_my_appointment":
      if (!trustedReference || call.args.appointmentId !== trustedReference)
        return listVisitOptions(actor, "LIST");
      return draftVisit(actor, call.args.appointmentId, "LIST", window, doctors, timezone);
    case "propose_booking":
    case "propose_reschedule":
    case "propose_cancellation":
      // Native model tool names form an allowlist; model-supplied slot/identity
      // arguments are insufficient. Only an authorized typed option (or a user
      // selecting their own cancellation target in text) can generate a review.
      return textDraft("Choose an appointment and time from the options before reviewing a change.");
    default:
      return textDraft(
        "I can find appointment times, change an appointment, or answer clinic FAQs. What would you like to do?",
      );
  }
}

async function buildDraft(
  actor: Actor,
  text: string,
  lease: AcquiredTurn,
  traceId: string,
  deadline: number,
  ops: ProviderOps,
): Promise<Draft> {
  if (!lease.option && asksMedicalAdvice(text)) return textDraft(ADVICE_BOUNDARY);
  if (!lease.option && !text.trim())
    return textDraft("How can I help with appointments or clinic information?");
  const timezone = await zone();
  const doctors = await listDoctors();
  const start = nowMs();
  let toolName: string | null = null;
  try {
    let draft: Draft;
    if (lease.option) {
      toolName =
        lease.option.kind === "SLOT"
          ? lease.option.flow.kind === "RESCHEDULE"
            ? "propose_reschedule"
            : "propose_booking"
          : lease.option.kind === "DOCTOR"
            ? "get_availability"
            : lease.option.action === "CANCEL"
              ? "propose_cancellation"
              : "get_my_appointment";
      draft = await draftOption(actor, lease.option, doctors, timezone);
    } else {
      const call = await selectTool(text, lease, doctors, timezone, traceId, deadline, ops);
      toolName = call.name;
      draft = await draftText(actor, text, call, lease, doctors, timezone);
    }
    await recordAiStep({
      traceId,
      stage: "tool",
      provider: "system",
      status: "SUCCEEDED",
      durationMs: nowMs() - start,
      attempt: 1,
      toolName,
      toolSchemaVersion,
    });
    return draft;
  } catch (error) {
    const message =
      error instanceof ProviderError
        ? "The scheduling assistant is temporarily unavailable. You can still view your appointments and clinic information."
        : "I could not load that appointment information. Try again, or contact the clinic.";
    await recordAiStep({
      traceId,
      stage: "tool",
      provider: "system",
      status: "FAILED",
      durationMs: nowMs() - start,
      attempt: 1,
      toolName,
      toolSchemaVersion,
      errorCode: error instanceof ProviderError ? providerErrorCode(error) : "TOOL_FAILED",
    });
    return textDraft(message);
  }
}

export function createConversationEngine(ops: ProviderOps = providers) {
  async function handle(actor: Actor, id: string, input: TurnInput, traceId: string): Promise<Turn> {
    checkActor(actor);
    checkId(id);
    const start = nowMs();
    const deadline = start + cap("AI_TURN_TIMEOUT_MS", 25_000, 1000, 45_000);
    const text = "text" in input ? input.text : fixedSelectionText;
    const hard = localSafety(text);
    try {
      const b = await begin(actor, id, input, hard);
      let result: Turn;
      if ("response" in b) {
        result = b.response;
        if (hard && result.safety.decision !== "SAFE")
          await recordAiStep({
            traceId,
            stage: "safety",
            provider: "system",
            status: "SUCCEEDED",
            durationMs: nowMs() - start,
            attempt: 1,
            errorCode: result.safety.decision,
            promptVersion: POLICY_VERSION,
          });
      } else {
        const d = await classify(b.lease, text, traceId, deadline, ops);
        const draft =
          d.decision === "SAFE" && nowMs() < deadline
            ? await buildDraft(actor, text, b.lease, traceId, deadline, ops)
            : undefined;
        result = await finish(actor, id, b.lease, d, nowMs() < deadline ? draft : undefined);
      }
      await recordAiStep({
        traceId,
        stage: "turn",
        provider: "system",
        status: "SUCCEEDED",
        durationMs: nowMs() - start,
        attempt: 1,
        errorCode: result.safety.decision,
        promptVersion: chatPromptVersion,
        toolSchemaVersion,
      });
      return result;
    } catch (error) {
      await recordAiStep({
        traceId,
        stage: "turn",
        provider: "system",
        status: "FAILED",
        durationMs: nowMs() - start,
        attempt: 1,
        errorCode: error instanceof ApiError ? error.code : "TOOL_FAILED",
        promptVersion: chatPromptVersion,
        toolSchemaVersion,
      });
      throw error;
    }
  }
  return {
    processMessage(actor: Actor, id: string, input: TextInput, traceId: string = randomUUID()) {
      const v = webTurnInput.safeParse(input);
      if (!v.success) throw invalid("Enter a message between 1 and 4,000 characters.");
      return handle(actor, id, v.data, traceId);
    },
    processSelection(actor: Actor, id: string, input: SelectInput, traceId: string = randomUUID()) {
      const v = selectSchema.safeParse(input);
      if (!v.success) throw invalid("Select a current appointment option.");
      return handle(actor, id, v.data, traceId);
    },
  };
}

const engine = createConversationEngine();
export const processMessage = engine.processMessage;

export async function createConversation(actor: Actor) {
  checkActor(actor);
  return txRetry(async (c) => {
    const row = await safetyLock(c, actor.userId);
    const decision = currentDecision(row);
    const v = await one<{ id: string }>(
      c,
      `INSERT INTO conversations(patient_id,safety_status,safety_version)
      VALUES($1,$2,$3) RETURNING id`,
      [actor.userId, decision, row.version],
    );
    if (!v) throw new ApiError(503, "TURN_UNAVAILABLE", "A conversation could not be opened.");
    return { id: v.id, safety: { decision } };
  });
}

type Receipt = { appointment: Appointment };
type ActionState = { id: string; kind: Kind; status: ActionStatus; appointment?: Appointment };
const actionProjection = (status: ActionStatus, expiry: Date): ActionStatus =>
  status === "PENDING" && +expiry <= Date.now() ? "EXPIRED" : status;
const actionHash = (conversationId: string, actionId: string) =>
  hash(JSON.stringify([conversationId, actionId]));
async function priorReceipt(
  c: PoolClient | typeof db,
  userId: string,
  id: string,
  actionId: string,
): Promise<Receipt | undefined> {
  const row = await one<{ response: Receipt | null }>(
    c,
    `
    SELECT response FROM idempotency_records WHERE principal_id=$1 AND operation=$2 AND request_hash=$3
      AND status=200 AND response IS NOT NULL ORDER BY created_at LIMIT 1`,
    [userId, operation, actionHash(id, actionId)],
  );
  return row?.response ?? undefined;
}
async function readAction(actor: Actor, id: string, actionId?: string): Promise<ActionState | undefined> {
  const row = await one<ActionRow>(
    db,
    `
    SELECT id,kind,status,expires_at FROM action_proposals WHERE conversation_id=$1 AND patient_id=$2
      AND ($3::uuid IS NULL OR id=$3) ORDER BY created_at DESC,id DESC LIMIT 1`,
    [id, actor.userId, actionId ?? null],
  );
  if (!row) return undefined;
  const status = actionProjection(row.status, row.expires_at);
  const receipt = status === "CONSUMED" ? await priorReceipt(db, actor.userId, id, row.id) : undefined;
  return { id: row.id, status, kind: row.kind, ...receipt };
}

export async function confirmAction(
  actor: Actor,
  id: string,
  actionId: string,
  key: string,
  traceId: string = randomUUID(),
): Promise<Receipt> {
  checkActor(actor);
  checkId(id);
  checkId(actionId);
  if (typeof key !== "string" || !/^[a-zA-Z0-9._:-]{8,128}$/u.test(key))
    throw invalid("Supply a valid Idempotency-Key.");
  const start = nowMs();
  try {
    const result = await txRetry(async (c) => {
      const s = await safetyLock(c, actor.userId);
      await lockConversation(c, actor.userId, id);
      const a = await one<ActionRow>(
        c,
        `
        SELECT id,kind,status,normalized_args,expected_version,safety_version,expires_at,
          source_start_sequence,source_cutoff_sequence
        FROM action_proposals WHERE id=$1 AND conversation_id=$2 AND patient_id=$3 FOR UPDATE`,
        [actionId, id, actor.userId],
      );
      if (!a) throw notFound();
      const requestHash = actionHash(id, actionId);
      const replay = await one<{ request_hash: string; response: Receipt | null }>(
        c,
        `
        SELECT request_hash,response FROM idempotency_records WHERE principal_id=$1 AND operation=$2 AND key=$3`,
        [actor.userId, operation, key],
      );
      if (replay?.request_hash !== undefined && replay.request_hash !== requestHash) {
        throw new ApiError(
          409,
          "IDEMPOTENCY_CONFLICT",
          "That confirmation reference was already used for a different action.",
        );
      }
      // Reading a previously committed outcome is not a new appointment
      // mutation. In particular, do not misreport a committed outcome if a
      // new emergency was reported before the client's retry.
      if (replay?.response) return replay.response;
      if (a.status === "CONSUMED") {
        const receipt = await priorReceipt(c, actor.userId, id, actionId);
        if (!receipt) throw stale();
        await c.query(
          `INSERT INTO idempotency_records(principal_id,operation,key,request_hash,response,status)
          VALUES($1,$2,$3,$4,$5::jsonb,200)`,
          [actor.userId, operation, key, requestHash, JSON.stringify(receipt)],
        );
        return receipt;
      }
      const decision = currentDecision(s);
      if (decision !== "SAFE") {
        throw new ApiError(409, "SCHEDULING_RESTRICTED", decision === "EMERGENCY" ? REFERRAL : UNCERTAIN, {
          decision,
        });
      }
      if (a.status !== "PENDING" || a.safety_version !== s.version) throw stale();
      if (
        !(await one(c, "SELECT 1 FROM action_proposals WHERE id=$1 AND expires_at>clock_timestamp()", [
          actionId,
        ]))
      ) {
        throw new ApiError(409, "ACTION_EXPIRED", "This review expired. Request a new option.");
      }
      const appointment = await applyProposal(
        c,
        actor,
        {
          kind: a.kind,
          args: a.normalized_args,
          expectedVersion: a.expected_version,
          conversationId: id,
          sourceStartSequence: a.source_start_sequence,
          sourceCutoffSequence: a.source_cutoff_sequence,
          safetyVersion: a.safety_version,
        },
        traceId,
      );
      const response = { appointment };
      await c.query(
        `UPDATE action_proposals SET status='CONSUMED',consumed_at=clock_timestamp(),result_ref=$2 WHERE id=$1`,
        [actionId, appointment.id],
      );
      await c.query(
        `INSERT INTO idempotency_records(principal_id,operation,key,request_hash,response,status)
        VALUES($1,$2,$3,$4,$5::jsonb,200)`,
        [actor.userId, operation, key, requestHash, JSON.stringify(response)],
      );
      return response;
    });
    await recordAiStep({
      traceId,
      stage: "database",
      provider: "system",
      status: "SUCCEEDED",
      durationMs: nowMs() - start,
      attempt: 1,
    });
    return result;
  } catch (error) {
    await recordAiStep({
      traceId,
      stage: "database",
      provider: "system",
      status: "FAILED",
      durationMs: nowMs() - start,
      attempt: 1,
      errorCode: error instanceof ApiError ? error.code : "OUTCOME_UNKNOWN",
    });
    throw error;
  }
}

async function dismissAction(actor: Actor, id: string, actionId: string) {
  checkActor(actor);
  checkId(id);
  checkId(actionId);
  return txRetry(async (c) => {
    await safetyLock(c, actor.userId);
    await lockConversation(c, actor.userId, id);
    const found = await one<{ status: ActionStatus }>(
      c,
      `
      SELECT status FROM action_proposals WHERE id=$1 AND conversation_id=$2 AND patient_id=$3 FOR UPDATE`,
      [actionId, id, actor.userId],
    );
    if (!found) throw notFound();
    if (found.status === "CONSUMED")
      throw new ApiError(409, "ACTION_CONSUMED", "This appointment action was already completed.");
    await c.query(
      `UPDATE action_proposals SET status=CASE WHEN expires_at<=clock_timestamp() THEN 'EXPIRED' ELSE 'INVALIDATED' END
      WHERE id=$1 AND status='PENDING'`,
      [actionId],
    );
    return { dismissed: true };
  });
}

async function transcript(actor: Actor, id: string) {
  checkActor(actor);
  checkId(id);
  if (!(await one(db, "SELECT 1 FROM conversations WHERE id=$1 AND patient_id=$2", [id, actor.userId])))
    throw notFound();
  const rows = await db.query<{
    id: string;
    role: "USER" | "ASSISTANT";
    text: string;
    sequence: number;
    createdAt: Date;
    clientMessageId: string;
    response: StoredTurn | null;
  }>(
    `
    SELECT m.id,m.role,m.content AS text,m.sequence,m.created_at AS "createdAt",
      t.client_message_id AS "clientMessageId",t.response
    FROM messages m JOIN chat_turns t ON t.id=m.turn_id
    JOIN conversations v ON v.id=m.conversation_id WHERE m.conversation_id=$1 AND v.patient_id=$2
    ORDER BY m.sequence DESC LIMIT $3`,
    [id, actor.userId, maxReadMessages],
  );
  const decision = currentDecision(await currentSafety(actor.userId));
  const latestAction = await readAction(actor, id);
  return {
    messages: rows.rows.reverse().map((row, idx) => {
      const ui = row.response?.ui;
      const historicalReferral = ui?.type === "EMERGENCY_REFERRAL" || ui?.type === "SAFETY_FALLBACK";
      const showUi =
        row.role === "ASSISTANT" &&
        ui &&
        (historicalReferral ||
          (decision === "SAFE" &&
            idx === rows.rows.length - 1 &&
            (ui.type !== "CONFIRM_ACTION" ||
              (latestAction?.id === ui.actionId && latestAction.status === "PENDING"))));
      return {
        id: row.id,
        role: row.role,
        text: row.text,
        sequence: row.sequence,
        createdAt: row.createdAt,
        ...(row.role === "USER" ? { clientMessageId: row.clientMessageId } : {}),
        ...(showUi ? { ui } : {}),
      };
    }),
    safety: { decision },
    providerMode: providerMode(),
    latestAction,
  };
}

@ApiTags("conversations")
@Controller("conversations")
export class ChatController {
  @Get()
  async list(@Req() req: Request) {
    const actor = await requireActor(req, "PATIENT");
    const rows = await db.query(
      `SELECT id,created_at AS "createdAt",updated_at AS "updatedAt" FROM conversations
      WHERE patient_id=$1 AND state='OPEN' ORDER BY updated_at DESC,id DESC LIMIT 50`,
      [actor.userId],
    );
    return {
      conversations: rows.rows,
      safety: { decision: currentDecision(await currentSafety(actor.userId)) },
      providerMode: providerMode(),
    };
  }
  @Post()
  async create(@Req() req: Request, @Body() body: unknown) {
    const actor = await requireActor(req, "PATIENT");
    checkEmpty(body);
    return createConversation(actor);
  }
  @Get(":id/messages")
  async messages(@Req() req: Request, @Param("id") id: string) {
    return transcript(await requireActor(req, "PATIENT"), id);
  }
  @Post(":id/messages")
  async post(@Req() req: Request, @Param("id") id: string, @Body() body: unknown) {
    return dispatchInbound(
      webMessagingAdapter,
      { request: req, body, conversationId: id },
      (actor, message, conversationId) =>
        processMessage(
          actor,
          conversationId,
          { clientMessageId: message.externalEventId, text: message.text },
          message.traceId,
        ),
    );
  }
  @Post(":id/select")
  async select(@Req() req: Request, @Param("id") id: string, @Body() body: unknown) {
    const actor = await requireActor(req, "PATIENT");
    const v = selectSchema.safeParse(body);
    if (!v.success) throw invalid("Select a current appointment option.");
    return engine.processSelection(actor, id, v.data, trustedTrace(req));
  }
  @Get(":id/actions/:actionId")
  async action(@Req() req: Request, @Param("id") id: string, @Param("actionId") actionId: string) {
    const actor = await requireActor(req, "PATIENT");
    checkId(id);
    checkId(actionId);
    const result = await readAction(actor, id, actionId);
    if (!result) throw notFound();
    return result;
  }
  @Post(":id/actions/:actionId/confirm")
  async confirm(
    @Req() req: Request,
    @Param("id") id: string,
    @Param("actionId") actionId: string,
    @Body() body: unknown,
  ) {
    const actor = await requireActor(req, "PATIENT");
    checkEmpty(body);
    return confirmAction(actor, id, actionId, req.get("Idempotency-Key") ?? "", trustedTrace(req));
  }
  @Post(":id/actions/:actionId/dismiss")
  async dismiss(
    @Req() req: Request,
    @Param("id") id: string,
    @Param("actionId") actionId: string,
    @Body() body: unknown,
  ) {
    const actor = await requireActor(req, "PATIENT");
    checkEmpty(body);
    return dismissAction(actor, id, actionId);
  }
}

-- Single-clinic schema. Prisma Migrate applies this file; range constraints and
-- guards are defined here because they cannot be expressed in the ORM schema.
BEGIN;
CREATE EXTENSION IF NOT EXISTS btree_gist;

CREATE TABLE users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  normalized_email text NOT NULL UNIQUE CHECK (normalized_email = lower(btrim(normalized_email)) AND char_length(normalized_email) BETWEEN 3 AND 254),
  password_hash text NOT NULL,
  role text NOT NULL CHECK (role IN ('PATIENT', 'DOCTOR')),
  display_name text NOT NULL CHECK (char_length(btrim(display_name)) BETWEEN 1 AND 100),
  active boolean NOT NULL DEFAULT true,
  reminders_opt_in boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id),
  token_hash text NOT NULL UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  csrf_secret text NOT NULL CHECK (csrf_secret ~ '^[0-9a-f]{64}$'),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (expires_at > created_at)
);
CREATE INDEX sessions_user_idx ON sessions(user_id);
CREATE INDEX sessions_expiry_idx ON sessions(expires_at);

CREATE TABLE doctors (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL UNIQUE REFERENCES users(id),
  specialty text NOT NULL CHECK (char_length(specialty) BETWEEN 1 AND 100),
  active boolean NOT NULL DEFAULT true,
  appointment_duration_minutes integer NOT NULL DEFAULT 30 CHECK (appointment_duration_minutes BETWEEN 5 AND 240),
  public_profile jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(public_profile) = 'object'),
  schedule_revision integer NOT NULL DEFAULT 1 CHECK (schedule_revision > 0),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE clinic_settings (
  id smallint PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  name text NOT NULL,
  address text NOT NULL,
  phone text,
  timezone text NOT NULL DEFAULT 'Asia/Tehran',
  cancellation_policy text NOT NULL,
  emergency_contact_text text NOT NULL,
  opening_hours text NOT NULL,
  arrival_guidance text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE faq_entries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  question text NOT NULL,
  approved_answer text NOT NULL,
  category text NOT NULL UNIQUE,
  active boolean NOT NULL DEFAULT true,
  revision integer NOT NULL DEFAULT 1 CHECK (revision > 0)
);

CREATE TABLE availability_rules (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  doctor_id uuid NOT NULL REFERENCES doctors(id),
  local_weekday smallint NOT NULL CHECK (local_weekday BETWEEN 0 AND 6),
  local_start time(0) NOT NULL,
  local_end time(0) NOT NULL,
  active boolean NOT NULL DEFAULT true,
  CHECK (local_start < local_end AND EXTRACT(second FROM local_start) = 0 AND EXTRACT(second FROM local_end) = 0),
  CONSTRAINT doctor_weekly_no_overlap EXCLUDE USING gist (
    doctor_id WITH =,
    local_weekday WITH =,
    int4range((EXTRACT(epoch FROM local_start)/60)::int, (EXTRACT(epoch FROM local_end)/60)::int, '[)') WITH &&
  ) WHERE (active)
);
CREATE INDEX availability_rules_doctor_idx ON availability_rules(doctor_id);

CREATE TABLE conversations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  patient_id uuid NOT NULL REFERENCES users(id),
  state text NOT NULL DEFAULT 'OPEN' CHECK (state IN ('OPEN', 'ARCHIVED')),
  safety_status text NOT NULL DEFAULT 'SAFE' CHECK (safety_status IN ('SAFE', 'EMERGENCY', 'UNCERTAIN')),
  safety_version integer NOT NULL DEFAULT 0 CHECK (safety_version >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(id, patient_id)
);
CREATE INDEX conversations_owner_idx ON conversations(patient_id, updated_at DESC, id);

CREATE TABLE chat_turns (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id uuid NOT NULL REFERENCES conversations(id),
  client_message_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'PROCESSING' CHECK (status IN ('PROCESSING', 'SUCCEEDED', 'FAILED', 'ABANDONED')),
  lease_until timestamptz,
  fencing_version integer NOT NULL DEFAULT 1 CHECK (fencing_version > 0),
  request_hash text,
  response jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(conversation_id, client_message_id),
  UNIQUE(id, conversation_id)
);
CREATE INDEX chat_turns_lease_idx ON chat_turns(status, lease_until);
CREATE INDEX chat_turns_conversation_updated_idx ON chat_turns(conversation_id, updated_at DESC);
CREATE UNIQUE INDEX chat_turns_one_processing_per_conversation ON chat_turns(conversation_id) WHERE status = 'PROCESSING';

CREATE TABLE messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id uuid NOT NULL REFERENCES conversations(id),
  turn_id uuid NOT NULL,
  role text NOT NULL CHECK (role IN ('USER', 'ASSISTANT')),
  content text NOT NULL CHECK (char_length(content) BETWEEN 1 AND 8000),
  sequence integer NOT NULL CHECK (sequence > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(conversation_id, sequence),
  UNIQUE(turn_id, role),
  FOREIGN KEY(turn_id, conversation_id) REFERENCES chat_turns(id, conversation_id)
);

CREATE TABLE safety_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id uuid NOT NULL REFERENCES conversations(id),
  turn_id uuid NOT NULL,
  decision text NOT NULL CHECK (decision IN ('SAFE', 'EMERGENCY', 'UNCERTAIN')),
  category text,
  rule_version text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY(turn_id, conversation_id) REFERENCES chat_turns(id, conversation_id)
);
CREATE INDEX safety_events_conversation_idx ON safety_events(conversation_id, created_at);
CREATE INDEX safety_events_turn_idx ON safety_events(turn_id);

CREATE TABLE patient_safety_states (
  patient_id uuid PRIMARY KEY REFERENCES users(id),
  status text NOT NULL DEFAULT 'SAFE' CHECK (status IN ('SAFE', 'EMERGENCY', 'UNCERTAIN')),
  version integer NOT NULL DEFAULT 0 CHECK (version >= 0),
  active_incident_id uuid REFERENCES safety_events(id),
  active_assessments integer NOT NULL DEFAULT 0 CHECK (active_assessments >= 0),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX safety_states_incident_idx ON patient_safety_states(active_incident_id);

CREATE TABLE calendar_entries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  doctor_id uuid NOT NULL REFERENCES doctors(id),
  kind text NOT NULL CHECK (kind IN ('APPOINTMENT', 'BLOCK')),
  patient_id uuid REFERENCES users(id),
  start_at timestamptz NOT NULL,
  end_at timestamptz NOT NULL,
  status text NOT NULL DEFAULT 'CONFIRMED' CHECK (status IN ('CONFIRMED', 'CANCELED', 'COMPLETED')),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  reason text CHECK (char_length(reason) <= 160),
  conversation_id uuid,
  source_start_sequence integer,
  source_cutoff_sequence integer,
  source_revision integer NOT NULL DEFAULT 1 CHECK (source_revision > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (isfinite(start_at) AND isfinite(end_at) AND end_at > start_at),
  CHECK ((kind = 'APPOINTMENT' AND patient_id IS NOT NULL AND reason IS NULL)
    OR (kind = 'BLOCK' AND patient_id IS NULL AND conversation_id IS NULL AND status <> 'COMPLETED')),
  CHECK ((conversation_id IS NULL AND source_start_sequence IS NULL AND source_cutoff_sequence IS NULL)
    OR (conversation_id IS NOT NULL AND source_start_sequence IS NOT NULL AND source_cutoff_sequence IS NOT NULL
      AND source_start_sequence > 0 AND source_cutoff_sequence >= source_start_sequence)),
  FOREIGN KEY(conversation_id, patient_id) REFERENCES conversations(id, patient_id),
  CONSTRAINT doctor_calendar_no_overlap EXCLUDE USING gist (
    doctor_id WITH =,
    tstzrange(start_at, end_at, '[)') WITH &&
  ) WHERE (status = 'CONFIRMED')
);
CREATE INDEX calendar_doctor_start_idx ON calendar_entries(doctor_id, start_at, id);
CREATE INDEX calendar_patient_start_idx ON calendar_entries(patient_id, start_at, id);
CREATE INDEX calendar_conversation_patient_idx ON calendar_entries(conversation_id, patient_id);

CREATE TABLE action_proposals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id uuid NOT NULL,
  patient_id uuid NOT NULL REFERENCES users(id),
  kind text NOT NULL CHECK (kind IN ('BOOK','RESCHEDULE','CANCEL')),
  normalized_args jsonb NOT NULL CHECK (jsonb_typeof(normalized_args) = 'object'),
  expected_version integer CHECK (expected_version > 0),
  safety_version integer NOT NULL CHECK (safety_version >= 0),
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  result_ref uuid REFERENCES calendar_entries(id),
  status text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','CONSUMED','EXPIRED','INVALIDATED')),
  source_start_sequence integer,
  source_cutoff_sequence integer,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((source_start_sequence IS NULL AND source_cutoff_sequence IS NULL)
     OR (source_start_sequence IS NOT NULL AND source_cutoff_sequence IS NOT NULL
       AND source_start_sequence > 0 AND source_cutoff_sequence >= source_start_sequence)),
  FOREIGN KEY(conversation_id, patient_id) REFERENCES conversations(id, patient_id)
);
CREATE INDEX proposals_patient_status_idx ON action_proposals(patient_id, status);
CREATE INDEX proposals_conversation_patient_idx ON action_proposals(conversation_id, patient_id, created_at DESC);
CREATE INDEX proposals_result_idx ON action_proposals(result_ref);

CREATE TABLE appointment_summaries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  appointment_id uuid NOT NULL REFERENCES calendar_entries(id),
  source_revision integer NOT NULL CHECK (source_revision > 0),
  source_cutoff integer CHECK (source_cutoff > 0),
  structured_summary jsonb CHECK (jsonb_typeof(structured_summary) = 'object'),
  status text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','READY','FAILED')),
  model_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(appointment_id, source_revision)
);

CREATE TABLE appointment_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  appointment_id uuid NOT NULL REFERENCES calendar_entries(id),
  actor_id uuid REFERENCES users(id),
  action text NOT NULL,
  previous_schedule jsonb,
  new_schedule jsonb,
  trace_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX appointment_events_entry_idx ON appointment_events(appointment_id, created_at);
CREATE INDEX appointment_events_actor_idx ON appointment_events(actor_id);

CREATE TABLE jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  type text NOT NULL CHECK (type IN ('GENERATE_SUMMARY', 'REMINDER')),
  dedupe_key text NOT NULL UNIQUE,
  payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object'),
  run_at timestamptz NOT NULL,
  status text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','RUNNING','SUCCEEDED','RETRY','DEAD','SUPERSEDED')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  lease_until timestamptz,
  fencing_version integer NOT NULL DEFAULT 0 CHECK (fencing_version >= 0),
  last_error_code text,
  trace_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX jobs_due_idx ON jobs(status, run_at);
CREATE INDEX jobs_lease_idx ON jobs(status, lease_until);
CREATE INDEX jobs_appointment_idx ON jobs((payload->>'appointmentId'));

CREATE TABLE notification_deliveries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  appointment_id uuid NOT NULL REFERENCES calendar_entries(id),
  appointment_version integer NOT NULL CHECK (appointment_version > 0),
  scheduled_at timestamptz NOT NULL,
  channel text NOT NULL,
  provider_ref text,
  status text NOT NULL,
  dedupe_key text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX notification_delivery_entry_idx ON notification_deliveries(appointment_id, appointment_version);

CREATE TABLE idempotency_records (
  principal_id uuid NOT NULL REFERENCES users(id),
  operation text NOT NULL,
  key text NOT NULL CHECK (char_length(key) BETWEEN 1 AND 128),
  request_hash text NOT NULL,
  response jsonb,
  status integer,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(principal_id, operation, key)
);

CREATE TABLE ai_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  trace_id text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE ai_steps (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id uuid NOT NULL REFERENCES ai_runs(id),
  stage text NOT NULL,
  tool_name text,
  provider text NOT NULL,
  model_id text,
  prompt_version text NOT NULL,
  tool_schema_version text NOT NULL,
  status text NOT NULL CHECK (status IN ('SUCCEEDED', 'FAILED', 'SKIPPED')),
  attempt integer NOT NULL CHECK (attempt > 0),
  latency_ms integer NOT NULL CHECK (latency_ms >= 0),
  input_tokens integer CHECK (input_tokens >= 0),
  output_tokens integer CHECK (output_tokens >= 0),
  cached_input_tokens integer CHECK (cached_input_tokens >= 0),
  price_revision text,
  cost_usd numeric(30,18) CHECK (cost_usd >= 0),
  cost_kind text NOT NULL CHECK (cost_kind IN ('ESTIMATED', 'ACTUAL', 'UNKNOWN')),
  error_code text,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (cached_input_tokens IS NULL OR (input_tokens IS NOT NULL AND cached_input_tokens <= input_tokens)),
  CHECK ((cost_kind = 'UNKNOWN') = (cost_usd IS NULL))
);
CREATE INDEX ai_steps_run_idx ON ai_steps(run_id, created_at);

CREATE TABLE worker_heartbeats (
  worker_id uuid PRIMARY KEY,
  updated_at timestamptz NOT NULL
);
CREATE INDEX worker_heartbeats_recent_idx ON worker_heartbeats(updated_at);

CREATE TABLE summary_access_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  appointment_id uuid NOT NULL REFERENCES calendar_entries(id),
  source_revision integer NOT NULL CHECK (source_revision > 0),
  doctor_id uuid NOT NULL REFERENCES doctors(id),
  trace_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX summary_access_entry_idx ON summary_access_events(appointment_id, created_at);
CREATE INDEX summary_access_doctor_idx ON summary_access_events(doctor_id, created_at);

-- Role is an account class, not mutable profile data.
CREATE FUNCTION prevent_user_role_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.role IS DISTINCT FROM OLD.role THEN
    RAISE EXCEPTION 'user_role_immutable' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER users_immutable_role BEFORE UPDATE OF role ON users
FOR EACH ROW EXECUTE FUNCTION prevent_user_role_change();

CREATE FUNCTION assert_account_role() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE account_id uuid; account_role text;
BEGIN
  account_id := (to_jsonb(NEW)->>TG_ARGV[0])::uuid;
  IF account_id IS NULL THEN RETURN NEW; END IF;
  SELECT role INTO account_role FROM users WHERE id = account_id;
  IF account_role IS DISTINCT FROM TG_ARGV[1] THEN
    RAISE EXCEPTION 'account_role_mismatch' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER doctors_role_guard BEFORE INSERT OR UPDATE OF user_id ON doctors
FOR EACH ROW EXECUTE FUNCTION assert_account_role('user_id', 'DOCTOR');
CREATE TRIGGER conversations_role_guard BEFORE INSERT OR UPDATE OF patient_id ON conversations
FOR EACH ROW EXECUTE FUNCTION assert_account_role('patient_id', 'PATIENT');
CREATE TRIGGER patient_safety_role_guard BEFORE INSERT OR UPDATE OF patient_id ON patient_safety_states
FOR EACH ROW EXECUTE FUNCTION assert_account_role('patient_id', 'PATIENT');
CREATE TRIGGER calendar_patient_role_guard BEFORE INSERT OR UPDATE OF patient_id ON calendar_entries
FOR EACH ROW EXECUTE FUNCTION assert_account_role('patient_id', 'PATIENT');

CREATE FUNCTION guard_calendar_write() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'CONFIRMED' THEN
      RAISE EXCEPTION 'calendar_initial_status_invalid' USING ERRCODE = '23514';
    END IF;
    IF NEW.start_at <= clock_timestamp() THEN
      RAISE EXCEPTION 'calendar_start_must_be_future' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  IF (NEW.id, NEW.kind, NEW.patient_id) IS DISTINCT FROM (OLD.id, OLD.kind, OLD.patient_id) THEN
    RAISE EXCEPTION 'calendar_identity_immutable' USING ERRCODE = '23514';
  END IF;
  IF OLD.status <> 'CONFIRMED' AND
    (NEW.status, NEW.start_at, NEW.end_at, NEW.doctor_id, NEW.version, NEW.reason, NEW.conversation_id,
     NEW.source_start_sequence, NEW.source_cutoff_sequence, NEW.source_revision)
    IS DISTINCT FROM
    (OLD.status, OLD.start_at, OLD.end_at, OLD.doctor_id, OLD.version, OLD.reason, OLD.conversation_id,
     OLD.source_start_sequence, OLD.source_cutoff_sequence, OLD.source_revision) THEN
    RAISE EXCEPTION 'calendar_terminal_entry_immutable' USING ERRCODE = '23514';
  END IF;
  IF NEW.status IS DISTINCT FROM OLD.status THEN
    IF (NEW.start_at, NEW.end_at, NEW.doctor_id) IS DISTINCT FROM (OLD.start_at, OLD.end_at, OLD.doctor_id) THEN
      RAISE EXCEPTION 'calendar_status_and_interval_change' USING ERRCODE = '23514';
    END IF;
    IF NEW.status = 'COMPLETED' AND (OLD.kind <> 'APPOINTMENT' OR OLD.end_at > clock_timestamp()) THEN
      RAISE EXCEPTION 'calendar_completion_requires_ended_visit' USING ERRCODE = '23514';
    END IF;
    IF NEW.status = 'CANCELED' AND OLD.kind = 'APPOINTMENT' AND OLD.start_at <= clock_timestamp() THEN
      RAISE EXCEPTION 'calendar_cancel_requires_future_visit' USING ERRCODE = '23514';
    END IF;
  END IF;
  IF NEW.status = 'CONFIRMED' AND (NEW.start_at, NEW.end_at, NEW.doctor_id, NEW.reason)
    IS DISTINCT FROM (OLD.start_at, OLD.end_at, OLD.doctor_id, OLD.reason) THEN
    IF NEW.start_at <= clock_timestamp() OR OLD.start_at <= clock_timestamp() THEN
      RAISE EXCEPTION 'calendar_start_must_be_future' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER calendar_write_guard BEFORE INSERT OR UPDATE ON calendar_entries
FOR EACH ROW EXECUTE FUNCTION guard_calendar_write();

-- Keep schedule history even when an entry is canceled.
CREATE FUNCTION deny_calendar_delete() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'calendar_delete_not_supported' USING ERRCODE = '23514';
END;
$$;
CREATE TRIGGER calendar_retain_history BEFORE DELETE ON calendar_entries
FOR EACH ROW EXECUTE FUNCTION deny_calendar_delete();

-- Do not remove this transaction terminator when adding successive migrations.
COMMIT;

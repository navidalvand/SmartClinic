# SmartClinic architecture

SmartClinic is a single-clinic scheduling assessment. It has no authorization to run a real medical service, make diagnoses, provide medical advice, dispatch an ambulance, charge money or exchange clinical records. All supplied clinic, staff and patient records must be synthetic. This document distinguishes implemented demo boundaries from proposed future integrations.

## Current system

```text
Patient / clinician browser
      │ same-origin requests, secure session + CSRF
      ▼
Next.js role-specific UI → NestJS REST → PostgreSQL
                              │           ├─ calendar and exclusions
                              │           ├─ patient safety / proposals
                              │           └─ transactional job queue
                              └─ bounded, scoped model adapter     ▲
                                          PostgreSQL worker ─────┘
                                           ├─ pre-visit summary
                                           └─ simulated reminder
```

The API derives identity from an opaque server-side session, not a chat message or a user-supplied actor ID. Doctor and patient records have explicit ownership predicates. Calendar entries reserve half-open intervals on one shared table: the database excludes overlapping confirmed blocks/appointments and rejects attempts to write confirmed times in the past. Server-side scheduling also validates availability, version, horizon and policy. Appointment state and its follow-up work are committed in the same transaction. The doctor sees the relevant appointment summary, not the transcript.

Patient safety precedes administrative interpretation. Deterministic escalation cannot be downgraded by model output. Uncertainty or classifier failure blocks routine actions. A database-backed patient restriction gates stale and cross-chat confirmations; no patient-facing emergency reset is provided. Only a scoped user confirmation can write to the calendar. No locks are held during model calls. Operational logs contain step, status and usage metadata, not transcript text; missing cost is unknown, not zero. Model outcomes and the local fixture corpus are not clinical validation.

## Future: link a messaging identity, not a phone number

Telegram, WhatsApp and Instagram Direct would each implement a transport adapter for signed verification, normalization, provider event IDs and minimal renders. None would invent an application identity from an incoming phone number, username or display name. Channel account IDs are provider-scoped and may change or be recycled. The adapter verifies the documented platform signature or secret against the raw event, validates endpoint/app identity, compares signatures safely, deduplicates replayed IDs, then enqueues a typed receipt. Rate limits and acknowledgment deadlines are specific to each provider; reenqueued events preserve the original idempotency key and do not receive elevated permissions.

Linking begins from an authenticated web session with user consent. Generate a short-lived, high-entropy single-use credential bound to the linking session, chosen channel and verified platform sender; store only its digest. The user proves control of both ends and confirms the masked identity in the portal. Expire and consume the challenge atomically. Keep a revocable mapping from channel sender ID to principal; revalidate consent, account status and scope on each use. A changed sender needs relinking. Provide unlink and audit functions, and revoke downstream rights promptly after account changes. Do not send symptoms, summaries, credentials or calendar details over a messaging channel. Send generic reminders and portal links; require fresh web authorization and explicit confirmation for appointment mutations. Never use an emergency message to make a routine booking or imply dispatch.

## Future: phone/IVR

An ingress gateway should authenticate telephony webhooks, derive a short-lived conversation reference, and stream audio to a separately bounded voice adapter. Voice activation detection and incremental streaming transcription feed a turn segmenter. Only verified final segments reach the safety boundary and language/tool parser; interim hypotheses cannot commit state. An ordinary response can use short prerecorded acknowledgments or streaming TTS for policy-cleared text only. If the caller interrupts, cancel queued speech and the in-flight response; do not assume an interrupted confirmation was accepted. No authenticated session comes from caller ID. Protect any sensitive self-service behind a secure portal/device challenge and use a verified staff transfer for cases the assistant cannot safely handle.

Choose STT for measured telephone-band word error rates and noisy/low-confidence behavior; a small structured model for tool routing and deterministic prompts for critical states; choose TTS for intelligibility, latency and locale. Before choosing vendors, benchmark representative consented synthetic scripts and each provider's retention/regional controls. Proposed engineering budget (not measured): 250–500 ms end-of-turn detection, 300–700 ms remaining transcription, 300–900 ms classification/routing and 200–500 ms to first audio, overlapped where permissible. Bound conversational waits, provide an explicit phone-menu or staff fallback, and escalate recognized urgent evidence independently of ordinary routing. Use configured emergency directions only, and state clearly if no transfer or dispatch occurred. Recording is off by default; consent, retention, support access and jurisdiction-specific review must precede any rollout.

## Future: deposits, clinic systems and insurance

Use a hosted payment page so card details do not pass through SmartClinic. A separate payment intent records currency, deposit amount, expiry, provider reference and state. Booking and payment are eventually consistent; do not assume a redirect proves a charge. An explicit short reservation, if added, must use the same interval invariant and expire/release under lock. Deduplicate commands and verified webhook event IDs; validate amount/currency/appointment binding and reconcile provider settlements to local records. Handle late success without double booking: send to staff for reschedule/refund rather than stealing a newly occupied slot. Record refund eligibility, cancellation/no-show policy, disputes and audit trails. Never let a language model initiate charges, change refund amounts or view payment credentials.

HIS/EHR/insurance adapters would begin with a small consented scope and clear system-of-record ownership (e.g. appointment occupancy at the clinic, claims at the payer). Use versioned, reversible mapping for clinic/patient IDs, timestamps, code systems, retries and output; adopt FHIR or HL7 only when the actual vendor contract supports the relevant resources and profiles. Identity linkage and patient merges require manual reconciliation. Outbox events carry opaque references, not unneeded medical text. Inbound tasks use dedupe, version checks, retry/dead-letter queues and visible reconciliation for conflicts. Keep insurance eligibility advisory until the payer confirms it; never infer coverage or dump a full chart. Assign each external service least-privilege credentials, explicitly scoped consent, data handling and audit obligations. All four future integrations need threat modeling, vendor validation and production review before enabling them.

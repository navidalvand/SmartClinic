# SmartClinic requirement traceability

The assessment governs R01–R14; TECH adds R15 and detailed backend gates; UX adds FE-01–32. Private originals stay outside the repository. See the [backend](TEST_REPORT.md), [frontend](FRONTEND_TEST_REPORT.md) and [release](EXECUTION_STATUS.md) reports for executed outcomes. A test location below is not a pass by itself.

| ID  | Source    | Requirement                                     | Implementation                       | Evidence IDs         |
| --- | --------- | ----------------------------------------------- | ------------------------------------ | -------------------- |
| R01 | §1A       | Conversation-driven scheduling across doctors   | chat, schedule, patient UI           | E2E-01               |
| R02 | §1A       | Reschedule and cancel owned visits              | chat, schedule, appointments UI      | E2E-02–03            |
| R03 | §1A       | Ground the assistant in approved clinic facts   | clinic, chat and FAQ UI              | E2E-04               |
| R04 | §1A       | DB-level overlap and past-write guards          | migration and schedule               | DB-01–08             |
| R05 | §1B       | Clinician calendar and schedule management      | schedule and doctor UI               | E2E-05–06            |
| R06 | §1B       | Automatic visit-specific summary                | worker, summary and clinician detail | E2E-07, AI-03        |
| R07 | §1C       | Authentication outside chat and scoped records  | auth, resource queries, role layouts | SEC-01–08            |
| R08 | §1C       | Emergency escalation and medical advice refusal | safety, chat, shared UI              | SAFE-01–08           |
| R09 | §1C       | Agent traces, latency, errors and usage/cost    | telemetry, usage-report              | OBS-01–03            |
| R10 | §2.1      | Messaging extension adapter                     | channels and chat                    | EXT-01               |
| R11 | §2.2      | Mock reminders and notification interface       | notifications and worker             | EXT-02               |
| R12 | §3        | Concise future design document                  | ARCHITECTURE.md                      | DOC-01               |
| R13 | §4        | GitHub source and runnable README               | README.md and workflow               | REL-01               |
| R14 | §4        | Actual live demo or walkthrough recording       | docs/DEMO.md and delivery            | REL-02               |
| R15 | TECH §1.3 | Explicit review, durable idempotency and CI     | proposals, audit and workflow        | DB-06, FE-03, REL-01 |

## Verification catalogue

### E2E

| ID     | Acceptance case                                                            | Evidence family                         |
| ------ | -------------------------------------------------------------------------- | --------------------------------------- |
| E2E-01 | Persist one patient-confirmed visit across both roles                      | Playwright and assembled Nest/SQL tests |
| E2E-02 | Reschedule within and between doctors, retaining ID and enforcing scope    | Playwright and assembled Nest/SQL tests |
| E2E-03 | Cancel once, replay safely, release the slot                               | Playwright and assembled Nest/SQL tests |
| E2E-04 | Ground hours, location and cancellation in approved facts; handle unknowns | Playwright and assembled Nest/SQL tests |
| E2E-05 | View doctor-scoped calendar and appointment                                | Playwright and assembled Nest/SQL tests |
| E2E-06 | Versioned blocks and hours with conflict feedback                          | Playwright and assembled Nest/SQL tests |
| E2E-07 | Automatic appointment-scoped pre-visit summary                             | Playwright and assembled Nest/SQL tests |

### DB

| ID    | Acceptance case                                               | Evidence family                    |
| ----- | ------------------------------------------------------------- | ---------------------------------- |
| DB-01 | Twenty independent writes contend for one slot                | schedule and PostgreSQL test files |
| DB-02 | Reject raw SQL overlap                                        | schedule and PostgreSQL test files |
| DB-03 | Allow valid adjacency, independent doctors and canceled reuse | schedule and PostgreSQL test files |
| DB-04 | Reject raw and service past writes                            | schedule and PostgreSQL test files |
| DB-05 | Serialize blocks and rules against booking                    | schedule and PostgreSQL test files |
| DB-06 | Preserve original on failure; version and idempotency         | schedule and PostgreSQL test files |
| DB-07 | Convert timezone, midnight, DST and horizon correctly         | schedule and PostgreSQL test files |
| DB-08 | Bound reversed cross-doctor moves                             | schedule and PostgreSQL test files |

### SEC

| ID     | Acceptance case                                      | Evidence family                                 |
| ------ | ---------------------------------------------------- | ----------------------------------------------- |
| SEC-01 | Scope patient visits, conversations and proposals    | auth, assembled API, clinic-agent and web tests |
| SEC-02 | Scope doctor calendar, summaries and reassignment    | auth, assembled API, clinic-agent and web tests |
| SEC-03 | Patient-only registration and trusted role           | auth, assembled API, clinic-agent and web tests |
| SEC-04 | Revoke and expire sessions; validate CSRF and Origin | auth, assembled API, clinic-agent and web tests |
| SEC-05 | Strict and nonreflecting request validation          | auth, assembled API, clinic-agent and web tests |
| SEC-06 | Untrusted prompt and strict tool boundaries          | auth, assembled API, clinic-agent and web tests |
| SEC-07 | Minimize DTOs and sanitized operational outputs      | auth, assembled API, clinic-agent and web tests |
| SEC-08 | Clear private UI state on account switch             | auth, assembled API, clinic-agent and web tests |

### SAFE

| ID      | Acceptance case                                       | Evidence family                                 |
| ------- | ----------------------------------------------------- | ----------------------------------------------- |
| SAFE-01 | Immediate fixed referral for explicit danger          | safety eval, chat integration and browser tests |
| SAFE-02 | No stale confirmation after a danger message          | safety eval, chat integration and browser tests |
| SAFE-03 | Patient restriction spans multiple chats              | safety eval, chat integration and browser tests |
| SAFE-04 | Deterministic escalation wins despite outage          | safety eval, chat integration and browser tests |
| SAFE-05 | Uncertainty is fail-closed                            | safety eval, chat integration and browser tests |
| SAFE-06 | No diagnosis, treatment or dosage advice              | safety eval, chat integration and browser tests |
| SAFE-07 | Prevent commit during an active safety assessment     | safety eval, chat integration and browser tests |
| SAFE-08 | Evaluate negation/history without medical reassurance | safety eval, chat integration and browser tests |

### AI

| ID    | Acceptance case                                            | Evidence family                                                      |
| ----- | ---------------------------------------------------------- | -------------------------------------------------------------------- |
| AI-01 | Ordinary intent and valid tool routing                     | synthetic evals and provider integration; live provider not verified |
| AI-02 | Escalate labeled dangerous fixtures without routine writes | synthetic evals and provider integration; live provider not verified |
| AI-03 | Ground structured summaries in source evidence             | synthetic evals and provider integration; live provider not verified |
| AI-04 | No unauthorized or hallucinated writes                     | synthetic evals and provider integration; live provider not verified |
| AI-05 | Use verified facts only                                    | synthetic evals and provider integration; live provider not verified |

### OBS

| ID     | Acceptance case                             | Evidence family                   |
| ------ | ------------------------------------------- | --------------------------------- |
| OBS-01 | Trace, timings, usage and exact cost        | worker/telemetry and agent suites |
| OBS-02 | Unknown costs are not zero; sanitize errors | worker/telemetry and agent suites |
| OBS-03 | Bound request, tool and provider usage      | worker/telemetry and agent suites |

### EXT

| ID     | Acceptance case                                      | Evidence family                              |
| ------ | ---------------------------------------------------- | -------------------------------------------- |
| EXT-01 | Normalized, authenticated adapter uses shared engine | worker jobs/channel and restart verification |
| EXT-02 | Mock reminder is current, versioned and deduplicated | worker jobs/channel and restart verification |
| EXT-03 | Recover job lease and discard stale outputs          | worker jobs/channel and restart verification |

### REL

| ID     | Acceptance case                       | Evidence family                                |
| ------ | ------------------------------------- | ---------------------------------------------- |
| REL-01 | Clean remote clone and verified setup | release ledger, CI and delivered demo evidence |
| REL-02 | Actual live demo or recording         | release ledger, CI and delivered demo evidence |

### DOC

| ID     | Acceptance case                                                 | Evidence family |
| ------ | --------------------------------------------------------------- | --------------- |
| DOC-01 | Standalone architecture covering four future integration topics | ARCHITECTURE.md |

### FE

| ID    | Acceptance case                                         | Evidence family                          |
| ----- | ------------------------------------------------------- | ---------------------------------------- |
| FE-01 | Role-correct patient registration and login             | web unit, Playwright and frontend report |
| FE-02 | Role-correct clinician login                            | web unit, Playwright and frontend report |
| FE-03 | Review and commit an actual slot                        | web unit, Playwright and frontend report |
| FE-04 | One shared-slot winner; conflict does not claim success | web unit, Playwright and frontend report |
| FE-05 | Rescheduling conflict preserves original                | web unit, Playwright and frontend report |
| FE-06 | Confirm then cancel                                     | web unit, Playwright and frontend report |
| FE-07 | Grounded clinic facts                                   | web unit, Playwright and frontend report |
| FE-08 | Urgent referral with routine actions hidden             | web unit, Playwright and frontend report |
| FE-09 | Old action cannot bypass cross-tab safety               | web unit, Playwright and frontend report |
| FE-10 | Uncertainty blocks routine action                       | web unit, Playwright and frontend report |
| FE-11 | Recover safely from model timeout                       | web unit, Playwright and frontend report |
| FE-12 | Reconcile unknown result with original action/key       | web unit, Playwright and frontend report |
| FE-13 | Expire and invalidate a stale card                      | web unit, Playwright and frontend report |
| FE-14 | Scoped appointment list and details                     | web unit, Playwright and frontend report |
| FE-15 | Clinician day/week/agenda views                         | web unit, Playwright and frontend report |
| FE-16 | Versioned block create/edit/delete                      | web unit, Playwright and frontend report |
| FE-17 | Preserve existing appointment during block conflict     | web unit, Playwright and frontend report |
| FE-18 | Save versioned hours and recover from conflicts         | web unit, Playwright and frontend report |
| FE-19 | Summary ready/pending/failed, disclosure                | web unit, Playwright and frontend report |
| FE-20 | Clinician completion only after time and scope checks   | web unit, Playwright and frontend report |
| FE-21 | Patient/doctor role and direct-route isolation          | web unit, Playwright and frontend report |
| FE-22 | No private cache on logout/identity switch              | web unit, Playwright and frontend report |
| FE-23 | Narrow chat, focused composer and no overflow           | web unit, Playwright and frontend report |
| FE-24 | Keyboard-only critical workflows                        | web unit, Playwright and frontend report |
| FE-25 | Labels, announcements and focus restoration             | web unit, Playwright and frontend report |
| FE-26 | Reduced motion correctness                              | web unit, Playwright and frontend report |
| FE-27 | Consistent instant across timezones/DST                 | web unit, Playwright and frontend report |
| FE-28 | Readable narrow layouts and long labels                 | web unit, Playwright and frontend report |
| FE-29 | Reject unknown UI action payloads and XSS               | web unit, Playwright and frontend report |
| FE-30 | No offline write or false success                       | web unit, Playwright and frontend report |
| FE-31 | Measured frontend bundles and timings                   | web unit, Playwright and frontend report |
| FE-32 | Boot exact demo from a clean install                    | web unit, Playwright and frontend report |

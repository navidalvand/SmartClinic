# 0001 — Transactional calendar, patient safety and provider isolation

- **Context:** The language model interprets messages but cannot authorize a user, commit an appointment, validate a conflicting interval or certify clinical safety.
- **Alternatives:** Application checks only (race-prone); database time slots only (inflexible intervals); public LLM tool writes (unsafe); separate services and external queue (unnecessary for assessment).
- **Decision:** One modular API, Postgres GiST exclusion and a temporal trigger, transaction-level ordered locking, scoped explicit confirmation, patient-wide safety fence, and an in-transaction durable worker queue. Use Prisma Migrate for audited raw SQL and explicit parameterized `pg` transactions for row lock ordering, exclusion errors and job leases. Do not perform network calls in transactions.
- **Decision:** Minimize provider context, accept only bounded typed output, avoid exposing raw model text, use deterministic emergency/writes, log only safe metadata. Mock provider is visible and separately evaluated.
- **Consequences:** No treatment advice or identity by text; safety over availability if the classifier or DB is unavailable. Requests may need a refresh after a conflict. Postgres is required.
- **Revisit:** Production clinical review, audited account linking, large cross-clinic scale or proven Postgres limits. No production rollout or health-law claims based on this ADR.

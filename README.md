# SmartClinic

An AI-assisted scheduling demo for a **synthetic** clinic. Patients use one assistant to find a doctor, review a slot, book, move or cancel their own visit, and read approved clinic facts. Clinicians use their own calendar, time blocks, hours and appointment-scoped pre-visit summaries. This is an engineering assessment, **not for patient care**. Do not enter real names, symptoms, credentials or medical records.

Read [architecture](ARCHITECTURE.md), [execution status](docs/EXECUTION_STATUS.md), and the [requirement matrix](docs/REQUIREMENTS_TRACEABILITY.md) for what is implemented versus what has actually passed.

## Run locally

Requires Node **24.24.0**, pnpm **11.25.0** and a disposable PostgreSQL **17** database with permission to install `btree_gist` for migrations. Use a scoped Postgres role, never a shared production DB. This demo binds web/API to local loopback by default.

```sh
corepack enable
corepack prepare pnpm@11.25.0 --activate
pnpm install --frozen-lockfile

# Set DATABASE_URL privately, e.g. by sourcing a chmod 600 local .env.
# The placeholder in .env.example is not a working password.
export APP_ORIGIN=http://localhost:3000 API_ORIGIN=http://127.0.0.1:4100
export AI_PROVIDER=mock NOTIFICATION_PROVIDER=logging NEXT_TELEMETRY_DISABLED=1
pnpm db:validate
pnpm db:migrate

# Provide five distinct synthetic passwords of at least 12 chars as environment
# variables: DEMO_PATIENT_PASSWORD, DEMO_PATIENT_PASSWORD_2, DEMO_DOCTOR_PASSWORD_1/_2/_3. Never commit them.
DEMO_SEED_ENABLED=true pnpm db:seed
```

In separate terminals inheriting the same environment, run:

```sh
pnpm dev:api       # 127.0.0.1:4100
pnpm dev:worker    # summary and test-only reminder jobs
pnpm dev:web       # http://localhost:3000
```

Sign in with `patient@example.test`, `casey@example.test` or one of `maya.ellis@example.test`, `noah.lane@example.test`, and `lina.park@example.test` using your corresponding ephemeral seed password. Public registration creates **patients only**. Make a separate synthetic patient for emergency demonstrations, because a patient restriction is not cleared by new chats. If the worker is down, booked appointments persist but summaries remain pending; restart the worker and check readiness.

```sh
curl -fsS http://127.0.0.1:4100/api/v1/health/live
curl -fsS http://127.0.0.1:4100/api/v1/health/ready
curl -fsS http://127.0.0.1:4100/api/v1/openapi.json
```

Readiness requires a migrated database and a live worker, and is restricted to direct local calls by default. In secure deployments, supply a strong internal readiness token and send it as a bearer token over a private probe. The public web should never expose the API's listening port or PostgreSQL. `compose.yaml` describes a local container topology: supply a strong temporary `POSTGRES_PASSWORD` and matching URL with host `db`; run `docker compose up --build`. Supply the same five locally exported synthetic passwords via `docker compose run --rm -e DEMO_SEED_ENABLED=true -e DEMO_PATIENT_PASSWORD -e DEMO_PATIENT_PASSWORD_2 -e DEMO_DOCTOR_PASSWORD_1 -e DEMO_DOCTOR_PASSWORD_2 -e DEMO_DOCTOR_PASSWORD_3 api node apps/api/dist/apps/api/src/seed.js`. Container verification status is listed in the execution report.

## Model and privacy controls

- **Mock mode** is deterministic and has no network/model spend. It stands in for interpretation and a synthetic pre-visit summary, not the database, authorization, safety latch, or calendar. Results are not evidence of live model performance.
- **OpenAI mode** is an explicit opt-in. Set `AI_PROVIDER=openai` and privately inject `AI_API_KEY`, `AI_CHAT_MODEL`, `AI_SAFETY_MODEL`, and `AI_SUMMARY_MODEL` for approved model snapshots. Model identifiers and pricing are deployment inputs, not coding-agent names. An example configuration and rate sheet are documented in [config/openai-prices.2026-12-13.json](config/openai-prices.2026-12-13.json); account access was not verified. Do not run real provider tests without authorization to use that key and budget. Use only synthetic text. A configured model's syntactic validity does not prove account access or suitability.
- Dates are stored as instants and shown in the configured clinic IANA timezone; the demo defaults to `Asia/Tehran`. Calendar options are not reservations. Binding confirmation is visible only after a committed server response.
- High-risk input receives an immediate non-diagnostic referral; uncertain classification blocks routine booking. SmartClinic does not assess medical safety or dispatch services. No messaging, payment, IVR or EHR integration is live. Reminder delivery is mock only.
- Private application responses are uncached, and stored sessions can be revoked. Production configuration requires HTTPS and secure cookies. Even with those settings, this demo is not approved to accept real records.

## Verify

```sh
pnpm format:check && pnpm lint && pnpm typecheck
pnpm test
# TEST_DATABASE_URL must point to a dedicated disposable, migrated PostgreSQL instance.
pnpm test:integration
pnpm build
pnpm exec playwright install chromium
# Run API, worker and web with synthetic seeded records before this command.
pnpm test:e2e
```

For help reproducing the user journeys see [demo steps](docs/DEMO.md). See the [backend test report](docs/TEST_REPORT.md) and [frontend test report](docs/FRONTEND_TEST_REPORT.md) for results, failure cases and limitations. A passing test double or a script is not a live-provider verification or demo recording.

## Free hosted assessment demo

The [Render Blueprint](render.yaml) builds from GitHub and provisions a free web service
and a private PostgreSQL 17 database in the same region. The web service runs Next.js,
a loopback-only NestJS API, and the PostgreSQL worker. Startup migrates the database,
seeds the disposable synthetic clinic, and checks private readiness before starting Next.js.
The hosted demo always uses the deterministic mock model and logging-only reminders.

Render generates distinct passwords for the five fixture accounts. Retrieve them
privately from the web service's Environment tab. Keep the fixture credentials out of
source control and share only with authorized reviewers. Run the app with synthetic data only.

The free web service can sleep after inactivity, including its worker, and the free
database expires after 30 days. The hosted demo is intended for short assessment reviews.

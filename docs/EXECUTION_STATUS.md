# Implementation and release ledger

Current release status: **INCOMPLETE / NOT READY**. This branch is a synthetic-only implementation candidate, not an authorized patient-facing service. Verification results and open items belong in this document, the test reports and the linked CI run.

| Phase | Implementation area                                                     | Evidence boundary                                                                               |
| ----- | ----------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| P01   | Workspace, pinned dependencies, configuration, CI, transport and health | Local install/migrations begun; cross-stack evidence pending                                    |
| P02   | Postgres schemas, seeded roles, sessions, access controls               | Real migration validation and repeat migration observed; remaining integration evidence pending |
| P03   | Schedule rules, exclusion, authoritative writes, audit                  | Dedicated DB and integrated tests required                                                      |
| P04   | Patient and clinician views, responsive primitives                      | Browser evidence required                                                                       |
| P05   | Grounded tool-based administrative interpretation                       | Transport implemented; live model requires an authorized key                                    |
| P06   | Fail-closed patient safety and reviewed proposals                       | Gate depends on race/fail-closed regression results                                             |
| P07   | Scoped durable summary generation                                       | Real job and UI evidence required                                                               |
| P08   | Adapters, mock reminders, telemetry                                     | Real DB job and sanitized ledger tests required                                                 |
| P09   | Independent code, DB and browser review                                 | No blanket pass until defects and gates are reviewed                                            |
| P10   | Source, runbook, architecture and demo                                  | Walkthrough recording, final remote CI and provider status recorded separately                  |

The four exact owner-supplied documents were acquired and hashed outside the public tree. The public GitHub repository was empty before initialization. Six actual specialist workstreams were launched with the host's supported **GPT 6.2 Sol / max** configuration, separate from the application's model/provider IDs. No OpenAI runtime credential was present in the environment. No deployment, cost authorization, production use or live doctor access was assumed.

## Resume

Check committed files and current test reports first. Run the frozen install, validate/apply migration in a new real Postgres database, seed synthetic accounts, and boot API, worker and web. Reproduce failures using the commands in README. Do not retry a live provider without an authorized secret/budget; provide it via a private deployment secret, not source or chat. Do not tag an MVP release until G01–G10 are evidenced.

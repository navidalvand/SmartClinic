# Frontend verification

Independent visual and browser checks used Google Chrome for Testing 160.0.8195.19, production Next.js, a real Nest/PostgreSQL/worker stack and synthetic model mode. There was no substitute backend or fake appointment receipt in the checked functional flows.

## Observed

- A patient used the actual composer, chose a clinician and slot via keyboard, reviewed an uncommitted option, confirmed and saw a receipt supported by exactly one persisted appointment. Proof captures included sign-in, patient choice/review/receipt and urgent referral.
- At 390 px, an urgent report showed a single accessible referral. There was no routine confirmation or composer, and the copy did not claim dispatch.
- The clinician week grid and narrow agenda rendered; block creation/edit/removal, weekly rule save/discard, appointment-overlap rejection, scoped pre-visit summary access, completion precondition and focus restoration were exercised against the real API. An unassigned clinician could not read the visit.
- The independent visual pass checked 320, 390, 768, 1024 and 1440 widths; the composer remained visible in the simulated 320×560 viewport, and Escape returned focus from the block dialog to its trigger.
- An early automated axe audit found a serious visible/accessibility name mismatch on two shared links (visible `SmartClinic`, accessibility label `Smart Clinic home`). The labels were corrected to preserve the visible name. Do not count the earlier axe run as green; rerun the six shared states on the corrected build.
- The manual reviewer checked rendered desktop/mobile states and keyboard actions. There has been no representative user study, physical mobile keyboard matrix, or manual screen-reader certification.

## Performance evidence boundary

Three fresh login contexts in the lab reported LCP 3.284, 2.172, and 0.536 seconds, with observed CLS 0 and approximately 202 KiB compressed initial scripts. Other lab measurements were invalidated by shared-host registration/navigation timeouts, so no p75, field INP, or complete FE-31 pass is claimed. Re-run under repeatable low-contention hardware with separate route sampling. A first browser run that times out on cold Next compilation is not a pass and should not be confused with a transaction outcome.

## Reproduce

Run a seeded synthetic local stack and `pnpm test:e2e`. `tests/e2e/workflows.spec.ts` covers integrated scheduling and `tests/e2e/patient-recovery.spec.ts` checks defensive patient flows. Some recovery-focused tests deliberately intercept one transport response while keeping the real underlying backend. No raw Playwright error contexts or disposable password fields are published.

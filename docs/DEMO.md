# Synthetic reviewer walkthrough

A captioned, 2-minute 41-second recording of the actual synthetic browser application was produced and delivered privately to the project owner. The recording uses deterministic demo AI on a real Next/Nest/PostgreSQL stack, not a live model. Use accounts provisioned per README, not real patient data. Set the UI to daylight and keep password entry, secrets and private environment details out of any recording.

1. Sign in as the patient. Open the assistant, view the safety/privacy notice and ask for the clinic's configured hours. Check the reply against the public facts.
2. Ask for an appointment, compare doctors and displayed local times, choose a slot, read the review card, and confirm. Check the receipt and same record in Appointments.
3. Reschedule through a new proposal and verify the same record moved. Cancel explicitly and check the new status. Book a separate visit for the doctor segment.
4. Sign in as the assigned clinician. Switch calendar views, inspect a booked visit and its generated summary, then add a non-overlapping block. Try an overlapping block; it must fail rather than removing the appointment.
5. Sign in as a different synthetic patient. Obtain a tentative option, then report a synthetic high-risk scenario. Show the referral and no routine booking action. A stale proposal must not confirm in another tab/conversation.
6. Show readiness and sanitized trace/usage information in an operator terminal. Explain that deterministic mode uses fixtures, reminders are not sent, and no medical advice or dispatch is provided.

## Recording evidence

- `SmartClinic_Walkthrough.mp4`: H.264, 1280×800, 161.28 seconds, 3,555,366 bytes. SHA-256 `4342f0a6f9bfb365d8d6ba7dcef44f94ef9dc61f8697b995a8d6ca6a6b086363`.
- Chapters: patient registration, approved FAQ and persisted booking (0:00); clinician calendar, block conflict, saved block and scoped summary (0:51); reschedule and cancel (1:40); emergency referral and stale-action rejection (2:13).
- The capture is from the synthetic walkthrough stack. The separate [hosted browser suite](https://github.com/navidalvand/SmartClinic/actions/runs/49135687267) verifies the application pin c2f5240 with the final accessibility and responsive shell fixes.
- Repeat on a disposable mock-mode stack with the README prerequisites: `pnpm exec playwright install chromium` and `pnpm demo:record`; combine the four resulting WebM files using FFmpeg if MP4 is needed. The recorder refuses a non-local or non-demo session. It does not record real users or launch a public service.

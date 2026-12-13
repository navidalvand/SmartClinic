# Synthetic reviewer walkthrough

This script is not a recording and does not satisfy the demo gate by itself. Use accounts provisioned per README, not real patient data. Set the UI to daylight and keep password entry, secrets and private environment details out of any recording.

1. Sign in as the patient. Open the assistant, view the safety/privacy notice and ask for the clinic's configured hours. Check the reply against the public facts.
2. Ask for an appointment, compare doctors and displayed local times, choose a slot, read the review card, and confirm. Check the receipt and same record in Appointments.
3. Reschedule through a new proposal and verify the same record moved. Cancel explicitly and check the new status. Book a separate visit for the doctor segment.
4. Sign in as the assigned clinician. Switch calendar views, inspect a booked visit and its generated summary, then add a non-overlapping block. Try an overlapping block; it must fail rather than removing the appointment.
5. Sign in as a different synthetic patient. Obtain a tentative option, then report a synthetic high-risk scenario. Show the referral and no routine booking action. A stale proposal must not confirm in another tab/conversation.
6. Show readiness and sanitized trace/usage information in an operator terminal. Explain that deterministic mode uses fixtures, reminders are not sent, and no medical advice or dispatch is provided.

The release must include a working synthetic-only demo URL or actual recorded evidence. Check the execution status for verified artifacts and remaining gates.

import { z } from "zod";
export const contractVersion = "1.0.0";
export const apiPrefix = "/api/v1";
export const uuid = z.uuid();
export const utc = z.iso.datetime();
export const role = z.enum(["PATIENT", "DOCTOR"]);
export const decision = z.enum(["SAFE", "UNCERTAIN", "EMERGENCY"]);
export const proposalKind = z.enum(["BOOK", "RESCHEDULE", "CANCEL"]);
export const slot = z.object({
  doctorId: uuid,
  doctorName: z.string(),
  startAt: utc,
  endAt: utc,
  timezone: z.string(),
  optionId: uuid,
});
export const clinicalNotice =
  "This assistant handles scheduling and clinic information. It does not give medical advice.";
export const errorEnvelope = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    requestId: uuid,
    details: z.record(z.string(), z.unknown()).optional(),
  }),
});
export type SafetyDecision = z.infer<typeof decision>;
export type Role = z.infer<typeof role>;

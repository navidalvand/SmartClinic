import { z } from "zod";

const timestamp = z.string().datetime({ offset: true });
const weeklyTime = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/);
const weeklyEnd = z.union([weeklyTime, z.literal("24:00")]);
const timezone = z
  .string()
  .min(1)
  .max(64)
  .refine((value) => {
    try {
      Intl.DateTimeFormat("en", { timeZone: value });
      return true;
    } catch {
      return false;
    }
  });
const status = z.enum(["CONFIRMED", "COMPLETED", "CANCELED"]);
const visitStatus = z.enum(["PENDING", "READY", "FAILED", "UNAVAILABLE"]);
const baseEvent = z.object({
  id: z.string().uuid(),
  doctorId: z.string().uuid(),
  startAt: timestamp,
  endAt: timestamp,
  status,
  version: z.number().int().positive(),
  patientName: z.string().nullish(),
  reason: z.string().nullish(),
  kind: z.enum(["APPOINTMENT", "BLOCK"]),
});

export const calendarEventSchema = baseEvent.refine(
  (value) => Date.parse(value.endAt) > Date.parse(value.startAt),
);
export type CalendarEvent = z.infer<typeof calendarEventSchema>;
export const calendarSchema = z.object({
  timezone,
  events: z.array(calendarEventSchema),
});

export const weeklyRuleSchema = z.object({
  localWeekday: z.number().int().min(0).max(6),
  localStart: weeklyTime,
  localEnd: weeklyEnd,
});
export const weeklyRulesSchema = z.object({
  rules: z.array(weeklyRuleSchema),
  revision: z.number().int().positive(),
  timezone,
  appointmentDurationMinutes: z.number().int().positive(),
  slotIncrementMinutes: z.number().int().positive(),
});

export type WeeklyRule = z.infer<typeof weeklyRuleSchema>;
export type WeeklyRules = z.infer<typeof weeklyRulesSchema>;

export const appointmentSchema = z.object({
  id: z.string().uuid(),
  doctorId: z.string().uuid(),
  doctorName: z.string(),
  specialty: z.string().nullish(),
  patientName: z.string().nullish(),
  startAt: timestamp,
  endAt: timestamp,
  timezone,
  status,
  version: z.number().int().positive(),
  summaryStatus: visitStatus,
  canComplete: z.boolean(),
});
export type DoctorAppointment = z.infer<typeof appointmentSchema>;

export const scopeSchema = z.enum(["BOOKING_CONVERSATION", "NO_BOOKING_CONVERSATION"]);
const summaryMode = z.enum(["openai", "mock", "deterministic"]);
const facts = z.array(z.string().max(800)).max(30);
const summaryData = z.object({
  reasonForVisit: z.string().max(800),
  reportedSymptoms: facts,
  reportedOnsetOrDuration: z.string().max(800),
  reportedConcerns: facts,
  patientProvidedContext: facts,
  questionsForDoctor: facts,
  missingInformation: facts,
  disclaimer: z.string().max(800),
});
const baseSummary = z.object({
  sourceRevision: z.number().int().positive(),
  sourceScope: scopeSchema,
});
export const summarySchema = z.discriminatedUnion("status", [
  baseSummary.extend({
    status: z.literal("READY"),
    generatedAt: timestamp,
    mode: summaryMode,
    summary: summaryData,
  }),
  baseSummary.extend({
    status: z.enum(["PENDING", "FAILED"]),
    generatedAt: timestamp.nullish(),
    mode: summaryMode.nullish(),
    summary: z.null().optional(),
  }),
]);
export type DoctorSummary = z.infer<typeof summarySchema>;

export const conflictDetailsSchema = z.object({
  conflicts: z.array(z.object({ startAt: timestamp, endAt: timestamp })).max(100),
});

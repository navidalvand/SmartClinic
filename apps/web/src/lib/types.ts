import { z } from "zod";

export const uuidSchema = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
export const timestampSchema = z.string().datetime({ offset: true });
export const timezoneSchema = z
  .string()
  .max(80)
  .refine((value) => {
    try {
      new Intl.DateTimeFormat("en", { timeZone: value });
      return true;
    } catch {
      return false;
    }
  });
export const actorSchema = z
  .object({
    userId: uuidSchema,
    role: z.enum(["PATIENT", "DOCTOR"]),
    doctorId: uuidSchema.optional(),
    displayName: z.string().min(1).max(170),
  })
  .refine((value) => value.role !== "DOCTOR" || value.doctorId !== undefined);

export type Actor = z.infer<typeof actorSchema>;
export type Role = Actor["role"];

export function homePath(role: Role): "/patient/chat" | "/doctor/calendar" {
  return role === "DOCTOR" ? "/doctor/calendar" : "/patient/chat";
}

export const appointmentSchema = z.object({
  id: uuidSchema,
  doctorId: uuidSchema,
  doctorName: z.string().max(160),
  specialty: z.string().max(180).nullable().optional(),
  startAt: timestampSchema,
  endAt: timestampSchema,
  timezone: timezoneSchema,
  status: z.enum(["CONFIRMED", "CANCELED", "COMPLETED"]),
  version: z.number().int().positive(),
  canModify: z.boolean().optional(),
});
export type Appointment = z.infer<typeof appointmentSchema>;

export const clinicSchema = z.object({
  name: z.string().min(1).max(180),
  address: z.string().max(600).nullable().optional(),
  phone: z.string().max(64).nullable().optional(),
  timezone: timezoneSchema,
  openingHours: z.string().max(900).nullable().optional(),
  cancellationPolicy: z.string().max(900).nullable().optional(),
  arrivalGuidance: z.string().max(900).nullable().optional(),
  emergencyContactText: z.string().max(1200).nullable().optional(),
});
export type Clinic = z.infer<typeof clinicSchema>;

export function intervalText(
  start: string,
  end: string,
  zone: string,
): { date: string; time: string; zone: string } {
  const date = new Intl.DateTimeFormat("en-GB", {
    timeZone: zone,
    weekday: "short",
    day: "numeric",
    month: "short",
    year: "numeric",
  });
  const hour = new Intl.DateTimeFormat("en-GB", {
    timeZone: zone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  const offset = new Intl.DateTimeFormat("en", { timeZone: zone, timeZoneName: "shortOffset" });
  const startValue = new Date(start);
  const endValue = new Date(end);
  const startDay = date.format(startValue);
  const endDay = date.format(endValue);
  const startOffset = offset.formatToParts(startValue).find((part) => part.type === "timeZoneName")?.value;
  const endOffset = offset.formatToParts(endValue).find((part) => part.type === "timeZoneName")?.value;
  return {
    date: startDay === endDay ? startDay : `${startDay} to ${endDay}`,
    time: `${hour.format(startValue)}${startOffset !== endOffset && startOffset ? " " + startOffset : ""}–${hour.format(endValue)}${startOffset !== endOffset && endOffset ? " " + endOffset : ""}`,
    zone: startOffset ? `${zone} (${startOffset})` : zone,
  };
}

export function telephoneHref(phone: string | null | undefined): string | undefined {
  if (!phone || !/^[+\d][\d()+\s.-]{4,30}$/.test(phone)) return undefined;
  const cleaned = phone.replace(/[^+\d]/g, "");
  return /^\+?\d{5,20}$/.test(cleaned) ? `tel:${cleaned}` : undefined;
}

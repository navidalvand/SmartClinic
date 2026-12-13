import { z } from "zod";
import { decision, proposalKind } from "@smartclinic/contracts";
import { appointmentSchema, timestampSchema, timezoneSchema, uuidSchema } from "../../lib/types";

const safetySchema = z.object({ decision, text: z.string().max(2000).optional() });
const mode = z.enum(["mock", "openai"]);
const text = z.string().max(8_000);
const range = z.object({
  doctorName: z.string().min(1).max(170),
  startAt: timestampSchema,
  endAt: timestampSchema,
  timezone: timezoneSchema,
});
export const actionKindSchema = proposalKind;
export type ActionKind = z.infer<typeof actionKindSchema>;

const option = uuidSchema;
const slotSchema = range.extend({ optionId: option, doctorId: uuidSchema });
export const actionStatusSchema = z.object({
  status: z.enum(["PENDING", "CONSUMED", "EXPIRED", "INVALIDATED", "DISMISSED"]),
  appointment: appointmentSchema.nullish(),
  kind: actionKindSchema.optional(),
});
const proposalSchema = range.extend({
  type: z.literal("CONFIRM_ACTION"),
  actionId: uuidSchema,
  kind: actionKindSchema,
  expiresAt: timestampSchema,
  previous: range.optional(),
});

export const uiSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("TEXT") }),
  z.object({
    type: z.literal("DOCTOR_OPTIONS"),
    doctors: z
      .array(
        z.object({
          id: uuidSchema,
          optionId: option,
          name: z.string().max(170),
          specialty: z.string().max(170),
        }),
      )
      .max(30),
  }),
  z.object({ type: z.literal("SLOT_OPTIONS"), slots: z.array(slotSchema).max(50) }),
  z.object({
    type: z.literal("APPOINTMENT_OPTIONS"),
    appointments: z
      .array(
        range.extend({
          id: uuidSchema,
          optionId: option.optional(),
          status: z.enum(["CONFIRMED", "COMPLETED", "CANCELED"]).optional(),
        }),
      )
      .max(45),
  }),
  proposalSchema,
  z.object({
    type: z.literal("EMERGENCY_REFERRAL"),
    referral: z.object({ text: z.string().max(2000) }).optional(),
  }),
  z.object({
    type: z.literal("SAFETY_FALLBACK"),
    referral: z.object({ text: z.string().max(2000) }).optional(),
  }),
  z.object({ type: z.literal("RECEIPT"), appointment: appointmentSchema, kind: actionKindSchema }),
]);
export type Ui = z.infer<typeof uiSchema>;
export type Proposal = z.infer<typeof proposalSchema>;
export type Safety = z.infer<typeof safetySchema>["decision"];

export const conversationsSchema = z.object({
  conversations: z
    .array(z.object({ id: uuidSchema, updatedAt: timestampSchema, createdAt: timestampSchema }))
    .max(500),
  safety: safetySchema,
  providerMode: mode,
});
export const newConversationSchema = z.object({ id: uuidSchema, safety: safetySchema });
export const messagesSchema = z.object({
  messages: z
    .array(
      z.object({
        id: uuidSchema,
        role: z.enum(["USER", "ASSISTANT"]),
        text,
        sequence: z.number().int().nonnegative(),
        createdAt: timestampSchema,
        clientMessageId: uuidSchema.nullish(),
        ui: z.unknown().optional(),
      }),
    )
    .max(500),
  safety: safetySchema,
  providerMode: mode,
  latestAction: actionStatusSchema.extend({ id: uuidSchema }).nullish(),
});
export const turnSchema = z.object({
  turnId: uuidSchema,
  safety: safetySchema,
  assistant: z.object({ text }),
  ui: z.unknown(),
});
export const confirmSchema = z.object({ appointment: appointmentSchema });
export const dismissSchema = z.object({ dismissed: z.literal(true) });
export const appointmentListSchema = z.object({
  appointments: z.array(appointmentSchema).max(200),
  nextCursor: z.string().max(400).nullable().optional(),
});
export const faqSchema = z.object({
  faqs: z
    .array(
      z.object({
        id: uuidSchema,
        question: z.string().max(300),
        answer: z.string().max(1600),
        category: z.string().max(100),
        revision: z.number().int().positive(),
      }),
    )
    .max(100),
});

export function readUi(candidate: unknown): Ui | null {
  if (candidate == null) return { type: "TEXT" };
  const parsed = uiSchema.safeParse(candidate);
  return parsed.success ? parsed.data : null;
}

export const referrals = Object.freeze({
  EMERGENCY:
    "Your symptoms may require urgent medical attention. Please contact local emergency services now or seek immediate emergency medical care. Do not wait for a clinic appointment. The app does not contact emergency services.",
  UNCERTAIN:
    "The assistant cannot safely continue routine scheduling right now. Contact the clinic for help. If you think you may have a medical emergency, contact local emergency services now.",
});

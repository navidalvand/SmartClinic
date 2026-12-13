import type { Request } from "express";
import { z } from "zod";
import { requireActor, type Actor } from "./auth";
import { ApiError, requestId } from "./http";

const channelName = z.enum(["web", "telegram", "whatsapp", "instagram"]);
const patient = z
  .object({
    userId: z.string().uuid(),
    role: z.literal("PATIENT"),
    displayName: z.string().min(1).max(200),
  })
  .strict();

const normalized = z
  .object({
    channel: channelName,
    externalEventId: z.string().min(1).max(160),
    verifiedIdentity: z.object({ channel: channelName, actor: patient }).strict(),
    text: z.string().trim().min(1).max(4000),
    receivedAt: z.string().datetime(),
    traceId: z.string().uuid(),
    locale: z.enum(["en"]).optional(),
  })
  .strict()
  .refine((value) => value.verifiedIdentity.channel === value.channel);

export type NormalizedInboundMessage = z.infer<typeof normalized>;
export type VerifiedChannelIdentity = NormalizedInboundMessage["verifiedIdentity"];

// This intentionally describes transport-safe, already approved content only.
export type SafeOutboundMessage = { kind: "SIGN_IN_REQUIRED" | "OPEN_PORTAL" };
export interface MessagingChannelAdapter<Input> {
  verifyAndNormalize(raw: Input): Promise<unknown>;
  send(
    target: VerifiedChannelIdentity,
    message: SafeOutboundMessage,
  ): Promise<{ status: "INLINE" | "ACCEPTED" | "FAILED" }>;
}
interface RequestContext {
  request: Request;
  body: unknown;
  conversationId: string;
}
export const webTurnInput = z
  .object({
    clientMessageId: z.string().uuid(),
    text: z.string().trim().min(1).max(4000),
  })
  .strict();

export const webMessagingAdapter: MessagingChannelAdapter<RequestContext> = {
  async verifyAndNormalize({ request, body }) {
    const actor = await requireActor(request, "PATIENT");
    const input = webTurnInput.safeParse(body);
    if (!input.success)
      throw new ApiError(400, "INVALID_INPUT", "Enter a message between 1 and 4,000 characters.");
    return {
      channel: "web",
      externalEventId: input.data.clientMessageId,
      verifiedIdentity: {
        channel: "web",
        actor: { userId: actor.userId, role: "PATIENT", displayName: actor.displayName },
      },
      text: input.data.text,
      receivedAt: new Date().toISOString(),
      traceId: requestId(request),
    };
  },
  async send() {
    // Web renders the result of the authenticated HTTP request; there is no messaging egress.
    return { status: "INLINE" };
  },
};

// Only a trusted code-registered adapter may supply a verified identity. Its
// runtime output is validated independently before admission to the core.
export async function dispatchInbound<Input extends { conversationId: string }, Result>(
  adapter: MessagingChannelAdapter<Input>,
  raw: Input,
  handle: (actor: Actor, message: NormalizedInboundMessage, conversationId: string) => Promise<Result>,
): Promise<Result> {
  if (!z.string().uuid().safeParse(raw.conversationId).success) {
    throw new ApiError(404, "NOT_FOUND", "Conversation not found.");
  }
  const admitted = normalized.safeParse(await adapter.verifyAndNormalize(raw));
  if (!admitted.success) {
    throw new ApiError(400, "INVALID_CHANNEL_MESSAGE", "The message could not be verified.");
  }
  return handle(admitted.data.verifiedIdentity.actor, admitted.data, raw.conversationId);
}

import type { Metadata } from "next";
import { ChatWorkspace } from "../../../features/patient/chat";
import { uuidSchema } from "../../../lib/types";

export const metadata: Metadata = { title: "Appointment assistant" };

export default async function ChatPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const query = await searchParams;
  const conversation = uuidSchema.safeParse(query.conversation);
  const appointment = uuidSchema.safeParse(query.appointment);
  const kind = query.intent === "cancel" ? "cancel" : query.intent === "reschedule" ? "reschedule" : null;
  return (
    <ChatWorkspace
      {...(conversation.success && { initialConversation: conversation.data })}
      {...(appointment.success && kind && { intent: { appointmentId: appointment.data, kind } })}
    />
  );
}

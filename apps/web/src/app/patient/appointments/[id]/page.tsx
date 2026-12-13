import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { AppointmentDetail } from "../../../../features/patient/appointments";
import { uuidSchema } from "../../../../lib/types";

export const metadata: Metadata = { title: "Appointment details" };
export default async function AppointmentPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!uuidSchema.safeParse(id).success) notFound();
  return <AppointmentDetail id={id} />;
}

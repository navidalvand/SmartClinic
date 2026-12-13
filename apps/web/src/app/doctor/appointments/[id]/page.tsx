import type { Metadata } from "next";
import { AppShell } from "../../../../components/shell";
import { VisitScreen } from "../../../../components/doctor/visit-screen";
import { isCalendarView } from "../../../../components/doctor/time";

export const metadata: Metadata = { title: "Appointment Details | Smart Clinic" };

type Props = {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ date?: string | string[]; view?: string | string[] }>;
};

export default async function DoctorAppointmentPage({ params, searchParams }: Props) {
  const [{ id }, { date, view }] = await Promise.all([params, searchParams]);
  const back =
    typeof date === "string" && typeof view === "string" && isCalendarView(view) ? { date, view } : undefined;
  return (
    <AppShell role="DOCTOR" title="Appointment details">
      <VisitScreen id={id} back={back} />
    </AppShell>
  );
}

import type { Metadata } from "next";
import { AppShell } from "../../../components/shell";
import { CalendarScreen } from "../../../components/doctor/calendar-screen";

export const metadata: Metadata = { title: "Calendar | Smart Clinic" };

type Props = {
  searchParams: Promise<{ date?: string | string[]; view?: string | string[]; focus?: string | string[] }>;
};

export default async function CalendarPage({ searchParams }: Props) {
  const { date, view, focus } = await searchParams;
  const only = (item: string | string[] | undefined) => (typeof item === "string" ? item : undefined);
  return (
    <AppShell role="DOCTOR" title="Calendar">
      <CalendarScreen initialDate={only(date)} initialView={only(view)} focusEvent={only(focus)} />
    </AppShell>
  );
}

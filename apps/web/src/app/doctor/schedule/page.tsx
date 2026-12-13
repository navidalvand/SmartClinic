import type { Metadata } from "next";
import { AppShell } from "../../../components/shell";
import { ScheduleScreen } from "../../../components/doctor/schedule-screen";

export const metadata: Metadata = { title: "Schedule | Smart Clinic" };

export default function DoctorSchedulePage() {
  return (
    <AppShell role="DOCTOR" title="Schedule">
      <ScheduleScreen />
    </AppShell>
  );
}

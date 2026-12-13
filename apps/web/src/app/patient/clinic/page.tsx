import type { Metadata } from "next";
import { ClinicInformation } from "../../../features/patient/clinic";

export const metadata: Metadata = { title: "Clinic information" };

export default function ClinicPage() {
  return <ClinicInformation />;
}

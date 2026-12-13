import type { ReactNode } from "react";
import { RequireRole } from "../../components/require-role";
import "./doctor.css";

export default function DoctorLayout({ children }: { children: ReactNode }) {
  return <RequireRole role="DOCTOR">{children}</RequireRole>;
}

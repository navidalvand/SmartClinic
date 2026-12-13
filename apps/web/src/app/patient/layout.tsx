import type { ReactNode } from "react";
import { RequireRole } from "../../components/require-role";
import { AppShell } from "../../components/shell";

export default function PatientLayout({ children }: { children: ReactNode }) {
  return (
    <RequireRole role="PATIENT">
      <AppShell role="PATIENT">{children}</AppShell>
    </RequireRole>
  );
}

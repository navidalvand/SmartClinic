import Link from "next/link";
import { Alert } from "../../components/ui";
import { referrals, type Safety } from "./contracts";

export function SchedulingRestriction({
  decision,
  text,
  history = false,
}: {
  decision: Safety;
  text?: string | undefined;
  history?: boolean;
}) {
  if (decision === "SAFE") return null;
  if (decision === "EMERGENCY") {
    return (
      <Alert
        tone="emergency"
        urgent={!history}
        title={history ? "Previous emergency referral" : "Get urgent medical help now"}
      >
        <p>{text || referrals.EMERGENCY}</p>
      </Alert>
    );
  }
  return (
    <Alert
      tone="warning"
      title={history ? "Previous scheduling interruption" : "Routine scheduling is not available"}
    >
      <p>{text || referrals.UNCERTAIN}</p>
      {!history && (
        <Link href="/patient/clinic" prefetch={false}>
          Clinic contact information
        </Link>
      )}
    </Alert>
  );
}

"use client";

import Link from "next/link";
import { Alert, Brand, Button } from "../components/ui";

export default function ErrorBoundary({ reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return (
    <main className="neutral-shell">
      <Brand />
      <h1>We could not open this page</h1>
      <Alert tone="error" title="Service unavailable">
        No change was confirmed. If you were reviewing an appointment, check its current status before trying
        again.
      </Alert>
      <div className="row">
        <Button onClick={reset}>Try again</Button>
        <Link href="/" className="btn btn-outline btn-md" prefetch={false}>
          Back to workspace
        </Link>
      </div>
    </main>
  );
}

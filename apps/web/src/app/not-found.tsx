import Link from "next/link";
import { Brand } from "../components/ui";

export default function NotFound() {
  return (
    <main className="neutral-shell">
      <Brand />
      <p className="eyebrow">Page unavailable</p>
      <h1>This page is not available</h1>
      <p className="muted">Check the address or return to your workspace.</p>
      <Link href="/" prefetch={false} className="btn btn-primary btn-md">
        Back to workspace
      </Link>
    </main>
  );
}

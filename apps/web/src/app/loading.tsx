import { Brand, LoadingState } from "../components/ui";

export default function Loading() {
  return (
    <main className="neutral-shell">
      <Brand />
      <LoadingState text="Opening workspace…" skeleton />
    </main>
  );
}

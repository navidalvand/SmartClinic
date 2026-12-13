import { redirect } from "next/navigation";
import type { ReactNode } from "react";
import { getServerSession } from "../lib/server-session";
import { SessionScope } from "../lib/session";
import { homePath, type Role } from "../lib/types";

export async function RequireRole({ role, children }: { role: Role; children: ReactNode }) {
  const actor = await getServerSession();
  if (!actor) redirect("/login");
  if (actor.role !== role) redirect(homePath(actor.role));
  return (
    <SessionScope key={actor.userId} actor={actor}>
      {children}
    </SessionScope>
  );
}

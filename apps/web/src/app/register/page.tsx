import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { AuthScreen } from "../../features/auth/auth-screen";
import { getServerSession } from "../../lib/server-session";
import { homePath } from "../../lib/types";

export const metadata: Metadata = { title: "Create a patient account" };

export default async function Register() {
  const actor = await getServerSession();
  if (actor) redirect(homePath(actor.role));
  return <AuthScreen registration />;
}

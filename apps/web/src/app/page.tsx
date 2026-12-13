import { redirect } from "next/navigation";
import { getServerSession } from "../lib/server-session";
import { homePath } from "../lib/types";

export default async function Index() {
  const actor = await getServerSession();
  redirect(actor ? homePath(actor.role) : "/login");
}

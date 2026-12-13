import { cache } from "react";
import { cookies } from "next/headers";
import { actorSchema, type Actor } from "./types";

export const getServerSession = cache(async (): Promise<Actor | null> => {
  const jar = await cookies();
  const cookie = jar.get("__Host-smartclinic_session") ?? jar.get("smartclinic_session");
  if (!cookie || !/^[A-Za-z0-9._~+\/=-]{20,200}$/.test(cookie.value)) return null;
  const apiOrigin = process.env.API_ORIGIN ?? process.env.API_INTERNAL_URL ?? "http://127.0.0.1:4100";
  const response = await fetch(new URL("/api/v1/auth/me", apiOrigin), {
    cache: "no-store",
    headers: { cookie: `${cookie.name}=${cookie.value}` },
    signal: AbortSignal.timeout(6000),
  });
  if (response.status === 401 || response.status === 403) return null;
  if (!response.ok) throw new Error("Session verification unavailable");
  const actor = actorSchema.safeParse(await response.json());
  if (!actor.success) throw new Error("Session verification unavailable");
  return actor.data;
});

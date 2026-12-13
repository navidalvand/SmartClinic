import { randomUUID } from "node:crypto";
import { expect, type APIRequestContext, type Page } from "@playwright/test";

export const origin = new URL(process.env.PLAYWRIGHT_BASE_URL ?? "http://localhost:3000").origin;
const api = "/api/v1";
export const doctors = [
  { email: "maya.ellis@example.test", name: "Dr. Maya Ellis", variable: "DEMO_DOCTOR_PASSWORD_1" },
  { email: "noah.lane@example.test", name: "Dr. Noah Lane", variable: "DEMO_DOCTOR_PASSWORD_2" },
  { email: "lina.park@example.test", name: "Dr. Lina Park", variable: "DEMO_DOCTOR_PASSWORD_3" },
] as const;
export type DoctorFixture = (typeof doctors)[number];
export type Actor = { userId: string; doctorId?: string; role: "PATIENT" | "DOCTOR"; displayName: string };
export type Appointment = {
  id: string;
  doctorId: string;
  doctorName: string;
  startAt: string;
  endAt: string;
  status: "CONFIRMED" | "CANCELED" | "COMPLETED";
  timezone: string;
  version: number;
};
export type CalendarEntry = {
  id: string;
  kind: "APPOINTMENT" | "BLOCK";
  startAt: string;
  endAt: string;
  status: string;
  version: number;
  reason: string | null;
};
export type WeekRule = { localWeekday: number; localStart: string; localEnd: string };
export type RuleSet = { timezone: string; revision: number; rules: WeekRule[] };
export type Turn = {
  assistant: { text: string };
  safety: { decision: string };
  ui: {
    type: string;
    actionId?: string;
    doctors?: { name: string; optionId: string }[];
    slots?: { startAt: string; endAt: string; doctorName: string; optionId: string }[];
  };
};

export function patientFixture(prefix: string) {
  const marker = randomUUID().slice(0, 10);
  return {
    email: `${prefix}-${marker}@example.test`,
    password: randomUUID(),
    displayName: `Synthetic ${prefix} ${marker}`,
  };
}

export async function assertDemo(request: APIRequestContext) {
  const response = await request.get(`${api}/clinic`);
  expect(response.status(), "synthetic seed clinic endpoint").toBe(200);
  const clinic = (await response.json()) as { name?: string; timezone?: string };
  if (clinic.name !== "Smart Clinic (Synthetic Demo)" || !clinic.timezone) {
    throw new Error("E2E refuses to use a clinic other than the synthetic seeded fixture.");
  }
  return clinic.timezone;
}

export async function apiLogin(request: APIRequestContext, doctor: DoctorFixture): Promise<Actor> {
  const password = process.env[doctor.variable];
  if (!password) throw new Error(`Seed the isolated DB and provide ${doctor.variable} before running E2E.`);
  const response = await request.post(`${api}/auth/login`, {
    headers: { Origin: origin },
    data: { email: doctor.email, password },
  });
  expect(response.status(), "synthetic clinician sign in").toBe(200);
  return response.json();
}

async function clearPasswordOnFailure(page: Page) {
  // Playwright's failure diagnostics may inspect a form while it is still pending.
  // Leave credentials (even disposable local fixture passwords) out of those snapshots.
  await page
    .locator("input[autocomplete='current-password'], input[autocomplete='new-password']")
    .evaluateAll((fields) =>
      fields.forEach((field) => {
        if (field instanceof HTMLInputElement) {
          field.value = "";
          field.removeAttribute("value");
        }
      }),
    )
    .catch(() => undefined);
}

export async function uiLogin(page: Page, doctor: DoctorFixture) {
  const password = process.env[doctor.variable];
  if (!password) throw new Error(`Seed the isolated DB and provide ${doctor.variable} before running E2E.`);
  await page.goto("/login", { waitUntil: "domcontentloaded" });
  try {
    await page.getByLabel("Email", { exact: true }).fill(doctor.email);
    await page.getByLabel("Password", { exact: true }).fill(password);
    await Promise.all([
      page.waitForURL(/\/doctor\/calendar$/, { waitUntil: "domcontentloaded", timeout: 30000 }),
      page.getByRole("button", { name: "Sign in", exact: true }).click(),
    ]);
  } catch (error) {
    await clearPasswordOnFailure(page);
    throw error;
  }
}

export async function uiRegister(page: Page, person: ReturnType<typeof patientFixture>) {
  await page.goto("/register", { waitUntil: "domcontentloaded" });
  try {
    await page.getByLabel("Name", { exact: true }).fill(person.displayName);
    await page.getByLabel("Email", { exact: true }).fill(person.email);
    await page.getByLabel("Password", { exact: true }).fill(person.password);
    await Promise.all([
      page.waitForURL(/\/patient\/chat$/, { waitUntil: "domcontentloaded", timeout: 30000 }),
      page.getByRole("button", { name: "Create patient account", exact: true }).click(),
    ]);
  } catch (error) {
    await clearPasswordOnFailure(page);
    throw error;
  }
}

export async function apiRegister(request: APIRequestContext, person: ReturnType<typeof patientFixture>) {
  const response = await request.post(`${api}/auth/register`, {
    headers: { Origin: origin },
    data: person,
  });
  expect(response.status(), "synthetic patient registration").toBe(201);
  return (await response.json()) as Actor;
}

export async function scopedGet<T>(request: APIRequestContext, pathname: string): Promise<T> {
  const response = await request.get(api + pathname);
  expect(response.status(), `${pathname.split("?")[0]} read`).toBe(200);
  return response.json();
}

export async function write(
  request: APIRequestContext,
  pathname: string,
  data: unknown = {},
  method = "POST",
  idempotencyKey = randomUUID(),
) {
  const { token } = await scopedGet<{ token: string }>(request, "/auth/csrf");
  return request.fetch(api + pathname, {
    method,
    headers: { Origin: origin, "X-CSRF-Token": token, "Idempotency-Key": idempotencyKey },
    data,
  });
}

export async function conversation(request: APIRequestContext): Promise<string> {
  const response = await write(request, "/conversations");
  expect(response.status()).toBe(201);
  const body = (await response.json()) as { id: string };
  return body.id;
}

export async function message(request: APIRequestContext, id: string, text: string): Promise<Turn> {
  const response = await write(request, `/conversations/${id}/messages`, {
    clientMessageId: randomUUID(),
    text,
  });
  expect(response.ok(), "chat turn returned a safely handled result").toBe(true);
  return response.json();
}

export async function select(request: APIRequestContext, id: string, optionId: string): Promise<Turn> {
  const response = await write(request, `/conversations/${id}/select`, {
    clientMessageId: randomUUID(),
    optionId,
  });
  expect(response.ok(), "server accepted exact option token").toBe(true);
  return response.json();
}

export async function proposedBooking(
  request: APIRequestContext,
  doctor: DoctorFixture,
  options: { text?: string; startAt?: string; chooseLate?: boolean } = {},
) {
  const id = await conversation(request);
  let result = await message(request, id, options.text ?? "Book an appointment");
  if (result.ui.type === "DOCTOR_OPTIONS") {
    const chosen = result.ui.doctors?.find((item) => item.name === doctor.name);
    if (!chosen) throw new Error("Synthetic fixture doctor missing in options");
    result = await select(request, id, chosen.optionId);
  }
  expect(result.ui.type).toBe("SLOT_OPTIONS");
  const slots = result.ui.slots?.filter((item) => item.doctorName === doctor.name) ?? [];
  const slot = options.startAt
    ? slots.find((item) => item.startAt === options.startAt)
    : options.chooseLate
      ? slots.at(-1)
      : slots[0];
  if (!slot) throw new Error("No matching synthetic slot returned");
  result = await select(request, id, slot.optionId);
  expect(result.ui.type).toBe("CONFIRM_ACTION");
  const actionId = result.ui.actionId;
  if (!actionId) throw new Error("No synthetic action ID");
  return { id, actionId, slot };
}

export async function book(request: APIRequestContext, doctor: DoctorFixture, text?: string) {
  const proposal = await proposedBooking(request, doctor, { text });
  const result = await write(request, `/conversations/${proposal.id}/actions/${proposal.actionId}/confirm`);
  expect(result.ok(), "server committed exact proposal").toBe(true);
  return ((await result.json()) as { appointment: Appointment }).appointment;
}

export async function signOut(page: Page) {
  await page.locator(".account-trigger").click();
  await page.getByRole("button", { name: "Sign out", exact: true }).click();
  await expect(page).toHaveURL(/\/login/);
}

export function clinicInput(value: string, timezone: string) {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", {
      timeZone: timezone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    })
      .formatToParts(new Date(value))
      .map(({ type, value: part }) => [type, part]),
  );
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`;
}

export async function calendar(request: APIRequestContext, begin = 0, days = 30) {
  const from = new Date(Date.now() + begin * 86400000).toISOString();
  const to = new Date(Date.now() + (begin + days) * 86400000).toISOString();
  return scopedGet<{ events: CalendarEntry[]; timezone: string }>(
    request,
    `/doctor/calendar?${new URLSearchParams({ from, to })}`,
  );
}

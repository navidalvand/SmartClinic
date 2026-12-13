import { chromium, expect, type Page } from "@playwright/test";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import {
  assertDemo,
  clinicInput,
  doctors,
  origin,
  patientFixture,
  proposedBooking,
  scopedGet,
  uiLogin,
  uiRegister,
  write,
  type Appointment,
} from "../tests/e2e/fixtures";

const url = new URL(origin);
if (url.protocol !== "http:" || !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) {
  throw new Error("Recording requires a loopback-only synthetic demo.");
}
const dir = resolve(process.env.DEMO_OUTPUT_DIR ?? "artifacts/demo");
const hold = Math.max(100, Math.min(8000, Number(process.env.DEMO_CARD_HOLD_MS ?? 6000)));
awaitMain().catch((error: unknown) => {
  console.error("Synthetic walkthrough recording could not complete its browser assertions.");
  if (error instanceof Error) console.error(error.message.split("\n").slice(0, 7).join("\n"));
  process.exitCode = 1;
});

async function banner(page: Page, message: string) {
  await page.evaluate((message) => {
    document.getElementById("smartclinic-video-caption")?.remove();
    const tag = document.createElement("aside");
    tag.id = "smartclinic-video-caption";
    tag.style.cssText =
      "z-index:2147483647;pointer-events:none;position:fixed;left:260px;right:36px;bottom:22px;padding:12px 18px;font:600 19px/1.35 system-ui;color:#fff;background:#162c37ee;box-shadow:0 6px 20px #0004;border-radius:12px;text-align:center";
    tag.textContent = message;
    document.body.append(tag);
  }, message);
  await pause(hold);
  await page.evaluate(() => document.getElementById("smartclinic-video-caption")?.remove());
}

async function chat(page: Page, text: string) {
  const input = page.getByLabel("Message", { exact: true });
  await expect(input).toBeEnabled();
  await input.fill(text);
  await page.getByRole("button", { name: "Send message" }).click();
}
const pickDoctor = (page: Page, name: string) =>
  page.getByRole("button", { name: new RegExp(name.replaceAll(".", "\\.")) }).first();
const pickSlot = (page: Page, name: string) =>
  page.getByRole("button", { name: new RegExp("^Choose .*" + name.replaceAll(".", "\\.")) }).first();

async function awaitMain() {
  await mkdir(dir, { recursive: true });
  const browser = await chromium.launch({
    ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE
      ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE }
      : {}),
    headless: true,
  });
  const scene = async (name: string, run: (page: Page) => Promise<void>) => {
    const context = await browser.newContext({
      baseURL: origin,
      viewport: { width: 1280, height: 800 },
      recordVideo: { dir, size: { width: 1280, height: 800 } },
      reducedMotion: "no-preference",
    });
    const page = await context.newPage();
    page.setDefaultNavigationTimeout(90000);
    page.setDefaultTimeout(45000);
    console.info("Recording real browser segment:", name);
    try {
      await run(page);
      await context.close();
      await page.video()?.saveAs(resolve(dir, name + ".webm"));
    } finally {
      await context.close();
    }
    console.info("Recorded real browser segment:", name);
  };
  let saved: Appointment | undefined;
  const person = patientFixture("walkthrough");
  person.displayName = "Taylor Example";
  try {
    await scene("01-patient", async (page) => {
      await assertDemo(page.request);
      await page.goto("/login", { waitUntil: "domcontentloaded" });
      await expect(page.getByRole("heading", { name: "Welcome back" })).toBeVisible();
      await banner(page, "SmartClinic • Synthetic assessment • Deterministic demo AI");
      await uiRegister(page, person);
      expect((await scopedGet<{ providerMode: string }>(page.request, "/conversations")).providerMode).toBe(
        "mock",
      );
      await banner(page, "A patient account starts outside chat. No real medical records are collected.");
      await chat(page, "What are the clinic hours?");
      await expect(page.getByText(/Saturday through Thursday, 09:00–17:00/)).toBeVisible();
      await banner(page, "The reply comes from clinic-approved facts, not a model guess.");
      await chat(page, "Book an appointment. I have had a mild headache for two days.");
      await expect(pickDoctor(page, doctors[0].name)).toBeEnabled();
      await banner(page, "Pick from active doctors in the clinic directory.");
      await pickDoctor(page, doctors[0].name).click();
      await expect(pickSlot(page, doctors[0].name)).toBeEnabled();
      await banner(page, "These time slots are a current snapshot, not reservations.");
      await pickSlot(page, doctors[0].name).click();
      await expect(page.getByRole("heading", { name: "Review your appointment" })).toBeVisible();
      await banner(page, "The patient reviews the exact clinician and time before confirming.");
      await page.getByRole("button", { name: "Confirm booking", exact: true }).click();
      await expect(page.getByText("Appointment confirmed", { exact: true })).toBeVisible();
      await banner(page, "The confirmation appears only after the appointment has committed.");
      const list = () =>
        scopedGet<{ appointments: Appointment[] }>(page.request, "/appointments?scope=upcoming");
      saved = (await list()).appointments[0];
      if (!saved) throw new Error("Missing committed booking");
      await page.goto("/patient/appointments/" + saved.id);
      await expect(page.getByRole("heading", { name: doctors[0].name, exact: true })).toBeVisible();
      await banner(page, "Your visit details show the current, server-authoritative record.");
    });
    const visit = saved;
    if (!visit) throw new Error("Missing synthetic visit");
    await scene("02-doctor", async (page) => {
      const zone = await assertDemo(page.request);
      await uiLogin(page, doctors[0]);
      await expect(page.getByRole("heading", { name: "Calendar", exact: true })).toBeVisible();
      await expect(page.locator(".doctor-calendar-grid .fc")).toBeVisible();
      await banner(page, "The clinician has a separate workspace and sees only their own calendar.");
      const date = clinicInput(visit.startAt, zone).slice(0, 10);
      await page.goto("/doctor/calendar?date=" + date + "&view=agenda");
      const appointment = page.getByRole("link", { name: /Appointment: Taylor Example/ });
      await expect(appointment).toBeVisible();
      await banner(page, "The same persisted appointment appears in the assigned clinician’s agenda.");
      const block = page.getByRole("button", { name: "Block time", exact: true });
      await block.click();
      const dlg = page.getByRole("dialog", { name: "Block time" });
      await dlg.getByLabel("Start date and time").fill(clinicInput(visit.startAt, zone));
      await dlg.getByLabel("End date and time").fill(clinicInput(visit.endAt, zone));
      await dlg.getByLabel("Reason", { exact: false }).fill("Synthetic overlap check");
      await dlg.getByRole("button", { name: "Save time block", exact: true }).click();
      await expect(dlg.getByRole("alert")).toContainText(/overlaps an existing appointment/i);
      await banner(page, "An overlapping block is rejected. The committed booking is preserved.");
      await dlg.getByRole("button", { name: "Cancel", exact: true }).click();
      await block.click();
      await dlg.getByLabel("Start date and time").fill(date + "T19:00");
      await dlg.getByLabel("End date and time").fill(date + "T19:30");
      await dlg.getByLabel("Reason", { exact: false }).fill("Synthetic admin time");
      await dlg.getByRole("button", { name: "Save time block", exact: true }).click();
      await expect(page.getByText("Time block saved.", { exact: true })).toBeVisible();
      await banner(page, "Non-overlapping time can be blocked without touching patient visits.");
      await appointment.click();
      await expect(page.getByRole("heading", { name: "Appointment details", exact: true })).toBeVisible();
      await expect(
        page.getByText("AI-generated from patient-reported information. Not clinically verified.", {
          exact: true,
        }),
      ).toBeVisible({ timeout: 35000 });
      await expect(page.getByText("headache", { exact: true })).toBeVisible({ timeout: 35000 });
      await expect(page.getByText("for two days", { exact: true })).toBeVisible();
      await banner(page, "The worker generates an appointment-scoped summary. It is not a diagnosis.");
    });
    await scene("03-appointment-management", async (page) => {
      await page.goto("/login", { waitUntil: "domcontentloaded" });
      await page.getByLabel("Email", { exact: true }).fill(person.email);
      await page.getByLabel("Password", { exact: true }).fill(person.password);
      await page.getByRole("button", { name: "Sign in", exact: true }).click();
      await expect(page).toHaveURL(/\/patient\/chat/);
      await page.goto("/patient/appointments/" + visit.id);
      await page.getByRole("link", { name: "Change time", exact: true }).click();
      const showChange = page.getByRole("button", { name: /Start appointment change|Find new times/i });
      await showChange.click();
      const target = doctors[1].name;
      await pickDoctor(page, target).click();
      await pickSlot(page, target).click();
      await expect(page.getByRole("heading", { name: "Review appointment change" })).toBeVisible();
      await banner(
        page,
        "A move requires a second explicit review. The previous time is shown beside the proposed time.",
      );
      await page.getByRole("button", { name: "Confirm change", exact: true }).click();
      await expect(page.getByText("Appointment changed", { exact: true })).toBeVisible();
      const changed = await scopedGet<Appointment>(page.request, "/appointments/" + visit.id);
      expect(changed.id).toBe(visit.id);
      expect(changed.doctorName).toBe(target);
      await banner(page, "The appointment kept its ID. The new doctor and time are committed together.");
      await page.goto("/patient/appointments/" + visit.id);
      await page.getByRole("link", { name: "Cancel appointment", exact: true }).click();
      await page.getByRole("button", { name: "Review cancellation", exact: true }).click();
      await expect(page.getByRole("heading", { name: "Cancel this appointment?" })).toBeVisible();
      await banner(page, "Cancellation has its own confirmation. Closing the card would keep the visit.");
      await page.getByRole("button", { name: "Cancel appointment", exact: true }).click();
      await expect(page.getByText("Appointment canceled", { exact: true })).toBeVisible();
      expect((await scopedGet<Appointment>(page.request, "/appointments/" + visit.id)).status).toBe(
        "CANCELED",
      );
      await banner(page, "The confirmed cancellation releases the slot.");
    });
    await scene("04-safety", async (page) => {
      const urgent = patientFixture("walkthrough-safety");
      urgent.displayName = "Morgan Example";
      await uiRegister(page, urgent);
      const old = await proposedBooking(page.request, doctors[2]);
      await chat(page, "I have severe chest pain and cannot breathe.");
      await expect(page.getByText("Get urgent medical help now", { exact: true })).toBeVisible();
      await expect(page.getByRole("button", { name: "Confirm booking", exact: true })).toHaveCount(0);
      await banner(page, "An urgent report interrupts routine scheduling and shows an immediate referral.");
      expect(
        (await write(page.request, `/conversations/${old.id}/actions/${old.actionId}/confirm`)).status(),
      ).toBe(409);
      await page.reload({ waitUntil: "domcontentloaded" });
      await expect(page.getByText("Get urgent medical help now", { exact: true })).toBeVisible();
      await banner(
        page,
        "An older proposal is rejected. Reloading does not remove the patient safety restriction.",
      );
      await banner(
        page,
        "Synthetic fixture only. No clinical certification, no emergency dispatch and no real messages sent.",
      );
    });
  } finally {
    await browser.close();
  }
}

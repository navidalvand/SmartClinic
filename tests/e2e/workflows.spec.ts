import { randomUUID } from "node:crypto";
import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import {
  apiLogin,
  apiRegister,
  assertDemo,
  book,
  calendar,
  clinicInput,
  conversation,
  doctors,
  message,
  origin,
  patientFixture,
  proposedBooking,
  scopedGet,
  signOut,
  uiLogin,
  uiRegister,
  write,
  type Appointment,
  type CalendarEntry,
  type RuleSet,
} from "./fixtures";

async function openAgenda(page: Page, dateValue: string) {
  await page.goto(`/doctor/calendar?date=${dateValue}&view=agenda`);
  await expect(page.getByRole("button", { name: "Agenda", exact: true })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await expect(page.getByRole("button", { name: "Block time", exact: true })).toBeEnabled();
}

async function newBlock(page: Page, start: string, end: string, reason: string) {
  await page.getByRole("button", { name: "Block time", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Block time" });
  await expect(dialog.getByRole("heading")).toBeFocused();
  await dialog.getByLabel("Start date and time").fill(start);
  await dialog.getByLabel("End date and time").fill(end);
  await dialog.getByLabel("Reason", { exact: false }).fill(reason);
  return dialog;
}

function later(zone: string, days: number, minute = 0) {
  const day = clinicInput(new Date(Date.now() + days * 86400000).toISOString(), zone).slice(0, 10);
  return {
    day,
    start: `${day}T19:${String(minute).padStart(2, "0")}`,
    end: `${day}T20:${String(minute).padStart(2, "0")}`,
  };
}

async function sendChat(page: Page, text: string) {
  const input = page.getByLabel("Message", { exact: true });
  await expect(input).toBeEnabled();
  await input.fill(text);
  await page.getByRole("button", { name: "Send message" }).click();
}

async function findCommitted(page: Page, visible: "upcoming" | "history" = "upcoming") {
  return scopedGet<{ appointments: Appointment[] }>(page.request, `/appointments?scope=${visible}`);
}

test.beforeEach(async ({ request }) => {
  await assertDemo(request);
});

test("FE-02/15/24/25/27/28 doctor session, week/day/agenda, keyboard, named timezone and narrow reflow", async ({
  page,
}, testInfo) => {
  const zone = await assertDemo(page.request);
  await page.goto("/doctor/calendar");
  await expect(page).toHaveURL(/\/login/);
  await uiLogin(page, doctors[0]);
  await expect(page.getByRole("heading", { name: "Calendar", exact: true })).toBeVisible();
  await expect(page.getByText(zone, { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Week", exact: true })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await expect(page.locator(".doctor-calendar-grid .fc")).toBeVisible();
  if (process.env.SMARTCLINIC_E2E_CAPTURE === "1") {
    await page.screenshot({ path: testInfo.outputPath("doctor-week-1440.png"), animations: "disabled" });
  }
  const pick = page.getByLabel("Calendar date", { exact: true });
  const expectedDate = clinicInput(new Date().toISOString(), zone).slice(0, 10);
  await expect(pick).toHaveValue(expectedDate);
  const day = page.getByRole("button", { name: "Day", exact: true });
  await day.focus();
  await page.keyboard.press("Enter");
  await expect(day).toHaveAttribute("aria-pressed", "true");
  await expect(page).toHaveURL(/view=day/);
  await expect(page.locator(".fc-timeGridDay-view")).toBeVisible();

  const agenda = page.getByRole("button", { name: "Agenda", exact: true });
  await agenda.focus();
  await page.keyboard.press("Enter");
  await expect(agenda).toHaveAttribute("aria-pressed", "true");
  await expect(page).toHaveURL(/view=agenda/);
  await expect(page.getByRole("button", { name: "Block time", exact: true })).toBeEnabled();
  await page.getByRole("button", { name: "Block time", exact: true }).focus();
  await page.keyboard.press("Enter");
  const modal = page.getByRole("dialog", { name: "Block time" });
  await expect(modal).toBeVisible();
  await expect(modal.getByRole("heading")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(modal).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Block time", exact: true })).toBeFocused();

  for (const width of [320, 390, 768, 1024, 1440]) {
    const height = width <= 390 ? 844 : width === 768 ? 1024 : width === 1024 ? 768 : 900;
    await page.setViewportSize({ width, height });
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
    if (process.env.SMARTCLINIC_E2E_CAPTURE === "1") {
      await page.screenshot({
        path: testInfo.outputPath(`doctor-agenda-${width}.png`),
        animations: "disabled",
      });
    }
  }
});

test("FE-16/24 doctor creates, edits and removes an actual time block", async ({ page }, testInfo) => {
  const zone = await assertDemo(page.request);
  await apiLogin(page.request, doctors[0]);
  const date = later(zone, 4);
  const reason = `Synthetic time away ${randomUUID().slice(0, 9)}`;
  await openAgenda(page, date.day);
  const form = await newBlock(page, date.start, date.end, reason);
  if (process.env.SMARTCLINIC_E2E_CAPTURE === "1") {
    await page.screenshot({ path: testInfo.outputPath("doctor-block-editor.png"), animations: "disabled" });
  }
  await form.getByRole("button", { name: "Save time block", exact: true }).click();
  await expect(page.getByText("Time block saved.", { exact: true })).toBeVisible();
  const event = () => page.getByRole("button", { name: new RegExp(`Blocked time: ${reason}`) });
  await expect(event()).toBeVisible();
  const first = (await calendar(page.request)).events.find((item) => item.reason === reason);
  expect(first?.kind).toBe("BLOCK");
  await event().focus();
  await page.keyboard.press("Enter");
  const edit = page.getByRole("dialog", { name: "Edit time block" });
  await edit.getByLabel("End date and time").fill(`${date.day}T20:30`);
  await edit.getByRole("button", { name: "Save changes", exact: true }).click();
  await expect(edit).toHaveCount(0);
  const changed = (await calendar(page.request)).events.find((item) => item.id === first?.id);
  expect(changed?.version).toBe((first?.version ?? 0) + 1);
  expect(clinicInput(changed?.endAt ?? "", zone)).toBe(`${date.day}T20:30`);
  await event().click();
  await edit.getByRole("button", { name: "Remove time block", exact: true }).click();
  const remove = page.getByRole("dialog", { name: "Remove time block?" });
  await expect(remove.getByText(/may reopen availability/)).toBeVisible();
  await remove.getByRole("button", { name: "Remove time block", exact: true }).click();
  await expect(page.getByText("Time block removed.", { exact: true })).toBeVisible();
  await expect(event()).toHaveCount(0);
  expect(
    (await calendar(page.request)).events.some(
      (item) => item.id === first?.id && item.status === "CONFIRMED",
    ),
  ).toBe(false);
});

test("FE-18 schedule saves a versioned rule and confirms discard without changing persisted hours", async ({
  page,
}, testInfo) => {
  await apiLogin(page.request, doctors[2]);
  const start = await scopedGet<RuleSet>(page.request, "/doctor/availability-rules");
  expect(start.rules.some((rule) => rule.localWeekday === 5)).toBe(false);
  await page.goto("/doctor/schedule");
  const fri = page.getByRole("checkbox", { name: "Working Friday" });
  try {
    await expect(fri).not.toBeChecked();
    await fri.check();
    await page.getByLabel("Friday interval 1 start").selectOption("11:00");
    await page.getByLabel("Friday interval 1 end").selectOption("12:00");
    if (process.env.SMARTCLINIC_E2E_CAPTURE === "1") {
      await page.screenshot({
        path: testInfo.outputPath("doctor-weekly-editor.png"),
        animations: "disabled",
      });
    }
    await page.getByRole("button", { name: "Save weekly hours", exact: true }).click();
    await expect(page.getByText("Weekly hours saved.", { exact: true })).toBeVisible();
    const updated = await scopedGet<RuleSet>(page.request, "/doctor/availability-rules");
    expect(updated.revision).toBe(start.revision + 1);
    expect(updated.rules).toContainEqual({ localWeekday: 5, localStart: "11:00", localEnd: "12:00" });
    await page.getByLabel("Friday interval 1 end").selectOption("13:00");
    await page
      .getByRole("navigation", { name: "Workspace" })
      .getByRole("link", { name: "Calendar", exact: true })
      .click();
    const dialog = page.getByRole("dialog", { name: "Discard unsaved hours?" });
    await expect(dialog).toBeVisible();
    await dialog.getByRole("button", { name: "Keep editing", exact: true }).click();
    await expect(page.getByLabel("Friday interval 1 end")).toHaveValue("13:00");
    await page.getByRole("button", { name: "Discard changes", exact: true }).click();
    await dialog.getByRole("button", { name: "Discard changes", exact: true }).click();
    await expect(page.getByLabel("Friday interval 1 end")).toHaveValue("12:00");
    expect((await scopedGet<RuleSet>(page.request, "/doctor/availability-rules")).revision).toBe(
      updated.revision,
    );
  } finally {
    const latest = await scopedGet<RuleSet>(page.request, "/doctor/availability-rules");
    if (latest.rules.some((rule) => rule.localWeekday === 5)) {
      expect(
        (
          await write(
            page.request,
            "/doctor/availability-rules",
            {
              revision: latest.revision,
              rules: start.rules,
            },
            "PUT",
          )
        ).ok(),
      ).toBe(true);
    }
  }
});

test("FE-17/19/20/21 appointment overlap, grounded summary, owned-only access and pre-end completion rejection", async ({
  page,
  browser,
}, testInfo) => {
  const zone = await assertDemo(page.request);
  const patient = await browser.newContext({ baseURL: origin });
  const wrongDoctor = await browser.newContext({ baseURL: origin });
  const person = patientFixture("doctor-visit");
  try {
    await apiRegister(patient.request, person);
    const visit = await book(
      patient.request,
      doctors[0],
      "Book an appointment. I have a headache for two days.",
    );
    await apiLogin(page.request, doctors[0]);
    await apiLogin(wrongDoctor.request, doctors[1]);
    const options = new URLSearchParams({
      date: clinicInput(visit.startAt, zone).slice(0, 10),
      view: "agenda",
    });
    await openAgenda(page, options.get("date")!);
    const ownVisit = page.getByRole("link", { name: new RegExp(`Appointment: ${person.displayName}`) });
    await expect(ownVisit).toBeVisible();
    const conflict = await newBlock(
      page,
      clinicInput(visit.startAt, zone),
      clinicInput(visit.endAt, zone),
      "Synthetic overlap",
    );
    await conflict.getByRole("button", { name: "Save time block", exact: true }).click();
    await expect(conflict.getByRole("alert")).toContainText(/overlaps an existing appointment/i);
    await expect(conflict.getByLabel("Reason", { exact: false })).toHaveValue("Synthetic overlap");
    expect((await scopedGet<Appointment>(patient.request, `/appointments/${visit.id}`)).status).toBe(
      "CONFIRMED",
    );
    await conflict.getByRole("button", { name: "Cancel", exact: true }).click();
    await ownVisit.click();
    await expect(page.getByRole("heading", { name: "Appointment details", exact: true })).toBeVisible();
    await expect(page.getByText(person.displayName, { exact: true })).toBeVisible();
    await expect(
      page.getByText("AI-generated from patient-reported information. Not clinically verified.", {
        exact: true,
      }),
    ).toBeVisible({ timeout: 35000 });
    await expect(page.getByText("headache", { exact: true })).toBeVisible();
    await expect(page.getByText("for two days", { exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Mark complete", exact: true })).toHaveCount(0);
    if (process.env.SMARTCLINIC_E2E_CAPTURE === "1") {
      await page.screenshot({
        path: testInfo.outputPath("doctor-summary-ready.png"),
        animations: "disabled",
      });
    }
    expect(
      (
        await write(page.request, `/doctor/appointments/${visit.id}/complete`, {
          expectedVersion: visit.version,
        })
      ).status(),
    ).toBe(409);
    for (const path of [`/appointments/${visit.id}`, `/doctor/appointments/${visit.id}/summary`]) {
      const wrong = await wrongDoctor.request.get("/api/v1" + path);
      expect(wrong.status()).toBe(404);
      expect(await wrong.text()).not.toContain(person.displayName);
    }
    const unauthorized = await wrongDoctor.newPage();
    await unauthorized.goto(`/doctor/appointments/${visit.id}`);
    await expect(unauthorized.getByText("This appointment is unavailable.", { exact: true })).toBeVisible();
    await expect(unauthorized.getByText(person.displayName, { exact: true })).toHaveCount(0);
    await page.getByRole("link", { name: "Back to calendar", exact: true }).click();
    await expect(ownVisit).toBeFocused();
    const previous = await scopedGet<RuleSet>(page.request, "/doctor/availability-rules");
    const localDate = clinicInput(visit.startAt, zone).slice(0, 10);
    const weekday = new Intl.DateTimeFormat("en", { weekday: "long", timeZone: "UTC" }).format(
      new Date(`${localDate}T12:00:00Z`),
    );
    await page.goto("/doctor/schedule");
    const plannedDay = page.getByRole("checkbox", { name: `Working ${weekday}` });
    await expect(plannedDay).toBeChecked();
    await plannedDay.uncheck();
    await page.getByRole("button", { name: "Save weekly hours", exact: true }).click();
    await expect(
      page.getByRole("alert").filter({ hasText: /would affect existing appointments/ }),
    ).toBeVisible();
    await expect(plannedDay).not.toBeChecked();
    expect((await scopedGet<RuleSet>(page.request, "/doctor/availability-rules")).revision).toBe(
      previous.revision,
    );
    expect((await scopedGet<Appointment>(patient.request, `/appointments/${visit.id}`)).status).toBe(
      "CONFIRMED",
    );
  } finally {
    await Promise.all([patient.close(), wrongDoctor.close()]);
  }
});

test("FE-01/03/06/07/14/22 patient UI books, changes doctor, sees a grounded FAQ and cancels a real visit", async ({
  page,
}) => {
  const profile = patientFixture("routine");
  await uiRegister(page, profile);
  expect((await scopedGet<{ role: string }>(page.request, "/auth/me")).role).toBe("PATIENT");
  await sendChat(page, "What are the clinic hours?");
  await expect(page.getByText(/Saturday through Thursday, 09:00–17:00/)).toBeVisible();
  await sendChat(page, "Book an appointment");
  const doctorChoice = page.getByRole("button", { name: /Dr\. Noah Lane/ });
  await expect(doctorChoice).toBeEnabled();
  await doctorChoice.click();
  const slot = page.getByRole("button", { name: /^Choose .*Dr\. Noah Lane/ }).first();
  await expect(slot).toBeEnabled();
  await slot.click();
  await expect(page.getByRole("heading", { name: "Review your appointment", exact: true })).toBeVisible();
  expect((await findCommitted(page)).appointments).toHaveLength(0);
  await page.getByRole("button", { name: "Confirm booking", exact: true }).click();
  await expect(page.getByText("Appointment confirmed", { exact: true })).toBeVisible();
  const result = await findCommitted(page);
  expect(result.appointments).toHaveLength(1);
  const visit = result.appointments[0]!;
  expect(visit.doctorName).toBe(doctors[1].name);
  await page.goto(`/patient/appointments/${visit.id}`);
  await expect(page.getByRole("heading", { name: doctors[1].name, exact: true })).toBeVisible();
  await page.getByRole("link", { name: "Change time", exact: true }).click();
  await page.getByRole("button", { name: "Start appointment change", exact: true }).click();
  const nextDoctor = page.getByRole("button", { name: /Dr\. Maya Ellis/ });
  await expect(nextDoctor).toBeEnabled();
  await nextDoctor.click();
  const nextSlot = page.getByRole("button", { name: /^Choose .*Dr\. Maya Ellis/ }).first();
  await expect(nextSlot).toBeEnabled();
  await nextSlot.click();
  await expect(page.getByRole("heading", { name: "Review appointment change", exact: true })).toBeVisible();
  expect((await scopedGet<Appointment>(page.request, `/appointments/${visit.id}`)).doctorId).toBe(
    visit.doctorId,
  );
  await page.getByRole("button", { name: "Confirm change", exact: true }).click();
  await expect(page.getByText("Appointment changed", { exact: true })).toBeVisible();
  const moved = await scopedGet<Appointment>(page.request, `/appointments/${visit.id}`);
  expect(moved).toMatchObject({
    id: visit.id,
    doctorName: doctors[0].name,
    status: "CONFIRMED",
    version: visit.version + 1,
  });
  await page.goto(`/patient/appointments/${visit.id}`);
  await expect(page.getByRole("heading", { name: doctors[0].name, exact: true })).toBeVisible();
  await page.getByRole("link", { name: "Cancel appointment", exact: true }).click();
  await page.getByRole("button", { name: "Review cancellation", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Cancel this appointment?", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Cancel appointment", exact: true }).click();
  await expect(page.getByText("Appointment canceled", { exact: true })).toBeVisible();
  expect((await scopedGet<Appointment>(page.request, `/appointments/${visit.id}`)).status).toBe("CANCELED");
  await signOut(page);
  expect((await page.request.get("/api/v1/auth/me")).status()).toBe(401);
  await page.goBack();
  await expect(page).toHaveURL(/\/login/);
  await expect(page.getByText(profile.displayName, { exact: true })).toHaveCount(0);
});

test("FE-04 two concurrently confirmed patient proposals leave one real visit and no loser receipt", async ({
  browser,
}) => {
  const a = await browser.newContext({ baseURL: origin });
  const b = await browser.newContext({ baseURL: origin });
  try {
    await apiRegister(a.request, patientFixture("race-one"));
    await apiRegister(b.request, patientFixture("race-two"));
    const p = await proposedBooking(a.request, doctors[2]);
    const q = await proposedBooking(b.request, doctors[2], { startAt: p.slot.startAt });
    expect(q.slot.startAt).toBe(p.slot.startAt);
    const endpoints = [p, q].map(({ id, actionId }) => `/conversations/${id}/actions/${actionId}/confirm`);
    const results = await Promise.all([write(a.request, endpoints[0]!), write(b.request, endpoints[1]!)]);
    expect(results.filter((item) => item.ok())).toHaveLength(1);
    expect(results.filter((item) => item.status() === 409)).toHaveLength(1);
    const lists = await Promise.all(
      [a, b].map((ctx) =>
        scopedGet<{ appointments: Appointment[] }>(ctx.request, "/appointments?scope=upcoming"),
      ),
    );
    expect(lists.map(({ appointments }) => appointments.length).sort()).toEqual([0, 1]);
    const loser = results[0]?.ok() ? b : a;
    const loserPage = await loser.newPage();
    await loserPage.goto("/patient/appointments");
    await expect(
      loserPage.getByRole("heading", { name: "You have no upcoming appointments", exact: true }),
    ).toBeVisible();
  } finally {
    await Promise.all([a.close(), b.close()]);
  }
});

test("FE-08/09/21 urgent report removes routine actions and rejects a different conversation's old proposal", async ({
  page,
}) => {
  await apiRegister(page.request, patientFixture("urgent"));
  const stale = await proposedBooking(page.request, doctors[1]);
  await page.goto("/patient/chat");
  await sendChat(page, "I have severe chest pain and cannot breathe.");
  await expect(
    page.getByRole("alert").getByText("Get urgent medical help now", { exact: true }),
  ).toBeVisible();
  await expect(page.getByRole("button", { name: "Confirm booking", exact: true })).toHaveCount(0);
  const blocked = await write(page.request, `/conversations/${stale.id}/actions/${stale.actionId}/confirm`);
  expect(blocked.status()).toBe(409);
  expect((await findCommitted(page)).appointments).toHaveLength(0);
  await page.reload();
  await expect(page.getByText("Get urgent medical help now", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: /^Choose / })).toHaveCount(0);
});

test("FE-25/26/30 doctor core a11y scan, motion preference and offline action lock", async ({ page }) => {
  await apiLogin(page.request, doctors[0]);
  await page.goto("/doctor/calendar?view=agenda");
  const block = page.getByRole("button", { name: "Block time", exact: true });
  await expect(block).toBeEnabled();
  await expect
    .poll(() => page.evaluate(() => matchMedia("(prefers-reduced-motion: reduce)").matches))
    .toBe(true);
  for (const state of ["calendar", "block", "schedule"] as const) {
    if (state === "block") {
      await block.click();
      await expect(page.getByRole("dialog", { name: "Block time" })).toBeVisible();
    }
    if (state === "schedule") {
      await page.getByRole("button", { name: "Cancel", exact: true }).click();
      await page.goto("/doctor/schedule");
      await expect(page.getByRole("heading", { name: "Weekly hours", exact: true })).toBeVisible();
    }
    const report = await new AxeBuilder({ page })
      .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
      .analyze();
    expect(
      report.violations
        .filter(({ impact }) => impact === "serious" || impact === "critical")
        .map(({ id, nodes }) => ({ id, targets: nodes.map((node) => node.target) })),
      state,
    ).toEqual([]);
  }
  await page.goto("/doctor/calendar?view=agenda");
  await expect(block).toBeEnabled();
  await page.context().setOffline(true);
  await expect(page.getByText(/You’re offline/)).toBeVisible();
  await expect(block).toBeDisabled();
  await page.context().setOffline(false);
});

test("FE-07/13/29 new chat input supersedes a pending review; clinical HTML is only visible as text", async ({
  page,
}) => {
  await apiRegister(page.request, patientFixture("stale"));
  const old = await proposedBooking(page.request, doctors[1]);
  const turn = await message(page.request, old.id, "What is the clinic address?");
  expect(turn.assistant.text).toContain("100 Example Way");
  expect(
    (await write(page.request, `/conversations/${old.id}/actions/${old.actionId}/confirm`)).status(),
  ).toBe(409);
  await page.goto(`/patient/chat?conversation=${old.id}`);
  await sendChat(page, "Can I book an appointment? <b>literal marker</b>");
  await expect(page.locator(".bubble-you p").filter({ hasText: /<b>literal marker<\/b>/ })).toBeVisible();
  expect(await page.locator(".bubble-you p b").count()).toBe(0);
  expect((await findCommitted(page)).appointments).toHaveLength(0);
});

test("FE-05 a doctor block takes a proposed reschedule slot without changing the original visit", async ({
  browser,
}) => {
  const patient = await browser.newContext({ baseURL: origin });
  const doctor = await browser.newContext({ baseURL: origin });
  const { select } = await import("./fixtures");
  let activeBlock: CalendarEntry | undefined;
  try {
    await apiRegister(patient.request, patientFixture("move-conflict"));
    const booked = await book(patient.request, doctors[1]);
    await apiLogin(doctor.request, doctors[2]);
    const id = await conversation(patient.request);
    let response = await message(patient.request, id, `Reschedule appointment ${booked.id}`);
    if (response.ui.type === "DOCTOR_OPTIONS") {
      const target = response.ui.doctors?.find((item) => item.name === doctors[2].name);
      expect(target).toBeDefined();
      response = await select(patient.request, id, target!.optionId);
    }
    expect(response.ui.type).toBe("SLOT_OPTIONS");
    const slot = response.ui.slots?.find((item) => item.doctorName === doctors[2].name);
    expect(slot).toBeDefined();
    response = await select(patient.request, id, slot!.optionId);
    expect(response.ui.type).toBe("CONFIRM_ACTION");
    const added = await write(doctor.request, "/doctor/blocks", {
      startAt: slot!.startAt,
      endAt: slot!.endAt,
      reason: "Synthetic move conflict",
    });
    expect(added.ok()).toBe(true);
    activeBlock = (await added.json()) as CalendarEntry;
    expect(
      (await write(patient.request, `/conversations/${id}/actions/${response.ui.actionId}/confirm`)).status(),
    ).toBe(409);
    const persisted = await scopedGet<Appointment>(patient.request, `/appointments/${booked.id}`);
    expect(persisted).toMatchObject({
      startAt: booked.startAt,
      doctorId: booked.doctorId,
      status: "CONFIRMED",
      version: booked.version,
    });
  } finally {
    if (activeBlock)
      await write(
        doctor.request,
        `/doctor/blocks/${activeBlock.id}`,
        { expectedVersion: activeBlock.version },
        "DELETE",
      );
    await Promise.all([patient.close(), doctor.close()]);
  }
});

test("FE-23/28 mobile patient action layout reflows and focused composer remains visible", async ({
  page,
}) => {
  await page.setViewportSize({ width: 320, height: 760 });
  await apiRegister(page.request, patientFixture("mobile"));
  await page.goto("/patient/chat");
  const composer = page.getByLabel("Message", { exact: true });
  await composer.focus();
  await composer.fill("Book an appointment");
  await expect(composer).toBeFocused();
  await expect(composer).toBeInViewport();
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
  await page.getByRole("button", { name: "Send message" }).click();
  await expect(page.getByRole("button", { name: /Dr\. Maya Ellis/ })).toBeVisible();
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
});

test("FE-21 private service answers are no-store and wrong role cannot list the clinician schedule", async ({
  page,
}) => {
  await apiRegister(page.request, patientFixture("privacy"));
  const profile = await page.request.get("/api/v1/auth/me");
  expect(profile.headers()["cache-control"]).toContain("no-store");
  const calendar = await page.request.get("/api/v1/doctor/availability-rules", {
    headers: { Origin: origin },
  });
  expect(calendar.status()).toBe(403);
  await page.goto("/doctor/schedule");
  await expect(page).toHaveURL(/\/patient\/chat/);
  await expect(page.getByRole("heading", { name: "Weekly hours", exact: true })).toHaveCount(0);
});

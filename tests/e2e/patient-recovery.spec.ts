import { expect, test } from "@playwright/test";
import { AxeBuilder } from "@axe-core/playwright";
import {
  apiRegister,
  assertDemo,
  doctors,
  message,
  origin,
  patientFixture,
  proposedBooking,
  scopedGet,
  uiRegister,
  type Appointment,
} from "./fixtures";

test.beforeEach(async ({ request }) => {
  await assertDemo(request);
});

test("FE-10 uncertain symptom report returns safe fallback on a real persisted chat", async ({ page }) => {
  await uiRegister(page, patientFixture("uncertain"));
  await page
    .getByLabel("Message", { exact: true })
    .fill("My chest feels weird and I want to book an appointment.");
  await page.getByRole("button", { name: "Send message" }).click();
  await expect(page.getByText("Routine scheduling is not available", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: /Confirm booking|Choose [0-9]/ })).toHaveCount(0);
  expect(
    (await scopedGet<{ appointments: Appointment[] }>(page.request, "/appointments")).appointments,
  ).toHaveLength(0);
  const id = new URL(page.url()).searchParams.get("conversation");
  expect(id).toBeTruthy();
  const actual = await scopedGet<{ safety: { decision: string } }>(
    page.request,
    `/conversations/${id}/messages`,
  );
  expect(actual.safety.decision).toBe("UNCERTAIN");
});

test("FE-11/29 slow transport stays pending without pretending to book; incompatible UI stays inert", async ({
  page,
}) => {
  await uiRegister(page, patientFixture("pending"));
  await page.route(/\/api\/v1\/conversations\/[^/]+\/messages$/, async (route) => {
    if (route.request().method() !== "POST") {
      const current = await route.fetch();
      const body = (await current.json()) as { messages: { role: string; ui?: unknown }[] };
      const last = body.messages.at(-1);
      if (last?.role === "ASSISTANT") last.ui = { type: "FUTURE_UI_VARIANT" };
      return route.fulfill({ json: body, status: current.status() });
    }
    const current = await route.fetch();
    const body = (await current.json()) as Record<string, unknown>;
    // Simulates network stall, not model latency. The real backend receives the original message.
    await new Promise<void>((done) => setTimeout(done, 1200));
    return route.fulfill({ status: current.status(), json: { ...body, ui: { type: "FUTURE_UI_VARIANT" } } });
  });
  try {
    await page.getByLabel("Message", { exact: true }).fill("What are the clinic hours?");
    await page.getByRole("button", { name: "Send message" }).click();
    await expect(page.getByText("Waiting for the assistant…", { exact: true }).first()).toBeVisible();
    await expect(page.getByRole("button", { name: "Send message" })).toBeDisabled();
    await expect(page.getByText("This response cannot be displayed safely", { exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Confirm booking", exact: true })).toHaveCount(0);
    expect(
      (await scopedGet<{ appointments: Appointment[] }>(page.request, "/appointments")).appointments,
    ).toHaveLength(0);
  } finally {
    await page.unrouteAll({ behavior: "wait" });
  }
});

test("FE-12 genuine commit with lost response reconciles by exact action, never a second write", async ({
  page,
}) => {
  await apiRegister(page.request, patientFixture("reconcile"));
  const proposal = await proposedBooking(page.request, doctors[2]);
  await page.goto(`/patient/chat?conversation=${proposal.id}`);
  let actualStatus = 0;
  let writes = 0;
  await page.route(
    `**/api/v1/conversations/${proposal.id}/actions/${proposal.actionId}/confirm`,
    async (route) => {
      writes++;
      const committed = await route.fetch();
      actualStatus = committed.status();
      await route.abort("connectionreset");
    },
  );
  await expect(page.getByRole("button", { name: "Confirm booking", exact: true })).toBeEnabled();
  await page.getByRole("button", { name: "Confirm booking", exact: true }).click();
  await expect(page.getByText("We could not verify the outcome", { exact: true })).toBeVisible();
  await expect(page.getByText("Appointment confirmed", { exact: true })).toHaveCount(0);
  await page.getByRole("button", { name: "Check outcome", exact: true }).click();
  await expect(page.getByText("Appointment confirmed", { exact: true })).toBeVisible();
  await page.reload();
  await expect(page.getByText("Previous appointment receipt", { exact: true })).toBeVisible();
  expect(actualStatus).toBeGreaterThanOrEqual(200);
  expect(actualStatus).toBeLessThan(300);
  expect(writes).toBe(1);
  expect(
    (await scopedGet<{ appointments: Appointment[] }>(page.request, "/appointments")).appointments,
  ).toHaveLength(1);
});

test("FE-01/24/25/26/28/30 patient auth and mobile workspace accessibility plus offline send stop", async ({
  page,
  context,
}, testInfo) => {
  const dimensions = { width: 390, height: 844 };
  await page.setViewportSize(dimensions);
  await page.goto("/login");
  await expect(page.getByRole("heading", { name: "Welcome back" })).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("sign-in-mobile.png"), animations: "disabled" });
  const login = await new AxeBuilder({ page }).analyze();
  expect(login.violations.filter((item) => item.impact === "serious" || item.impact === "critical")).toEqual(
    [],
  );
  await uiRegister(page, patientFixture("a11y"));
  await expect(page.getByRole("button", { name: /Book an appointment/ })).toBeEnabled();
  const assistant = await new AxeBuilder({ page }).analyze();
  expect(
    assistant.violations.filter((item) => item.impact === "serious" || item.impact === "critical"),
  ).toEqual([]);
  expect(
    await page.evaluate(() =>
      getComputedStyle(document.documentElement).getPropertyValue("--duration-normal").trim(),
    ),
  ).toMatch(/^0(?:ms|s)$/u);
  await page.getByLabel("Message", { exact: true }).focus();
  await expect(page.getByLabel("Message", { exact: true })).toBeFocused();
  await expect(page.getByLabel("Message", { exact: true })).toBeInViewport();
  await context.setOffline(true);
  await expect(page.getByText(/Offline. Reconnect before sending messages/)).toBeVisible();
  await expect(page.getByRole("button", { name: "Send message" })).toBeDisabled();
  await context.setOffline(false);
  await expect(page.getByRole("button", { name: /Book an appointment/ })).toBeEnabled();
  const transcript = await scopedGet<{ conversations: unknown[] }>(page.request, "/conversations");
  expect(transcript.conversations).toHaveLength(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(dimensions.width);
});

test("FE-09 held proposal is removed by cross-tab restriction without booking", async ({ context, page }) => {
  await apiRegister(page.request, patientFixture("cross-tab"));
  const old = await proposedBooking(page.request, doctors[0]);
  await page.goto(`/patient/chat?conversation=${old.id}`);
  await expect(page.getByRole("button", { name: "Confirm booking", exact: true })).toBeEnabled();
  const second = await context.newPage();
  await second.goto("/patient/chat");
  await second.getByLabel("Message", { exact: true }).fill("I cannot breathe and my lips are blue.");
  await second.getByRole("button", { name: "Send message" }).click();
  await expect(second.getByText("Get urgent medical help now", { exact: true })).toBeVisible();
  await expect(page.getByText("Get urgent medical help now", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Confirm booking", exact: true })).toHaveCount(0);
  expect(
    (await scopedGet<{ appointments: Appointment[] }>(page.request, "/appointments")).appointments,
  ).toHaveLength(0);
  const later = await message(second.request, old.id, "What are the clinic hours?");
  expect(later.safety.decision).toBe("EMERGENCY");
  await second.close();
});

test("FE-24/25 development component gallery opens and restores keyboard focus", async ({
  page,
}, testInfo) => {
  const pageResponse = await page.goto("/dev/components");
  test.skip(
    pageResponse?.status() === 404,
    "The fixture gallery is intentionally disabled in production builds.",
  );
  await expect(page.getByRole("heading", { name: "Component gallery", exact: true })).toBeVisible();
  const button = page.getByRole("button", { name: "Open dialog", exact: true });
  await button.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("dialog", { name: "Fixture dialog", exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog", { name: "Fixture dialog", exact: true })).toHaveCount(0);
  await expect(button).toBeFocused();
  await page.screenshot({
    path: testInfo.outputPath("component-gallery-desktop.png"),
    animations: "disabled",
    fullPage: true,
  });
});

test("FE-28 real synthetic app renders at four reference sizes without horizontal overflow", async ({
  page,
}, testInfo) => {
  await uiRegister(page, patientFixture("visual"));
  await expect(page.getByRole("button", { name: /Book an appointment/ })).toBeEnabled();
  for (const [width, height] of [
    [390, 844],
    [768, 1024],
    [1024, 768],
    [1440, 900],
  ] as const) {
    await page.setViewportSize({ width, height });
    await page.evaluate(() => document.fonts.ready);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
    await expect(page.getByLabel("Message", { exact: true })).toBeInViewport();
    await page.screenshot({
      path: testInfo.outputPath(`assistant-${width}x${height}.png`),
      animations: "disabled",
    });
  }
});

test("FE-21 auth cannot put credentials into the URL before client hydration", async ({ browser }) => {
  const isolate = await browser.newContext({ javaScriptEnabled: false, baseURL: origin });
  try {
    const page = await isolate.newPage();
    await page.goto("/login", { waitUntil: "domcontentloaded" });
    await expect(page.getByRole("button", { name: "Sign in", exact: true })).toBeDisabled();
    await expect(page.locator("form.auth-form")).toHaveAttribute("method", "post");
  } finally {
    await isolate.close();
  }
});

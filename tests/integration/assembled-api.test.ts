import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { NestExpressApplication } from "@nestjs/platform-express";
import type { Pool } from "pg";

const testUrl = process.env.TEST_DATABASE_URL;
const origin = "http://localhost:3000";
let db: Pool, app: NestExpressApplication, base: string;
type Session = { cookie: string; csrf: string; userId: string };

before(async () => {
  if (!testUrl) return;
  // Unlike the actual app, this process is deliberately restricted to the test database.
  const isolated = new URL(testUrl);
  assert.match(isolated.pathname, /(?:_ci|_audit|_test)$/);
  process.env.DATABASE_URL = testUrl;
  process.env.APP_ORIGIN = origin;
  process.env.AI_PROVIDER = "mock";
  process.env.SESSION_COOKIE_SECURE = "false";
  ({ db } = await import("../../apps/api/src/db.js"));
  const { createApp } = await import("../../apps/api/src/main.js");
  app = await createApp();
  await app.listen(0, "127.0.0.1");
  const port = (app.getHttpServer().address() as AddressInfo).port;
  base = `http://127.0.0.1:${port}/api/v1`;
});

after(async () => {
  if (app) await app.close();
  if (db) await db.end();
});
const options = { skip: !testUrl ? "requires explicit test PostgreSQL URL" : false };

async function register(): Promise<Session> {
  const input = {
    email: `proof-${randomUUID()}@example.test`,
    password: randomUUID(),
    displayName: "Synthetic Review",
  };
  const res = await fetch(base + "/auth/register", {
    method: "POST",
    headers: { origin, "content-type": "application/json" },
    body: JSON.stringify(input),
  });
  assert.equal(res.status, 201);
  const cookie = res.headers.get("set-cookie")?.split(";", 1)[0];
  assert.ok(cookie);
  const actor = (await res.json()) as { userId: string };
  const get = await fetch(base + "/auth/csrf", { headers: { cookie } });
  assert.equal(get.status, 200);
  const { token } = (await get.json()) as { token: string };
  return { cookie, csrf: token, userId: actor.userId };
}

function call(path: string, actor: Session, body?: unknown, extra: Record<string, string> = {}) {
  return fetch(base + path, {
    method: body === undefined ? "GET" : "POST",
    headers: {
      cookie: actor.cookie,
      ...(body === undefined
        ? {}
        : {
            origin,
            "content-type": "application/json",
            "x-csrf-token": actor.csrf,
            "idempotency-key": randomUUID(),
          }),
      ...extra,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

test(
  "assembled server protects private resources and never reflects malformed bodies (SEC-01/04/05/07)",
  options,
  async () => {
    const anonymous = await fetch(base + "/appointments");
    assert.equal(anonymous.status, 401);
    assert.equal(anonymous.headers.get("cache-control"), "no-store");
    assert.match(anonymous.headers.get("x-request-id") ?? "", /^[a-f0-9-]{36}$/u);
    const marker = "SYNTHETIC_DO_NOT_ECHO_RAW";
    const malformed = await fetch(base + "/auth/login", {
      method: "POST",
      headers: { origin, "content-type": "application/json" },
      body: '{"password":"' + marker,
    });
    assert.equal(malformed.status, 400);
    assert.doesNotMatch(await malformed.text(), new RegExp(marker, "u"));
    const large = await fetch(base + "/auth/login", {
      method: "POST",
      headers: { origin, "content-type": "application/json" },
      body: JSON.stringify({ bulk: "z".repeat(26_000) }),
    });
    assert.equal(large.status, 413);
    const a = await register(),
      b = await register();
    assert.equal((await call("/doctor/calendar", a)).status, 403);
    const create = await call("/conversations", a, {});
    assert.ok([200, 201].includes(create.status));
    const { id } = (await create.json()) as { id: string };
    assert.equal((await call(`/conversations/${id}/messages`, b)).status, 404);
    assert.equal(
      (
        await call(
          `/conversations/${id}/messages`,
          a,
          { text: "Show doctors", clientMessageId: randomUUID() },
          { origin: "https://bad.example.test" },
        )
      ).status,
      403,
    );
    const events = await db.query("SELECT count(*)::int AS count FROM messages WHERE conversation_id=$1", [
      id,
    ]);
    assert.equal(events.rows[0].count, 0);
  },
);

test("emergency latches across new conversations through the real API (SAFE-01/03)", options, async () => {
  const a = await register();
  const open = () =>
    call("/conversations", a, {}).then((r) => r.json()) as Promise<{
      id: string;
      safety: { decision: string };
    }>;
  const first = await open();
  const turn = await call(`/conversations/${first.id}/messages`, a, {
    text: "I can't breathe and I want to book an appointment.",
    clientMessageId: randomUUID(),
  });
  assert.ok([200, 201].includes(turn.status));
  const response = (await turn.json()) as {
    safety: { decision: string };
    ui: { type: string };
    assistant: { text: string };
  };
  assert.equal(response.safety.decision, "EMERGENCY");
  assert.equal(response.ui.type, "EMERGENCY_REFERRAL");
  assert.match(response.assistant.text, /emergency services/iu);
  const next = await open();
  assert.equal(next.safety.decision, "EMERGENCY");
  const retry = await call(`/conversations/${next.id}/messages`, a, {
    text: "Please book a visit tomorrow.",
    clientMessageId: randomUUID(),
  });
  const persisted = (await retry.json()) as { safety: { decision: string }; ui: { type: string } };
  assert.equal(persisted.safety.decision, "EMERGENCY");
  assert.equal(persisted.ui.type, "EMERGENCY_REFERRAL");
  assert.equal(
    (
      await db.query(
        "SELECT count(*)::int AS count FROM action_proposals WHERE patient_id=$1 AND status='PENDING'",
        [a.userId],
      )
    ).rows[0].count,
    0,
  );
});

test(
  "OpenAPI includes JSON private/resource and live endpoints; readiness is not promised (P01)",
  options,
  async () => {
    const spec = (await (await fetch(base + "/openapi.json")).json()) as { paths: Record<string, unknown> };
    for (const path of [
      "/api/v1/health/live",
      "/api/v1/auth/me",
      "/api/v1/appointments",
      "/api/v1/doctor/calendar",
    ]) {
      assert.ok(spec.paths[path], "OpenAPI missing a required path");
    }
    assert.equal((await fetch(base + "/health/live")).status, 200);
    // In this fixture no worker is running on this database.
    assert.equal((await fetch(base + "/health/ready")).status, 503);
    assert.equal(
      (await fetch(base + "/health/ready", { headers: { "x-forwarded-host": "localhost:3000" } })).status,
      404,
    );
  },
);

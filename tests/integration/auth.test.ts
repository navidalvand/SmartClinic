import "reflect-metadata";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import { after, before, describe, test } from "node:test";
import { Controller, Get, Module, Req, type INestApplication } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import type { Request } from "express";
import type { Pool } from "pg";

const testDsn = process.env.AUTH_TEST_DATABASE_URL ?? process.env.TEST_DATABASE_URL;
const origin = "http://localhost:3000";
const emailPrefix = `auth-spec-${randomBytes(8).toString("hex")}-`;
const password = () => randomBytes(24).toString("base64url");

type Profile = {
  userId: string;
  role: "PATIENT" | "DOCTOR";
  doctorId?: string;
  displayName: string;
  homePath: string;
};
type Failure = { error: { code: string; message: string; requestId: string } };

describe("Authentication HTTP and PostgreSQL [SEC-03/04/05/07/08]", { skip: !testDsn }, () => {
  let app: INestApplication;
  let base: string;
  let db: Pool;
  let hashPassword: (secret: string) => Promise<string>;

  before(async () => {
    assert.ok(testDsn);
    process.env.DATABASE_URL = testDsn;
    process.env.APP_ORIGIN = origin;
    process.env.SESSION_COOKIE_SECURE = "false";
    process.env.NODE_ENV = "test";
    const { AuthController, requireActor } = await import("../../apps/api/src/auth.js");
    ({ db } = await import("../../apps/api/src/db.js"));
    ({ hashPassword } = await import("../../apps/api/src/auth-password.js"));
    const { SafeExceptionFilter } = await import("../../apps/api/src/http.js");

    @Controller("test")
    class HarnessController {
      @Get("doctor-only")
      doctorOnly(@Req() req: Request) {
        return requireActor(req, "DOCTOR");
      }
    }
    @Module({ controllers: [AuthController, HarnessController] })
    class HarnessModule {}
    app = await NestFactory.create(HarnessModule, { logger: false, abortOnError: false });
    app.setGlobalPrefix("api/v1");
    app.useGlobalFilters(new SafeExceptionFilter());
    await app.listen(0, "127.0.0.1");
    const address = app.getHttpServer().address() as AddressInfo;
    base = `http://127.0.0.1:${address.port}/api/v1`;
  });

  after(async () => {
    if (app) await app.close();
    if (db) {
      // Only remove this run's generated test accounts and directly owned fixture dependencies.
      const prefix = emailPrefix + "%@example.test";
      try {
        await db.query(
          "DELETE FROM sessions WHERE user_id IN (SELECT id FROM users WHERE normalized_email LIKE $1)",
          [prefix],
        );
        await db.query(
          "DELETE FROM patient_safety_states WHERE patient_id IN (SELECT id FROM users WHERE normalized_email LIKE $1)",
          [prefix],
        );
        await db.query(
          "DELETE FROM doctors WHERE user_id IN (SELECT id FROM users WHERE normalized_email LIKE $1)",
          [prefix],
        );
        await db.query("DELETE FROM users WHERE normalized_email LIKE $1", [prefix]);
      } finally {
        await db.end();
      }
    }
  });

  function email(suffix: string) {
    return `${emailPrefix}${suffix}@example.test`;
  }

  async function send(
    path: string,
    opts: {
      method?: string;
      body?: unknown;
      cookie?: string;
      csrf?: string;
      requestOrigin?: string | null;
    } = {},
  ): Promise<Response> {
    const headers = new Headers();
    if (opts.requestOrigin !== null) headers.set("Origin", opts.requestOrigin ?? origin);
    if (opts.body !== undefined) headers.set("Content-Type", "application/json");
    if (opts.cookie) headers.set("Cookie", opts.cookie);
    if (opts.csrf) headers.set("X-CSRF-Token", opts.csrf);
    const init: RequestInit = { method: opts.method ?? "GET", headers };
    if (opts.body !== undefined) init.body = JSON.stringify(opts.body);
    return fetch(base + path, init);
  }

  async function failure(response: Response, status: number, code: string) {
    assert.equal(response.status, status);
    const data = (await response.json()) as Failure;
    assert.equal(data.error.code, code);
    assert.match(data.error.requestId, /^[0-9a-f-]{36}$/);
    assert.equal(response.headers.get("cache-control"), "no-store");
    return data.error.message;
  }

  function cookieFrom(response: Response) {
    const header = response.headers.get("set-cookie");
    assert.ok(header);
    assert.match(header, /^smartclinic_session=[a-f0-9]{64};/);
    assert.match(header, /; HttpOnly/i);
    assert.match(header, /; SameSite=Lax/i);
    assert.match(header, /; Path=\//i);
    assert.doesNotMatch(header, /; Domain=|; Secure/i);
    const pair = header.split(";")[0];
    assert.ok(pair);
    return pair;
  }

  async function register(suffix: string) {
    const address = email(suffix);
    const secret = password();
    const response = await send("/auth/register", {
      method: "POST",
      body: { email: address, password: secret, displayName: "Synthetic Patient" },
    });
    assert.equal(response.status, 201);
    return { cookie: cookieFrom(response), profile: (await response.json()) as Profile, address, secret };
  }

  async function csrf(session: string) {
    const response = await send("/auth/csrf", { cookie: session });
    assert.equal(response.status, 200);
    assert.match(response.headers.get("cache-control") ?? "", /no-store/);
    const result = (await response.json()) as { token: string };
    assert.match(result.token, /^[a-f0-9]{64}$/);
    return result.token;
  }

  test("registration creates a patient-only account and stores hashes, not the presented cookie", async () => {
    const signed = await register("registration");
    const { profile, address, secret, cookie } = signed;
    assert.equal(profile.role, "PATIENT");
    assert.equal(profile.homePath, "/patient/chat");
    assert.equal(profile.doctorId, undefined);
    assert.deepEqual(Object.keys(profile).sort(), ["displayName", "homePath", "role", "userId"]);
    const me = await send("/auth/me", { cookie, requestOrigin: null });
    assert.equal(me.status, 200);
    assert.match(me.headers.get("cache-control") ?? "", /no-store/);
    assert.deepEqual(await me.json(), profile);

    const row = (
      await db.query<{ password_hash: string; token_hash: string; csrf_secret: string; status: string }>(
        `SELECT u.password_hash,s.token_hash,s.csrf_secret,p.status
         FROM users u JOIN sessions s ON s.user_id=u.id JOIN patient_safety_states p ON p.patient_id=u.id
        WHERE u.normalized_email = $1`,
        [address],
      )
    ).rows[0];
    assert.ok(row);
    assert.match(row.password_hash, /^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
    assert.ok(!row.password_hash.includes(secret));
    assert.equal(row.status, "SAFE");
    const raw = cookie.slice(cookie.indexOf("=") + 1);
    assert.notEqual(row.token_hash, raw);
    assert.equal(row.token_hash, createHash("sha256").update(raw).digest("hex"));
    assert.notEqual(await csrf(cookie), row.csrf_secret);
  });

  test("origin, strict roles and inputs are checked before provisioning", async () => {
    const payload = { email: email("uncreated"), password: password(), displayName: "Synthetic Patient" };
    await failure(
      await send("/auth/register", { method: "POST", body: { ...payload, role: "DOCTOR" } }),
      400,
      "INVALID_INPUT",
    );
    await failure(
      await send("/auth/register", {
        method: "POST",
        body: payload,
        requestOrigin: "https://other.example.test",
      }),
      403,
      "ORIGIN_NOT_ALLOWED",
    );
    await failure(
      await send("/auth/register", { method: "POST", body: payload, requestOrigin: null }),
      403,
      "ORIGIN_NOT_ALLOWED",
    );
    await failure(
      await send("/auth/login", {
        method: "POST",
        body: { email: "broken' OR ''='", password: payload.password },
      }),
      400,
      "INVALID_INPUT",
    );
    await failure(
      await send("/auth/login", {
        method: "POST",
        body: { email: payload.email, password: payload.password, doctorId: profileMarker },
      }),
      400,
      "INVALID_INPUT",
    );
    const count = await db.query<{ count: string }>("SELECT count(*) FROM users WHERE normalized_email=$1", [
      payload.email,
    ]);
    assert.equal(count.rows[0]?.count, "0");
  });

  test("parallel registration of equivalent email values creates one patient and one session", async () => {
    const address = email("duplicate");
    const secret = password();
    const create = (value: string) =>
      send("/auth/register", {
        method: "POST",
        body: { email: value, password: secret, displayName: "Synthetic Patient" },
      });
    const results = await Promise.all([create(address), create(` ${address.toUpperCase()} `)]);
    const created = results.find((result) => result.status === 201);
    const rejected = results.find((result) => result.status === 409);
    assert.ok(created);
    assert.ok(rejected);
    assert.equal(((await created.json()) as Profile).role, "PATIENT");
    assert.equal(rejected.headers.get("set-cookie"), null);
    await failure(rejected, 409, "REGISTRATION_UNAVAILABLE");
    const counts = (
      await db.query<{ users: string; sessions: string; safety_states: string }>(
        `SELECT count(DISTINCT u.id) AS users, count(DISTINCT s.id) AS sessions,
              count(DISTINCT p.patient_id) AS safety_states
         FROM users u
         LEFT JOIN sessions s ON s.user_id=u.id
         LEFT JOIN patient_safety_states p ON p.patient_id=u.id
        WHERE u.normalized_email = $1`,
        [address],
      )
    ).rows[0];
    assert.deepEqual(counts, { users: "1", sessions: "1", safety_states: "1" });
  });

  test("successful login normalizes email, rotates the presented session and returns doctor scope only when provisioned", async () => {
    const patient = await register("rotate");
    const beforeToken = await csrf(patient.cookie);
    const response = await send("/auth/login", {
      method: "POST",
      body: { email: ` ${patient.address.toUpperCase()} `, password: patient.secret },
      cookie: patient.cookie,
    });
    assert.equal(response.status, 200);
    const rotated = cookieFrom(response);
    assert.notEqual(rotated, patient.cookie);
    assert.notEqual(await csrf(rotated), beforeToken);
    await failure(await send("/auth/me", { cookie: patient.cookie }), 401, "UNAUTHENTICATED");
    await failure(await send("/test/doctor-only", { cookie: rotated }), 403, "FORBIDDEN");

    const doctorEmail = email("doctor");
    const secret = password();
    const actor = (
      await db.query<{ id: string }>(
        `INSERT INTO users(normalized_email,password_hash,role,display_name)
         VALUES ($1,$2,'DOCTOR','Dr. Synthetic') RETURNING id`,
        [doctorEmail, await hashPassword(secret)],
      )
    ).rows[0];
    assert.ok(actor);
    const doctor = (
      await db.query<{ id: string }>("INSERT INTO doctors(user_id,specialty) VALUES ($1,$2) RETURNING id", [
        actor.id,
        "General practice",
      ])
    ).rows[0];
    assert.ok(doctor);
    const login = await send("/auth/login", {
      method: "POST",
      body: { email: doctorEmail, password: secret },
    });
    assert.equal(login.status, 200);
    const doctorCookie = cookieFrom(login);
    const doc = (await login.json()) as Profile;
    assert.deepEqual(doc, {
      userId: actor.id,
      role: "DOCTOR",
      doctorId: doctor.id,
      displayName: "Dr. Synthetic",
      homePath: "/doctor/calendar",
    });
    assert.equal((await send("/test/doctor-only", { cookie: doctorCookie })).status, 200);
    await db.query("UPDATE doctors SET active=false WHERE id=$1", [doctor.id]);
    await failure(await send("/auth/me", { cookie: doctorCookie }), 401, "UNAUTHENTICATED");
  });

  test("CSRF token cannot cross sessions, foreign or missing Origin is denied, and logout revokes", async () => {
    const first = await register("csrf-a");
    const second = await register("csrf-b");
    const firstToken = await csrf(first.cookie);
    const secondToken = await csrf(second.cookie);
    assert.notEqual(firstToken, secondToken);
    const logout = (cookie: string, token?: string, requestOrigin?: string | null) =>
      send("/auth/logout", { method: "POST", cookie, csrf: token, requestOrigin, body: {} });
    await failure(await logout(first.cookie), 403, "CSRF_INVALID");
    await failure(await logout(first.cookie, secondToken), 403, "CSRF_INVALID");
    await failure(await logout(first.cookie, firstToken, null), 403, "ORIGIN_NOT_ALLOWED");
    await failure(
      await logout(first.cookie, firstToken, "https://other.example.test"),
      403,
      "ORIGIN_NOT_ALLOWED",
    );
    assert.equal((await send("/auth/me", { cookie: first.cookie })).status, 200);
    const revoked = await logout(first.cookie, firstToken);
    assert.equal(revoked.status, 200);
    assert.deepEqual(await revoked.json(), { ok: true });
    assert.match(revoked.headers.get("set-cookie") ?? "", /^smartclinic_session=;/);
    await failure(await send("/auth/me", { cookie: first.cookie }), 401, "UNAUTHENTICATED");
    await failure(await send("/auth/csrf", { cookie: first.cookie }), 401, "UNAUTHENTICATED");
    assert.equal((await send("/auth/me", { cookie: second.cookie })).status, 200);
  });

  test("missing, ambiguous, expired and inactive sessions do not expose private profile or token", async () => {
    await failure(await send("/auth/me"), 401, "UNAUTHENTICATED");
    const user = await register("expiry");
    const malformedCookie = `${user.cookie}; ${user.cookie}`;
    await failure(await send("/auth/me", { cookie: malformedCookie }), 401, "UNAUTHENTICATED");
    await db.query(
      `UPDATE sessions SET created_at=clock_timestamp()-INTERVAL '2 days',
       expires_at=clock_timestamp()-INTERVAL '1 day' WHERE user_id=$1`,
      [user.profile.userId],
    );
    await failure(await send("/auth/me", { cookie: user.cookie }), 401, "UNAUTHENTICATED");
    await failure(await send("/auth/csrf", { cookie: user.cookie }), 401, "UNAUTHENTICATED");

    const inactive = await register("inactive");
    await db.query("UPDATE users SET active=false WHERE id=$1", [inactive.profile.userId]);
    await failure(await send("/auth/me", { cookie: inactive.cookie }), 401, "UNAUTHENTICATED");
  });

  test("credential failures are generic and account attempts are bounded", async () => {
    const user = await register("limiter");
    const loginBad = (address: string) =>
      send("/auth/login", {
        method: "POST",
        body: { email: address, password: password() },
      });
    const first = await failure(await loginBad(user.address), 401, "INVALID_CREDENTIALS");
    assert.equal(await failure(await loginBad(email("nonexistent")), 401, "INVALID_CREDENTIALS"), first);
    for (let i = 1; i < 12; i++) {
      await failure(await loginBad(user.address), 401, "INVALID_CREDENTIALS");
    }
    await failure(await loginBad(user.address), 429, "RATE_LIMITED");
  });

  test("HTTPS uses a Secure __Host- cookie; production cannot use insecure auth configuration", async () => {
    const { readAuthConfig } = await import("../../apps/api/src/auth.js");
    assert.throws(() => readAuthConfig({ NODE_ENV: "production", APP_ORIGIN: "http://localhost:3000" }));
    assert.throws(() => readAuthConfig({ APP_ORIGIN: "http://remote.example.test" }));
    assert.throws(() =>
      readAuthConfig({ APP_ORIGIN: "https://demo.example.test", SESSION_COOKIE_SECURE: "false" }),
    );
    const secureOrigin = "https://demo.example.test";
    process.env.APP_ORIGIN = secureOrigin;
    process.env.SESSION_COOKIE_SECURE = "true";
    try {
      const response = await send("/auth/register", {
        method: "POST",
        requestOrigin: secureOrigin,
        body: { email: email("secure"), password: password(), displayName: "Synthetic Patient" },
      });
      assert.equal(response.status, 201);
      const header = response.headers.get("set-cookie");
      assert.ok(header);
      assert.match(header, /^__Host-smartclinic_session=[0-9a-f]{64};/);
      assert.match(header, /; Secure/i);
      assert.match(header, /; HttpOnly/i);
      assert.match(header, /; SameSite=Lax/i);
      assert.match(header, /; Path=\//i);
      assert.doesNotMatch(header, /; Domain=/i);
    } finally {
      process.env.APP_ORIGIN = origin;
      process.env.SESSION_COOKIE_SECURE = "false";
    }
  });
});

const profileMarker = "00000000-0000-4000-8000-000000000001";

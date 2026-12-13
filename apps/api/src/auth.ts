import { Body, Controller, Get, Header, HttpCode, Post, Req, Res } from "@nestjs/common";
import {
  ApiBody,
  ApiCookieAuth,
  ApiHeader,
  ApiOperation,
  ApiResponse,
  ApiSecurity,
  ApiTags,
} from "@nestjs/swagger";
import type { CookieOptions, Request, Response } from "express";
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { PoolClient } from "pg";
import { z } from "zod";
import { db, transaction } from "./db";
import { ApiError } from "./http";
import { dummyPasswordHash, hashPassword, passwordWithinBounds, verifyPassword } from "./auth-password";

export type Actor = Readonly<{
  userId: string;
  role: "PATIENT" | "DOCTOR";
  doctorId?: string;
  displayName: string;
}>;

type AuthConfig = Readonly<{
  origin: string;
  secure: boolean;
  ttlSeconds: number;
  cookie: string;
}>;

type UserRow = {
  user_id: string;
  role: Actor["role"];
  display_name: string;
  doctor_id: string | null;
  password_hash: string;
};

type SessionRow = Omit<UserRow, "password_hash"> & { csrf_secret: string };

const LAX_HTTP_COOKIE = "smartclinic_session";
const SECURE_COOKIE = "__Host-smartclinic_session";
const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
const payloadError = () => new ApiError(400, "INVALID_INPUT", "Check the account details and try again.");
const invalidCredentials = () => new ApiError(401, "INVALID_CREDENTIALS", "Email or password is incorrect.");
const authRequired = () => new ApiError(401, "UNAUTHENTICATED", "Sign in to continue.");
const rateLimited = () => new ApiError(429, "RATE_LIMITED", "Too many attempts. Please wait and try again.");

const emailSchema = z
  .string()
  .trim()
  .max(254)
  .email()
  .transform((email) => email.toLowerCase());
const loginPasswordSchema = z.string().min(1).max(256);
const loginSchema = z.object({ email: emailSchema, password: loginPasswordSchema }).strict();
const registerSchema = z
  .object({
    email: emailSchema,
    password: loginPasswordSchema.refine(passwordWithinBounds),
    displayName: z
      .string()
      .trim()
      .min(2)
      .max(80)
      .refine((name) => !/[\p{Cc}\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u.test(name)),
  })
  .strict();

export function readAuthConfig(env: NodeJS.ProcessEnv = process.env): AuthConfig {
  const originValue = env.APP_ORIGIN ?? "http://localhost:3000";
  let origin: URL;
  try {
    origin = new URL(originValue);
  } catch {
    throw new Error("APP_ORIGIN must be an absolute web origin.");
  }
  if (
    originValue !== origin.origin ||
    !["https:", "http:"].includes(origin.protocol) ||
    origin.username ||
    origin.password
  ) {
    throw new Error("APP_ORIGIN must be a canonical origin without path, credentials or trailing slash.");
  }

  const setting = env.SESSION_COOKIE_SECURE;
  if (setting !== undefined && setting !== "true" && setting !== "false") {
    throw new Error("SESSION_COOKIE_SECURE must be true or false.");
  }
  const secure = origin.protocol === "https:";
  if (
    (setting !== undefined && (setting === "true") !== secure) ||
    (!secure &&
      (env.NODE_ENV === "production" || !["localhost", "127.0.0.1", "[::1]"].includes(origin.hostname)))
  ) {
    throw new Error("Insecure session cookies are permitted only on local development/test origins.");
  }

  const ttlValue = env.SESSION_TTL_SECONDS ?? "28800";
  const ttlSeconds = Number(ttlValue);
  if (
    !/^\d+$/.test(ttlValue) ||
    !Number.isSafeInteger(ttlSeconds) ||
    ttlSeconds < 60 ||
    ttlSeconds > 604800
  ) {
    throw new Error("SESSION_TTL_SECONDS must be an integer between 60 and 604800.");
  }
  return { origin: origin.origin, secure, ttlSeconds, cookie: secure ? SECURE_COOKIE : LAX_HTTP_COOKIE };
}

function assertTrustedOrigin(req: Request, config: AuthConfig): void {
  if (req.headers.origin !== config.origin) {
    throw new ApiError(403, "ORIGIN_NOT_ALLOWED", "This request did not originate from Smart Clinic.");
  }
}

function readCookie(req: Request, name: string): string | undefined {
  const header = req.headers.cookie;
  if (!header || header.length > 8192) return undefined;
  let value: string | undefined;
  for (const rawPart of header.split(";")) {
    const part = rawPart.trim();
    const prefix = `${name}=`;
    if (!part.startsWith(prefix)) continue;
    // Reject ambiguous duplicate/path-shadowed cookies instead of picking one.
    if (value !== undefined) return undefined;
    value = part.slice(prefix.length);
  }
  return value && /^[a-f0-9]{64}$/.test(value) ? value : undefined;
}

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function csrfFor(secret: string, token: string): string {
  return createHmac("sha256", Buffer.from(secret, "hex"))
    .update("smartclinic/csrf/v1\0")
    .update(token)
    .digest("hex");
}

function matchesCsrf(actual: string | string[] | undefined, expected: string): boolean {
  return (
    typeof actual === "string" &&
    /^[a-f0-9]{64}$/.test(actual) &&
    timingSafeEqual(Buffer.from(actual, "hex"), Buffer.from(expected, "hex"))
  );
}

function toActor(row: Omit<UserRow, "password_hash">): Actor {
  if (row.role === "PATIENT") {
    return { userId: row.user_id, role: "PATIENT", displayName: row.display_name };
  }
  if (row.role !== "DOCTOR" || !row.doctor_id) throw authRequired();
  return { userId: row.user_id, role: "DOCTOR", displayName: row.display_name, doctorId: row.doctor_id };
}

function publicProfile(actor: Actor) {
  return { ...actor, homePath: actor.role === "DOCTOR" ? "/doctor/calendar" : "/patient/chat" };
}

async function currentSession(
  req: Request,
  config: AuthConfig,
): Promise<{
  actor: Actor;
  csrf: string;
  tokenHash: string;
}> {
  const needsCsrf = !SAFE_METHODS.has(req.method);
  if (needsCsrf) assertTrustedOrigin(req, config);
  const token = readCookie(req, config.cookie);
  if (!token) throw authRequired();

  const tokenHash = sha256(token);
  const result = await db.query<SessionRow>(
    `SELECT u.id AS user_id, u.role, u.display_name, d.id AS doctor_id, s.csrf_secret
       FROM sessions s
       JOIN users u ON u.id = s.user_id AND u.active
       LEFT JOIN doctors d ON d.user_id = u.id AND d.active AND u.role='DOCTOR'
      WHERE s.token_hash = $1 AND s.revoked_at IS NULL AND s.expires_at > clock_timestamp()
        AND (u.role = 'PATIENT' OR (u.role = 'DOCTOR' AND d.id IS NOT NULL))`,
    [tokenHash],
  );
  const row = result.rows[0];
  if (!row || !/^[a-f0-9]{64}$/.test(row.csrf_secret)) throw authRequired();
  const csrf = csrfFor(row.csrf_secret, token);
  if (needsCsrf && !matchesCsrf(req.headers["x-csrf-token"], csrf)) {
    throw new ApiError(403, "CSRF_INVALID", "Refresh your session and try again.");
  }
  return { actor: toActor(row), csrf, tokenHash };
}

/** Resolve a server-side principal. Required on every private controller entry point. */
export async function requireActor(req: Request, role?: Actor["role"]): Promise<Actor> {
  const { actor } = await currentSession(req, readAuthConfig());
  if (role && actor.role !== role) {
    throw new ApiError(403, "FORBIDDEN", "This action is not available for your account.");
  }
  return actor;
}

const ATTEMPT_WINDOW = 15 * 60 * 1000;
const MAX_BUCKETS = 8192;
const attempts = new Map<string, { count: number; resetAt: number }>();
let nextCleanup = 0;
let hashesInFlight = 0;

function charge(key: string, limit: number, now: number): void {
  if (now >= nextCleanup) {
    for (const [bucket, state] of attempts) {
      if (state.resetAt <= now) attempts.delete(bucket);
    }
    nextCleanup = now + 30_000;
  }
  const state = attempts.get(key);
  if (state && state.resetAt > now) {
    if (state.count >= limit) throw rateLimited();
    state.count += 1;
    return;
  }
  if (!state && attempts.size >= MAX_BUCKETS) throw rateLimited();
  attempts.set(key, { count: 1, resetAt: now + ATTEMPT_WINDOW });
}

function chargeAttempt(req: Request, flow: "login" | "register", email?: string): void {
  const now = Date.now();
  // Trust only Express's configured ingress address attribution. Do not read
  // a raw forwarding header or turn on broad proxy trust in this module.
  if (!email)
    charge(`${flow}:ip:${req.ip ?? req.socket.remoteAddress ?? "unknown"}`, flow === "login" ? 100 : 30, now);
  else charge(`${flow}:account:${sha256(email)}`, flow === "login" ? 12 : 6, now);
}

async function boundedHash<T>(run: () => Promise<T>): Promise<T> {
  if (hashesInFlight >= 8) throw rateLimited();
  hashesInFlight++;
  try {
    return await run();
  } finally {
    hashesInFlight--;
  }
}

function flags(config: AuthConfig): CookieOptions {
  return { httpOnly: true, secure: config.secure, sameSite: "lax", path: "/" };
}

async function insertSession(
  client: PoolClient,
  userId: string,
  config: AuthConfig,
  oldToken: string | undefined,
): Promise<string> {
  if (oldToken) {
    await client.query(
      "UPDATE sessions SET revoked_at=clock_timestamp() WHERE token_hash=$1 AND revoked_at IS NULL",
      [sha256(oldToken)],
    );
  }
  const token = randomBytes(32).toString("hex");
  await client.query(
    `INSERT INTO sessions(user_id, token_hash, csrf_secret, expires_at)
           VALUES ($1, $2, $3, clock_timestamp() + $4::integer * INTERVAL '1 second')`,
    [userId, sha256(token), randomBytes(32).toString("hex"), config.ttlSeconds],
  );
  return token;
}

const originHeader = { name: "Origin", description: "Exact configured frontend origin.", required: true };
const profileSchema = {
  type: "object",
  required: ["userId", "role", "displayName", "homePath"],
  properties: {
    userId: { type: "string", format: "uuid" },
    role: { type: "string", enum: ["PATIENT", "DOCTOR"] },
    displayName: { type: "string" },
    doctorId: { type: "string", format: "uuid" },
    homePath: { type: "string", enum: ["/patient/chat", "/doctor/calendar"] },
  },
};

@ApiTags("auth")
@Controller("auth")
export class AuthController {
  @Post("register")
  @ApiOperation({ summary: "Register a patient and establish a new session" })
  @ApiHeader(originHeader)
  @ApiBody({
    schema: {
      type: "object",
      additionalProperties: false,
      required: ["email", "password", "displayName"],
      properties: {
        email: { type: "string", format: "email", maxLength: 254 },
        password: { type: "string", format: "password", minLength: 12, maxLength: 128 },
        displayName: { type: "string", minLength: 2, maxLength: 80 },
      },
    },
  })
  @ApiResponse({ status: 201, schema: profileSchema })
  @ApiResponse({ status: 409, description: "Registration unavailable." })
  @ApiResponse({ status: 429, description: "Too many registration attempts." })
  @Header("Cache-Control", "private, no-store")
  async register(@Req() req: Request, @Res({ passthrough: true }) res: Response, @Body() body: unknown) {
    const config = readAuthConfig();
    assertTrustedOrigin(req, config);
    chargeAttempt(req, "register");
    const parsed = registerSchema.safeParse(body);
    if (!parsed.success) throw payloadError();
    const { email, password, displayName } = parsed.data;
    chargeAttempt(req, "register", email);
    const encoded = await boundedHash(() => hashPassword(password));

    const result = await transaction(async (client) => {
      const row = (
        await client.query<{ id: string }>(
          `INSERT INTO users(normalized_email,password_hash,role,display_name)
               VALUES ($1,$2,'PATIENT',$3)
          ON CONFLICT(normalized_email) DO NOTHING RETURNING id`,
          [email, encoded, displayName],
        )
      ).rows[0];
      if (!row) {
        throw new ApiError(
          409,
          "REGISTRATION_UNAVAILABLE",
          "Unable to create the account. Try signing in or contact the clinic.",
        );
      }
      await client.query("INSERT INTO patient_safety_states(patient_id) VALUES ($1)", [row.id]);
      const actor: Actor = { userId: row.id, displayName, role: "PATIENT" };
      return {
        actor,
        token: await insertSession(client, actor.userId, config, readCookie(req, config.cookie)),
      };
    });
    res.cookie(config.cookie, result.token, { ...flags(config), maxAge: config.ttlSeconds * 1000 });
    return publicProfile(result.actor);
  }

  @Post("login")
  @ApiOperation({ summary: "Sign in and rotate the presented session" })
  @ApiHeader(originHeader)
  @ApiBody({
    schema: {
      type: "object",
      additionalProperties: false,
      required: ["email", "password"],
      properties: {
        email: { type: "string", format: "email", maxLength: 254 },
        password: { type: "string", format: "password", maxLength: 256 },
      },
    },
  })
  @ApiResponse({ status: 200, schema: profileSchema })
  @ApiResponse({ status: 401, description: "Invalid credentials." })
  @ApiResponse({ status: 429, description: "Too many sign-in attempts." })
  @HttpCode(200)
  @Header("Cache-Control", "private, no-store")
  async login(@Req() req: Request, @Res({ passthrough: true }) res: Response, @Body() body: unknown) {
    const config = readAuthConfig();
    assertTrustedOrigin(req, config);
    chargeAttempt(req, "login");
    const parsed = loginSchema.safeParse(body);
    if (!parsed.success) throw payloadError();
    const { email, password } = parsed.data;
    chargeAttempt(req, "login", email);
    const row = (
      await db.query<UserRow>(
        `SELECT u.id AS user_id, u.role, u.display_name, u.password_hash, d.id AS doctor_id
         FROM users u LEFT JOIN doctors d ON d.user_id = u.id AND d.active AND u.role='DOCTOR'
        WHERE u.normalized_email = $1 AND u.active
          AND (u.role = 'PATIENT' OR (u.role = 'DOCTOR' AND d.id IS NOT NULL))`,
        [email],
      )
    ).rows[0];
    const valid = await boundedHash(async () => {
      const absent = await dummyPasswordHash();
      return verifyPassword(row?.password_hash ?? absent, password);
    });
    if (!valid || !row) throw invalidCredentials();

    const result = await transaction(async (client) => {
      // Re-read and hold active account state through session issuance.
      const current = (
        await client.query<UserRow>(
          `SELECT u.id AS user_id, u.role, u.display_name, u.password_hash, d.id AS doctor_id
           FROM users u LEFT JOIN doctors d ON d.user_id = u.id AND d.active AND u.role='DOCTOR'
          WHERE u.id = $1 AND u.active AND u.password_hash = $2
            AND (u.role = 'PATIENT' OR (u.role = 'DOCTOR' AND d.id IS NOT NULL)) FOR SHARE OF u`,
          [row.user_id, row.password_hash],
        )
      ).rows[0];
      if (!current) throw invalidCredentials();
      const actor = toActor(current);
      return {
        actor,
        token: await insertSession(client, actor.userId, config, readCookie(req, config.cookie)),
      };
    });
    res.cookie(config.cookie, result.token, { ...flags(config), maxAge: config.ttlSeconds * 1000 });
    return publicProfile(result.actor);
  }

  @Post("logout")
  @ApiOperation({ summary: "Revoke the current session" })
  @ApiHeader(originHeader)
  @ApiSecurity({ cookie: [], csrf: [] })
  @ApiResponse({
    status: 200,
    schema: { type: "object", properties: { ok: { type: "boolean", enum: [true] } } },
  })
  @ApiResponse({ status: 401, description: "Not signed in." })
  @ApiResponse({ status: 403, description: "Origin or CSRF check failed." })
  @HttpCode(200)
  @Header("Cache-Control", "private, no-store")
  async logout(@Req() req: Request, @Res({ passthrough: true }) res: Response, @Body() body: unknown) {
    if (body !== undefined && !z.object({}).strict().safeParse(body).success) throw payloadError();
    const config = readAuthConfig();
    const { tokenHash } = await currentSession(req, config);
    await db.query(
      "UPDATE sessions SET revoked_at=clock_timestamp() WHERE token_hash=$1 AND revoked_at IS NULL",
      [tokenHash],
    );
    res.clearCookie(config.cookie, flags(config));
    return { ok: true };
  }

  @Get("me")
  @ApiOperation({ summary: "Read the authenticated, role-scoped account profile" })
  @ApiCookieAuth()
  @ApiResponse({ status: 200, schema: profileSchema })
  @ApiResponse({ status: 401, description: "Not signed in." })
  @Header("Cache-Control", "private, no-store")
  async me(@Req() req: Request) {
    return publicProfile(await requireActor(req));
  }

  @Get("csrf")
  @ApiOperation({ summary: "Read the CSRF token bound to the current session" })
  @ApiCookieAuth()
  @ApiResponse({
    status: 200,
    schema: {
      type: "object",
      required: ["token"],
      properties: { token: { type: "string", pattern: "^[a-f0-9]{64}$" } },
    },
  })
  @ApiResponse({ status: 401, description: "Not signed in." })
  @Header("Cache-Control", "private, no-store")
  async csrf(@Req() req: Request) {
    return { token: (await currentSession(req, readAuthConfig())).csrf };
  }
}

import { test } from "node:test";
import assert from "node:assert/strict";
import { readConfig } from "../../apps/api/src/config";

const local = {
  DATABASE_URL: "postgresql://localhost/smartclinic",
  NODE_ENV: "test",
} satisfies NodeJS.ProcessEnv;
test("local synthetic configuration defaults and loopback", () => {
  const config = readConfig(local);
  assert.equal(config.AI_PROVIDER, "mock");
  assert.equal(config.SESSION_COOKIE_SECURE, false);
  assert.equal(config.CLINIC_TIMEZONE, "Asia/Tehran");
});
test("rejects insecure production and non-loopback HTTP", () => {
  assert.throws(() => readConfig({ ...local, NODE_ENV: "production" }), /APP_ORIGIN/u);
  assert.throws(() => readConfig({ ...local, APP_ORIGIN: "http://example.test" }), /SESSION_COOKIE_SECURE/u);
});
test("real provider cannot start with absent model IDs or a missing key", () => {
  assert.throws(
    () => readConfig({ ...local, AI_PROVIDER: "openai" }),
    /AI_API_KEY.*AI_CHAT_MODEL.*AI_SAFETY_MODEL.*AI_SUMMARY_MODEL/u,
  );
});
test("configuration errors never echo raw credential values", () => {
  assert.throws(
    () => readConfig({ ...local, DATABASE_URL: "wrong:dev-synthetic-do-not-echo" }),
    (e: unknown) => e instanceof Error && !e.message.includes("do-not-echo"),
  );
});

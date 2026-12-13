import { spawn } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";

const apiPort = "4100";
const webPort = process.env.PORT ?? "10000";
const internalToken = process.env.INTERNAL_READINESS_TOKEN;
const publicUrl = new URL(process.env.RENDER_EXTERNAL_URL ?? "");
if (publicUrl.protocol !== "https:" || !internalToken || !process.env.DATABASE_URL) {
  throw new Error("The Render demo requires its HTTPS URL, database, and internal readiness token.");
}
if (!/^\d{1,5}$/u.test(webPort) || Number(webPort) < 1 || Number(webPort) > 65535 || webPort === apiPort) {
  throw new Error("The public port must be valid and distinct from the private API port.");
}

const runtimeEnv = {
  ...process.env,
  NODE_ENV: "production",
  APP_ORIGIN: publicUrl.origin,
  API_ORIGIN: `http://127.0.0.1:${apiPort}`,
  PORT: apiPort,
  BIND_HOST: "127.0.0.1",
  SESSION_COOKIE_SECURE: "true",
  AI_PROVIDER: "mock",
  NOTIFICATION_PROVIDER: "logging",
};

const children = new Set();
const stopping = new AbortController();

function stop(code) {
  if (stopping.signal.aborted) return;
  process.exitCode = code;
  stopping.abort();
  for (const child of children) child.kill("SIGTERM");
  setTimeout(() => {
    for (const child of children) child.kill("SIGKILL");
  }, 10_000).unref();
}

function run(label, args, env = runtimeEnv, cwd = process.cwd()) {
  const child = spawn(process.execPath, args, { cwd, env, stdio: "inherit" });
  children.add(child);
  return new Promise((resolve, reject) => {
    child.once("error", () => {
      children.delete(child);
      reject(new Error(`${label} could not start`));
    });
    child.once("exit", (code, signal) => {
      children.delete(child);
      if (code === 0) resolve();
      else reject(new Error(`${label} exited with ${signal ?? code}`));
    });
  });
}

function fail(error) {
  if (stopping.signal.aborted) return;
  console.error(error.message);
  stop(1);
}

function supervise(label, args, env, cwd) {
  void run(label, args, env, cwd)
    .then(() => fail(new Error(`${label} stopped unexpectedly`)))
    .catch(fail);
}

async function waitForReadiness() {
  const url = new URL("/api/v1/health/ready", runtimeEnv.API_ORIGIN);
  for (let attempt = 0; attempt < 30; attempt += 1) {
    const signal = AbortSignal.any([stopping.signal, AbortSignal.timeout(1500)]);
    const response = await fetch(url, {
      headers: { Authorization: `Bearer ${internalToken}` },
      signal,
    }).catch(() => undefined);
    if (response?.ok) return;
    await sleep(1000, undefined, { signal: stopping.signal });
  }
  throw new Error("The private API, database, or worker did not become ready.");
}

async function start() {
  await run("Database migration", ["scripts/migrate.mjs"]);
  stopping.signal.throwIfAborted();

  // Only the isolated fixture process runs in non-production mode.
  await run("Synthetic seed", ["apps/api/dist/apps/api/src/seed.js"], {
    ...runtimeEnv,
    NODE_ENV: "development",
    DEMO_SEED_ENABLED: "true",
  });
  stopping.signal.throwIfAborted();

  for (const key of Object.keys(runtimeEnv)) {
    if (/^DEMO_(PATIENT|DOCTOR)_PASSWORD/u.test(key)) delete runtimeEnv[key];
  }
  supervise("API", ["apps/api/dist/apps/api/src/main.js"]);
  supervise("Worker", ["apps/api/dist/apps/api/src/worker.js"]);
  await waitForReadiness();

  const webEnv = { ...runtimeEnv, PORT: webPort };
  delete webEnv.DATABASE_URL;
  delete webEnv.INTERNAL_READINESS_TOKEN;
  supervise("Web", ["node_modules/next/dist/bin/next", "start", "--hostname", "0.0.0.0"], webEnv, "apps/web");
}

process.once("SIGINT", () => stop(0));
process.once("SIGTERM", () => stop(0));
void start().catch(fail);

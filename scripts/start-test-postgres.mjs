import EmbeddedPostgres from "embedded-postgres";
import { mkdir, stat } from "node:fs/promises";
import { resolve } from "node:path";

// Isolated disposable Postgres: loopback only, synthetic test data, never a production migrator.
const directory = resolve(process.env.TEST_PG_DIR ?? "");
if (!process.env.TEST_PG_DIR || directory === process.cwd())
  throw new Error("Provide an isolated TEST_PG_DIR");
const port = Number(process.env.TEST_PG_PORT ?? 15432);
const password = process.env.TEST_PG_PASSWORD;
if (!password || password.length < 16 || !Number.isInteger(port) || port < 1024 || port > 65535)
  throw new Error("Test DB needs a loopback port and an explicit temporary password");
await mkdir(directory, { recursive: true, mode: 0o700 });
const pg = new EmbeddedPostgres({
  databaseDir: directory,
  port,
  user: "smartclinic",
  password,
  persistent: true,
  postgresFlags: [
    "-h",
    "127.0.0.1",
    "-c",
    "unix_socket_directories=",
    "-c",
    "dynamic_shared_memory_type=mmap",
  ],
  authMethod: "scram-sha-256",
  onLog() {},
  onError() {
    console.error("Embedded PostgreSQL reported an error.");
  },
});
try {
  const existing = await stat(resolve(directory, "PG_VERSION"))
    .then(() => true)
    .catch((error) => {
      if (error.code === "ENOENT") return false;
      throw error;
    });
  if (!existing) await pg.initialise();
  await pg.start();
  const client = pg.getPgClient("postgres", "127.0.0.1");
  await client.connect();
  try {
    for (const name of ["smartclinic", "smartclinic_ci", "smartclinic_audit", "smartclinic_worker"]) {
      const existing = await client.query("SELECT 1 FROM pg_database WHERE datname=$1", [name]);
      if (!existing.rowCount) await client.query("CREATE DATABASE " + client.escapeIdentifier(name));
    }
  } finally {
    await client.end();
  }
  console.info("ISOLATED_POSTGRES_READY");
  let stopping = false;
  async function stop() {
    if (stopping) return;
    stopping = true;
    try {
      await pg.stop();
    } catch {
      process.exitCode = 1;
    }
  }
  process.once("SIGINT", () => void stop());
  process.once("SIGTERM", () => void stop());
} catch (error) {
  console.error(error instanceof Error ? error.name : "PostgresStartError");
  process.exitCode = 1;
}

import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

const require = createRequire(import.meta.url);
const packagePath = require.resolve("prisma/package.json");
const cli = join(dirname(packagePath), require(packagePath).bin.prisma);
const result = spawnSync(
  process.execPath,
  [cli, "migrate", "deploy", "--schema", "packages/database/prisma/schema.prisma"],
  {
    env: { ...process.env, DATABASE_URL: process.env.MIGRATION_DATABASE_URL ?? process.env.DATABASE_URL },
    stdio: "inherit",
  },
);
if (result.error) {
  console.error("Could not run Prisma Migrate.");
  process.exitCode = 1;
} else {
  process.exitCode = result.status ?? 1;
}

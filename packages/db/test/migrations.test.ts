/**
 * The committed migrations must produce exactly what schema.prisma describes. Checking that
 * replays them in a shadow database (`SHADOW_DATABASE_URL`, see README.md).
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { MIGRATIONS_DIR, migrationDirs } from "./sql.js";

const PACKAGE_DIR = fileURLToPath(new URL("..", import.meta.url));
const PRISMA_BIN = `${PACKAGE_DIR}node_modules/.bin/prisma`;

/** Migrations applied to the AWS database, with the SHA-256 of their migration.sql. */
const APPLIED: Record<string, string> = {
  "20261207000000_init": "d751254dc1c58e0476aaac2db9c8a039cfc5c518c1704127cd797315ca4d2a63",
  "20261220000000_listing_checks": "cc063dce4b250bcde1e499b26bbae70e8b78815a8dc98be08476d4d6341c381c",
};

describe("migrations", () => {
  it("are named <14-digit timestamp>_<name>", () => {
    for (const dir of migrationDirs()) expect(dir).toMatch(/^\d{14}_[a-z0-9_]+$/);
  });

  it("never edit one already applied to the AWS database", () => {
    // A migration that has run is history: change the schema with a new migration instead.
    for (const [dir, sha256] of Object.entries(APPLIED)) {
      const sql = readFileSync(`${MIGRATIONS_DIR}${dir}/migration.sql`);
      expect(createHash("sha256").update(sql).digest("hex"), dir).toBe(sha256);
    }
  });

  // Replaying the migrations needs a throwaway PostgreSQL (the shadow database), so this runs
  // only with SHADOW_DATABASE_URL set, as `pnpm --filter @greenroom/api test:db` does.
  it.skipIf(!process.env.SHADOW_DATABASE_URL)(
    "replay to exactly what schema.prisma describes",
    () => {
      const diff = schemaDiff(["--from-migrations", "prisma/migrations"]);
      // --exit-code: 0 = no difference, 2 = a difference (printed), 1 = an error.
      expect(diff.status, diff.output).toBe(0);
    },
    120_000,
  );
});

function schemaDiff(from: string[]): { status: number | null; output: string } {
  const run = spawnSync(
    PRISMA_BIN,
    ["migrate", "diff", ...from, "--to-schema", "prisma/schema.prisma", "--script", "--exit-code"],
    {
      cwd: PACKAGE_DIR,
      encoding: "utf8",
      env: { ...process.env, PRISMA_HIDE_UPDATE_MESSAGE: "1", CHECKPOINT_DISABLE: "1" },
    },
  );
  return { status: run.status, output: `${run.stdout}${run.stderr}` };
}

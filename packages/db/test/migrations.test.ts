/**
 * The committed migrations must produce exactly what schema.prisma describes.
 * Needs no database: `prisma migrate diff --from-empty` renders the schema as SQL.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { MIGRATIONS_DIR, migrationDirs } from "./sql.js";

const PACKAGE_DIR = fileURLToPath(new URL("..", import.meta.url));
const PRISMA_BIN = `${PACKAGE_DIR}node_modules/.bin/prisma`;

function schemaAsSql(): string {
  return execFileSync(
    PRISMA_BIN,
    [
      "migrate",
      "diff",
      "--from-empty",
      "--to-schema",
      "prisma/schema.prisma",
      "--script",
    ],
    {
      cwd: PACKAGE_DIR,
      encoding: "utf8",
      env: { ...process.env, PRISMA_HIDE_UPDATE_MESSAGE: "1", CHECKPOINT_DISABLE: "1" },
    },
  );
}

describe("migrations", () => {
  it("are named <14-digit timestamp>_<name>", () => {
    for (const dir of migrationDirs()) expect(dir).toMatch(/^\d{14}_[a-z0-9_]+$/);
  });

  it("match schema.prisma (single-migration check)", () => {
    const dirs = migrationDirs();
    // While there is one migration it must equal the whole schema. Once a second
    // migration exists, replace this with `prisma migrate diff --from-migrations
    // prisma/migrations --to-schema prisma/schema.prisma --exit-code` against a
    // shadow database (local Docker PostgreSQL), see README.md.
    expect(dirs).toHaveLength(1);
    const expected = schemaAsSql();
    // Prisma exits 0 with no output when its schema engine fails; never pass on that.
    expect(expected).toContain("CREATE TABLE");
    const committed = readFileSync(`${MIGRATIONS_DIR}${dirs[0]}/migration.sql`, "utf8");
    expect(committed.trim()).toBe(expected.trim());
  }, 60_000);
});

/**
 * Writes packages/contracts/schema/** from the zod schemas. Run with `pnpm codegen`.
 * Removes stale *.schema.json files so a renamed schema cannot linger.
 */
import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { emitJsonSchemas } from "../src/json-schema.js";

const schemaDir = join(dirname(fileURLToPath(import.meta.url)), "..", "schema");

const files = emitJsonSchemas();
const wanted = new Set(files.map((f) => f.path));

for (const entry of readdirSync(schemaDir, { recursive: true, withFileTypes: true })) {
  if (!entry.isFile() || !entry.name.endsWith(".schema.json")) continue;
  const rel = relative(schemaDir, join(entry.parentPath, entry.name)).split("\\").join("/");
  if (!wanted.has(rel)) rmSync(join(schemaDir, rel));
}

for (const file of files) {
  const target = join(schemaDir, file.path);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, file.content);
}

console.log(
  `Wrote ${files.length} JSON Schema files to ${relative(process.cwd(), schemaDir) || "."}`,
);

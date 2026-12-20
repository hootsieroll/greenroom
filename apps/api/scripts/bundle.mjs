// Bundles each compiled Lambda entry point (in dist/, built by tsc with decorator
// metadata) into one ESM file for Lambda: dist-lambda/<name>/index.mjs. infra deploys
// each folder as one function's code (see LAMBDA_BUNDLES in infra/lib/*-stack.ts).
import { build } from "esbuild";
import { rmSync } from "node:fs";

/** Bundle folder name → compiled entry point, relative to dist/. */
const ENTRY_POINTS = {
  api: "lambda.js",
  "lookup-events": "handlers/lookup-events.js",
  "get-sources": "handlers/get-sources.js",
  "submit-event-candidates": "handlers/submit-event-candidates.js",
  "record-source-fetch": "handlers/record-source-fetch.js",
  "ingest-worker": "handlers/ingest-worker.js",
};

const outdir = new URL("../dist-lambda/", import.meta.url).pathname;
rmSync(outdir, { recursive: true, force: true });

const bundle = (name, entry) =>
  build({
    entryPoints: [new URL(`../dist/${entry}`, import.meta.url).pathname],
    outfile: `${outdir}${name}/index.mjs`,
    bundle: true,
    platform: "node",
    target: "node22",
    format: "esm",
    minify: true,
    // Keep class names: Nest prints them in logs and errors.
    keepNames: true,
    sourcemap: true,
    sourcesContent: false,
    legalComments: "none",
    // Prefer packages' ESM builds when they ship one.
    mainFields: ["module", "main"],
    // CommonJS dependencies (Nest, Express, pg) call require(); give the ESM bundle one.
    banner: {
      js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);",
    },
    // Everything is bundled, the AWS SDK included (the runtime's copy may lack rds-signer).
    external: [
      // Optional Nest integrations that Nest loads only if installed. We use none of them.
      "@nestjs/microservices",
      "@nestjs/microservices/*",
      "@nestjs/websockets",
      "@nestjs/websockets/*",
      "class-transformer",
      "class-transformer/*",
      "class-validator",
      // Optional native binding of pg; the pure-JS client is used.
      "pg-native",
    ],
    logLevel: "warning",
  });

await Promise.all(Object.entries(ENTRY_POINTS).map(([name, entry]) => bundle(name, entry)));

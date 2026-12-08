// Bundles the compiled Lambda entry (dist/lambda.js, built by tsc with decorator
// metadata) into one ESM file for Lambda: dist-lambda/index.mjs. infra deploys that folder.
import { build } from "esbuild";
import { rmSync } from "node:fs";

const outdir = new URL("../dist-lambda/", import.meta.url).pathname;
rmSync(outdir, { recursive: true, force: true });

await build({
  entryPoints: [new URL("../dist/lambda.js", import.meta.url).pathname],
  outfile: `${outdir}index.mjs`,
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

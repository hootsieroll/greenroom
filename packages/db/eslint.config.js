// @ts-check
import js from "@eslint/js";
import { defineConfig, globalIgnores } from "eslint/config";
import tseslint from "typescript-eslint";

export default defineConfig([
  globalIgnores(["dist/**", "src/generated/**", "node_modules/**"]),
  js.configs.recommended,
  ...tseslint.configs.strict,
]);

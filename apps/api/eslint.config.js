// @ts-check
import js from "@eslint/js";
import { defineConfig, globalIgnores } from "eslint/config";
import tseslint from "typescript-eslint";

export default defineConfig([
  globalIgnores(["dist/**", "dist-lambda/**", "node_modules/**"]),
  js.configs.recommended,
  ...tseslint.configs.strict,
  {
    // Build scripts run on Node.
    files: ["scripts/**/*.mjs"],
    languageOptions: { globals: { URL: "readonly" } },
  },
  {
    rules: {
      // Nest modules are empty classes that carry a @Module decorator.
      "@typescript-eslint/no-extraneous-class": ["error", { allowWithDecorator: true }],
    },
  },
]);

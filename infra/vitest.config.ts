import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    // Synthesizing a stack bundles little but loads all of aws-cdk-lib; give
    // the first test in each file room on a cold cache.
    testTimeout: 30_000,
  },
});

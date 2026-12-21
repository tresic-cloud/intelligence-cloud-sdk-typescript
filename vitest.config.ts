import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const live = process.env.IC_LIVE === "1";

export default defineConfig({
  resolve: {
    // the testing module imports the SDK by its package name: in this repo that is the source
    alias: { "@intelligence-cloud/sdk": fileURLToPath(new URL("./src/index.ts", import.meta.url)) },
  },
  test: {
    include: ["tests/**/*.test.ts"],
    testTimeout: live ? 300_000 : 15_000,
    hookTimeout: live ? 300_000 : 15_000,
    // the live suite signs in once per client: never run its files in parallel
    fileParallelism: !live,
    // npm run test:coverage: the SDK source only (reports go to coverage/, which git ignores)
    coverage: { provider: "v8", include: ["src/**"], reporter: ["text", "json-summary"] },
  },
});

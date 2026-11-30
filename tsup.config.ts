import { defineConfig } from "tsup";

export default defineConfig({
  // the testing module is its own entry; it imports the main entry by name, so both builds share one set of classes
  entry: { index: "src/index.ts", testing: "src/testing/index.ts" },
  external: ["@intelligence-cloud/sdk"],
  format: ["esm", "cjs"],
  dts: true,
  target: "node20",
  platform: "node",
  sourcemap: false,
  clean: true,
  splitting: false,
  treeshake: true,
});

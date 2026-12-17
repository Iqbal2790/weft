import { resolve } from "node:path";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      "@weft/shared": resolve(__dirname, "packages/shared/src/index.ts"),
      "@weft/gateway": resolve(__dirname, "packages/gateway/src/index.ts"),
      "@weft/cli": resolve(__dirname, "packages/cli/src/index.ts"),
    },
  },
  test: {
    environment: "node",
    include: ["tests/**/*.test.ts"],
  },
});


import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    setupFiles: ["./tests/temporary-directory.ts"],
    include: ["tests/**/*.test.ts"],
  },
});

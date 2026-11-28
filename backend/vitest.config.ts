import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    // The data dir holds the downloaded browser and its profiles: thousands of files,
    // some of them written by whichever user ran the app, which is neither worth
    // scanning nor always readable from here.
    env: {
      DB_PATH: process.env.DB_PATH ?? ":memory:",
      JWT_SECRET: process.env.JWT_SECRET ?? "bemby-tests-only-isolated-secret-do-not-deploy",
    },
    maxWorkers: 4,
    exclude: ["**/node_modules/**", "**/dist/**", "data/**"],
  },
});

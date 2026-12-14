import dotenv from "dotenv";
import { defineConfig } from "@playwright/test";
import path from "node:path";
import { fileURLToPath } from "node:url";
import dns from "node:dns";

dns.setServers(["1.1.1.1", "8.8.8.8"]);

const frontendDirectory = path.dirname(fileURLToPath(import.meta.url));

dotenv.config({ path: path.join(frontendDirectory, ".env.e2e") });

const requiredEnvironment = [
  "JAMIFY_E2E_MONGODB_URI",
  "JAMIFY_E2E_REDIS_URL",
  "JAMIFY_E2E_JWT_SECRET"
];

const missingEnvironment = requiredEnvironment.filter((name) => !process.env[name]);

if (missingEnvironment.length > 0) {
  throw new Error(
    "Scheduler integration tests require the isolated E2E MongoDB database, Redis instance, and JWT secret. " +
      `Set: ${missingEnvironment.join(", ")}. See e2e/README.md.`
  );
}

export default defineConfig({
  testDir: "./e2e",
  testMatch: "playback-scheduler.spec.js",
  workers: 1,
  timeout: 30_000,
  reporter: [["list"]]
});

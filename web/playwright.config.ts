// Browser smoke tests (`just e2e`). scripts/e2e.sh builds the release-style
// binary, starts it on E2E_URL with its own database, then runs these.
import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "e2e",
  fullyParallel: false,
  workers: 1,
  retries: 0,
  expect: { timeout: 15_000 },
  reporter: process.env.CI ? [["list"], ["github"]] : "list",
  use: {
    baseURL: process.env.E2E_URL ?? "http://localhost:3100",
    trace: "retain-on-failure",
  },
  projects: [{
    name: "chromium",
    use: {
      browserName: "chromium",
      // The map is drawn with WebGL: let headless Chromium do it in software where there's no GPU (CI).
      launchOptions: { args: ["--enable-unsafe-swiftshader", "--use-angle=swiftshader", "--ignore-gpu-blocklist"] },
    },
  }],
});

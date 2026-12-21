import { defineConfig, devices } from "@playwright/test";

const baseURL = process.env.APP_URL;
if (!baseURL) throw new Error("Set APP_URL to the running app container, for example http://localhost:3000");

// One account and one database for the whole run, so the steps run in order in one browser.
export default defineConfig({
  testDir: "tests",
  fullyParallel: false,
  workers: 1,
  forbidOnly: Boolean(process.env.CI),
  retries: 0,
  outputDir: "test-results",
  reporter: process.env.CI ? [["list"], ["html", { open: "never", outputFolder: "reports/e2e" }]] : "list",
  use: {
    baseURL,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    launchOptions: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH } : {},
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
});

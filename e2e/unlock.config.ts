import { defineConfig, devices } from "@playwright/test";

// The unlock test against the machine that unlock/setup.sh makes; see .github/workflows/checks.yml.
const { APP_URL, UNLOCK_CERT_SPKI, PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH } = process.env;
if (!APP_URL || !UNLOCK_CERT_SPKI) throw new Error("Load the variables that e2e/unlock/setup.sh writes to e2e/unlock/.env");

export default defineConfig({
  testDir: "unlock",
  workers: 1,
  forbidOnly: Boolean(process.env.CI),
  retries: 0,
  timeout: 180_000,
  outputDir: "test-results",
  reporter: process.env.CI ? [["list"], ["html", { open: "never", outputFolder: "reports/e2e" }]] : "list",
  use: {
    baseURL: APP_URL,
    screenshot: "only-on-failure",
    launchOptions: {
      ...(PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ? { executablePath: PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH } : {}),
      args: [
        `--host-resolver-rules=MAP ${new URL(APP_URL).hostname} 127.0.0.1`,
        // Passkeys refuse a page with a certificate error, so the browser takes this one certificate as good.
        `--ignore-certificate-errors-spki-list=${UNLOCK_CERT_SPKI}`,
        // The address is this machine, whatever proxy the machine uses.
        "--no-proxy-server",
      ],
    },
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
});

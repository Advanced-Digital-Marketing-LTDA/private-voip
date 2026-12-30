import { createServer } from "node:http";
import { loadUnlockConfig } from "../config.js";
import { readPasskeyCopy } from "../passkeyCopy.js";
import { createUnlockApp } from "../unlock.js";
import { socketHelper } from "../unlockHelper.js";

// Runs beside the app, off the encrypted volume (the `unlock` service in docker-compose.yml).
// Opening the volume takes seconds, and asking Coolify to start the app 30 at most.
const HELPER_TIMEOUT_MS = 120_000;

const config = loadUnlockConfig(process.env);
const app = createUnlockApp(config, () => readPasskeyCopy(config.passkeysFile), socketHelper(config.socket, HELPER_TIMEOUT_MS));
const server = createServer((req, res) => app.handle(req, res));
server.listen(config.port, () => {
  console.log(JSON.stringify({ event: "unlock_listening", port: config.port }));
});

for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => server.close());
}

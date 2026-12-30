import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import pg from "pg";
import { createApp } from "./app.js";
import { loadConfig, loadNtfyPassword, loadPasskeysFile, loadTwilioConfig, loadVapidPem, loadVoiceConfig } from "./config.js";
import { findUnsafeDatabaseUser } from "./dbSafety.js";
import { mediaHost } from "./mediaHost.js";
import { copyPasskeys } from "./passkeyCopy.js";
import { pusher, vapidKeyFromPem } from "./push.js";
import { startCatchUp } from "./texts.js";
import { loadVoiceSdk } from "./voice.js";

const config = loadConfig(process.env);
const twilio = loadTwilioConfig(process.env, (path) => readFileSync(path, "utf8"));
const vapid = vapidKeyFromPem(loadVapidPem(process.env, (path) => readFileSync(path, "utf8")));
const ntfy = { origin: config.ntfyOrigin, password: loadNtfyPassword(process.env, (path) => readFileSync(path, "utf8")) };
const voice = { config: loadVoiceConfig(process.env, (path) => readFileSync(path, "utf8")), sdk: loadVoiceSdk() };
const passkeysFile = loadPasskeysFile(process.env);

const problems = await findUnsafeDatabaseUser(config.databaseUrl);
if (problems.length > 0) {
  for (const reason of problems) {
    console.error(JSON.stringify({ event: "startup_refused", reason }));
  }
  process.exit(1);
}

const pool = new pg.Pool({ connectionString: config.databaseUrl, max: 5, connectionTimeoutMillis: 5000 });
// An idle connection that the database drops (a restart, for example) is reported here,
// outside any query; without a listener Node would stop the app. The pool drops that
// connection itself, and the next query opens a new one.
pool.on("error", (err) => {
  console.error(JSON.stringify({ event: "db_pool_error", message: String(err) }));
});

// The unlock service checks passkeys while this database is locked away, so it has a copy.
await copyPasskeys(pool, passkeysFile);

// Files being sent as MMS, held in memory until Twilio has fetched them.
const host = mediaHost();
// Web Push to subscribed devices, with no content: only "a text" or "a call" came in.
const push = pusher(pool, vapid, config.appOrigin, ntfy, fetch);
const app = createApp(pool, config, twilio, fetch, host, push, voice, () => copyPasskeys(pool, passkeysFile));
const server = createServer((req, res) => app.handle(req, res));

server.listen(config.port, () => {
  console.log(JSON.stringify({ event: "listening", port: config.port }));
});

// Texts that arrived while the app was down, and media still on Twilio: now, and every
// few minutes after.
const catchUp = startCatchUp(pool, twilio, host, fetch, push);

for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => {
    catchUp.stop();
    server.close();
    void pool.end();
  });
}

// Prints a one-time link that adds a passkey. This is the only way to add one: there is
// no sign-up page. Run it inside the app container:
//   node dist/src/bin/enroll.js
import pg from "pg";
import { createEnrollmentToken, ENROLLMENT_TTL_MS } from "../auth.js";
import { loadConfig } from "../config.js";

const config = loadConfig(process.env);
const pool = new pg.Pool({ connectionString: config.databaseUrl, max: 1 });
try {
  const token = await createEnrollmentToken(pool);
  // The token goes after '#', so the browser never sends it in a URL or a log line.
  console.log(`${config.appOrigin}/enroll#${token}`);
  console.log(`Open it within ${ENROLLMENT_TTL_MS / 60_000} minutes. It works once.`);
} finally {
  await pool.end();
}

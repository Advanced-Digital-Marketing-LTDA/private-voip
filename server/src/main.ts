import { createServer } from "node:http";
import pg from "pg";
import { createApp } from "./app.js";
import { loadConfig } from "./config.js";
import { findUnsafeDatabaseUser } from "./dbSafety.js";

const config = loadConfig(process.env);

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

const app = createApp(pool, config);
const server = createServer((req, res) => app.handle(req, res));

server.listen(config.port, () => {
  console.log(JSON.stringify({ event: "listening", port: config.port }));
});

for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => {
    server.close();
    void pool.end();
  });
}

// Stands in for Coolify's API: POST /api/v1/applications/<uuid>/restart with the right token
// brings the phone app's containers up again, as a restart in Coolify does. While the file
// `refuse` exists it answers 503 instead.
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:https";

const { TOKEN, UUID, WORK } = process.env;
const [docker, ...compose] = readFileSync(`${WORK}/compose`, "utf8").trim().split("\n");

createServer({ key: readFileSync(`${WORK}/key.pem`), cert: readFileSync(`${WORK}/cert.pem`) }, (req, res) => {
  const status = () => {
    if (req.headers.authorization !== `Bearer ${TOKEN}`) return 401;
    if (req.method !== "POST" || req.url !== `/api/v1/applications/${UUID}/restart`) return 404;
    return existsSync(`${WORK}/refuse`) ? 503 : 200;
  };
  res.statusCode = status();
  console.log("asked for a restart, answered", res.statusCode);
  if (res.statusCode === 200) spawn(docker, [...compose, "up", "-d", "--force-recreate", "app", "unlock"], { stdio: "inherit" });
  res.end("{}");
}).listen(8443, "127.0.0.1");

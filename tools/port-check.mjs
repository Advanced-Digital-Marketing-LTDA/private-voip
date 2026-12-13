// Port check: run from outside the server after every deploy. Passes (exit 0)
// only if the server refuses a TCP connection to the Postgres port.
// Run: node tools/port-check.mjs <server IP address> [port]
// Takes an IP address, not a domain: a domain can point at a proxy in front of the server.
import { connect, isIP } from "node:net";
import { pathToFileURL } from "node:url";

/** Resolves to "refused", "connected", "timeout" or "error: <code>". */
export function probe(host, port, timeoutMs = 10_000) {
  return new Promise((resolve) => {
    const socket = connect({ host, port });
    const finish = (result) => {
      socket.destroy();
      resolve(result);
    };
    socket.setTimeout(timeoutMs, () => finish("timeout"));
    socket.once("connect", () => finish("connected"));
    socket.once("error", (err) => finish(err.code === "ECONNREFUSED" ? "refused" : `error: ${err.code ?? err.message}`));
  });
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const host = process.argv[2];
  const port = Number(process.argv[3] ?? 5432);
  if (!host || isIP(host) === 0 || !Number.isInteger(port) || port < 1 || port > 65535) {
    console.error("usage: node tools/port-check.mjs <server IP address> [port]");
    process.exit(2);
  }
  const result = await probe(host, port);
  if (result === "refused") {
    console.log(`port check passed: port ${port} refused the connection`);
  } else {
    console.error(`port check failed: port ${port} gave "${result}", expected the connection to be refused`);
    process.exit(1);
  }
}

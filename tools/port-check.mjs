// Port check: run from outside the server after every deploy. Passes (exit 0)
// only if the server refuses a TCP connection to the Postgres port.
// Run: SERVER_ADDRESS=<server IP address> node tools/port-check.mjs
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
  const host = process.env.SERVER_ADDRESS ?? "";
  const port = 5432;
  if (isIP(host) === 0) {
    console.error("SERVER_ADDRESS must be the server's public IP address");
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

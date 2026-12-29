import { connect } from "node:net";

export type HelperCommand = "status" | "unlock" | "start";

/** Asks the server's unlock helper (deploy/unlock/helper.sh) and resolves to its one-line answer. */
export type Helper = (command: HelperCommand, passphrase?: string) => Promise<string>;

/** Asks through the helper's Unix socket, one request at a time. An error never holds the passphrase. */
export function socketHelper(path: string, timeoutMs: number): Helper {
  let last: Promise<unknown> = Promise.resolve();
  return (command, passphrase) => {
    const answer = last.then(() => ask(path, timeoutMs, passphrase === undefined ? `${command}\n` : `${command}\n${passphrase}\n`));
    last = answer.catch(() => {});
    return answer;
  };
}

function ask(path: string, timeoutMs: number, request: string): Promise<string> {
  return new Promise((resolve, reject) => {
    let answer = "";
    const socket = connect(path);
    const timer = setTimeout(() => socket.destroy(new Error(`no answer from the unlock helper within ${timeoutMs} ms`)), timeoutMs);
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      answer += chunk;
    });
    socket.on("error", reject);
    socket.on("close", () => {
      clearTimeout(timer);
      if (answer.endsWith("\n")) resolve(answer.slice(0, -1));
      else reject(new Error("the unlock helper closed the connection with no answer"));
    });
    socket.end(request);
  });
}

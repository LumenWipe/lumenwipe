// Run with the image's own Node by scripts/check-provider-connections.sh. Node's fetch uses what
// src/lib/utils/provider-connections.ts sets only while the undici package and the undici inside Node
// share it. When they stop, nothing fails: the API goes back to new connections for most of its calls.
import { readFileSync } from "node:fs";
import { createSecureServer } from "node:http2";
import { setTimeout as pause } from "node:timers/promises";
import "/app/apps/api/dist/main.js";
import { newConnection } from "/app/apps/api/dist/lib/utils/provider-connections.js";

/** Node on its own drops a connection that nobody has used for four seconds. */
const LONGER_THAN_NODE_MS = 5_000;
const AT_ONCE = 3;
const LIMIT_MS = 120_000;

const tls = { key: readFileSync("/check/key.pem"), cert: readFileSync("/check/cert.pem") };

async function problemsWith(maxVersion) {
  const connections = [];
  let opened = 0;
  let openedByTheFirst;
  let refuses = false;
  let httpVersion;
  const server = createSecureServer(
    { ...tls, maxVersion, allowHTTP1: true, http1Options: { keepAliveTimeout: 0 } },
    (request, response) => {
      httpVersion = request.httpVersion;
      response.end("ok");
    }
  );
  server.on("connection", (socket) => {
    opened += 1;
    if (refuses) socket.destroy();
  });
  server.on("secureConnection", (socket) => {
    openedByTheFirst ??= opened;
    connections.push(socket);
  });
  await new Promise((listening) => server.listen(0, listening));
  const url = `https://localhost:${server.address().port}`;
  const ask = async (dispatcher) =>
    (await fetch(url, { method: "POST", body: "{}", dispatcher })).text();
  const closeAll = async () => {
    for (const socket of connections) socket.destroy();
    await pause(100);
  };

  await Promise.all(Array.from({ length: AT_ONCE }, () => ask()));
  const before = connections.length;
  await pause(LONGER_THAN_NODE_MS);
  await ask();
  const kept = connections.length === before;

  await ask(newConnection);
  await pause(100);
  const itsOwn = connections.length > before && connections.at(-1).destroyed;

  await closeAll();
  globalThis.gc();
  await ask();
  const resumed = connections.at(-1).isSessionReused();

  await closeAll();
  refuses = true;
  await ask().catch(() => undefined);
  refuses = false;
  await ask();
  const forgotten = !connections.at(-1).isSessionReused();

  return [
    httpVersion !== "1.1" && `it speaks HTTP/${httpVersion} and not HTTP/1.1`,
    openedByTheFirst < AT_ONCE && "calls made at once wait for the first connection to open",
    !kept && `a connection is gone after ${LONGER_THAN_NODE_MS / 1_000} s without use`,
    !itsOwn && "a request that asks for a new connection does not get one of its own",
    !resumed && "a new connection does not resume the last TLS session",
    !forgotten && "a TLS session is offered again after a connection that failed with it",
  ].flatMap((problem) => (problem ? [`${maxVersion}: ${problem}`] : []));
}

function end(problems) {
  for (const problem of problems) console.log(`::error::provider connections, ${problem}`);
  if (problems.length === 0) console.log("the connections to the providers are as they should be");
  process.exit(problems.length === 0 ? 0 : 1);
}

setTimeout(() => end([`no answer in ${LIMIT_MS / 1_000} s`]), LIMIT_MS);
// One after the other: a session belongs to a host, and both servers are the same one.
end([...(await problemsWith("TLSv1.2")), ...(await problemsWith("TLSv1.3"))]);

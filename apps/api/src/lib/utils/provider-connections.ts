import { TLSSocket } from "node:tls";
import { Agent, buildConnector, Pool, setGlobalDispatcher } from "undici";
import { horizonProviders, VALID_NETWORKS } from "@/config/networks";

/** How long a connection that nobody uses is kept. Node's own four seconds end before the same person
 *  asks for anything else, and a new connection costs two or three trips to the provider. */
const IDLE_MS = 240_000;

/** Horizon closes its end after 60 seconds. Ours closes first, so that no request leaves on a
 *  connection that is going away. */
const HORIZON_IDLE_MS = 55_000;

/** How long a connection to `origin` is kept while nobody uses it. */
export function idleLimitMs(origin: string): number {
  const isHorizon = VALID_NETWORKS.flatMap(horizonProviders).some(
    ({ url }) => URL.parse(url)?.origin === origin
  );
  return isHorizon ? HORIZON_IDLE_MS : IDLE_MS;
}

/** The last TLS session of each host. A new connection that resumes it costs about half the
 *  processor time. */
const sessions = new Map<string, Buffer>();

const connect: buildConnector.connector = (options, callback) => {
  const { hostname } = options;
  const open = buildConnector({ allowH2: false, session: sessions.get(hostname) });
  open(options, (...result) => {
    const [error, socket] = result;
    // The session may be what the provider refused, and only a connection that opens brings another.
    if (error) sessions.delete(hostname);
    if (socket instanceof TLSSocket) {
      socket.on("session", (session: Buffer) => sessions.set(hostname, session));
    }
    callback(...result);
  });
};

/** HTTP/1.1, and said twice: unless the pool knows it too, it opens one connection to learn what the
 *  provider speaks, and everything else waits for that one. */
const http1 = { connect, allowH2: false };

/** Opens a connection for each request and closes it after the answer. For a request that is not made
 *  again: a connection kept since an earlier one may be gone, and nothing else would find out. */
export const newConnection = new Agent({ ...http1, pipelining: 0 });

/**
 * Sets how every `fetch` of this process reaches a provider, the ones of the Stellar SDK included.
 * They speak HTTP/1.1: over HTTP/2 the calls made at once share one connection, and the RPC providers
 * answer a few of them first and the rest one trip later.
 */
export function keepProviderConnections(): void {
  setGlobalDispatcher(
    new Agent({
      ...http1,
      factory: (origin, options) =>
        new Pool(origin, { ...options, keepAliveTimeout: idleLimitMs(String(origin)) }),
    })
  );
}

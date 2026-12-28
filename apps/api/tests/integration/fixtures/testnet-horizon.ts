import { Horizon, Keypair } from "@stellar/stellar-sdk";

/** Public testnet servers run by different operators, in the order they are tried. */
export const TESTNET_HORIZONS = [
  "https://horizon-testnet.stellar.org",
  "https://rpc.ankr.com/http/stellar_testnet_horizon",
] as const;
const PROBE_TIMEOUT_MS = 10_000;

/** Nobody funded the account asked for, so a server that can read accounts answers 404. */
async function readsAccounts(url: string, ask: typeof fetch): Promise<boolean> {
  const answer = await ask(`${url}/accounts/${Keypair.random().publicKey()}`, {
    signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
  }).catch(() => null);
  return answer?.status === 404;
}

export async function firstThatReadsAccounts(ask: typeof fetch = fetch): Promise<string> {
  for (const url of TESTNET_HORIZONS) {
    if (await readsAccounts(url, ask)) return url;
  }
  // None can: the test fails with the first one's own error.
  return TESTNET_HORIZONS[0];
}

let chosen: Promise<string> | undefined;

/**
 * The testnet Horizon of a funded run, chosen once: the tests write through it and setup-env.ts
 * gives it to the code under test. With a single fixed server, an outage of its account reads
 * fails these tests on every pull request.
 */
export function testnetHorizonUrl(): Promise<string> {
  chosen ??= firstThatReadsAccounts();
  return chosen;
}

/** Asks for uncompressed answers: the second server labels a long refusal as gzip when it is not. */
export async function testnetHorizon(): Promise<Horizon.Server> {
  return new Horizon.Server(await testnetHorizonUrl(), {
    headers: { "accept-encoding": "identity" },
  });
}

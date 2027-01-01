import { expect, test } from "bun:test";
import { rpcProviders } from "@/config/networks";
import {
  CODE_CHANGES,
  eventsThrough,
  MAX_CODE_CHANGES,
} from "@/lib/defi-positions/testnet-direct-read";
import { buildRpcServer } from "@/lib/stellar/rpc";

// Read-only against every configured RPC. A remembered list of AMM pools stays in use while the
// provider names no change of code in it, and a provider that stopped returning those changes would
// answer the same as one that has none. Networks see several a week, so this looks back until it
// finds one. Opt-in like every integration test: `bun run test:integration`.
const RUN_INTEGRATION = !!process.env.LUMENWIPE_RUN_INTEGRATION;

/** How far one `getEvents` call looks, and how far back a provider keeps events. */
const LEDGERS_PER_CALL = 10_000;
const LEDGERS_KEPT = 120_000;

for (const network of ["testnet", "mainnet"] as const) {
  for (const [i, provider] of rpcProviders(network).entries()) {
    const name = `RPC provider ${i + 1} of ${network}`;
    const server = buildRpcServer(network, { provider });
    const changesSince = (startLedger: number) =>
      server.getEvents({ startLedger, filters: [CODE_CHANGES], limit: MAX_CODE_CHANGES });

    test.skipIf(!RUN_INTEGRATION)(
      `${name} returns the changes of a contract's code`,
      async () => {
        const { sequence } = await server.getLatestLedger();
        for (let back = LEDGERS_PER_CALL; back < LEDGERS_KEPT; back += LEDGERS_PER_CALL) {
          const startLedger = sequence - back;
          const { events } = await changesSince(startLedger);
          if (events.length === 0) continue;
          expect(events[0]!.type).toBe("system");
          expect(events[0]!.contractId?.contractId()).toMatch(/^C/);
          expect(events[0]!.ledger).toBeGreaterThanOrEqual(startLedger);
          return;
        }
        throw new Error(`${name}: no change of code in the last ${LEDGERS_KEPT} ledgers`);
      },
      60_000
    );

    test.skipIf(!RUN_INTEGRATION)(
      `${name} says how far it looked for them`,
      async () => {
        const { sequence } = await server.getLatestLedger();
        const recent = await changesSince(sequence - 100);
        expect(eventsThrough(recent)).toBe(recent.latestLedger);
        const startLedger = sequence - 3 * LEDGERS_PER_CALL;
        expect(eventsThrough(await changesSince(startLedger))).toBeLessThan(sequence);
      },
      60_000
    );
  }
}

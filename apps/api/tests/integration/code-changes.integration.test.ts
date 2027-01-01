import { expect, test } from "bun:test";
import { CODE_CHANGES } from "@/lib/defi-positions/testnet-direct-read";
import { getRpcServer } from "@/lib/stellar/rpc";

// Read-only against the live RPCs. A remembered list of AMM pools stays in use while the provider
// names no change of code in it, and a provider that stopped returning those changes would answer
// the same as one that has none. Networks see several a week, so this looks back until it finds one.
// Opt-in like every integration test: `bun run test:integration`.
const RUN_INTEGRATION = !!process.env.LUMENWIPE_RUN_INTEGRATION;

/** How far one `getEvents` call looks, and how far back a provider keeps events. */
const LEDGERS_PER_CALL = 10_000;
const LEDGERS_KEPT = 120_000;

for (const network of ["testnet", "mainnet"] as const) {
  test.skipIf(!RUN_INTEGRATION)(
    `the ${network} RPC returns the changes of a contract's code`,
    async () => {
      const rpc = getRpcServer(network);
      const { sequence } = await rpc.getLatestLedger();
      for (let back = LEDGERS_PER_CALL; back < LEDGERS_KEPT; back += LEDGERS_PER_CALL) {
        const startLedger = sequence - back;
        const { events } = await rpc.getEvents({ startLedger, filters: [CODE_CHANGES], limit: 1 });
        if (events.length === 0) continue;
        expect(events[0]!.type).toBe("system");
        expect(events[0]!.contractId?.contractId()).toMatch(/^C/);
        expect(events[0]!.ledger).toBeGreaterThanOrEqual(startLedger);
        return;
      }
      throw new Error(`no change of code on ${network} in the last ${LEDGERS_KEPT} ledgers`);
    },
    60_000
  );
}

import { afterAll, expect, test } from "bun:test";
import { codeMatchesEntry, entriesForNetwork } from "@/lib/contract-registry";
import { readLiveCodeIdentity, type CodeIdentity } from "@/lib/stellar/contract-instance";
import { getRpcServer } from "@/lib/stellar/rpc";
import { ReadStatusRecorder } from "../support/read-status";

// Read-only against live testnet RPC: no account, no transaction, no funds. The testnet half of the
// registry comparison in mainnet-registry.integration.test.ts. A testnet entry that drifts (an
// upstream upgrade or a testnet reset) leaves testnet exits on that protocol halted at the registry
// gate, so the on-chain monitors run this file next to the mainnet one, every hour.
// Opt-in like every integration test: `bun run test:integration`.
const RUN_INTEGRATION = !!process.env.LUMENWIPE_RUN_INTEGRATION;

// Shares the status file with the mainnet comparison in the same run; the recorder merges the two.
const readStatus = new ReadStatusRecorder();
afterAll(() => readStatus.write(process.env.REGISTRY_STATUS_FILE));

test.skipIf(!RUN_INTEGRATION)(
  "every verifiedLive testnet registry entry still runs its recorded code on live testnet, reached the recorded way",
  async () => {
    const rpc = getRpcServer("testnet");
    // Testnet entries only: a mainnet contract does not exist on testnet, and asking the testnet
    // RPC for one would report drift that is not drift.
    const entries = entriesForNetwork("testnet").filter((e) => e.verifiedLive);
    expect(entries.length).toBeGreaterThan(0);
    const mismatches: string[] = [];
    for (const entry of entries) {
      let live: CodeIdentity | null | string;
      try {
        live = await readLiveCodeIdentity(rpc, entry.address);
      } catch (err) {
        readStatus.record(err);
        live = `error: ${err instanceof Error ? err.message : String(err)}`;
      }
      if (live === null || typeof live === "string" || !codeMatchesEntry(entry, live)) {
        if (typeof live !== "string") readStatus.finding();
        mismatches.push(
          `${entry.protocol} ${entry.kind} ${entry.address}: live ${JSON.stringify(live)}, registry ${entry.wasmHash}`
        );
      }
    }
    expect(mismatches).toEqual([]);
  },
  120_000
);

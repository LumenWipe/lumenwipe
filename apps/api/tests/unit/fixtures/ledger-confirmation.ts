import { spyOn } from "bun:test";
import type { SorobanTokensResult } from "@lumenwipe/types";
import * as stateDrift from "@/lib/close-api/state-drift";

/** Builds on whatever sequence the test's stub server reports, without confirming any entry, so a
 *  test that is not about drift needs no ledger fake. Undone by `mock.restore()`. */
export function stubLedgerConfirmation(): void {
  spyOn(stateDrift, "confirmLedgerState").mockImplementation(async (state, server) => {
    const stub = server as { getAccount?: (id: string) => Promise<{ sequenceNumber(): string }> };
    const sequence = stub.getAccount
      ? (await stub.getAccount(state.address)).sequenceNumber()
      : state.sequence;
    return { sequence, ledger: 1 };
  });
}

/** The second token read of a round whose account holds no token. */
export async function readsNoToken(): Promise<SorobanTokensResult> {
  return { tokens: [], unreadable: [], coverage: [], eventsScanned: null, warnings: [] };
}

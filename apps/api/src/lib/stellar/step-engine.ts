import { xdr } from "@stellar/stellar-sdk";
import type { getRpcServer } from "@/lib/stellar/rpc";
import { LiveReadError } from "@/lib/stellar/live-trustline";
import type { ClaimableBalance } from "@lumenwipe/types";
import { text } from "@/i18n/text";

/**
 * Re-reads a batch of claimable balances over RPC and returns only those that
 * still exist on-chain. This prevents a single already-claimed balance from
 * failing the entire atomic transaction for the remaining claimants. A failed
 * read throws `LiveReadError` rather than assuming every balance still exists.
 */
export async function filterExistingClaimableBalances(
  balances: ClaimableBalance[],
  server: Pick<ReturnType<typeof getRpcServer>, "getLedgerEntries">
): Promise<ClaimableBalance[]> {
  if (balances.length === 0) return [];

  const keys = balances.map((b) =>
    xdr.LedgerKey.claimableBalance(
      new xdr.LedgerKeyClaimableBalance({
        balanceId: xdr.ClaimableBalanceId.fromXdr(b.id, "hex"),
      })
    )
  );

  let entries: Awaited<ReturnType<typeof server.getLedgerEntries>>["entries"];
  try {
    entries = (await server.getLedgerEntries(...keys)).entries;
  } catch {
    throw new LiveReadError(text("live.claimableBalances"));
  }
  if (!Array.isArray(entries)) throw new LiveReadError(text("live.claimableBalances"));
  const existingIds = new Set(
    entries.flatMap((e) =>
      e.key.type === "claimableBalance" ? [e.key.claimableBalance.balanceId.toXdr("hex")] : []
    )
  );
  return balances.filter((b) => existingIds.has(b.id));
}

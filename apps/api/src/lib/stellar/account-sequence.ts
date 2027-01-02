import { Keypair, xdr } from "@stellar/stellar-sdk";
import type { getRpcServer } from "@/lib/stellar/rpc";
import { text, type Text } from "@/i18n/text";
import { LiveReadError } from "@/lib/stellar/live-trustline";

type LedgerReader = Pick<ReturnType<typeof getRpcServer>, "getLedgerEntries">;

/** What one ledger says of an account. */
export interface AccountOnLedger {
  sequence: bigint;
  balanceStroops: bigint;
}

/** The account's current sequence number, or null when the ledger confirms it does not exist. */
export async function readAccountSequence(
  server: LedgerReader,
  account: string
): Promise<bigint | null> {
  const read = await readAccountOnLedger(server, account, text("relay.accountToSponsor"));
  return read === null ? null : read.sequence;
}

/** The account's ledger entry, or null when the ledger confirms it does not exist. `label` names the
 *  account in the error of a read that failed. */
export async function readAccountOnLedger(
  server: LedgerReader,
  account: string,
  label: Text
): Promise<AccountOnLedger | null> {
  const key = xdr.LedgerKey.account(
    new xdr.LedgerKeyAccount({ accountId: Keypair.fromPublicKey(account).xdrAccountId() })
  );
  let entries: Awaited<ReturnType<LedgerReader["getLedgerEntries"]>>["entries"];
  try {
    entries = (await server.getLedgerEntries(key)).entries;
  } catch {
    throw new LiveReadError(label);
  }
  if (!Array.isArray(entries)) throw new LiveReadError(label);
  const entry = entries[0];
  if (!entry) return null;
  if (entry.val.type !== "account") throw new LiveReadError(label);
  const { seqNum, balance } = entry.val.account;
  return { sequence: BigInt(seqNum), balanceStroops: BigInt(balance) };
}

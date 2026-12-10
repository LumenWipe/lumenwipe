import { FeeBumpTransaction, TransactionBuilder } from "@stellar/stellar-sdk";
import type { RecentCloseActivity } from "@lumenwipe/types";
import { NETWORK_PASSPHRASES, type Network } from "@/config/networks";
import { horizonGet, type HorizonDeps } from "./horizon-http";

/** How far back a close counts as recent: as long as a browser keeps a saved close resumable. */
export const RECENT_CLOSE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

/** The transactions read: the account's latest, newest first, in one request. */
export const RECENT_CLOSE_READ_LIMIT = 20;

/** The fields of a Horizon transaction record this reads. */
export interface HorizonTransactionRecord {
  successful?: boolean;
  created_at?: string;
  envelope_xdr?: string;
}

const ZERO = /^0(?:\.0+)?$/;

/** The fields of a decoded operation this reads; the SDK's union does not narrow its options. */
interface DecodedOperation {
  type: string;
  source?: string;
  limit?: string;
  amount?: string;
  buyAmount?: string;
  offerId?: string;
  value?: unknown;
  signer?: { weight?: number };
  masterWeight?: number;
  setFlags?: number;
  clearFlags?: number;
  homeDomain?: string;
  inflationDest?: string;
}

/** An operation that removes one of the account's own entries the way a close round does: a
 *  trustline, an offer, a data entry or a signer. A claim is not one: it removes the claimable
 *  balance, which any wallet's claim (an airdrop picked up) does too. */
function removesEntry(op: DecodedOperation): boolean {
  switch (op.type) {
    case "changeTrust":
      return ZERO.test(op.limit ?? "");
    case "manageSellOffer":
      return ZERO.test(op.amount ?? "") && op.offerId !== "0";
    case "manageBuyOffer":
      return ZERO.test(op.buyAmount ?? "") && op.offerId !== "0";
    case "manageData":
      return op.value === undefined || op.value === null;
    case "setOptions":
      return op.signer !== undefined && op.signer.weight === 0;
    default:
      return false;
  }
}

/** An operation a close round sends beside the removals: what moves a balance out or brings a
 *  claimed one in, the threshold reset, and the end of a sponsorship. Anything else (a payment in,
 *  a new offer, a contract call, an account created) is not a close. */
function accompaniesClose(op: DecodedOperation): boolean {
  switch (op.type) {
    case "payment":
    case "pathPaymentStrictSend":
    case "changeTrust":
    case "claimClaimableBalance":
    case "liquidityPoolWithdraw":
    case "revokeSponsorship":
      return true;
    case "setOptions":
      return (
        op.signer === undefined &&
        op.masterWeight === undefined &&
        op.setFlags === undefined &&
        op.clearFlags === undefined &&
        op.homeDomain === undefined &&
        op.inflationDest === undefined
      );
    default:
      return false;
  }
}

/** Whether a transaction is shaped like a close round of `account`: sent by the account, every
 *  operation acting for it and of a kind a close sends, and at least one removing an entry. */
export function isCloseShaped(envelopeXdr: string, account: string, network: Network): boolean {
  let parsed: ReturnType<typeof TransactionBuilder.fromXDR>;
  try {
    parsed = TransactionBuilder.fromXDR(envelopeXdr, NETWORK_PASSPHRASES[network]);
  } catch {
    return false;
  }
  const tx = parsed instanceof FeeBumpTransaction ? parsed.innerTransaction : parsed;
  if (tx.source !== account || tx.operations.length === 0) return false;
  const ops = tx.operations as unknown as DecodedOperation[];
  return (
    ops.every((op) => op.source === undefined || op.source === account) &&
    ops.every((op) => removesEntry(op) || accompaniesClose(op)) &&
    ops.some(removesEntry)
  );
}

/** The close-shaped transactions among `records` applied within the window before `now`. */
export function closeActivityOf(
  records: readonly HorizonTransactionRecord[],
  account: string,
  network: Network,
  now: number
): RecentCloseActivity | null {
  let transactions = 0;
  let lastAt: string | null = null;
  for (const record of records) {
    const at = record.created_at ? Date.parse(record.created_at) : NaN;
    if (record.successful !== true || !(at >= now - RECENT_CLOSE_WINDOW_MS)) continue;
    if (!record.envelope_xdr || !isCloseShaped(record.envelope_xdr, account, network)) continue;
    transactions += 1;
    if (lastAt === null || at > Date.parse(lastAt)) lastAt = record.created_at!;
  }
  return lastAt === null ? null : { transactions, lastAt };
}

interface TransactionsPage {
  _embedded?: { records?: HorizonTransactionRecord[] };
}

/** Reads the account's latest transactions once and finds the close-shaped ones. Null when there
 *  are none, and when the read fails: this is a hint shown beside the plan, never an input to it. */
export async function readRecentCloseActivity(
  account: string,
  network: Network,
  deps: HorizonDeps,
  now: () => number = Date.now
): Promise<RecentCloseActivity | null> {
  try {
    const page = await horizonGet<TransactionsPage>(
      `/accounts/${account}/transactions?order=desc&limit=${RECENT_CLOSE_READ_LIMIT}`,
      deps,
      // A hint: its 429 must not hold the provider for the reads the close itself needs.
      { holdOnRateLimit: false }
    );
    return closeActivityOf(page?._embedded?.records ?? [], account, network, now());
  } catch {
    return null;
  }
}

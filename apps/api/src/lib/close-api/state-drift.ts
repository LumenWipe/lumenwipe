import type { AccountState, SorobanTokensResult, TrustlineAuthorization } from "@lumenwipe/types";
import type { getRpcServer } from "@/lib/stellar/rpc";
import {
  LIVE_LEDGER_LABEL,
  poolShareKey,
  readLiveLedger,
  type AccountEntries,
  type LiveLedger,
} from "@/lib/stellar/live-ledger";
import { MAX_PROVIDER_GAP_LEDGERS } from "@/config/constants";
import { LiveReadError } from "@/lib/stellar/live-trustline";
import { heldSorobanTokens } from "@/lib/stellar/tx-builder";
import { UpstreamError } from "@/lib/stellar/upstream-client";
import { xlmToStroops } from "@/lib/utils/amounts";
import { AccountStateChangedError } from "@/lib/utils/errors";

/** Weighted signers as `key:weight`, sorted; the master key counts like any other signer, and a
 *  zero weight (a master key switched off) holds no signing power, so it is left out. */
function signerSet(signers: Array<{ key: string; weight: number }>): string {
  return signers
    .filter((s) => s.weight > 0)
    .map((s) => `${s.key}:${s.weight}`)
    .sort()
    .join(",");
}

function findAccountDrift(state: AccountEntries, live: LiveLedger): string | null {
  const { account } = live;
  if (!account) return "account no longer exists";
  if (account.sequence !== state.sequence) {
    return `sequence ${state.sequence} enumerated, ${account.sequence} on the ledger`;
  }
  if (account.numSubEntries !== state.numSubEntries) {
    return `${state.numSubEntries} sub-entries enumerated, ${account.numSubEntries} on the ledger`;
  }
  // Left to the plan when the enumeration is incomplete: it refuses that account on its own.
  if (!state.sponsorshipEnumerationIncomplete && account.numSponsoring !== state.numSponsoring) {
    return `${state.numSponsoring} sponsored reserves enumerated, ${account.numSponsoring} on the ledger`;
  }
  if (account.balance !== BigInt(xlmToStroops(state.nativeBalanceLumens))) {
    return "XLM balance changed";
  }
  const { low, med, high, master } = account.thresholds;
  if (
    low !== state.thresholds.low ||
    med !== state.thresholds.med ||
    high !== state.thresholds.high
  ) {
    return "thresholds changed";
  }
  const ledgerSigners = [...account.signers, { key: state.address, weight: master }];
  if (signerSet(ledgerSigners) !== signerSet(state.signers)) return "signers changed";
  return null;
}

const AUTHORIZED_FLAG = 1;
const AUTHORIZED_TO_MAINTAIN_LIABILITIES_FLAG = 2;

function authorizationOf(flags: number): TrustlineAuthorization {
  if (flags & AUTHORIZED_FLAG) return "authorized";
  return flags & AUTHORIZED_TO_MAINTAIN_LIABILITIES_FLAG ? "maintain_liabilities" : "unauthorized";
}

function findEntryDrift(state: AccountEntries, live: LiveLedger): string | null {
  for (const tl of state.trustlines) {
    const line = live.trustlines.get(tl.asset);
    if (!line) return `trustline ${tl.asset} no longer exists`;
    if (line.balance !== BigInt(xlmToStroops(tl.balance))) return `${tl.asset} balance changed`;
    if (tl.limit !== undefined && line.limit !== BigInt(xlmToStroops(tl.limit))) {
      return `${tl.asset} limit changed`;
    }
    if (authorizationOf(line.flags) !== tl.authorization) {
      return `${tl.asset} authorization changed`;
    }
  }
  for (const share of state.poolShares) {
    const line = live.trustlines.get(poolShareKey(share.poolId));
    if (!line) return `pool share ${share.poolId} no longer exists`;
    if (line.balance !== BigInt(xlmToStroops(share.balance))) {
      return `pool share ${share.poolId} balance changed`;
    }
  }
  for (const offer of state.openOffers) {
    const entry = live.offers.get(offer.id);
    if (!entry) return `offer ${offer.id} no longer exists`;
    if (
      entry.amount !== BigInt(xlmToStroops(offer.amount)) ||
      entry.selling !== offer.selling ||
      entry.buying !== offer.buying
    ) {
      return `offer ${offer.id} changed`;
    }
  }
  for (const entry of state.dataEntries) {
    const value = live.data.get(entry.key);
    if (value === undefined) return `data entry ${entry.key} no longer exists`;
    if (value !== entry.value) return `data entry ${entry.key} changed`;
  }
  return null;
}

/**
 * The first way the ledger disagrees with the enumerated `state`, or null when it agrees. Pure:
 * the comparison is against the state this same round enumerated, so a change an earlier round
 * made is already in `state` and never reads as drift. An entry added since the read is caught by
 * the sub-entry count; one changed or removed, by its own entry.
 */
export function findStateDrift(state: AccountEntries, live: LiveLedger): string | null {
  return findAccountDrift(state, live) ?? findEntryDrift(state, live);
}

/**
 * Confirms the enumerated state against the ledger over RPC, and returns the sequence to build on
 * with the ledger it holds in, 0 when the answer does not say.
 * Throws `AccountStateChangedError` on any disagreement and `LiveReadError` when the read fails.
 * With `gateLateRpc`, a disagreement from an RPC still behind the snapshot is that same failed
 * read: the provider has not reached the state, which says nothing about the account.
 *
 * A snapshot from long before the ledger is an outage of the provider that gave it, also when they
 * agree. Nothing in an account's entries counts the claimable balances it was sent, so an old list of
 * them looks right.
 */
export async function confirmLedgerState(
  state: AccountEntries,
  server: Pick<ReturnType<typeof getRpcServer>, "getLedgerEntries">,
  gateLateRpc = false
): Promise<{ sequence: string; ledger: number }> {
  const live = await readLiveLedger(server, state);
  const { latestLedger } = live;
  const { snapshotLedger } = state;
  const age =
    latestLedger === undefined || snapshotLedger === undefined ? 0 : latestLedger - snapshotLedger;
  if (age > MAX_PROVIDER_GAP_LEDGERS) throw new UpstreamError("unavailable", "horizon");
  const drift = findStateDrift(state, live);
  if (drift === null) return { sequence: state.sequence, ledger: latestLedger ?? 0 };
  if (gateLateRpc && age < 0) throw new LiveReadError(LIVE_LEDGER_LABEL);
  throw new AccountStateChangedError(drift);
}

/**
 * Confirms with a second read of the token balances that none has arrived since the first. Throws
 * `AccountStateChangedError` when one has, and an outage when nobody can say. No token balance stops
 * a merge, so nothing after this would tell.
 *
 * `left` are the tokens the close goes on without, whatever they hold. How much there is of the others
 * does not matter here: a transfer and a conversion take the balance of the moment. One that was
 * unreadable before may be so again.
 */
export async function confirmTokenBalances(
  state: Pick<AccountState, "sorobanTokens">,
  left: ReadonlySet<string>,
  readAgain: () => Promise<SorobanTokensResult>
): Promise<void> {
  const again = await readAgain();
  const mayBeSilent = new Set([...left, ...(state.sorobanTokens?.unreadable ?? [])]);
  if (again.unreadable.some((contract) => !mayBeSilent.has(contract))) {
    throw new UpstreamError("unavailable", "rpc");
  }
  const known = new Set([...left, ...heldSorobanTokens(state).map((t) => t.contract)]);
  const arrived = heldSorobanTokens({ sorobanTokens: again }).find((t) => !known.has(t.contract));
  if (arrived) throw new AccountStateChangedError(`token ${arrived.contract} arrived`);
}

/**
 * Refuses the round when it finds nothing left of a balance it read a moment ago. No balance of a
 * round comes from before its account, so what the account's own transactions had moved was gone by
 * the first one. Something else took this since: a call the account signed and a relayer sent, say,
 * which may have put it into a position the round no longer looks for.
 */
export function assertStillHeld(asset: string, before: bigint, now: bigint): void {
  if (before > 0n && now <= 0n) throw new AccountStateChangedError(`${asset} is gone`);
}

/**
 * The same for a classic asset, of which nothing may be missing: what is left of it can go in one
 * transaction with the merge, and then no later round looks for the rest. The transfer or conversion
 * of a token ends its round, and the next one reads the positions again.
 */
export function assertNothingTaken(asset: string, before: bigint, now: bigint): void {
  if (now < before) throw new AccountStateChangedError(`${asset} went from ${before} to ${now}`);
}

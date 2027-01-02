import { LiquidityPoolId, Operation, StrKey, xdr } from "@stellar/stellar-sdk";
import type { AccountState, PlanBlocker, SponsoredEntry } from "@lumenwipe/types";
import { codedMessage, text, type Text } from "@/i18n/text";
import {
  claimStatus,
  claimableFromEpoch,
  epochMinuteText,
  ownClaimPredicate,
} from "@/lib/stellar/claim-predicates";
import { assetToSdkAsset } from "@/lib/utils/assets";

/**
 * The claimable balances this account sponsors that the close does not claim. CAP-33 lets a
 * sponsor hand such a balance over to another one and never drop it, so only a claim ends the
 * sponsorship, and the merge fails while any of them is left. `claimed` holds the ids of those the
 * close claims, in rounds of their own before the merge. For the others, one line for each thing
 * that has to happen first.
 */
export function assessSponsoredBalanceBlockers(
  account: Pick<
    AccountState,
    "address" | "trustlines" | "claimableBalances" | "ledgerCloseTime" | "sponsoredEntries"
  >,
  claimed: ReadonlySet<string>
): PlanBlocker[] {
  const evalEpoch = account.ledgerCloseTime;
  const claimant = new Map(account.claimableBalances.map((b) => [b.id, b]));
  let byOthers = 0;
  let unclaimed = 0;
  let notAuthorized = 0;
  const later: number[] = [];
  for (const entry of account.sponsoredEntries) {
    if (entry.kind !== "claimable_balance" || claimed.has(entry.balanceId)) continue;
    const balance = claimant.get(entry.balanceId);
    const predicate = balance ? ownClaimPredicate(balance, account.address) : null;
    if (!balance || !predicate) {
      byOthers += 1;
      continue;
    }
    const status = claimStatus(balance, account, evalEpoch);
    if (status === "not_authorized") {
      notAuthorized += 1;
    } else if (status !== "predicate_blocked" || typeof evalEpoch !== "number") {
      unclaimed += 1;
    } else {
      const from = claimableFromEpoch(predicate, evalEpoch);
      if (from === null) byOthers += 1;
      else later.push(from);
    }
  }
  const blocker = (message: Text): PlanBlocker =>
    codedMessage("sponsorship_claimable_balance_unrevocable", message);
  const blockers: PlanBlocker[] = [];
  if (byOthers > 0) {
    blockers.push(blocker(text("blocker.sponsorshipClaimableBalance", { count: byOthers })));
  }
  if (unclaimed > 0) {
    blockers.push(blocker(text("blocker.sponsoredBalanceUnclaimed", { count: unclaimed })));
  }
  if (notAuthorized > 0) {
    blockers.push(blocker(text("blocker.sponsoredBalanceNotAuthorized", { count: notAuthorized })));
  }
  if (later.length > 0) {
    const when = epochMinuteText(Math.max(...later));
    blockers.push(blocker(text("blocker.sponsoredBalanceLater", { count: later.length, when })));
  }
  return blockers;
}

// Dispatches by StrKey prefix/decode success, exactly like signers.ts's signerRemovalOp -
// SponsoredEntry only carries the raw key string (no separate `type` field), so the type
// must be inferred the same way an inbound StrKey address is classified anywhere else in
// this codebase. Returns null (never throws) for a key type the SDK can't build a revoke
// op for, matching signerRemovalOp's "skip, don't fail the batch" precedent.
function revokeSignerSponsorshipOp(owner: string, signerKey: string): xdr.Operation | null {
  if (StrKey.isValidEd25519PublicKey(signerKey)) {
    return Operation.revokeSignerSponsorship({
      account: owner,
      signer: { ed25519PublicKey: signerKey },
    });
  }
  if (StrKey.isValidSignedPayload(signerKey)) {
    return Operation.revokeSignerSponsorship({
      account: owner,
      signer: { ed25519SignedPayload: signerKey },
    });
  }
  try {
    return Operation.revokeSignerSponsorship({
      account: owner,
      signer: { preAuthTx: StrKey.decodePreAuthTx(signerKey) },
    });
  } catch {
    // not a preAuthTx key
  }
  try {
    return Operation.revokeSignerSponsorship({
      account: owner,
      signer: { sha256Hash: StrKey.decodeSha256Hash(signerKey) },
    });
  } catch {
    // not a sha256Hash key either - unrecognized type
  }
  return null;
}

/**
 * Builds one Operation.revoke*Sponsorship per entry, transferring each entry's reserve
 * burden back to its own owning account (CAP-33's "stop sponsoring" transition - the only
 * transition this app ever performs; see the trust-anchor note in verify.ts for why no
 * BeginSponsoringFutureReserves bracket ever accompanies these ops).
 *
 * claimable_balance entries are silently skipped: CAP-33 requires a cooperating new sponsor
 * to revoke a claimable balance's sponsorship (REVOKE_SPONSORSHIP_ONLY_TRANSFERABLE otherwise),
 * which this self-service close flow can never arrange. Callers must never route a
 * claimable_balance entry into a REVOKE_SPONSORSHIP step in the first place - only a claim ends
 * that sponsorship (see assessSponsoredBalanceBlockers) - but this function stays total and
 * harmless either way rather than throwing on a caller mistake.
 */
export function revokeSponsorshipOps(entries: SponsoredEntry[]): xdr.Operation[] {
  const ops: xdr.Operation[] = [];
  for (const entry of entries) {
    switch (entry.kind) {
      case "account":
        ops.push(Operation.revokeAccountSponsorship({ account: entry.owner }));
        break;
      case "trustline":
        ops.push(
          Operation.revokeTrustlineSponsorship({
            account: entry.owner,
            asset: assetToSdkAsset(entry.asset),
          })
        );
        break;
      case "pool_share_trustline":
        ops.push(
          Operation.revokeTrustlineSponsorship({
            account: entry.owner,
            asset: new LiquidityPoolId(entry.poolId),
          })
        );
        break;
      case "offer":
        ops.push(Operation.revokeOfferSponsorship({ seller: entry.owner, offerId: entry.offerId }));
        break;
      case "data_entry":
        ops.push(Operation.revokeDataSponsorship({ account: entry.owner, name: entry.name }));
        break;
      case "signer": {
        const op = revokeSignerSponsorshipOp(entry.owner, entry.signerKey);
        if (op) ops.push(op);
        break;
      }
      // Stryker disable next-line StringLiteral,ConditionalExpression: the last case in a switch
      // with no `default` - whether it matches and does nothing, or fails to match and falls off
      // the end, `ops` is unaffected either way. Unobservable by construction.
      case "claimable_balance":
        break;
    }
  }
  return ops;
}

import type { ErrorCode } from "@lumenwipe/types";
import { isErrorCode } from "@/common/error-codes";
import { english, localized, messageOf, text, Text } from "@/i18n/text";
import { DEFI_POSITION_LEFT_BEHIND_CODE } from "@/lib/defi-exits/plan-exits";
import { Account, Memo, TransactionBuilder } from "@stellar/stellar-sdk";
import {
  buildExitRound,
  ExitRoundBlockedError,
  type ExitRoundDeps,
} from "@/lib/defi-exits/exit-round";
import { NETWORK_PASSPHRASES, getMediatorPublicKey, type Network } from "@/config/networks";
import { BASE_FEE_STROOPS, CLAIM_ROUND_BATCH_SIZE, TX_TIMEOUT_SECONDS } from "@/config/constants";
import { TOO_MANY_CLAIMABLE_BALANCES } from "@/lib/stellar/tx-builder/claimable-balances";
import {
  accountPaysFee,
  claimTrustlineCostStroops,
  claimReserveShortMessage,
  closeFeeShortText,
  exitRoundsFeeStroops,
  feeFloorStroops,
  laterOwnFeesStroops,
  MEDIATOR_MIN_FORWARD_STROOPS,
  MEDIATOR_TX_FEE_STROOPS,
  ownFeeShortfallStroops,
  tokenRoundFeeBoundStroops,
  tokenRoundsAhead,
  tokenRoundsFeeStroops,
  trustlineReserveShortfallStroops,
  type FeeAffordability,
} from "@/lib/stellar/claim-reserve";
import { actsForOneAccount, isAllowedWindDownOperation } from "@/fee-bump/fee-bump-validation";
import {
  CLAIM_ANSWER_STALE,
  claimStatus,
  parseLedgerCloseTime,
} from "@/lib/stellar/claim-predicates";
import { stroopsToFixedXlm, xlmToStroops } from "@/lib/utils/amounts";
import { getRpcServer, pinRpcProvider } from "@/lib/stellar/rpc";
import {
  assessDefiPositionsGate,
  isNonTrappingDefiBlocker,
} from "@/lib/defi-positions/positions-gate";
import {
  fetchLiveTrustlineBalance,
  filterExistingClaimableBalances,
} from "@/lib/stellar/step-engine";
import { fetchConversionPath, routeOrNull } from "@/lib/stellar/path-finding";
import { lookupExchange, requiresMediatorForAddress } from "@/lib/exchange-registry";
import {
  buildPlan,
  computeNeedsSignerNormalization,
  assessSignerNormalizationSafety,
  assessTrustlineAuthorizationBlockers,
  heldSorobanTokens,
  normalizesSignersFirst,
} from "@/lib/stellar/tx-builder";
import { assessSponsorshipAffordability } from "@/lib/stellar/sponsorship-affordability";
import {
  assembleCloseOpsTagged,
  splitCloseOps,
  type AssetAction,
  type TaggedCloseOp,
  type CloseOperationsInput,
} from "@/lib/stellar/tx-builder/close-operations";
import { buildMediatorMergePaymentTx, ForwardBelowFeeError } from "@/lib/stellar/tx-builder/merge";
import { intentFromXdr } from "@/lib/stellar/intent/serialize";
import { withSummary } from "@/lib/stellar/intent/summary";
import { AccountStateChangedError, AssetRouteLostError } from "@/lib/utils/errors";
import type {
  AccountState,
  AssetDisposition,
  ClaimableBalance,
  ClaimableBalanceSelection,
  CloseTransaction,
  PlanBlocker,
  TransferDestinations,
} from "@lumenwipe/types";
import {
  MissingTransferDestinationError,
  claimedAmountsPerAsset,
  isTokenContract,
} from "@/lib/close-api/decisions";
import type { TransferDestinationProblem } from "@/lib/close-api/transfer-destinations";
import { findTransferProblems, type TransferCheck } from "@/lib/close-api/transfer-revalidation";
import {
  TokenTransferBlockedError,
  assertTokenDestination,
  buildTokenTransferRound,
  type TokenTransferRoundDeps,
} from "@/lib/close-api/token-transfer-round";
import {
  buildTokenConversionRound,
  defaultTokenConversionRoundDeps,
  type TokenConversionRoundDeps,
} from "@/lib/close-api/token-conversion-round";
import { assessIssuanceBlockers } from "@/lib/close-api/issuance-blocker";
import { readTokensAgain } from "@/lib/close-api/read-account";
import { assertNothingTaken, confirmTokenBalances } from "@/lib/close-api/state-drift";
import { confirmIfStale, lookAtLedger, type RoundStart } from "@/lib/close-api/round-start";
import { LIQUIDITY_POOLS_LABEL, readLiquidityPools } from "@/lib/stellar/liquidity-pools";
import { LiveReadError } from "@/lib/stellar/live-trustline";
import { reservesOf } from "@/lib/stellar/sponsorship";
import {
  POOL_ROUND_BATCH_SIZE,
  planPoolWithdrawal,
  poolSideBlockers,
  proceedsPerAsset,
} from "@/lib/stellar/tx-builder/pool-withdrawal";
import { assessIssuance, type IssuanceDeps } from "@/lib/close-api/issuance-preflight";
import type { KillSwitches } from "@/config/kill-switches";
import { killSwitchBlockers, type ConversionProvider } from "@/lib/kill-switches/blockers";
import { packFees, projectClassicFees } from "@/lib/close-api/sponsored-fees";

// Raised when a close cannot be expressed as the minimal set of transactions.
// The route handler maps `code` to an error response.
export class CloseBuildError extends Error {
  constructor(
    public readonly code: ErrorCode,
    message: string | Text,
    public readonly status = 422
  ) {
    super(message instanceof Text ? english(message) : message);
    if (message instanceof Text) localized(this, { message });
    this.name = "CloseBuildError";
  }
}

/** "a, b, c": each part in the response's language, joined the same way in every one. */
function joined(parts: readonly Text[]): Text {
  return parts.reduceRight((tail, head) => text("summary.join", { head, tail }));
}

function buildSummary(input: CloseOperationsInput): Text {
  const parts: Text[] = [];
  if (input.revokeSponsorshipEntries.length > 0)
    parts.push(text("summary.revoke", { count: input.revokeSponsorshipEntries.length }));
  if (input.claimableBalances.length > 0)
    parts.push(text("summary.claim", { count: input.claimableBalances.length }));
  const converts = input.assetActions.filter((a) => a.action === "convert").length;
  const issuerReturns = input.assetActions.filter((a) => a.action === "issuer").length;
  // Named, not just counted. This summary is what the caller is shown before an irreversible
  // close, and a transfer is the one operation that moves value to an account of their choosing
  // - "transfer 1 asset to another account" gives them nothing to check the address against.
  const transferred = input.assetActions.filter((a) => a.action === "transfer");
  const transfers = transferred.length;
  if (converts > 0) parts.push(text("summary.convert", { count: converts }));
  if (issuerReturns > 0) parts.push(text("summary.issuer", { count: issuerReturns }));
  if (transfers > 0) {
    const named = joined(
      transferred.map((a) =>
        text("summary.transferItem", {
          code: a.trustline.code,
          destination: a.action === "transfer" ? a.destination : "",
        })
      )
    );
    parts.push(text("summary.transfer", { named }));
  }
  if (input.trustlines.length > 0)
    parts.push(text("summary.remove", { count: input.trustlines.length }));
  if (input.includeMerge) parts.push(text("summary.merge"));
  const list = parts.length > 0 ? joined(parts) : text("summary.closeAccount");
  return text("summary.sentence", { list });
}

function trustlineCannotBeLeftMessage(code: string): Text {
  return text("tx.trustlineCannotBeLeft", { code });
}

/**
 * The only plan blockers a close is built past, with the three DeFi codes `isNonTrappingDefiBlocker`
 * names. Every other blocker `buildPlan` raises, now or in
 * the future, refuses the build (`planRefusal`), so a new blocker cannot reach a merge unchecked.
 */
const BUILDABLE_PLAN_BLOCKERS: ReadonlySet<string> = new Set([
  // The user chose to give the balance up; the merge does not depend on it.
  "claimable_balance_forfeited",
  // The user chose to leave the position behind; it stays tied to the address after the merge.
  DEFI_POSITION_LEFT_BEHIND_CODE,
  // Estimated over every Soroban round ahead. Each round is held to its real fee instead
  // (`assertOwnFeesFit`, `packCloseTransactions`, and the exchange cleanup and merge checks).
  "close_fee_balance_short",
]);

/** Plan blockers raised under a code the error registry names differently. */
const PLAN_BLOCKER_ERROR_CODES: Readonly<Record<string, ErrorCode>> = {
  // A balance with no answer that fits it; the claim round refuses it under this code too.
  claimable_balance_unclaimable: "claimable_balance_not_claimable_now",
};

/**
 * The refusal for the first plan blocker the build cannot go past, or null when there is none.
 * Fails closed: a blocker without a code, or with one the registry does not know, is refused as
 * `unprocessable_entity` rather than built around.
 */
export function planRefusal(blockers: readonly PlanBlocker[]): CloseBuildError | null {
  const blocker = blockers.find(
    (b) =>
      b.code === undefined || !(BUILDABLE_PLAN_BLOCKERS.has(b.code) || isNonTrappingDefiBlocker(b))
  );
  if (!blocker) return null;
  const mapped = blocker.code === undefined ? undefined : PLAN_BLOCKER_ERROR_CODES[blocker.code];
  const code = mapped ?? (isErrorCode(blocker.code) ? blocker.code : "unprocessable_entity");
  return new CloseBuildError(code, messageOf(blocker), 422);
}

function feeBalanceShortError(shortStroops: bigint): CloseBuildError {
  return new CloseBuildError("close_fee_balance_short", closeFeeShortText(shortStroops), 422);
}

function feeOf(tx: CloseTransaction): bigint {
  return BigInt(TransactionBuilder.fromXDR(tx.xdr, tx.networkPassphrase).fee);
}

/**
 * Refuses a Soroban round the account could not see through. No sponsor pays a Soroban round, so
 * this round's own fee, the later ones, the classic fees and the exchange merge must all fit in
 * what the account holds above its reserve and its offers before this round is signed.
 */
function assertOwnFeesFit(
  state: AccountState,
  roundFeeStroops: bigint,
  laterSorobanFeeStroops: bigint,
  viaMediator: boolean,
  claimSelections: Readonly<Record<string, string>>
): void {
  const owed =
    roundFeeStroops +
    laterOwnFeesStroops(state, laterSorobanFeeStroops, viaMediator) +
    claimTrustlineCostStroops(state, claimSelections);
  const short = ownFeeShortfallStroops(state, owed);
  if (short > 0n) throw feeBalanceShortError(short);
}

/** The pool rounds still ahead: one per batch of pools. */
function poolRoundsAhead(state: AccountState): number {
  return Math.ceil(state.poolShares.length / POOL_ROUND_BATCH_SIZE);
}

function assertTransfersFit(problems: TransferDestinationProblem[]): void {
  const first = problems[0];
  if (first) {
    throw new CloseBuildError("transfer_destination_unusable", messageOf(first), 422);
  }
}

/** The next batch of unsigned transactions plus whether the client must call again. */
export interface CloseBuildResult {
  transactions: CloseTransaction[];
  requiresAnotherCall: boolean;
  remainingSteps: number;
}

// Builds the next unsigned transaction(s) for a close, re-reading live on-chain state.
// The close is produced as the minimal set of transactions and driven over as many rounds
// as needed (the client submits, waits for confirmation, then calls again):
//   - direct destination: a single transaction, or a sequence-chained series when it
//     exceeds the per-transaction operation cap;
//   - claimable balances: a claim round first, then the close once they confirm;
//   - exchange (mediator) destination: a cleanup round first (subentries + conversion, no
//     merge), then the mediator merge + forward payment built against the post-cleanup
//     balance.
// `requiresAnotherCall` is true whenever more transactions follow the returned batch.
export async function buildCloseTransactions(
  switches: KillSwitches,
  accountState: AccountState,
  destinationAddress: string,
  dispositions: Record<string, AssetDisposition>,
  network: Network,
  memo: string | null = null,
  claimableBalanceSelections: Record<string, ClaimableBalanceSelection> = {},
  transferDestinations: TransferDestinations = {},
  exitDeps: Partial<ExitRoundDeps> = {},
  tokenDeps: Partial<TokenTransferRoundDeps> & {
    /** The contracts the caller's answers name, which the account's tokens were read with. */
    named?: string[];
    /** Those of them the answers leave behind, held or not. */
    left?: ReadonlySet<string>;
    readAgain?: typeof readTokensAgain;
  } = {},
  conversion: {
    /** Per token contract, the least XLM (stroops) the caller agreed to and which provider's
     *  quote they saw it through; from the answers. */
    floors?: Record<string, { minAmountOut: string; provider: ConversionProvider }>;
    /** Per classic asset, the least XLM (stroops) the plan showed its conversion delivering. */
    classicFloors?: Record<string, bigint>;
    deps?: Partial<TokenConversionRoundDeps>;
  } = {},
  /** Whether the caller has an explicit, address-scoped acknowledgement that this account
   *  holds no DeFi positions (close-api/decisions.ts's `isDefiPositionsAcknowledged`), passed
   *  straight through to the re-applied plan gate below. */
  userVerifiedNoDefiPositions = false,
  issuer: {
    /** The caller's address-scoped answer to the outstanding-supply acknowledgement. */
    acknowledged?: boolean;
    deps?: IssuanceDeps;
  } = {},
  /** The memo type the caller named, already checked against the registry by the caller. */
  requestedMemoType: "text" | "id" | "hash" | null = null,
  /** What the caller asked for while the account was being read; asked for here when it did not. */
  round: Partial<Pick<RoundStart, "issuance" | "look">> = {}
): Promise<CloseBuildResult> {
  // Reject the same two hostile states buildPlan() blocks (issue #167), before any read or
  // build work: /close/transactions is an API-key product surface with an SDK, and
  // @lumenwipe/sdk's own runClose calls this endpoint directly without ever requesting a plan -
  // so buildPlan()'s blockers cannot be assumed to have already run. A weight-0 master key or an
  // unsatisfiable signer threshold, left unchecked here, would let this endpoint build a
  // normalization transaction that strips the account's only usable signers - a permanent fund
  // lock, not just a failed submission - and a deauthorized trustline with a balance would build
  // a ChangeTrust doomed to fail at the ledger (CHANGE_TRUST_INVALID_LIMIT). Checked first, ahead
  // of every other read in this function (including the claimable-balance round), both because
  // neither depends on any I/O and because a hostile account state should never even reach a
  // conversion-route lookup for a trustline it's about to be refused over.
  if (computeNeedsSignerNormalization(accountState)) {
    const signerBlockers = assessSignerNormalizationSafety(accountState);
    if (signerBlockers.length > 0) {
      throw new CloseBuildError("signer_normalization_unsafe", messageOf(signerBlockers[0]!), 422);
    }
  }
  const trustlineBlockers = assessTrustlineAuthorizationBlockers(accountState.trustlines);
  if (trustlineBlockers.length > 0) {
    throw new CloseBuildError(trustlineBlockers[0]!.code, messageOf(trustlineBlockers[0]!), 422);
  }
  // The plan's DeFi gate, re-applied for the same reason: an SDK caller never asked for a plan,
  // and a web session's plan may be minutes old. Positions that could not be confirmed (an
  // indexer outage, a stale snapshot, a contract that could not be read) must not reach a merge
  // that would strand them - the exit round below can only leave what detection actually saw.
  // The non-trapping codes (a direct read confirmed nothing on a zero-trustline account, or
  // confirmed a real detected position, per positions-gate.ts) do not refuse the build here
  // either - each carries a `code`, and plan-response.ts's own convention is that a coded
  // blocker is an acknowledged warning, not a hard stop.
  const defiBlockers = assessDefiPositionsGate(
    accountState.defiPositions,
    undefined,
    accountState.trustlines.length,
    userVerifiedNoDefiPositions
  ).filter((b) => !isNonTrappingDefiBlocker(b));
  if (defiBlockers.length > 0) {
    const first = defiBlockers[0]!;
    throw new CloseBuildError(
      isErrorCode(first.code) ? first.code : "defi_positions_blocked",
      messageOf(first),
      422
    );
  }

  // A switched-off path refuses here, before any read or round: an exchange close must never
  // clean an account up for a forward that cannot follow, and a paused exit, conversion or fee
  // sponsor must not leave the close half done.
  const needsMediator = requiresMediatorForAddress(destinationAddress, network);
  const conversionProviders = Object.fromEntries(
    Object.entries(conversion.floors ?? {}).map(([contract, f]) => [contract, f.provider])
  );
  const killed = killSwitchBlockers(accountState, switches, {
    viaMediator: needsMediator,
    dispositions,
    conversionProviders,
    claimableBalanceSelections,
  })[0];
  if (killed) throw new CloseBuildError(killed.code, messageOf(killed), killed.status);

  // Settled here because `blendSdkNetwork` reads the pin synchronously during the exit round.
  await pinRpcProvider(network);
  const server = getRpcServer(network);
  // Read live in this request, not reused from /close/plan: the sponsored owners' reserves can
  // have changed since. Claimable-balance sponsorships are never revocable and are left out.
  const nonClaimableSponsoredEntries = accountState.sponsoredEntries.filter(
    (e) => e.kind !== "claimable_balance"
  );
  const [look, issuance, sponsorshipAffordability] = await Promise.all([
    round.look?.(accountState) ?? lookAtLedger(accountState, network),
    round.issuance?.(accountState) ?? assessIssuance(accountState.address, network, issuer.deps),
    accountState.sponsorshipEnumerationIncomplete
      ? Promise.resolve({ revocable: [], unverifiedOwners: [], unaffordableOwners: new Map() })
      : assessSponsorshipAffordability(accountState.address, nonClaimableSponsoredEntries, network),
  ]);
  const { sequence, latest } = look;
  const issuanceBlockers = assessIssuanceBlockers(issuance, issuer.acknowledged ?? false);
  if (issuanceBlockers.length > 0) {
    throw new CloseBuildError(issuanceBlockers[0]!.code, messageOf(issuanceBlockers[0]!), 422);
  }

  // The plan, rebuilt from this request's state and answers, refuses the close before any round
  // is built: a caller that never asked for /close/plan (an SDK runClose) must not get a round
  // whose close can never merge. Earlier rounds land on their own, so a merge refused only at
  // the last round would leave the account half closed.
  const ledgerCloseTime = parseLedgerCloseTime(latest.closeTime);
  const plan = buildPlan(
    switches,
    { ...accountState, ledgerCloseTime: ledgerCloseTime ?? undefined },
    needsMediator,
    false,
    claimableBalanceSelections,
    sponsorshipAffordability,
    dispositions,
    transferDestinations,
    accountState.defiPositions,
    userVerifiedNoDefiPositions,
    { blocked: new Map(), leftBehind: exitDeps.leaveBehind ?? new Set<string>() },
    conversionProviders
  );
  const refusal = planRefusal(plan.blockers);
  if (refusal) throw refusal;
  const sdkAccount = new Account(accountState.address, sequence);
  // Ledgers close roughly every 5s; surface an approximate ledger bound for the tx time bound.
  const validUntilLedger = latest.sequence + Math.ceil(TX_TIMEOUT_SECONDS / 5);
  const sponsorConfigured = switches.feeSponsorship && switches.feeSponsorConfigured;
  // What each classic round leaves the account for the ones after it, so a fee the sponsor would
  // pay is not taken from XLM a later fee it would refuse needs.
  const { laterOwnStroops } = projectClassicFees(
    accountState,
    dispositions,
    claimableBalanceSelections,
    needsMediator,
    sponsorConfigured
  );

  // Round 0 for an account no single key can close: signer normalization alone, ahead of every
  // other round, so each later one needs only the master key (docs/multisig-cosigning.md 3.1).
  // It does not close the account, so the plan gate above refuses it while a later round is
  // already known to be refused.
  if (normalizesSignersFirst(accountState)) {
    for (const tl of accountState.trustlines) {
      if (dispositions[tl.asset] === "leave") {
        throw new CloseBuildError(
          "trustline_cannot_be_left",
          trustlineCannotBeLeftMessage(tl.code),
          422
        );
      }
      if (
        dispositions[tl.asset] === "transfer" &&
        !transferDestinations[tl.asset] &&
        BigInt(xlmToStroops(tl.balance)) > 0n
      ) {
        throw new MissingTransferDestinationError(tl.asset);
      }
    }
    for (const token of heldSorobanTokens(accountState)) {
      if (dispositions[token.contract] !== "transfer") continue;
      try {
        assertTokenDestination(accountState, token.contract, transferDestinations);
      } catch (e) {
        if (e instanceof TokenTransferBlockedError)
          throw new CloseBuildError(e.code, messageOf(e), 422);
        throw e;
      }
    }
    const sorobanRounds =
      2 * accountState.defiPositions.positions.length +
      tokenRoundsAhead(accountState, dispositions);
    const normalization = packCloseTransactions(
      sdkAccount,
      {
        needsSignerNormalization: true,
        signers: accountState.signers,
        revokeSponsorshipEntries: [],
        dataEntries: [],
        openOffers: [],
        claimableBalances: [],
        trustlinesToAddForClaim: [],
        assetActions: [],
        trustlines: [],
        destinationAddress,
        memo: null,
        memoType: null,
        includeMerge: false,
      },
      network,
      validUntilLedger,
      accountState,
      sponsorConfigured,
      // With Soroban rounds ahead, `assertOwnFeesFit` below holds the account to every fee ahead.
      sorobanRounds > 0 ? 0n : laterOwnStroops.afterNormalization
    )[0]!;
    if (sorobanRounds > 0) {
      // The classic bound already counts this round's operations, as the plan's own-fee bound does.
      assertOwnFeesFit(
        accountState,
        0n,
        exitRoundsFeeStroops(2 * accountState.defiPositions.positions.length) +
          tokenRoundsFeeStroops(accountState, dispositions),
        needsMediator,
        claimableBalanceSelections
      );
    }
    const removed = normalization.intent.operations.length - 1;
    return {
      transactions: [
        {
          ...normalization,
          intent: withSummary(normalization.intent, text("summary.normalize", { count: removed })),
        },
      ],
      requiresAnotherCall: true,
      remainingSteps:
        sorobanRounds +
        poolRoundsAhead(accountState) +
        (plan.steps.some((s) => s.type === "CLAIM_BALANCES") ? 1 : 0) +
        1 +
        (needsMediator ? 1 : 0),
    };
  }

  // Round 0 for accounts with DeFi positions: leave every protocol first, one Soroban transaction
  // per step (a repay, then a withdraw...), each simulated against the current ledger. Proceeds
  // land in trustlines the later rounds dispose of and remove. The client submits, waits, and
  // calls again; positions are re-detected from live state each time.
  try {
    const exit = await buildExitRound(
      accountState,
      network,
      sdkAccount.sequenceNumber(),
      validUntilLedger,
      { rpc: server, ...exitDeps }
    );
    if (exit) {
      assertOwnFeesFit(
        accountState,
        feeOf(exit.transaction),
        exitRoundsFeeStroops(exit.remainingSteps + accountState.defiPositions.positions.length) +
          tokenRoundsFeeStroops(accountState, dispositions),
        needsMediator,
        claimableBalanceSelections
      );
      return {
        transactions: [exit.transaction],
        requiresAnotherCall: true,
        remainingSteps: exit.remainingSteps + 1,
      };
    }
  } catch (e) {
    if (e instanceof ExitRoundBlockedError) throw new CloseBuildError(e.code, messageOf(e), 422);
    throw e;
  }
  // Positions were read and there is no exit to build: they are gone, or stay by choice. One that
  // somebody else took out after the balances were read has paid into none of them.
  if (accountState.defiPositions.positions.length > 0) {
    const { named = [], left = new Set<string>(), readAgain = readTokensAgain } = tokenDeps;
    await confirmTokenBalances(accountState, left, () => readAgain(accountState, named, left));
  }

  // Soroban token balances the user chose to transfer as-is: one transaction per token, built
  // and simulated here, after the exits (which can pay a token out) and before anything classic.
  // Tokens the user chose to leave need nothing: a contract balance does not stop the merge.
  try {
    // Answers the close can never honour are refused here, before the first token moves: a
    // transfer signed in this round is irreversible, and finding the refusal two rounds later
    // would leave the account half closed.
    for (const tl of accountState.trustlines) {
      if (dispositions[tl.asset] === "leave") {
        throw new TokenTransferBlockedError(
          "trustline_cannot_be_left",
          trustlineCannotBeLeftMessage(tl.code)
        );
      }
    }
    // A convert answer through a provider that is off was refused by the gate above; the
    // per-provider checks inside the round decide which specific route a token gets.
    const conversionOn =
      switches.sorobanConversion || switches.xbullConversion || switches.xoxnoConversion;
    const tokenRound = await buildTokenTransferRound(
      accountState,
      dispositions,
      transferDestinations,
      network,
      sdkAccount.sequenceNumber(),
      validUntilLedger,
      { rpc: server, ...tokenDeps }
    );
    if (tokenRound) {
      assertOwnFeesFit(
        accountState,
        feeOf(tokenRound.transaction),
        BigInt(tokenRound.remainingSteps) * tokenRoundFeeBoundStroops("transfer") +
          tokenRoundsFeeStroops(accountState, dispositions, "convert"),
        needsMediator,
        claimableBalanceSelections
      );
      return {
        transactions: [tokenRound.transaction],
        requiresAnotherCall: true,
        remainingSteps: tokenRound.remainingSteps + 1,
      };
    }
    // Conversions after transfers: each is quoted against the live balance, built through the
    // Soroswap API, and refused unless its shape is exactly a swap of this token into this account.
    if (conversionOn) {
      const conversionRound = await buildTokenConversionRound(
        accountState,
        dispositions,
        conversion.floors ?? {},
        network,
        sdkAccount.sequenceNumber(),
        validUntilLedger,
        { ...defaultTokenConversionRoundDeps(server), ...conversion.deps }
      );
      if (conversionRound) {
        assertOwnFeesFit(
          accountState,
          feeOf(conversionRound.transaction),
          BigInt(conversionRound.remainingSteps) * tokenRoundFeeBoundStroops("convert"),
          needsMediator,
          claimableBalanceSelections
        );
        return {
          transactions: [conversionRound.transaction],
          requiresAnotherCall: true,
          remainingSteps: conversionRound.remainingSteps + 1,
        };
      }
    }
  } catch (e) {
    // 409 for a drifted quote, like the classic route: the plan is stale, not the request wrong.
    if (e instanceof TokenTransferBlockedError) {
      throw new CloseBuildError(e.code, messageOf(e), e.code === "quote_drifted" ? 409 : 422);
    }
    throw e;
  }

  // Pool shares come out in a round of their own, ahead of the claims and the close: what a
  // withdrawal returns depends on the reserves when it lands, so the operations that dispose of
  // it are built from the balances the next call reads. Each minimum is taken from the pool as
  // the ledger holds it now; a pool that moves further before the round lands fails the whole
  // transaction, the withdrawal and the line's removal together, and the next call builds again.
  if (accountState.poolShares.length > 0) {
    const batch = accountState.poolShares.slice(0, POOL_ROUND_BATCH_SIZE);
    const livePools = await readLiquidityPools(
      server,
      batch.map((share) => share.poolId)
    );
    const withdrawals = batch.map((share) => {
      const pool = livePools.get(share.poolId);
      if (!pool) throw new LiveReadError(LIQUIDITY_POOLS_LABEL);
      return planPoolWithdrawal(share, pool);
    });
    // Held to the reserves the round is built at: a side that grew past its line's room since the
    // read would fail every round built from them.
    const unwithdrawable = withdrawals.flatMap((w) => poolSideBlockers(w, accountState))[0];
    if (unwithdrawable) {
      throw new CloseBuildError("liquidity_pool_shares_held", messageOf(unwithdrawable), 422);
    }
    // Answers the close can never honour are refused before the first share is withdrawn, as the
    // token round does: what arrives must have somewhere to go, or the account is left half closed.
    const pooled = proceedsPerAsset(withdrawals, accountState.address);
    const projected: TransferCheck[] = [];
    for (const tl of accountState.trustlines) {
      const arriving = pooled.get(tl.asset) ?? 0n;
      if (dispositions[tl.asset] === "leave") {
        throw new CloseBuildError(
          "trustline_cannot_be_left",
          trustlineCannotBeLeftMessage(tl.code),
          422
        );
      }
      if (dispositions[tl.asset] !== "transfer" || arriving === 0n) continue;
      const destination = transferDestinations[tl.asset];
      if (!destination) throw new MissingTransferDestinationError(tl.asset);
      const held = await fetchLiveTrustlineBalance(tl, accountState.address, server);
      projected.push({
        asset: tl.asset,
        destination,
        amount: BigInt(xlmToStroops(held)) + arriving,
      });
    }
    assertTransfersFit(await findTransferProblems(server, projected));
    const more = accountState.poolShares.length > batch.length;
    return {
      transactions: packCloseTransactions(
        sdkAccount,
        {
          needsSignerNormalization: false,
          signers: accountState.signers,
          revokeSponsorshipEntries: [],
          dataEntries: [],
          openOffers: [],
          poolWithdrawals: withdrawals,
          claimableBalances: [],
          trustlinesToAddForClaim: [],
          assetActions: [],
          trustlines: [],
          destinationAddress,
          memo: null,
          memoType: null,
          includeMerge: false,
        },
        network,
        validUntilLedger,
        accountState,
        sponsorConfigured,
        laterOwnStroops.afterPools
      ),
      requiresAnotherCall: true,
      remainingSteps:
        (more ? 1 : 0) +
        (plan.steps.some((s) => s.type === "CLAIM_BALANCES") ? 1 : 0) +
        1 +
        (needsMediator ? 1 : 0),
    };
  }

  // Round 1 for claimable-balance accounts: claim first (re-reading which are still
  // on-chain), then the client calls again to build the now claimable-free close. The
  // claim must precede the close because a claim raises the balance the close disposes of.
  // A round claims a bounded batch; the next call re-reads and carries on, and the close is
  // not built until a read shows nothing left to claim and nothing beyond the read ceiling.
  if (accountState.claimableBalances.length > 0 || accountState.claimableBalancesMore) {
    const ledgerCloseTime = parseLedgerCloseTime(latest.closeTime);
    const claimState: AccountState = {
      ...accountState,
      ledgerCloseTime: ledgerCloseTime ?? undefined,
    };
    // Currently claimable and not opted out (the opt-out default), plus the ones remediated
    // with a new trustline. Forfeited or unresolved balances are never claimed, and only those the
    // account sponsors block the close: the plan above has refused it for them.
    const due = accountState.claimableBalances.filter((b) => {
      const status = claimStatus(b, claimState, ledgerCloseTime);
      return status === "claimable"
        ? claimableBalanceSelections[b.id] !== "forfeit"
        : status === "needs_trustline" &&
            claimableBalanceSelections[b.id] === "add_trustline_then_claim";
    });
    const dueIds = new Set(due.map((b) => b.id));
    const unaccounted = accountState.claimableBalances.filter(
      (b) => !dueIds.has(b.id) && claimableBalanceSelections[b.id] !== "forfeit"
    );
    if ((await firstExistingBatch(unaccounted, server)).length > 0) {
      throw new CloseBuildError("claimable_balance_not_claimable_now", CLAIM_ANSWER_STALE, 422);
    }
    const claimRoundBalances = await firstExistingBatch(due, server);
    const toAddTrustlineThenClaim = claimRoundBalances.filter(
      (b) => claimStatus(b, claimState, ledgerCloseTime) === "needs_trustline"
    );
    const reserveShortfall =
      toAddTrustlineThenClaim.length === 0
        ? 0n
        : trustlineReserveShortfallStroops(
            accountState,
            new Set(toAddTrustlineThenClaim.map((b) => b.asset)).size,
            claimRoundBalances.length
          );
    if (reserveShortfall > 0n) {
      throw new CloseBuildError(
        "claimable_balance_reserve_short",
        claimReserveShortMessage(reserveShortfall),
        422
      );
    }
    if (claimRoundBalances.length === 0 && accountState.claimableBalancesMore) {
      throw new CloseBuildError("claimable_balances_too_many", TOO_MANY_CLAIMABLE_BALANCES, 422);
    }
    if (claimRoundBalances.length > 0) {
      // The claims raise what a later transfer moves, and the plan-time check never saw that.
      // Refused here, before the claims land, rather than at the transfer round after them.
      const claimed = claimedAmountsPerAsset(
        { ...claimState, claimableBalances: due },
        claimableBalanceSelections
      );
      const projected: TransferCheck[] = [];
      for (const [asset, arriving] of claimed) {
        const destination = transferDestinations[asset];
        if (dispositions[asset] !== "transfer" || !destination || isTokenContract(asset)) continue;
        const tl = accountState.trustlines.find((t) => t.asset === asset);
        const held = tl ? await fetchLiveTrustlineBalance(tl, accountState.address, server) : "0";
        projected.push({
          asset,
          destination,
          amount: BigInt(xlmToStroops(held)) + arriving,
        });
      }
      assertTransfersFit(await findTransferProblems(server, projected));
      const claimInput: CloseOperationsInput = {
        needsSignerNormalization: false,
        signers: accountState.signers,
        // Sponsorship revocation never belongs in the claim round: it has no ordering
        // dependency on claiming, and Task 5's plan-time gate already excludes any
        // account with sponsoredEntries from a single-transaction close, so the claim round
        // (which only ever runs ahead of the close) never needs to carry it.
        revokeSponsorshipEntries: [],
        dataEntries: [],
        openOffers: [],
        claimableBalances: claimRoundBalances,
        trustlinesToAddForClaim: toAddTrustlineThenClaim,
        assetActions: [],
        trustlines: [],
        destinationAddress,
        memo: null,
        memoType: null,
        includeMerge: false,
      };
      return {
        transactions: packCloseTransactions(
          sdkAccount,
          claimInput,
          network,
          validUntilLedger,
          accountState,
          sponsorConfigured,
          laterOwnStroops.afterClaims
        ),
        requiresAnotherCall: true,
        remainingSteps:
          Math.ceil((due.length - claimRoundBalances.length) / CLAIM_ROUND_BATCH_SIZE) +
          (accountState.claimableBalancesMore ? 1 : 0) +
          1,
      };
    }
    // Every reported balance was already claimed, or every remaining one is
    // forfeited/unresolved; fall through and build the close now.
  }

  // Re-read every trustline's live balance. One that grew since the account was read ends the round at
  // the last look below: a line that was empty then has to be disposed of too, or the atomic close
  // fails at its trustline-removal op.
  const withActions = await Promise.all(
    accountState.trustlines.map(async (tl): Promise<AssetAction | null> => {
      const liveBalance = await fetchLiveTrustlineBalance(tl, accountState.address, server);
      const live = BigInt(xlmToStroops(liveBalance));
      assertNothingTaken(tl.asset, BigInt(xlmToStroops(tl.balance)), live);
      if (live <= 0n) return null;
      const effectiveTl = { ...tl, balance: liveBalance };
      const disposition = dispositions[tl.asset] ?? "convert";
      // Only a Soroban token can be left behind; a trustline holding a balance stops the merge.
      // An answer that says otherwise is refused by name rather than quietly converted.
      if (disposition === "leave") {
        throw new CloseBuildError(
          "trustline_cannot_be_left",
          trustlineCannotBeLeftMessage(tl.code),
          422
        );
      }
      if (disposition === "issuer") return { trustline: effectiveTl, action: "issuer" };
      if (disposition === "transfer") {
        const destination = transferDestinations[tl.asset];
        // Refusing beats falling through to the conversion below, which would swap away the
        // exact balance the caller asked to keep - silently, and irreversibly.
        if (!destination) throw new MissingTransferDestinationError(tl.asset);
        return { trustline: effectiveTl, action: "transfer", destination };
      }

      const path = routeOrNull(
        await fetchConversionPath(effectiveTl.asset, effectiveTl.balance, network)
      );
      if (!path) throw new AssetRouteLostError(tl.asset, tl.code);
      const agreed = conversion.classicFloors?.[tl.asset];
      if (agreed !== undefined && BigInt(xlmToStroops(path.destMin)) < agreed) {
        throw new CloseBuildError(
          "quote_drifted",
          text("tx.classicDrifted", {
            code: tl.code,
            destMin: path.destMin,
            agreed: stroopsToFixedXlm(agreed),
          }),
          409
        );
      }
      return { trustline: effectiveTl, action: "convert", path };
    })
  );
  const assetActions = withActions.filter((a): a is AssetAction => a !== null);

  assertTransfersFit(
    await findTransferProblems(
      server,
      assetActions.flatMap((a) =>
        a.action === "transfer"
          ? [
              {
                asset: a.trustline.asset,
                destination: a.destination,
                amount: BigInt(xlmToStroops(a.trustline.balance)),
              },
            ]
          : []
      )
    )
  );

  // The last read. What came after the first look, such as a position that turned out to be gone,
  // may come from a ledger in which the account holds something else.
  await confirmIfStale(accountState, look, network);

  // A listed exchange's memo type is the registry's; any other destination's is the caller's.
  const exchange = lookupExchange(destinationAddress, network);
  const memoType = exchange?.memoType ?? (memo ? (requestedMemoType ?? "text") : null);

  // Every sponsorship is revocable here: an unaffordable one refused the build above. Together they
  // are all the account's own count knows of. One that no list showed would fail the merge.
  const { revocable } = sponsorshipAffordability;
  const revoked = reservesOf(revocable);
  if (revoked !== accountState.numSponsoring) {
    throw new AccountStateChangedError(
      `${accountState.numSponsoring} reserves sponsored, ${revoked} of them revoked`
    );
  }
  const input: CloseOperationsInput = {
    needsSignerNormalization: computeNeedsSignerNormalization(accountState),
    signers: accountState.signers,
    revokeSponsorshipEntries: revocable,
    dataEntries: accountState.dataEntries,
    openOffers: accountState.openOffers,
    claimableBalances: [],
    trustlinesToAddForClaim: [],
    assetActions,
    trustlines: accountState.trustlines,
    destinationAddress,
    memo,
    memoType,
    // Direct destinations merge inside the close transaction; exchange destinations merge through
    // the mediator in a separate transaction built once cleanup confirms.
    includeMerge: !needsMediator,
  };

  const closeTxs = packCloseTransactions(
    sdkAccount,
    input,
    network,
    validUntilLedger,
    accountState,
    sponsorConfigured
  );

  if (!needsMediator) {
    // A single chunk already carries the merge (see `packCloseTransactions`'s `isLast`
    // gate) and finishes the close outright. Multiple chunks share one `validUntilLedger`
    // computed once above; submitting all of them in sequence can outrun that shared time
    // bound on a large enough account (#59), expiring the later chunks - including the one
    // carrying the merge. Returning only the first and asking for another call makes this
    // path re-read live state and rebuild with a fresh time bound each round, exactly like
    // every other multi-round close (exit/token/claimable) already does; the chunk count
    // shrinks each round as prior chunks land, so this converges to the single-chunk case.
    if (closeTxs.length > 1) {
      return {
        transactions: [closeTxs[0]!],
        requiresAnotherCall: true,
        remainingSteps: closeTxs.length - 1,
      };
    }
    return { transactions: closeTxs, requiresAnotherCall: false, remainingSteps: 0 };
  }

  // Exchange destination. Clean up first (remove subentries, convert assets); once those
  // confirm, the account holds only XLM and the next call builds the mediator merge.
  if (closeTxs.length > 0) {
    // The merge after cleanup cannot be sponsored, so cleanup is refused unless what is left
    // once it lands covers the least forward and the merge fee. Conversions count at their
    // destination minimum; fees the account pays itself in cleanup are spent.
    const ownCleanupFees = closeTxs
      .filter((tx) => !tx.needsSponsoredFee)
      .reduce((sum, tx) => sum + feeOf(tx), 0n);
    const conversionFloor = assetActions.reduce(
      (sum, a) =>
        a.action === "convert" && a.path.toAsset === "native"
          ? sum + BigInt(xlmToStroops(a.path.destMin))
          : sum,
      0n
    );
    const leftAfterCleanup =
      BigInt(xlmToStroops(accountState.nativeBalanceLumens)) - ownCleanupFees + conversionFloor;
    const neededForMerge = MEDIATOR_MIN_FORWARD_STROOPS + MEDIATOR_TX_FEE_STROOPS;
    if (leftAfterCleanup < neededForMerge) {
      throw feeBalanceShortError(neededForMerge - leftAfterCleanup);
    }
    return { transactions: closeTxs, requiresAnotherCall: true, remainingSteps: 1 };
  }

  const mediatorPublicKey = getMediatorPublicKey(network);
  if (!mediatorPublicKey) {
    throw new CloseBuildError("mediator_not_configured", text("tx.relayNotConfigured"), 503);
  }

  const balance = BigInt(xlmToStroops(accountState.nativeBalanceLumens));
  const mergeShort = [
    ownFeeShortfallStroops(accountState, MEDIATOR_TX_FEE_STROOPS),
    MEDIATOR_MIN_FORWARD_STROOPS + MEDIATOR_TX_FEE_STROOPS - balance,
  ].reduce((a, b) => (a > b ? a : b));
  if (mergeShort > 0n) throw feeBalanceShortError(mergeShort);

  const networkPassphrase = NETWORK_PASSPHRASES[network];
  const sourceSequence = sdkAccount.sequenceNumber();
  let xdr: string;
  try {
    xdr = buildMediatorMergePaymentTx(
      sdkAccount,
      mediatorPublicKey,
      destinationAddress,
      accountState.nativeBalanceLumens,
      memo,
      network,
      memoType
    );
  } catch (e) {
    if (e instanceof ForwardBelowFeeError) {
      throw new CloseBuildError("unprocessable_entity", messageOf(e), 422);
    }
    throw e;
  }

  return {
    transactions: [
      {
        id: "tx-1",
        order: 0,
        dependsOn: [],
        xdr,
        networkPassphrase,
        sourceSequence,
        validUntilLedger,
        covers: ["MERGE"],
        intent: withSummary(intentFromXdr(xdr, networkPassphrase), text("summary.relayMerge")),
      },
    ],
    requiresAnotherCall: false,
    remainingSteps: 0,
  };
}

/**
 * The next bounded batch of balances that still exist on-chain. Checked a batch at a time, so a
 * round costs one ledger read whatever the account holds, and a batch whose balances were all
 * claimed meanwhile moves on to the next rather than ending the claims early.
 */
async function firstExistingBatch(
  due: ClaimableBalance[],
  server: ReturnType<typeof getRpcServer>
): Promise<ClaimableBalance[]> {
  for (let i = 0; i < due.length; i += CLAIM_ROUND_BATCH_SIZE) {
    const existing = await filterExistingClaimableBalances(
      due.slice(i, i + CLAIM_ROUND_BATCH_SIZE),
      server
    );
    if (existing.length > 0) return existing;
  }
  return [];
}

/**
 * Whether the account can pay a fee of `feeStroops` for a transaction of its own, without going
 * below its reserve plus the XLM its open offers are selling, judged from `accountState.nativeBalanceLumens` as given (no running
 * decrement). Exported for direct unit coverage of the reserve arithmetic and for a single
 * transaction's affordability; `packCloseTransactions` below inlines this same comparison
 * against a running per-chunk balance instead of calling this, since a multi-chunk round needs
 * each later chunk judged against what's left after earlier chunks' fees, not the round's
 * original balance.
 */
export function accountCanAffordFee(accountState: FeeAffordability, feeStroops: bigint): boolean {
  const balance = BigInt(xlmToStroops(accountState.nativeBalanceLumens));
  return accountPaysFee(balance, feeFloorStroops(accountState), feeStroops);
}

/** Whether the fee sponsor accepts a transaction made of these operations, judged by the same
 *  rule its endpoint applies. */
function sponsorWouldPay(sdkAccount: Account, chunk: TaggedCloseOp[], network: Network): boolean {
  const probe = new TransactionBuilder(
    new Account(sdkAccount.accountId(), sdkAccount.sequenceNumber()),
    { fee: "0", networkPassphrase: NETWORK_PASSPHRASES[network] }
  ).setTimeout(TX_TIMEOUT_SECONDS);
  for (const t of chunk) probe.addOperation(t.op);
  const tx = probe.build();
  return tx.operations.every(isAllowedWindDownOperation) && actsForOneAccount(tx);
}

/**
 * Packs an assembled close into the minimal set of unsigned transactions:
 * a single transaction when it fits under the per-transaction operation cap, or a
 * sequence-chained series of at most OP_BATCH_LIMIT operations each when it does
 * not. The account merge always lands in the last transaction, so every subentry
 * is gone before it runs, and the memo (if any) rides that same last transaction.
 * Pure: reusing one Account across builds chains the sequence numbers with no
 * network access. The client submits the transactions in `order`.
 *
 * `feeAffordability` is the account state to judge the fees against - the round's own snapshot,
 * read once and held fixed for every chunk built here (architecture.md §8.1): what the account
 * holds above its reserve plus the XLM its open offers are selling. Who pays each chunk is
 * `packFees`: a chunk the sponsor would not accept (`sponsorWouldPay`), or any chunk when no
 * sponsor is configured, is paid by the account, and so is `laterOwnStroops`, what later rounds
 * of the close will need from it. A chunk the sponsor accepts is paid by the account only from
 * what is left beyond those, and is otherwise built with its own fee at zero and flagged
 * `needsSponsoredFee: true`, so the client routes it through the fee-bump sponsor
 * (`/fee-bump/sponsor`) before submitting. When those kept fees exceed the spare, the round is
 * refused with `close_fee_balance_short` and the amount. The reserve is not re-evaluated chunk to
 * chunk, even though an earlier chunk frees reserve on-chain by removing subentries; a later
 * round, which re-reads state, is where that shows.
 */
export function packCloseTransactions(
  sdkAccount: Account,
  input: CloseOperationsInput,
  network: Network,
  validUntilLedger: number,
  feeAffordability: FeeAffordability,
  sponsorConfigured: boolean,
  laterOwnStroops = 0n
): CloseTransaction[] {
  const tagged = assembleCloseOpsTagged(sdkAccount.accountId(), input);
  const chunks = splitCloseOps(tagged);
  const networkPassphrase = NETWORK_PASSPHRASES[network];
  const fullSummary = buildSummary(input);
  const spare =
    BigInt(xlmToStroops(feeAffordability.nativeBalanceLumens)) - feeFloorStroops(feeAffordability);
  const packing = packFees(
    spare,
    chunks.map((chunk) => ({
      // The SDK multiplies `fee` by the operation count, so the per-operation base
      // fee yields BASE_FEE_STROOPS * opCount on-chain.
      fee: BigInt(BASE_FEE_STROOPS) * BigInt(chunk.length),
      sponsorable: sponsorConfigured && sponsorWouldPay(sdkAccount, chunk, network),
    })),
    laterOwnStroops
  );
  if (packing.shortStroops > 0n) throw feeBalanceShortError(packing.shortStroops);

  return chunks.map((chunk, i): CloseTransaction => {
    const isLast = i === chunks.length - 1;
    const sourceSequence = sdkAccount.sequenceNumber();
    const needsSponsoredFee = packing.sponsored[i]!;
    const builder = new TransactionBuilder(sdkAccount, {
      fee: needsSponsoredFee ? "0" : String(BASE_FEE_STROOPS),
      networkPassphrase,
    }).setTimeout(TX_TIMEOUT_SECONDS);
    // The memo only belongs on the merge-carrying (last) transaction.
    if (isLast && input.includeMerge && input.memo) {
      builder.addMemo(input.memoType === "id" ? Memo.id(input.memo) : Memo.text(input.memo));
    }
    for (const t of chunk) builder.addOperation(t.op);
    const xdr = builder.build().toEnvelope().toXDR("base64");

    return {
      id: `tx-${i + 1}`,
      order: i,
      dependsOn: i === 0 ? [] : [`tx-${i}`],
      xdr,
      networkPassphrase,
      sourceSequence,
      validUntilLedger,
      covers: [...new Set(chunk.map((t) => t.step))],
      ...(needsSponsoredFee ? { needsSponsoredFee: true } : {}),
      intent: withSummary(
        intentFromXdr(xdr, networkPassphrase),
        // A split close describes each transaction by position; the whole-close summary
        // would wrongly claim actions (e.g. the merge) that this transaction does not do.
        chunks.length === 1
          ? fullSummary
          : text("summary.part", { index: i + 1, total: chunks.length })
      ),
    };
  });
}

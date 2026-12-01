import { HttpException, Inject, Injectable, Logger } from "@nestjs/common";
import type { Network } from "@/config/networks";
import { readKillSwitches } from "@/config/kill-switches";
import { requireGAddress } from "@/common/require-g-address";
import { BATCH_PLAN_MAX_ADDRESSES } from "@/lib/close-api/batch-plan";
import {
  claimableBalanceDecisionId,
  claimedAmountsPerAsset,
  assetDecisionId,
  decisionIdFor,
  tokenConversionFloors,
  classicConversionFloors,
  tokenAssetsById,
  tokenContractsFromAnswers,
  destinationDecisionId,
  isDestinationAcknowledged,
  isDefiPositionsAcknowledged,
  isIssuerSupplyAcknowledged,
  positionsLeftBehind,
  resolveClaimSelections,
  resolveDispositions,
  resolveTransferDestinations,
  DESTINATION_ACK_CHOICE,
} from "@/lib/close-api/decisions";
import { assetsArrivingFromExits } from "@/lib/close-api/exit-payouts";
import { poolProceedsPerAsset } from "@/lib/stellar/tx-builder/pool-withdrawal";
import { preflightErrorCode } from "@/lib/close-api/merge-preflight";
import type { AccountReader } from "@/lib/close-api/transfer-destinations";
import { parseDecisions } from "@/lib/close-api/parse-decisions";
import { planLanes } from "@/lib/close-api/plan-lanes";
import { computePlanHash } from "@/lib/close-api/plan-response";
import {
  memoRuleFor,
  needsLedgerMemoRead,
  normalizeRequestMemo,
  parseRequestMemoType,
  requestMemoProblem,
  requestMemoTypeProblem,
} from "@/lib/close-api/memo-rules";
import { CloseBuildError } from "@/lib/close-api/build-transactions";
import {
  CLAIM_ANSWER_STALE_MESSAGE,
  claimStatus,
  selectionFitsStatus,
} from "@/lib/stellar/claim-predicates";
import { InvalidSignatureError } from "@/lib/stellar/signature";
import {
  InvalidXdrError,
  TxPendingError,
  TxSubmitError,
  TxUnsettledError,
} from "@/lib/utils/errors";
import { fail } from "@/common/fail";
import { mapDomainError, PLAN_ERRORS, TRANSACTION_ERRORS } from "@/lib/close-api/domain-errors";
import { withTimeout } from "@/lib/utils/with-timeout";
import { StatsService } from "@/stats/stats.service";
import { builtCloseHashes, signedXdrHasAccountMerge } from "@/stats/merge-verification";
import type { SubmitPendingDetails, TransactionsResponse } from "@lumenwipe/types";
import {
  CLOCK,
  CLOSE_BUILDER,
  CLOSE_READER,
  EXCHANGE_REGISTRY,
  TRANSACTION_SUBMITTER,
  type Clock,
  type CloseBuilderPort,
  type CloseReaderPort,
  type ExchangeRegistryPort,
  type TransactionSubmitterPort,
} from "@/common/ports";

/**
 * Reads a transfer destination's trustlines, treating "does not exist" as an answer rather than
 * an error.
 *
 * Only the trustlines: these addresses are named freely by the caller, one per asset, so the
 * full `readAccountState` - which also paginates offers and claimable balances and can enumerate
 * thousands of sponsorship operations - would turn one inbound request into an unbounded
 * upstream fan-out, and would fail a destination merely for holding more than 1000 offers.
 */
const COUNT_CLOSE_TIMEOUT_MS = 5_000;
const PLAN_HASH = /^[0-9a-f]{64}$/;

@Injectable()
export class CloseService {
  private readonly logger = new Logger("CloseController");

  constructor(
    private readonly stats: StatsService,
    @Inject(CLOSE_READER) private readonly reader: CloseReaderPort,
    @Inject(CLOSE_BUILDER) private readonly builder: CloseBuilderPort,
    @Inject(TRANSACTION_SUBMITTER) private readonly submitter: TransactionSubmitterPort,
    @Inject(EXCHANGE_REGISTRY) private readonly registry: ExchangeRegistryPort,
    @Inject(CLOCK) private readonly clock: Clock
  ) {}

  private readonly readDestinationTrustlines: AccountReader = (address, net) =>
    this.reader.readTrustlinesOnly(address, net);

  async plan(
    network: Network,
    body: { source?: unknown; destination?: unknown; decisions?: unknown }
  ) {
    const { source } = body;
    requireGAddress(source, "invalid_source", "A valid source account (G...) is required.");
    const destination = typeof body.destination === "string" ? body.destination : null;
    if (destination !== null) {
      requireGAddress(
        destination,
        "invalid_destination",
        "Destination must be a valid account (G...)."
      );
    }
    const decisions = parseDecisions(body.decisions);

    try {
      return await planLanes.run(`${network}\n${source}`, () =>
        this.reader.buildAccountPlan(
          source,
          destination,
          decisions,
          network,
          readKillSwitches(network)
        )
      );
    } catch (e) {
      if (e instanceof HttpException || mapDomainError(PLAN_ERRORS, e)) throw e;
      this.logger.error("close/plan failed", e instanceof Error ? e.stack : String(e));
      fail("plan_failed", "Failed to build the close plan.", 500);
    }
  }

  async batchPlan(network: Network, body: { addresses?: unknown; destination?: unknown }) {
    const { addresses } = body;
    if (!Array.isArray(addresses) || addresses.length === 0) {
      fail("invalid_addresses", "A non-empty array of source accounts (G...) is required.", 400);
    }
    if (addresses.length > BATCH_PLAN_MAX_ADDRESSES) {
      fail(
        "too_many_addresses",
        `At most ${BATCH_PLAN_MAX_ADDRESSES} addresses are allowed per batch.`,
        400
      );
    }
    for (const address of addresses) {
      requireGAddress(
        address,
        "invalid_addresses",
        "Every address must be a valid Stellar account (G...)."
      );
    }
    const destination = typeof body.destination === "string" ? body.destination : null;
    if (destination !== null) {
      requireGAddress(
        destination,
        "invalid_destination",
        "Destination must be a valid account (G...)."
      );
    }

    const results = await this.reader.planBatch(
      addresses as string[],
      destination,
      network,
      readKillSwitches(network)
    );
    return { results };
  }

  async transactions(
    network: Network,
    body: {
      source?: unknown;
      destination?: unknown;
      decisions?: unknown;
      planHash?: unknown;
      memo?: unknown;
      memoType?: unknown;
    }
  ) {
    const { source, destination } = body;
    requireGAddress(source, "invalid_source", "A valid source account (G...) is required.");
    requireGAddress(
      destination,
      "invalid_destination",
      "A valid destination account (G...) is required."
    );
    const decisions = parseDecisions(body.decisions);
    const suppliedPlanHash = body.planHash;
    if (
      suppliedPlanHash !== undefined &&
      (typeof suppliedPlanHash !== "string" || !PLAN_HASH.test(suppliedPlanHash))
    ) {
      fail("invalid_plan_hash", "planHash must be the 64-character hex hash a plan returned.", 400);
    }
    const requestedMemoType = parseRequestMemoType(body.memoType);
    if (requestedMemoType === undefined) {
      fail("invalid_body", 'memoType must be "text" or "id".', 400);
    }
    const normalized = normalizeRequestMemo(body.memo);
    if (!("memo" in normalized)) fail(normalized.code, normalized.message, 422);
    const { memo } = normalized;
    const exchange = this.registry.lookup(destination, network);
    const memoProblem =
      requestMemoTypeProblem(memo, requestedMemoType, exchange) ??
      requestMemoProblem(memo, memoRuleFor(exchange, false, requestedMemoType));
    if (memoProblem) fail(memoProblem.code, memoProblem.message, 422, memoProblem.details);

    // A destination the registry does not recognize cannot be assumed to be a personal wallet,
    // and a direct merge into an exchange deposit address is unrecoverable (see
    // deriveDestinationDecisionPoints). The caller must assert control of it explicitly. This
    // gate lives here rather than only in the plan because the plan is advisory: an SDK caller
    // can reach this endpoint without ever having requested one.
    // The same expiry the served payload tells clients to honour, enforced here too. A rule the
    // server states and does not apply protects only the first-party web app: /close/transactions
    // is an API-key product surface with an SDK, and without this an integrator would build a
    // mediated close on memo rules nobody has re-checked in months. Scoped to listed exchanges,
    // because for a personal wallet nothing in the close depends on the registry.
    if (exchange !== null && !this.registry.isFresh(this.clock())) {
      fail(
        "registry_expired",
        "The exchange deposit-address registry has not been re-verified and is out of date. " +
          "Closing into an exchange on unchecked memo rules can send the funds somewhere that " +
          "cannot credit them, so this is refused until the registry is refreshed.",
        503
      );
    }

    if (exchange === null && !isDestinationAcknowledged(decisions, destination)) {
      fail(
        "destination_not_acknowledged",
        "This destination is not a recognized exchange deposit address. Confirm it is an account " +
          "you control before closing into it: a direct close into an exchange or custodial " +
          "address cannot be credited and the funds are lost.",
        422,
        { decisionId: destinationDecisionId(destination), choice: DESTINATION_ACK_CHOICE }
      );
    }

    if (
      needsLedgerMemoRead(exchange, memo !== null) &&
      (await this.reader.readMemoRequired(destination, network))
    ) {
      const missing = requestMemoProblem(memo, memoRuleFor(exchange, true, requestedMemoType));
      if (missing) fail(missing.code, missing.message, 422, missing.details);
    }

    try {
      const accountState = await this.reader.readAccountState(
        source,
        network,
        tokenContractsFromAnswers(decisions)
      );
      const planHash = computePlanHash({
        source,
        destination,
        decisions,
        sourceSequence: accountState.sequence,
      });
      if (suppliedPlanHash !== undefined && suppliedPlanHash !== planHash) {
        fail(
          "state_changed",
          "Your account or your answers changed since this plan was prepared. Nothing was " +
            "submitted; the plan will be refreshed so you can review it again.",
          409
        );
      }

      // Selections resolve first: which assets can carry a disposition answer depends on which
      // claims will run, so the claim answers shape the asset universe below.
      const claimableBalanceSelections = resolveClaimSelections(decisions, accountState);
      const mismatched = accountState.claimableBalances.some((b) => {
        const selection = claimableBalanceSelections[b.id];
        return (
          selection !== undefined &&
          !selectionFitsStatus(
            selection,
            claimStatus(b, accountState, accountState.ledgerCloseTime)
          )
        );
      });
      if (mismatched) fail("claimable_balance_not_claimable_now", CLAIM_ANSWER_STALE_MESSAGE, 422);
      const txClaimedPerAsset = claimedAmountsPerAsset(accountState, claimableBalanceSelections);

      // Held or arriving - an answer for an asset only the claims will fill must resolve, or
      // the gate below would demand an answer the resolution had just discarded.
      const assetsById = [
        ...[
          ...new Set([
            ...accountState.trustlines.map((tl) => tl.asset),
            ...txClaimedPerAsset.keys(),
          ]),
        ].map((asset) => ({ id: assetDecisionId(asset), asset })),
        ...tokenAssetsById(accountState),
      ];
      const dispositions = resolveDispositions(decisions, assetsById);
      const transferDestinations = resolveTransferDestinations(decisions, assetsById);
      const conversionFloors = tokenConversionFloors(decisions, assetsById);
      const classicFloors = classicConversionFloors(decisions, assetsById);

      // Every asset the close will leave holding a balance needs its disposition answered
      // BEFORE the first round - the held ones and the ones the claims will fill. Gating only
      // on today's trustlines let a caller through round 1 (trustline added, balance claimed)
      // and refused them at round 2 for an answer this endpoint never asked for: the exact
      // dead-end the plan endpoint advertises against, replayed for direct API and SDK callers.
      const assetsNeedingDisposition = new Set([
        ...accountState.trustlines.filter((tl) => Number(tl.balance) > 0).map((tl) => tl.asset),
        ...txClaimedPerAsset.keys(),
        // And the ones a position's exit will pay in. Same dead-end as the claims above, reached
        // from the other side: the trustline is empty at round 1, the exit fills it, and round 2
        // refused to build for an answer this endpoint had never asked for.
        ...assetsArrivingFromExits(accountState),
        // And the ones a pool withdrawal will pay in, for the same reason.
        ...poolProceedsPerAsset(accountState).keys(),
      ]);
      // A Soroban token balance does not stop the merge, which is exactly why it must be
      // answered: without a decision it would be left behind in silence.
      for (const { asset } of tokenAssetsById(accountState)) assetsNeedingDisposition.add(asset);
      const missing = [...assetsNeedingDisposition]
        .filter((asset) => !(asset in dispositions))
        .map((asset) => decisionIdFor(asset));

      const missingClaimDecisions = accountState.claimableBalances
        .filter(
          (b) =>
            claimStatus(b, accountState, accountState.ledgerCloseTime) !== "claimable" &&
            !claimableBalanceSelections[b.id]
        )
        .map((b) => claimableBalanceDecisionId(b.id));
      missing.push(...missingClaimDecisions);

      if (missing.length > 0) {
        fail(
          "needs_decisions",
          "Resolve every pending decision before requesting transactions.",
          422,
          { missing }
        );
      }

      const mergeProblems = await this.builder.assessMergePreflight(
        accountState,
        destination,
        network
      );
      if (mergeProblems.length > 0) {
        fail(preflightErrorCode(mergeProblems[0]!), mergeProblems[0]!.message, 422, {
          problems: mergeProblems,
        });
      }

      // After the decision gate, never before: this reads one third-party account per distinct
      // destination, and a request that is going to be refused as incomplete should not pay for
      // that first.
      const transferProblems = await this.builder.validateTransferDestinations(
        transferDestinations,
        accountState.trustlines,
        source,
        network,
        this.readDestinationTrustlines
      );
      if (transferProblems.length > 0) {
        fail("transfer_destination_unusable", transferProblems[0]!.message, 422, {
          problems: transferProblems,
        });
      }

      const result = await this.builder.buildCloseTransactions(
        readKillSwitches(network),
        accountState,
        destination,
        dispositions,
        network,
        memo,
        claimableBalanceSelections,
        transferDestinations,
        { leaveBehind: positionsLeftBehind(decisions, source) },
        {},
        { floors: conversionFloors, classicFloors },
        isDefiPositionsAcknowledged(decisions, source),
        { acknowledged: isIssuerSupplyAcknowledged(decisions, source) },
        requestedMemoType
      );

      const response: TransactionsResponse = {
        planHash,
        status: "ready",
        transactions: result.transactions,
        remaining: {
          steps: result.remainingSteps,
          requiresAnotherCall: result.requiresAnotherCall,
        },
        sourceAccount: { signers: accountState.signers, thresholds: accountState.thresholds },
      };
      await this.rememberBuiltCloses(network, result.transactions);
      return response;
    } catch (e) {
      if (e instanceof HttpException || mapDomainError(TRANSACTION_ERRORS, e)) throw e;
      if (e instanceof CloseBuildError) fail(e.code, e.message, e.status);
      this.logger.error("close/transactions failed", e instanceof Error ? e.stack : String(e));
      fail("transactions_failed", "Failed to build the close transactions.", 500);
    }
  }

  async submit(network: Network, body: { signedXdr?: unknown }) {
    const { signedXdr } = body;
    if (typeof signedXdr !== "string" || signedXdr.length === 0) {
      fail("invalid_signed_xdr", "A signed transaction envelope (signedXdr) is required.", 400);
    }

    try {
      const result = await this.submitter.submitAndWait(signedXdr, network);
      if (signedXdrHasAccountMerge(signedXdr)) await this.countClose(network, result.txHash);
      return { status: "success", hash: result.txHash, ledger: result.ledger };
    } catch (e) {
      if (e instanceof HttpException) throw e;
      if (e instanceof InvalidSignatureError) {
        fail("invalid_signature", "The transaction is missing a valid signature.", 400);
      }
      if (e instanceof TxPendingError) {
        fail(
          "confirmation_timeout",
          "The transaction was submitted and is not confirmed yet. Look it up by hash before doing anything else.",
          504,
          { status: "pending", hash: e.txHash } satisfies SubmitPendingDetails
        );
      }
      // Surface the network's plain-language rejection reason (insufficient
      // balance, bad sequence, no destination, ...) instead of a generic error,
      // so a failed close in the guided flow stays diagnosable.
      if (e instanceof TxSubmitError) {
        fail(
          "submit_rejected",
          e.message,
          422,
          e.resultCode ? { resultCode: e.resultCode } : undefined
        );
      }
      if (e instanceof InvalidXdrError) {
        fail("invalid_signed_xdr", "The transaction envelope could not be decoded.", 400);
      }
      this.logger.error("submit failed", e instanceof Error ? e.stack : String(e));
      fail(
        "submit_failed",
        "Failed to submit the transaction.",
        502,
        e instanceof TxUnsettledError ? { hash: e.txHash } : undefined
      );
    }
  }

  /** Bounded and never thrown: a close is never refused because the counter is unreachable. */
  private async rememberBuiltCloses(network: Network, transactions: { xdr: string }[]) {
    const hashes = builtCloseHashes(transactions, network);
    if (hashes.length === 0) return;
    try {
      await withTimeout(
        this.stats.rememberBuilt(network, hashes),
        COUNT_CLOSE_TIMEOUT_MS,
        "timed out"
      );
    } catch (e) {
      this.logger.warn(`could not note built close: ${e instanceof Error ? e.message : e}`);
    }
  }

  /** Awaited, not fire-and-forget: Cloud Run stops giving the instance CPU once the response is
   *  sent. Bounded and never thrown, because the close itself already confirmed. */
  private async countClose(network: Network, txHash: string): Promise<void> {
    try {
      await withTimeout(this.stats.record(network, txHash), COUNT_CLOSE_TIMEOUT_MS, "timed out");
    } catch (e) {
      this.logger.warn(`could not count close ${txHash}: ${e instanceof Error ? e.message : e}`);
    }
  }
}

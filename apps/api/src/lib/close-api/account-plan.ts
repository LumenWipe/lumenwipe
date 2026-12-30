import type { AccountState } from "@lumenwipe/types";
import { PATH_ROUTING_API_URLS, type Network } from "@/config/networks";
import { stroopsToFixedXlm, xlmToStroops } from "@/lib/utils/amounts";
import { readAccountState } from "@/lib/close-api/read-account";
import { fetchConversionPath } from "@/lib/stellar/path-finding";
import { cachedConversionPath } from "@/lib/stellar/path-quote-cache";
import { buildPlan, heldSorobanTokens, normalizesSignersFirst } from "@/lib/stellar/tx-builder";
import {
  assessSponsorshipAffordability,
  type SponsorshipAffordability,
} from "@/lib/stellar/sponsorship-affordability";
import { requiresMediatorForAddress } from "@/lib/exchange-registry";
import { assessIssuance, type IssuanceSummary } from "@/lib/close-api/issuance-preflight";
import { assessIssuanceBlockers } from "@/lib/close-api/issuance-blocker";
import { startMergePreflight } from "@/lib/close-api/merge-preflight";
import {
  validateTransferDestinations,
  type AccountReader,
} from "@/lib/close-api/transfer-destinations";
import { quoteTokenToXlmOutcome, xlmContractId } from "@/lib/soroswap/conversion-quotes";
import {
  quoteTokenToXlmViaXBullOutcome,
  fetchXBullSwapArgs,
  defaultXBullConversionDeps,
} from "@/lib/xbull/conversion-quotes";
import {
  defaultXoxnoConversionDeps,
  quoteTokenToXlmViaXoxnoOutcome,
} from "@/lib/xoxno/conversion-quotes";
import { confirmXoxnoSwap } from "@/lib/close-api/xoxno-conversion-round";
import { xoxnoConversionContracts } from "@/lib/contract-registry";
import {
  quoteTokens,
  tokenQuoteBudgetMs,
  type FanoutClock,
  type FanoutProviders,
} from "@/lib/close-api/token-quote-fanout";
import { currentDeadline } from "@/common/request-context";
import { withTimeout } from "@/lib/utils/with-timeout";
import { resolveXBullPath } from "@/lib/close-api/token-conversion-round";
import { getRpcServer } from "@/lib/stellar/rpc";
import { pinnedHorizonSource } from "@/lib/stellar/provider-failover";
import { readTrustlinesOnly } from "@/lib/stellar/account-state";
import {
  assetDecisionId,
  claimedAmountsPerAsset,
  deriveClaimableBalanceDecisionPoints,
  decisionIdFor,
  deriveDecisionPoints,
  type TokenQuoteSummary,
  deriveTokenDecisionPoints,
  deriveConversionImpactDecisionPoints,
  conversionImpactBlockers,
  conversionImpactDecisionId,
  isConversionImpactAcknowledged,
  tokenAssetsById,
  tokenContractsFromAnswers,
  unreadTokens,
  unreadTokensBlocker,
  deriveDestinationDecisionPoints,
  destinationDecisionId,
  isDestinationAcknowledged,
  resolveClaimSelections,
  deriveBulkClaimDecisionPoints,
  resolveDispositions,
  collectTransferDestinations,
  refuseUnsupportedDestinations,
  deriveDefiPositionsDecisionPoints,
  defiPositionsDecisionId,
  isDefiPositionsAcknowledged,
  deriveIssuerSupplyDecisionPoints,
  issuerSupplyDecisionId,
  isIssuerSupplyAcknowledged,
  deriveLeavePositionDecisionPoints,
  positionsLeftBehind,
  PRICE_SOURCE_UNAVAILABLE_TEXT,
  ROUTE_LOOKUP_UNAVAILABLE_CODE,
  TOKEN_DISCOVERED_CHOICE,
  tokenConversionProviders,
} from "@/lib/close-api/decisions";
import {
  ARRIVING_ASSET_PROBE_AMOUNT,
  assetsArrivingFromExits,
  estimateExitPayouts,
} from "@/lib/close-api/exit-payouts";
import { addAmounts, poolProceedsPerAsset } from "@/lib/stellar/tx-builder/pool-withdrawal";
import { DEFI_POSITIONS_UNAVAILABLE_CODE } from "@/lib/defi-positions/positions-gate";
import { preflightExitTargets } from "@/lib/defi-exits/exit-round";
import { groupExitTargets, planExitSteps, type ExitPreflight } from "@/lib/defi-exits/plan-exits";
import type { ExitStep } from "@/lib/defi-exits/adapter";
import { assemblePlanResponse, computePlanHash } from "@/lib/close-api/plan-response";
import { planFeeEstimate } from "@/lib/close-api/plan-fee";
import type { KillSwitches } from "@/config/kill-switches";
import type {
  ClassicConversionQuote,
  DecisionAnswer,
  DecisionPoint,
  PlanResponse,
  TokenUnquotedReason,
} from "@lumenwipe/types";
import { ahead } from "@/lib/utils/ahead";
import { mapConcurrent } from "@/lib/utils/concurrency";
import { carryTexts, codedMessage } from "@/i18n/text";

/** How many conversion-path lookups one plan runs at once. */
export const PATH_FINDING_CONCURRENCY = 8;

/** Quotes per plan are bounded like discovery candidates; a token past this is offered no swap. */
const MAX_TOKEN_QUOTES = 20;

export const EXIT_PREFLIGHT_TIMEOUT_MS = 10_000;

export interface AccountPlanDeps {
  preflightExits?: typeof preflightExitTargets;
  fetchConversionPath?: typeof fetchConversionPath;
  /** The token quote providers and the clock the fan-out runs on; the live ones by default. */
  tokenQuoteProviders?: FanoutProviders;
  tokenQuoteClock?: FanoutClock;
}

/**
 * Which exit targets cannot be built and may be left behind, and the fee of each first exit
 * transaction the preflight simulated. Only leave-eligible blocks change the plan: the preflight
 * grades each target alone, while the round runs them in order (an earlier exit can pay the asset
 * a later repay needs), so any other blocker is left for the round to decide, as before. A
 * preflight that fails or runs long reports nothing, and every exit fee falls back to the bound;
 * the round re-runs every check itself and refuses to build what it cannot, so a missing preflight
 * never lets a merge pass a position. The steps of every target it could plan come back too, for the
 * estimate of what the exits pay in.
 */
async function exitPreflightFor(
  accountState: AccountState,
  network: Network,
  preflight: typeof preflightExitTargets,
  pausedExits: KillSwitches["pausedExits"]
): Promise<
  Pick<ExitPreflight, "blocked" | "simulatedFeeStroops"> & {
    plannedSteps: ReadonlyMap<string, readonly ExitStep[]>;
  }
> {
  const none = { blocked: new Map(), simulatedFeeStroops: new Map(), plannedSteps: new Map() };
  // A paused protocol is never simulated: its contracts may be the reason it is paused.
  const positions = accountState.defiPositions.positions.filter(
    (p) => !pausedExits.has(p.protocol)
  );
  if (positions.length === 0) return none;
  const state = { ...accountState, defiPositions: { ...accountState.defiPositions, positions } };
  try {
    const report = await withTimeout(
      preflight(state, network, { rpc: getRpcServer(network) }),
      EXIT_PREFLIGHT_TIMEOUT_MS,
      `exit preflight exceeded ${EXIT_PREFLIGHT_TIMEOUT_MS} ms`
    );
    return {
      blocked: new Map([...report.blocked].filter(([, block]) => block.leaveEligible)),
      simulatedFeeStroops: report.simulatedFeeStroops,
      plannedSteps: report.plannedSteps,
    };
  } catch {
    return none;
  }
}

/**
 * Reads a transfer destination's trustlines, treating "does not exist" as an answer rather than
 * an error.
 *
 * Only the trustlines: these addresses are named freely by the caller, one per asset, so the
 * full `readAccountState` - which also paginates offers and claimable balances and can enumerate
 * thousands of sponsorship operations - would turn one inbound request into an unbounded
 * upstream fan-out, and would fail a destination merely for holding more than 1000 offers.
 */
const readDestinationTrustlines: AccountReader = (address, net) => readTrustlinesOnly(address, net);

/**
 * Starts the issuance read beside the account's. It belongs to the provider the account snapshot
 * comes from, which is not known yet: the returned function, called once the account has been read,
 * asks again when that turned out to be another one, or when the early read failed.
 */
function startIssuanceRead(
  source: string,
  network: Network
): () => Promise<IssuanceSummary | null> {
  const provider = (): string =>
    pinnedHorizonSource(network)?.baseUrl ?? PATH_ROUTING_API_URLS[network];
  const ask = (): Promise<IssuanceSummary | null> => assessIssuance(source, network);
  const asked = provider();
  const early = ahead(ask());
  return () => ahead(provider() === asked ? early.catch(ask) : ask());
}

export function pricedAmountsPerAsset(
  accountState: AccountState,
  claimedPerAsset: Map<string, bigint>
): { asset: string; amount: string; probe?: true }[] {
  const pricedByAsset = new Map<string, bigint>();
  const probed = new Set<string>();
  for (const tl of accountState.trustlines) {
    const total = BigInt(xlmToStroops(tl.balance)) + (claimedPerAsset.get(tl.asset) ?? 0n);
    if (total > 0n) pricedByAsset.set(tl.asset, total);
  }
  for (const [asset, amount] of claimedPerAsset) {
    if (!pricedByAsset.has(asset)) pricedByAsset.set(asset, amount);
  }
  // An asset an exit will pay in holds nothing yet, so it is priced at a nominal unit: this
  // is the "is there a market at all" gate that decides which options the card offers, and
  // the amount that actually arrives is re-quoted at build time anyway.
  for (const asset of assetsArrivingFromExits(accountState)) {
    if (!pricedByAsset.has(asset)) {
      pricedByAsset.set(asset, BigInt(xlmToStroops(ARRIVING_ASSET_PROBE_AMOUNT)));
      probed.add(asset);
    }
  }
  return [...pricedByAsset.entries()].map(([asset, amount]) => ({
    asset,
    amount: stroopsToFixedXlm(amount),
    ...(probed.has(asset) ? { probe: true as const } : {}),
  }));
}

/**
 * Builds a deterministic close plan for one account: reads live state, prices every held or
 * arriving asset, derives decision points, and reports blockers. This is the single source of
 * plan-building logic shared by `POST close/plan` (one address, decisions applied) and
 * `POST close/batch-plan` (many addresses, always `decisions: []`) - extracted so a batch call
 * reuses this exactly rather than re-deriving it (issue #288).
 *
 * Throws `AccountNotFoundError`, `TruncatedCollectionError`, or `UnusableProviderResponseError`
 * on a read that cannot be planned safely; callers translate these into their own error
 * contract (an HTTP failure for the single-account endpoint, a per-address blocker for the batch
 * one).
 */
export async function buildAccountPlan(
  source: string,
  destination: string | null,
  decisions: DecisionAnswer[],
  network: Network,
  switches: KillSwitches,
  deps: AccountPlanDeps = {}
): Promise<PlanResponse> {
  const issuanceRead = startIssuanceRead(source, network);
  const judgeMerge = startMergePreflight(source, destination, network);
  const accountState = await readAccountState(
    source,
    network,
    tokenContractsFromAnswers(decisions),
    { buildsNothing: true }
  );
  const issuancePromise = issuanceRead();
  const mediatorRequired = destination ? requiresMediatorForAddress(destination, network) : false;
  const exitPreflightPromise = exitPreflightFor(
    accountState,
    network,
    deps.preflightExits ?? preflightExitTargets,
    switches.pausedExits
  );

  const convertibility: Record<string, boolean> = {};
  const nonClaimableSponsoredEntries = accountState.sponsoredEntries.filter(
    (e) => e.kind !== "claimable_balance"
  );
  // Priced together, at the amount that will actually need a route: what the account holds
  // now PLUS what the claims it chose will add, summed per asset by the same
  // will-it-be-claimed rule buildPlan uses (claimedAmountsPerAsset). Pricing per balance
  // asked path finding about a smaller amount than the step will move, and two balances of
  // one asset raced their answers into convertibility[asset] - last write won, so the
  // offered options could flap between re-plans.
  const claimableBalanceSelections = resolveClaimSelections(decisions, accountState);
  // Priced with what the pool withdrawals pay in, at the reserves this read saw.
  const claimedPerAsset = addAmounts(
    claimedAmountsPerAsset(accountState, claimableBalanceSelections),
    poolProceedsPerAsset(accountState)
  );
  const pricedAssets = pricedAmountsPerAsset(accountState, claimedPerAsset);
  const priceSourceUnavailable = new Set<string>();
  const dustAssets = new Set<string>();
  // The quote shown for a held or claimed balance becomes the floor the convert answer carries.
  // An asset priced at the exit probe amount gets none: its real amount is unknown until it lands.
  const classicQuotes: Record<string, ClassicConversionQuote> = {};
  const findPath = deps.fetchConversionPath ?? cachedConversionPath;
  const convertibilityPromise = mapConcurrent(
    pricedAssets,
    PATH_FINDING_CONCURRENCY,
    async ({ asset, amount, probe }) => {
      const result = await findPath(asset, amount, network);
      // A refusal holds the provider for everyone: the plan answers 503 with Retry-After
      // instead of a blocker the user would answer by planning again straight away.
      if (result.kind === "unavailable" && result.error.kind === "rate_limited") throw result.error;
      if (result.kind === "unavailable") priceSourceUnavailable.add(asset);
      else {
        convertibility[asset] = result.kind === "route";
        if (result.kind === "route" && !probe) {
          classicQuotes[asset] = {
            estimatedReceive: xlmToStroops(result.path.estimatedReceive),
            minAmountOut: xlmToStroops(result.path.destMin),
          };
        }
        if (result.kind === "none" && result.reason === "dust_below_minimum") dustAssets.add(asset);
      }
    }
  );
  const sponsorshipAffordabilityPromise: Promise<SponsorshipAffordability> =
    accountState.sponsorshipEnumerationIncomplete
      ? Promise.resolve({ revocable: [], unverifiedOwners: [], unaffordableOwners: new Map() })
      : assessSponsorshipAffordability(source, nonClaimableSponsoredEntries, network);
  // Quoted across every provider (Soroswap, xBull and XOXNO), one quote per held token with readable
  // metadata, inside one time budget under the request deadline (token-quote-fanout.ts). A token
  // without a quote is offered transfer or leave, with the reason it has none: past the quote
  // limit, a provider that failed or ran out of time (analyze again), or no route at all.
  const tokenQuotes: Record<string, TokenQuoteSummary | null> = {};
  const tokenReasons: Record<string, TokenUnquotedReason> = {};
  const quotable = (accountState.sorobanTokens?.tokens ?? []).filter(
    (t) => t.symbol !== null && t.decimals !== null && /^[1-9]\d*$/.test(t.balance)
  );
  for (const t of quotable.slice(MAX_TOKEN_QUOTES)) tokenReasons[t.contract] = "quote_limit";
  const tokenQuoteProviders: FanoutProviders = deps.tokenQuoteProviders ?? {
    quote: {
      soroswap: (token, amountIn) =>
        switches.sorobanConversion
          ? quoteTokenToXlmOutcome(token, amountIn, network)
          : Promise.resolve({ kind: "disabled" }),
      xbull: (token, amountIn) =>
        switches.xbullConversion
          ? quoteTokenToXlmViaXBullOutcome(token, amountIn, network)
          : Promise.resolve({ kind: "disabled" }),
      xoxno: (token, amountIn) =>
        switches.xoxnoConversion
          ? quoteTokenToXlmViaXoxnoOutcome(token, amountIn, network)
          : Promise.resolve({ kind: "disabled" }),
    },
    // xBull's own route is confirmed live, once more, before it is ever offered: see
    // `resolveTokenQuote`'s docstring for why an unresolved route falls back rather than being
    // shown at all. The fan-out bounds it like every other provider call.
    resolveXBullRoute: (winner) =>
      fetchXBullSwapArgs(
        (winner.quote.raw as { route: string }).route,
        source,
        BigInt(winner.quote.amountIn),
        BigInt(winner.quote.minAmountOut),
        defaultXBullConversionDeps()
      ).then((contractArgsXDR) =>
        contractArgsXDR ? resolveXBullPath(getRpcServer(network), contractArgsXDR) : undefined
      ),
    confirmXoxnoSwap: (winner) =>
      confirmXoxnoSwap(
        winner.quote,
        source,
        network,
        accountState.sequence,
        xoxnoConversionContracts(network),
        { rpc: getRpcServer(network), xoxno: defaultXoxnoConversionDeps() }
      ),
  };
  const tokenQuotePromise = quoteTokens(
    quotable.slice(0, MAX_TOKEN_QUOTES).map((t) => ({
      contract: t.contract,
      amountIn: BigInt(t.balance),
    })),
    tokenQuoteProviders,
    xlmContractId(network),
    tokenQuoteBudgetMs(currentDeadline()?.remainingMs()),
    deps.tokenQuoteClock
  ).then((results) => {
    for (const [contract, result] of Object.entries(results)) {
      if (result.kind === "quoted") tokenQuotes[contract] = result.summary;
      else tokenReasons[contract] = result.reason;
    }
  });
  const [, sponsorshipAffordability, , issuance, exitReport] = await Promise.all([
    convertibilityPromise,
    sponsorshipAffordabilityPromise,
    tokenQuotePromise,
    issuancePromise,
    exitPreflightPromise,
  ]);
  const leftBehind = positionsLeftBehind(decisions, source);
  const { plannedSteps, ...exitBlocks } = exitReport;
  const exitPreflight: ExitPreflight = { ...exitBlocks, leftBehind };
  const exitPayoutsPromise = estimateExitPayouts({
    account: accountState,
    // A target left behind pays nothing in; one whose exit builds is exited whatever was chosen.
    targets: groupExitTargets(accountState.defiPositions.positions).filter(
      (t) => !(leftBehind.has(t.contract) && !plannedSteps.has(t.contract))
    ),
    plannedSteps,
    heldStroops: new Map(
      pricedAssets.map(({ asset, amount, probe }) => [
        asset,
        probe ? 0n : BigInt(xlmToStroops(amount)),
      ])
    ),
    convertible: (asset) => convertibility[asset] === true,
    quote: async (asset, amount) => {
      const result = await findPath(asset, amount, network).catch(() => null);
      return result?.kind === "route"
        ? {
            estimatedReceive: xlmToStroops(result.path.estimatedReceive),
            minAmountOut: xlmToStroops(result.path.destMin),
          }
        : null;
    },
  });

  // Every asset the close will touch answers here - held or arriving. Without the arriving
  // ones their disposition never resolves, and the plan would label a balance the caller
  // chose to return to its issuer as a conversion - the same untruth on the consent surface
  // that #139 removed. The Set dedupes an asset that is both held and being topped up.
  const planAssetsById = [
    ...[
      ...new Set([...accountState.trustlines.map((tl) => tl.asset), ...claimedPerAsset.keys()]),
    ].map((asset) => ({ id: assetDecisionId(asset), asset })),
    // Soroban token balances decide alongside: convert, transfer as the token, or leave on
    // record. No route pricing yet - conversion is offered once a quote source exists.
    ...tokenAssetsById(accountState),
  ];
  // A transfer answer is well-formed whether or not it names a usable account, so both halves
  // are taken here. The destinations that resolved describe the plan's asset steps and feed
  // the live-ledger check below; the ones that did not go back on the pending list.
  const {
    destinations: planDestinations,
    missing: missingDestinations,
    unsupported: unsupportedDestinations,
  } = collectTransferDestinations(decisions, planAssetsById);
  // A contract or muxed contract destination is not a typo the caller can fix by answering
  // again, so it is refused by kind here instead of going back on the pending list.
  refuseUnsupportedDestinations(unsupportedDestinations);
  const planDispositions = resolveDispositions(decisions, planAssetsById);

  // Whether the unconfirmed-positions gate would produce its hard-blocking code on THIS
  // read, before any acknowledgement is applied - decides whether the decision point below
  // even needs to exist. accountState.defiPositionsWarnings is already this exact,
  // unacknowledged computation (account-state.ts), so it is reused rather than re-derived.
  const needsDefiPositionsAck = accountState.defiPositionsWarnings.some(
    (w) => w.code === DEFI_POSITIONS_UNAVAILABLE_CODE
  );
  const defiPositionsAcknowledged = isDefiPositionsAcknowledged(decisions, source);

  const issuerSupplyAcknowledged = isIssuerSupplyAcknowledged(decisions, source);

  const buildResult = buildPlan(
    switches,
    accountState,
    mediatorRequired,
    false,
    claimableBalanceSelections,
    sponsorshipAffordability,
    planDispositions,
    planDestinations,
    accountState.defiPositions,
    defiPositionsAcknowledged,
    exitPreflight,
    tokenConversionProviders(decisions, planAssetsById)
  );
  const leavePoints = deriveLeavePositionDecisionPoints(
    source,
    planExitSteps(
      accountState.defiPositions.positions.filter((p) => !switches.pausedExits.has(p.protocol)),
      0,
      exitPreflight
    ).leavable
  );
  const leaveContractById = new Map(leavePoints.map((dp) => [dp.id, String(dp.subject.contract)]));
  const decisionPoints = [
    ...deriveDestinationDecisionPoints(destination, network),
    ...deriveDefiPositionsDecisionPoints(source, needsDefiPositionsAck),
    ...deriveDecisionPoints(
      accountState,
      convertibility,
      claimableBalanceSelections,
      priceSourceUnavailable,
      dustAssets,
      classicQuotes
    ),
    ...deriveIssuerSupplyDecisionPoints(source, issuance),
    ...leavePoints,
    ...deriveTokenDecisionPoints(accountState, tokenQuotes, tokenReasons),
    ...deriveConversionImpactDecisionPoints(accountState, tokenQuotes),
    ...deriveClaimableBalanceDecisionPoints(accountState),
    ...deriveBulkClaimDecisionPoints(accountState),
  ];
  const answeredIds = new Set(
    decisions.filter((d) => d.choice !== TOKEN_DISCOVERED_CHOICE).map((d) => d.id)
  );
  // The destination and DeFi-positions acknowledgements are judged on their choice, not
  // merely on having been answered. For every other decision the choice is re-validated
  // downstream against a known value set, so presence is a fair proxy; here the choice IS
  // the content, and reporting "ready" for an answer that /transactions will refuse leaves
  // a caller with a 422 and no pending decision to point at.
  const pending: DecisionPoint[] = decisionPoints.filter((dp) => {
    if (destination !== null && dp.id === destinationDecisionId(destination)) {
      return !isDestinationAcknowledged(decisions, destination);
    }
    if (dp.id === defiPositionsDecisionId(source)) return !defiPositionsAcknowledged;
    if (dp.id === issuerSupplyDecisionId(source)) return !issuerSupplyAcknowledged;
    if (dp.id.startsWith(conversionImpactDecisionId(""))) {
      const contract = String(dp.subject.contract);
      return (
        planDispositions[contract] === "convert" &&
        !isConversionImpactAcknowledged(decisions, contract)
      );
    }
    const leaveContract = leaveContractById.get(dp.id);
    if (leaveContract !== undefined) return !leftBehind.has(leaveContract);
    if (!dp.required) return false;
    if (dp.type === "claimable_balance") {
      return !answeredIds.has(dp.id) && !claimableBalanceSelections[String(dp.subject.balanceId)];
    }
    return !answeredIds.has(dp.id);
  });

  // Same reasoning as the acknowledgement above, one step further out: a transfer answer is
  // well-formed whether or not it names a usable account, so it counts as answered and the
  // plan would report "ready" for a close /transactions then refuses. `missingDestinations`
  // (collected above, before the plan was built) is surfaced here instead - while the caller
  // can still change the answer, and while nothing has been built or signed.
  //
  // An answer with no usable destination is unanswered in the only sense that matters, so it
  // goes back on the pending list rather than being swallowed. The previous version relied on
  // it already being pending, which it never was: `pending` is keyed on the answer's id, and
  // the id is present.
  for (const asset of missingDestinations) {
    const id = decisionIdFor(asset);
    const point = decisionPoints.find((dp) => dp.id === id);
    if (point && !pending.includes(point)) pending.push(point);
  }

  const transferProblems = await validateTransferDestinations(
    planDestinations,
    accountState.trustlines,
    source,
    network,
    readDestinationTrustlines
  );
  if (transferProblems.length > 0) {
    buildResult.blockers = [
      ...buildResult.blockers,
      ...transferProblems.map((p) =>
        carryTexts(p, {
          code: p.code,
          message: p.message,
          asset: p.asset,
          destination: p.destination,
        })
      ),
    ];
  }

  const unread = unreadTokens(decisions, accountState);
  buildResult.blockers = [
    ...buildResult.blockers,
    ...assessIssuanceBlockers(issuance, issuerSupplyAcknowledged),
    ...conversionImpactBlockers(accountState, tokenQuotes, planDispositions, decisions),
    ...(unread.length > 0 ? [unreadTokensBlocker(unread)] : []),
  ];

  if (priceSourceUnavailable.size > 0) {
    buildResult.blockers = [
      ...buildResult.blockers,
      codedMessage(ROUTE_LOOKUP_UNAVAILABLE_CODE, PRICE_SOURCE_UNAVAILABLE_TEXT),
    ];
  }

  const [mergeProblems, exitPayouts] = await Promise.all([
    judgeMerge(accountState),
    exitPayoutsPromise,
  ]);
  if (mergeProblems.length > 0) {
    buildResult.blockers = [
      ...buildResult.blockers,
      ...mergeProblems.map((p) => carryTexts(p, { code: p.code, message: p.message })),
    ];
  }

  const planHash = computePlanHash({
    source,
    destination,
    decisions,
    sourceSequence: accountState.sequence,
  });

  const estimate = {
    ...planFeeEstimate(buildResult.steps, exitPreflight.simulatedFeeStroops ?? new Map()),
    freedReserveXlm: ((2 + accountState.numSubEntries) * 0.5).toFixed(7),
    exitPayouts,
  };

  // Every decision point goes back, answered or not - the caller renders its cards from
  // this list and knows its own answers. Only the status cares about what remains.
  return assemblePlanResponse({
    buildResult,
    decisionPoints,
    pendingDecisionPoints: pending,
    planHash,
    estimate,
    execution: {
      viaMediator: mediatorRequired,
      decided:
        destination !== null &&
        heldSorobanTokens(accountState).every((t) => planDispositions[t.contract] !== undefined),
      normalizationFirst: normalizesSignersFirst(accountState),
    },
  });
}

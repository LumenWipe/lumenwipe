import type { StepType } from "./plan";
import type { AccountSigner, AccountThresholds } from "./account";
import type { DefiProtocol } from "./defi-position";

export type CloseApiStatus = "ready" | "needs_decisions" | "blocked" | "complete";

export interface QuoteInfo {
  estimatedReceive: string;
  path: string[];
  source: "soroswap" | "sdex";
  expiresAtLedger: number;
}

/**
 * The swap quote on a convertible classic asset's `asset_disposition` subject (`subject.quote`),
 * in stroops of XLM. Display data: the build re-quotes, and a convert answer carries its own floor
 * in `params.minAmountOut`. Absent when the asset has no route, or when its balance is what a
 * position's exit will pay in and is not known yet.
 */
export interface ClassicConversionQuote {
  /** The XLM the route is expected to deliver for the balance the step will move. */
  estimatedReceive: string;
  /** The least XLM the route may deliver once slippage is applied. */
  minAmountOut: string;
}

/**
 * Why a held Soroban token was not quoted for conversion: `subject.reason` on its
 * `asset_disposition` decision point when `subject.convertible` is false. `quote_limit`: past the
 * first 20 tokens one plan quotes. `provider_unavailable`: a swap provider failed, was rate
 * limited or ran out of time, so analyzing again may find a route. `no_route`: every provider
 * consulted answered that it has none. `metadata_unreadable`: the token does not report its
 * symbol or decimals, so no amount about it can be shown.
 */
export type TokenUnquotedReason =
  "quote_limit" | "provider_unavailable" | "no_route" | "metadata_unreadable";

/**
 * Why a token's conversion is offered but not recommended (`subject.quote.flags`). Each one makes
 * converting need the `conversion_impact:<contract>` acknowledgement. `high_impact`: the price
 * impact is above 5%. `impact_unknown`: no price impact could be measured. `provider_disagreement`:
 * the best quote is more than 10% above the other provider's.
 */
export type TokenQuoteFlag = "high_impact" | "impact_unknown" | "provider_disagreement";

export interface DecisionOption {
  id: string; // e.g. "convert_to_xlm" | "return_to_issuer" | "transfer_to_account" | "acknowledged"
  recommended?: boolean;
  quote?: QuoteInfo;
  note?: string; // in the language the request asked for
}

export interface DecisionPoint {
  id: string; // stable, e.g. "asset:USDC-GISSUER..."
  type: "asset_disposition" | "confirmation" | "choice" | "claimable_balance";
  /** Shape depends on `type`. A convertible classic asset's subject carries a
   *  `quote: ClassicConversionQuote`. A Soroban token's carries `quote` (with `priceImpactBps`,
   *  `flags: TokenQuoteFlag[]` and an optional `runnerUp`) when convertible, else a
   *  `reason: TokenUnquotedReason`. */
  subject: Record<string, unknown>;
  options: DecisionOption[];
  /**
   * The recommended option id, advisory only: nothing is applied for an unanswered decision. Empty
   * when no option is safe to recommend, such as an asset with no swap route. A convertible asset
   * defaults to converting; no decision ever recommends returning an asset to its issuer.
   */
  default: string;
  required: boolean;
}

// Per-claimable-balance disposition: claim it now, add a trustline first then claim, or give it
// up. "claim" is the opt-out default for a balance the account can already claim (native asset or
// an authorized trustline exists); "add_trustline_then_claim" and "forfeit" only apply to a
// balance the account cannot currently claim.
export type ClaimableBalanceSelection = "claim" | "add_trustline_then_claim" | "forfeit";

export interface DecisionAnswer {
  id: string;
  choice: string;
  params?: {
    maxSlippageBps?: number;
    /**
     * Required by `convert_to_xlm` on a Soroban token, optional on a classic asset: the least
     * XLM, in stroops, the user was shown the conversion would deliver (the plan's
     * `quote.minAmountOut`). The build refuses a route that no longer clears it
     * (`quote_drifted`) instead of converting at a rate nobody agreed to, and the browser holds
     * the built conversion's own minimum to at least this figure.
     */
    minAmountOut?: string;
    /**
     * Pinned alongside `minAmountOut`: which provider's quote the user was shown and accepted.
     * The build re-quotes and builds through exactly this provider, never a different one that
     * might look better right now but that the user never saw priced (architecture.md, this
     * feature's spec §5.2).
     */
    provider?: "soroswap" | "xbull" | "xoxno";
    /**
     * Required by the `transfer_to_account` choice: the `G...` address the balance is paid to.
     *
     * It travels with the answer rather than in a separate map so a destination cannot become
     * detached from the asset it was chosen for - the same reason the unrecognized-destination
     * acknowledgement is keyed by address instead of being a boolean. A `transfer_to_account`
     * answer without a valid destination is a 422; there is no default, because every available
     * fallback would destroy the balance the user asked to keep.
     */
    destination?: string;
  };
}

/**
 * The plan's fee estimate. `feeStroops` is the sum of every step's fee and of the three
 * `feeParts`, which say how each part is known.
 */
export interface PlanEstimate {
  /** Estimated total fee across every transaction, in stroops, Soroban resource fees included. */
  feeStroops: string;
  freedReserveXlm: string;
  feeParts: {
    /** The base fee of every classic operation. */
    classicStroops: string;
    /** Soroban transactions the plan simulated: each assembled envelope's total fee, the most
     *  the network may charge it. */
    sorobanSimulatedStroops: string;
    /** Soroban transactions the plan did not simulate, at a per-transaction bound that leans
     *  high: token swaps and transfers, and DeFi exits past the first or without a simulation. */
    sorobanBoundStroops: string;
  };
  /** What exiting the account's DeFi positions is expected to pay in. Display only: it feeds no
   *  decision, floor or transaction. Absent from an API that predates it. */
  exitPayouts?: ExitPayoutEstimate;
}

/** One asset an exit pays in, net of what it spends, in stroops (negative when it spends more). */
export interface ExitPayoutPart {
  /** "native" or "CODE:ISSUER". */
  asset: string;
  stroops: string;
}

/** One DeFi exit target, by protocol and the contract it leaves, and what its exit pays in. */
export interface ExitTargetPayout {
  protocol: DefiProtocol;
  contract: string;
  /** The least the exit pays in per asset, from the floors and live balances its planned steps
   *  carry; null when the plan could not work it out (the exit is blocked or was not checked, or
   *  a step's proceeds are not known until it runs). */
  parts: ExitPayoutPart[] | null;
}

/** What the plan expects the close's DeFi exits to pay in, for its estimate. */
export interface ExitPayoutEstimate {
  /** Every exit target the close would run, by protocol and contract. */
  targets: ExitTargetPayout[];
  /** For a classic asset an exit pays in or spends: the swap quote for the amount the account
   *  will hold once every exit has run, in stroops of XLM. Never a convert answer's floor. */
  quotes: Record<string, ClassicConversionQuote>;
}

/** One transaction the close is expected to take. */
export interface ExecutionTxBreakdown {
  /** Position among the transactions, from 0, in the order they are built and submitted. */
  order: number;
  /** The plan step types this transaction carries operations for. */
  covers: StepType[];
  reason?: "op_batch" | "defi_dependency";
}

export interface PlanResponse {
  planHash: string;
  status: CloseApiStatus;
  steps: unknown[]; // PlannedStep[] serialized; reuse types/plan PlannedStep
  decisionPoints: DecisionPoint[];
  /** A transfer destination's blocker also names the asset and the destination it is about. */
  blockers: {
    code: string;
    message: string;
    helpUrl?: string;
    asset?: string;
    destination?: string;
  }[];
  estimate: PlanEstimate;
  /**
   * The transactions this close is expected to take, counted with the splitter the builder
   * packs them with: Soroban token moves, the claim round, the classic close split at the
   * per-transaction operation cap, and, for an exchange destination, the mediator transfer.
   *
   * `estimatedTransactionCount` is `null`, with `transactions` empty, when it cannot be known
   * yet: the plan has a DeFi exit (its transaction count depends on live debt), a held token has
   * no decision, or no destination was given. Never read it as a number without checking, and
   * never show an unknown count as a figure. It is an estimate from the account as planned; the
   * close re-reads live state each round.
   */
  execution: { estimatedTransactionCount: number | null; transactions: ExecutionTxBreakdown[] };
}

/** One address's plan within a batch call - always present, even when the account could not be
 *  read or planned safely (that failure surfaces as a `blocked` plan with its own blocker,
 *  never as a missing entry). */
export interface BatchPlanResult {
  address: string;
  plan: PlanResponse;
}

export interface BatchPlanResponse {
  results: BatchPlanResult[];
}

/**
 * One operation in a decoded close transaction.
 *
 * `source` is the account the operation acts as - the operation's own source account when it
 * carries one, otherwise the transaction's. It is what lets verification assert relationships
 * *between* operations rather than trusting each in isolation: in a mediated close the forward
 * payment must be sent by the very account the merge just paid into, which is what makes the
 * intermediary a conduit rather than a destination. Without it the only available check is
 * pinning the intermediary's address, which every consumer would then have to be told.
 */
/** One non-root call in a Soroban authorization tree: what a DeFi exit's own contract (a pool,
 *  router, or backstop) would itself be authorized to call on the account's behalf. */
export interface SubInvocationCall {
  contract: string;
  function: string;
  /** The decoded arguments rendered for a human, in order - same rendering as the top-level
   *  invocation's own `args`. */
  args: string[];
}

export type IntentOperation = IntentOperationBody & { source: string };

export type IntentOperationBody =
  | {
      type: "path_payment_strict_send";
      sendAsset: string;
      sendAmount: string;
      destination: string;
      destAsset: string;
      destMin: string;
      path: string[];
    }
  | { type: "payment"; destination: string; asset: string; amount: string }
  | {
      type: "change_trust";
      asset: string;
      limit: string;
      /** The pool parameters a pool share line carries, which its pool id is the hash of. Absent
       *  for an asset trustline. */
      pool?: { assetA: string; assetB: string; fee: number };
    }
  | {
      type: "liquidity_pool_withdraw";
      /** 64-character hex pool id. */
      poolId: string;
      amount: string;
      minAmountA: string;
      minAmountB: string;
    }
  | { type: "account_merge"; destination: string }
  | { type: "manage_sell_offer"; offerId: string; amount: string }
  | { type: "manage_data"; name: string; value: string | null }
  | {
      type: "set_options";
      // The signer a SetOptions op touches, decoded to its real type/key (not just weight),
      // so verify() can check it against the account's actual signer set. Null when the op
      // only touches thresholds/master weight and carries no signer field.
      signer: AccountSigner | null;
      masterWeight: number | null;
      lowThreshold: number | null;
      medThreshold: number | null;
      highThreshold: number | null;
      // The close flow's own normalization step never legitimately sets these - carried
      // through so verify() can reject a SetOptions that touches them instead of silently
      // dropping the field during decode (see issue #103 for the gap this closes).
      homeDomain: string | null;
      setFlags: number | null;
      clearFlags: number | null;
      inflationDest: string | null;
    }
  | { type: "claim_claimable_balance"; balanceId: string }
  | {
      type: "revoke_sponsorship";
      entryKind: "account" | "trustline" | "offer" | "data_entry" | "signer";
      owner: string;
      /** The 64-character hex pool id of a pool share trustline. Absent for every other entry. */
      poolId?: string;
      /** A trustline's asset, as `CODE:ISSUER`. Absent for every other entry. */
      asset?: string;
      /** An offer's id, in decimal. Absent for every other entry. */
      offerId?: string;
      /** A data entry's name. Absent for every other entry, or when the name is not valid UTF-8. */
      name?: string;
      /** A signer's key, as a strkey (G, T, X or P). Absent for every other entry. */
      signerKey?: string;
    }
  // A Soroban contract invocation - a DeFi exit. `accountsReferenced` lists every Stellar
  // account address anywhere in the arguments, so a verifier can insist that an exit only ever
  // acts for, and pays, the account being closed - without knowing the protocol's ABI.
  | {
      type: "invoke_host_function";
      contract: string;
      function: string;
      /** The decoded arguments rendered for a human, in order. */
      args: string[];
      /** Every Stellar account (G...) named anywhere in the arguments or in the authorization
       *  tree the signature would satisfy. A verifier insists these are all the closing account. */
      accountsReferenced: string[];
      /** Every contract (C...) named the same way, including nested calls the signature would
       *  authorize. A verifier insists these are contracts the account is known to deal with. */
      contractsReferenced: string[];
      /** Address forms that cannot be pinned to anything (muxed accounts, claimable balances,
       *  liquidity pools). A verifier refuses any. */
      unsupportedAddressCount: number;
      /** True when the signature would authorize more than the account's own plain contract
       *  calls: another party's credentials, or a contract creation, in the auth entries. */
      authorizesBeyondSelf: boolean;
      /** How deep the authorization tree nests: 0 when every entry is a single plain call with
       *  no sub-invocations, 1 when a call authorizes one level of nested calls, and so on. A
       *  token transfer must be 0 - the token may not make the account authorize anything else. */
      authDepth: number;
      /** Every non-root call in the authorization tree - what the root call (a pool, router, or
       *  backstop) would itself be authorized to do on the account's behalf, one level down. A
       *  DeFi exit's top-level contract/function pinning says nothing about these: a hostile
       *  build could keep a legitimate top-level call while hiding an unrelated transfer here. */
      subInvocations: SubInvocationCall[];
    }
  // Any operation the close vocabulary does not recognize, preserved rather than dropped so
  // verification can reject an effect it cannot describe.
  | { type: "unknown" };

export interface TxIntent {
  summary: string;
  source: string;
  fee: string;
  memo: string | null;
  /** The memo's type, so a check can assert it matches what the destination requires rather
   *  than only that some memo is present. */
  memoType: "text" | "id" | "hash" | null;
  guarantees: {
    mergeDestination: string | null;
    paymentsOnlyTo: string[];
    minXlmFromConversions: string | null;
  };
  operations: IntentOperation[];
}

export interface CloseTransaction {
  id: string;
  order: number;
  dependsOn: string[];
  xdr: string;
  networkPassphrase: string;
  sourceSequence: string;
  validUntilLedger: number;
  covers: StepType[];
  /**
   * Which of the covered steps this transaction is for, by the same identity a plan step carries
   * (`PlannedStep.affectedContract` for an exit, `affectedAsset` for an asset or token). `covers`
   * names step TYPES, and a close can hold several steps of one type - three DeFi exits, two
   * token transfers - so a client marking by type alone marked them all done off one transaction
   * and stamped them all with its hash. The permanent receipt then listed one exit where three
   * had run. Absent when the transaction covers every step of the types it names, which is the
   * only shape an older client ever saw.
   */
  coversTargets?: string[];
  /**
   * True when the account cannot pay this transaction's own fee without dropping below its
   * reserve (architecture.md §8.1): the API built it with its own fee at zero, and the client
   * must route the signed envelope through `POST /v1/:network/fee-bump/sponsor` before submitting
   * it, instead of submitting it directly. Absent (not `false`) on every ordinary transaction -
   * an older client reading this field sees nothing here and simply submits as it always has.
   */
  needsSponsoredFee?: true;
  intent: TxIntent;
}

export interface TransactionsResponse {
  planHash: string;
  status: CloseApiStatus;
  transactions: CloseTransaction[];
  /**
   * `requiresAnotherCall` is true when more transactions follow the returned batch:
   * submit these, wait for confirmation, then request transactions again. `steps` is the
   * approximate number of build rounds still remaining.
   */
  remaining: { steps: number; requiresAnotherCall: boolean };
  /**
   * The closing account's signers and thresholds as read at the start of this round, the read
   * the transactions were built from. A transaction can change them (signer normalization), so a
   * client judges signing weight against this, with each confirmed `SetOptions` of the round
   * applied on top, rather than against an earlier read. Absent from responses produced before
   * this field existed.
   */
  sourceAccount?: { signers: AccountSigner[]; thresholds: AccountThresholds };
}

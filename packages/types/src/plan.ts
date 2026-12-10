export type StepType =
  | "NORMALIZE_SIGNERS"
  | "REVOKE_SPONSORSHIP"
  | "REMOVE_DATA_ENTRIES"
  | "CANCEL_OFFERS"
  | "ADD_TRUSTLINE_FOR_CLAIM"
  | "CLAIM_BALANCES"
  | "WITHDRAW_POOL_SHARES"
  | "EXIT_POSITIONS"
  | "HANDLE_ASSETS"
  | "REMOVE_TRUSTLINES"
  | "CLOSE_ACCOUNT"
  | "MERGE";

export type StepStatus = "pending" | "signing" | "submitted" | "confirmed" | "failed" | "skipped";

/**
 * What happens to a non-XLM balance before the account is merged.
 *
 * `convert` swaps it to XLM and `issuer` sends it back to be burned - both end the close with the
 * position destroyed. `transfer` keeps the asset, as the asset, by paying it to another account
 * (one that already holds the trustline, for a classic asset). `leave` applies only to a Soroban
 * token balance, which sits in the token contract's storage and does not stop a merge: the user
 * acknowledges that it stays with this address, recoverable only by funding the same key again.
 * A classic trustline can never be left - the merge fails while it holds a balance.
 */
export type AssetDisposition = "convert" | "issuer" | "transfer" | "leave";

/**
 * Where a `transfer` disposition sends its balance, keyed by the same canonical `CODE:ISSUER`
 * string the disposition itself is keyed by.
 *
 * Per asset and arbitrary: the API takes any address here, independently for each asset. Offering
 * "the same account you are merging into" is a UI convenience, not a constraint of the contract -
 * an SDK consumer can send each asset somewhere different.
 *
 * There is deliberately no amount. The `ChangeTrust` that removes the trustline runs immediately
 * after and fails on a non-zero balance, so anything short of the full balance would strand the
 * close midway.
 */
export type TransferDestinations = Record<string, string>;

export interface PlannedStep {
  index: number;
  type: StepType;
  title: string;
  description: string;
  operationCount: number;
  estimatedFeeLumens: string;
  // Populated lazily at execution time
  txXdr: string | null;
  status: StepStatus;
  txHash: string | null;
  error: string | null;
  /** What the user's own account paid for this step, once confirmed - exactly "0" when a
   *  dedicated sponsor account covered the fee-bump instead. Otherwise the plan-time estimate
   *  copied forward: the close-engine's confirmation callback carries only a tx hash, not the
   *  fee Horizon actually charged, so this cannot correct for surge pricing. Absent until the
   *  step is confirmed. */
  actualFeeLumens?: string;
  // Metadata for display
  affectedAsset?: string; // for HANDLE_ASSETS steps
  /** The pool, pair, or vault an EXIT_POSITIONS step leaves. */
  affectedContract?: string;
  // Set when no DEX path exists and the user confirms sending to issuer instead
  fallbackToIssuer?: boolean;
}

export type DemolishPhase =
  | "IDLE"
  | "ANALYZING"
  | "PREFLIGHT_COMPLETE"
  | "SIGNER_SETUP"
  | "STEP_EXECUTING"
  | "STEP_CONFIRMED"
  | "STEP_FAILED"
  | "STEP_UNCONFIRMED"
  | "COMPLETE"
  | "ABORTED";

export interface PlanBlocker {
  message: string;
  helpUrl?: string;
  /** What the blocker is, for a client to branch on. Only specific codes (a chosen forfeit, for
   *  one) are non-trapping; absent reads as the generic hard-blocking `plan_blocker`. */
  code?: string;
  /** For a transfer destination's blocker: the asset whose transfer it is about. */
  asset?: string;
  /** For a transfer destination's blocker: the destination it is about. */
  destination?: string;
}

export interface BuildPlanResult {
  steps: PlannedStep[];
  blockers: PlanBlocker[];
}

export interface ConversionPath {
  fromAsset: string;
  toAsset: string;
  path: string[];
  estimatedReceive: string;
  destMin: string;
}

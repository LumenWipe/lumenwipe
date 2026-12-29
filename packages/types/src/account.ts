import type { Network } from "./network";
import type { DefiPositionsResult } from "./defi-position";
import type { PlanBlocker } from "./plan";

export type ClaimPredicate =
  | { type: "unconditional" }
  | { type: "and"; predicates: ClaimPredicate[] }
  | { type: "or"; predicates: ClaimPredicate[] }
  | { type: "not"; predicate: ClaimPredicate }
  | { type: "before_absolute_time"; absBeforeEpoch: string }
  | { type: "before_relative_time"; relBeforeSeconds: string; deadlineEpoch: string };

export interface ClaimableBalance {
  /** Full 72-char hex balance ID as returned by Horizon ("00000000" + 64-char hash). */
  id: string;
  /** "CODE:ISSUER" or "native" */
  asset: string;
  amount: string;
  /** One entry per claimant on the balance, each with its own predicate. */
  claimants: { destination: string; predicate: ClaimPredicate }[];
  /** Account sponsoring this balance's reserve, or null if unsponsored. */
  sponsor: string | null;
}

export interface AccountSigner {
  key: string;
  weight: number;
  type: "ed25519_public_key" | "hash_x" | "preauth_tx" | "ed25519_signed_payload";
}

export interface AccountThresholds {
  low: number;
  med: number;
  high: number;
}

export interface DataEntry {
  key: string;
  value: string; // base64-encoded
}

/** The issuer's authorization of a trustline. Only `authorized` can send or receive payments;
 *  `maintain_liabilities` keeps existing offers alive and nothing else. */
export type TrustlineAuthorization = "authorized" | "maintain_liabilities" | "unauthorized";

export interface Trustline {
  asset: string; // "CODE:ISSUER" or "native"
  balance: string; // in lumens/units as string
  // Only provided by the Horizon-compatible reader; rpc getAssetBalance does not
  // expose it. Nothing consumes it (trustline removal always uses ChangeTrust limit 0).
  limit?: string;
  /** What the account's open offers are buying of this asset; from the Horizon-compatible
   *  reader only. */
  buyingLiabilities?: string;
  /** True only when `authorization` is `authorized`. */
  authorized: boolean;
  authorization: TrustlineAuthorization;
  /** The issuer can reclaim this balance at any time. */
  clawbackEnabled: boolean;
  issuer: string;
  code: string;
}

export interface OpenOffer {
  id: string;
  selling: string; // "CODE:ISSUER" or "native"
  buying: string;
  amount: string;
  price: string;
}

export interface PoolShareEntry {
  poolId: string; // 64-char hex (without the L prefix)
  /** Pool shares held, in the 7-decimal units Horizon reports. */
  balance: string;
  /** The pool's ledger entry, read over RPC; null when it could not be read. */
  pool: LiquidityPoolState | null;
}

/** A classic constant-product pool as the ledger holds it. Amounts in stroops, as integers. */
export interface LiquidityPoolState {
  /** "native" or "CODE:ISSUER", in the pool's own (lexicographic) order. */
  assetA: string;
  /** The pool's second asset, in the same form. */
  assetB: string;
  /** In basis points; 30 for every classic pool. */
  fee: number;
  /** The pool's reserve of `assetA`. */
  reserveA: string;
  /** The pool's reserve of `assetB`. */
  reserveB: string;
  /** Pool shares outstanding. */
  totalShares: string;
}

/**
 * A ledger entry this account currently sponsors, on another account (or itself, for
 * "account" - a fully-sponsored account creation). Mirrors the ledger-key kinds
 * RevokeSponsorship supports. Claimable balances have no owning-account concept in
 * their ledger key (unlike every other kind), so they carry only balanceId.
 */
export type SponsoredEntry =
  | { kind: "account"; owner: string }
  | { kind: "trustline"; owner: string; asset: string }
  /** A liquidity pool share trustline, named by its 64-character hex pool id. */
  | { kind: "pool_share_trustline"; owner: string; poolId: string }
  | { kind: "offer"; owner: string; offerId: string }
  | { kind: "data_entry"; owner: string; name: string }
  | { kind: "signer"; owner: string; signerKey: string }
  | { kind: "claimable_balance"; balanceId: string };

/** Where a Soroban token candidate came from before its balance was confirmed on the ledger.
 *  `"explorer"` is deprecated and no longer reported: the API stopped reading stellar.expert. It
 *  stays in the union so code that matches on it keeps compiling. */
export type SorobanTokenSource =
  "explorer" | "indexer" | "positions" | "list" | "events" | "manual";

/** A SEP-41 token balance the account holds in a contract's storage - not a classic trustline. */
export interface SorobanTokenBalance {
  /** The token contract, `C...`. */
  contract: string;
  /** Base units, integer string, as `balance(account)` reports it on the ledger. "0" only for a
   *  token the account does not hold yet but a detected position's exit will pay out. */
  balance: string;
  /** From the contract's own `symbol()` / `decimals()`, null when it does not answer them. */
  symbol: string | null;
  decimals: number | null;
  /** Every source that proposed this contract; the balance itself always comes from the ledger. */
  sources: SorobanTokenSource[];
}

/** How one candidate source fared, so the interface can say exactly what was consulted. */
export interface SorobanTokenCoverage {
  source: SorobanTokenSource;
  status: "ok" | "failed" | "skipped";
  detail?: string;
}

/**
 * Soroban token balances the account holds directly. Soroban has no per-account token index, so
 * this is a best-effort union of candidate sources - an indexer's account movements, the tokens
 * named by detected positions, bundled lists, recent on-chain `transfer`/`mint` events, and
 * contracts the user added by hand - each confirmed by reading `balance(account)` on the ledger. What could not be read is
 * listed, never dropped; classic assets' contracts are excluded (their balance is the trustline).
 */
export interface SorobanTokensResult {
  tokens: SorobanTokenBalance[];
  /** Candidate contracts whose balance could not be read (a hostile, broken, or archived token). */
  unreadable: string[];
  coverage: SorobanTokenCoverage[];
  /** The ledger range the event scan covered, or null when it ran out of budget before starting. */
  eventsScanned: { fromLedger: number; toLedger: number } | null;
  /** Plain-language warnings for the plan: a source that failed, contracts that could not be read. */
  warnings: PlanBlocker[];
}

/** Recent transactions of an account that removed entries the way a close does: what a close
 *  started in another browser, or one whose saved record is gone, leaves on the chain. */
export interface RecentCloseActivity {
  /** How many of the account's latest transactions, within the last seven days, were shaped so. */
  transactions: number;
  /** When the latest of them was applied, as an ISO timestamp. */
  lastAt: string;
}

export interface AccountState {
  address: string;
  network: Network;
  // From Stellar RPC
  sequence: string;
  nativeBalanceLumens: string;
  dataEntries: DataEntry[];
  signers: AccountSigner[];
  thresholds: AccountThresholds;
  numSubEntries: number;
  numSponsoring: number;
  /** Reserves another account pays for this one: its own base reserve when its creation was
   *  sponsored, and each sponsored subentry. Lowers the minimum balance. Absent when the read
   *  did not report it, which is treated as none. */
  numSponsored?: number;
  /** Ledger entries this account currently sponsors (on other accounts, or itself via a
   *  fully-sponsored account creation). Populated by replaying sponsorship-relevant
   *  operations and re-verifying each candidate's live sponsor - see sponsorship.ts. */
  sponsoredEntries: SponsoredEntry[];
  /** True when sponsoredEntries could not be enumerated completely (pagination cut off,
   *  a live re-verification fetch failed, or the enumerated count doesn't match
   *  numSponsoring). Mirrors subEntryMismatch: an incomplete read must never be treated
   *  as "sponsors nothing" downstream. */
  sponsorshipEnumerationIncomplete: boolean;
  /** Account whose reserve covers this account's base reserve, or null. Populated by the
   *  Horizon-based scan path only; the RPC getLedgerEntries response strips the outer
   *  LedgerEntry extension where sponsoringID lives, so it remains null on that path. */
  sponsoredBy: string | null;
  /** AUTH_IMMUTABLE flag is set - ACCOUNT_MERGE is permanently blocked. */
  authImmutable: boolean;
  // From SE API / Horizon adapter
  trustlines: Trustline[];
  openOffers: OpenOffer[];
  poolShares: PoolShareEntry[];
  /** Claimable balances where this account is listed as a claimant. Does not affect
   *  numSubEntries on this account; populated via the Horizon adapter. */
  claimableBalances: ClaimableBalance[];
  /** True when the account holds more claimable balances than one read returns, so
   *  `claimableBalances` is a bounded part of them. Set only by the account reader. While it is
   *  set the merge is never built: the rest would be stranded. */
  claimableBalancesMore?: boolean;
  /** True when no provider that lists claimable balances answered: `claimableBalances` is empty
   *  because it could not be read, not because there are none. Set only by the account analysis,
   *  during an outage; a plan or a close asked for meanwhile answers `service_unavailable`. */
  claimableBalancesUnknown?: boolean;
  // True when the enumerated subentry count is lower than numSubEntries from the ledger -
  // indicates entries we could not enumerate (e.g. offers when adapter URL not configured).
  subEntryMismatch: boolean;
  /** Close time of the latest ledger (epoch seconds) when the claim predicates were judged.
   *  Absent means it could not be read, and only unconditional claims count as claimable. */
  ledgerCloseTime?: number;
  /** The latest ledger the enumeration's reads reflect, for debugging. Absent when the provider
   *  reports none. */
  snapshotLedger?: number;
  /** Detected DeFi positions (Blend, Aquarius, Soroswap, Phoenix, FxDAO), resolved via OctoPos on
   *  mainnet or a direct contract read on testnet / mainnet degraded mode - architecture.md §7.1.
   *  Never absent: an unconfigured deployment or provider outage still returns a result, stamped
   *  with a null `timestamp` and reflected in `defiPositionsWarnings` rather than being omitted. */
  defiPositions: DefiPositionsResult;
  /** Plain-language notices from `assessDefiPositionsGate` (issue #147) - stale/unconfirmed data
   *  or an unrecognized position - reusing the exact same typed-blocker signal close/plan already
   *  gates on, so the analysis view and the plan never disagree about what's trustworthy. Empty
   *  when nothing needs flagging. */
  defiPositionsWarnings: PlanBlocker[];
  /** Soroban token balances held directly, best effort (see `SorobanTokensResult`). Absent on
   *  account reads produced before this field existed; a consumer treats absence as "nothing
   *  known", never as "nothing held". */
  sorobanTokens?: SorobanTokensResult;
  /** Set by the account analysis only: its recent transactions that removed entries the way a
   *  close does, or null when there were none or they could not be read. Informational: the plan
   *  is always built from what the account holds now. Absent on any other read. */
  recentCloseActivity?: RecentCloseActivity | null;
}

export interface MediatorCheckResult {
  requiresMediator: boolean;
  reason: string;
  requiresMemo: boolean;
  memoType: "text" | "id" | "hash" | null;
  exchangeName: string | null;
  /** Whether the server can actually perform the mediator flow: its key is configured and matches its configured public key. */
  available: boolean;
  /** Whether the exchange registry is inside its verification window; false means exchange closes are refused. */
  registryFresh: boolean;
}

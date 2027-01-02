import { NETWORK_PASSPHRASES, type Network } from "./networks";

export const DOCS_SITE_URL = "https://docs.lumenwipe.com";

// Stellar protocol constants
export const BASE_RESERVE_XLM = 0.5; // XLM per subentry
export const ACCOUNT_BASE_RESERVE_XLM = 1.0; // base account reserve
export const OP_BATCH_LIMIT = 100; // max operations per transaction
export const BASE_FEE_STROOPS = 100; // per operation
export const TX_TIMEOUT_SECONDS = 300; // 5 minutes
export const CLAIM_PREDICATE_MARGIN_SECONDS = TX_TIMEOUT_SECONDS + 60;
// Sized against the SDK's 25-round ceiling: 15 claim rounds plus the close leaves headroom.
export const CLAIMABLE_BALANCE_READ_CEILING = 1500;
export const CLAIM_ROUND_BATCH_SIZE = 100;
// How often a submit asks whether its transaction is on the ledger.
export const POLL_INTERVAL_MS = 500;
// The whole of one submit, by-hash reads and sends included. It stays under the SDK timeout in
// apps/web/lib/api/server-client.ts, which stays under the route's maxDuration, which stays under
// the browser's timeout in submit-via-api.ts, so the API always gets to name the outcome.
export const SUBMIT_BUDGET_MS = 35_000;
// About two ledgers: long enough for a node behind the network to stop being the only witness.
export const SETTLE_WINDOW_MS = 10_000;
export const SLIPPAGE_BPS = 50; // 0.5% default slippage for path payments
export const HORIZON_TIMEOUT_MS = 10000; // 10 seconds
// One inbound request's budget for every upstream read it makes together; the web proxy's
// maxDuration is 55 s, so the API answers (with a typed error) before the proxy gives up.
export const REQUEST_DEADLINE_MS = 40_000;
export const RPC_READ_TIMEOUT_MS = 10_000;
// About six ledgers: an RPC whose newest ledger is older than this has fallen behind the network.
export const RPC_MAX_LEDGER_AGE_SECONDS = 30;
export const RPC_SIMULATE_TIMEOUT_MS = 20_000;
// How long a client is told to wait after a 503; a fixed default, not a measured recovery time.
export const SERVICE_UNAVAILABLE_RETRY_AFTER_SECONDS = 30;
// An RPC provider that failed is skipped by the next requests' probes. The 503 it caused can leave
// up to a whole request deadline after the failure, and the client then waits Retry-After, so the
// window covers both or the client's retry lands back on the provider that failed.
export const RPC_PROVIDER_COOLDOWN_MS =
  SERVICE_UNAVAILABLE_RETRY_AFTER_SECONDS * 1000 + REQUEST_DEADLINE_MS;
// How long a refused RPC read waits before it is asked again when the refusal names no wait.
export const RPC_REFUSED_RETRY_MS = 1_000;
// How long a read goes on asking a provider that answers from before a ledger it had already shown,
// and the pause between two tries. A ledger closes about every five seconds, so a node that is one
// behind gets there in that time.
export const RPC_BEHIND_WAIT_MS = 5_000;
export const RPC_BEHIND_RETRY_MS = 500;
// How long a round waits before it reads an account again because its lists came from before it.
export const HORIZON_BEHIND_RETRY_MS = 1_000;
// How long a round asks Horizon again for what is from before the account's last transaction, or from
// before the account it gave. On mainnet Horizon shows a ledger one to three seconds after the RPC.
export const HORIZON_CATCH_UP_MS = 5_000;
// The pause between two looks for that transaction.
export const HORIZON_CATCH_UP_RETRY_MS = 300;
// How far apart Horizon and the RPC may say the network is, about a minute. A round takes seconds, so
// beyond this one of the two is wrong about it.
export const MAX_PROVIDER_GAP_LEDGERS = 12;
// OctoPos is an optional enhancement - fail fast into degraded mode rather than stall the
// analyze call waiting on a third-party DeFi position provider. An answer's headers and its body
// get this long each, so with the 1-retry budget in octopos-http.ts the worst case is
// 4 * 2500ms + one 300ms backoff ~= 10.3s, beside the direct read and well under the web proxy's
// maxDuration.
export const OCTOPOS_TIMEOUT_MS = 2500; // 2.5 seconds
// OctoPos's own Position Tracker refreshes every 60s (per its architecture docs) - double that,
// tight enough to catch a genuinely stalled feed, generous enough not to block a plan on ordinary
// refresh latency.
export const DEFI_POSITIONS_STALENESS_THRESHOLD_SECONDS = 120;

// How many base reserves an account may pay for on other entries before they are not listed at all
// and the close is blocked. Ten pages of Horizon at 200 a page.
export const SPONSORED_RESERVES_LISTED_MAX = 2000;

// Playground: a freshly friendbot-funded account is visible on Horizon immediately
// but the Soroban RPC lags a few ledgers behind ingesting it. Retry getAccount
// until the RPC catches up before building the first transaction.
export const ACCOUNT_VISIBILITY_MAX_ATTEMPTS = 7; // ~12s of patience with the delay below
export const ACCOUNT_VISIBILITY_DELAY_MS = 2000;

// Playground: consecutive mess steps submit from the same account in quick
// succession against the load-balanced public Soroban RPC. When the node that
// serves a request lags the just-confirmed state, the network rejects the next
// tx as tx_bad_seq (stale sequence) or tx_no_account (source not yet ingested on
// that node). Re-read and resubmit a few times, giving the RPC a moment to catch
// up between attempts.
export const SUBMIT_RETRY_MAX_ATTEMPTS = 5;
export const SUBMIT_RETRY_DELAY_MS = 2500; // ~10s of total patience across retries

// XLM stroops per lumen
export const STROOPS_PER_XLM = 10_000_000;
/** Plan-time fee estimate for one Soroban exit transaction. Resource fees dwarf the classic base
 *  fee (a Blend withdraw on testnet charged ~25,000 stroops); this is a deliberate over-estimate
 *  so the review page never understates what a close with positions will cost. */
export const SOROBAN_EXIT_FEE_ESTIMATE_STROOPS = 100_000;
/** Plan-time fee bound for one Soroban token swap. A swap through the Soroswap aggregator routes
 *  across several pools and can cost far more than an exit: a read-only sample of 49 mainnet
 *  swaps (2026-11-10 to 2026-11-11) found an aggregator `swap_exact_in` charged 696,081 stroops,
 *  with a declared resource fee of 921,890. The bound sits above both, so the figures it feeds
 *  lean low on what a close delivers. */
export const SOROBAN_SWAP_FEE_ESTIMATE_STROOPS = 1_000_000;
/** Ceiling on the total fee of one Soroban transaction as assembled from simulation, per network.
 *  On mainnet a real exit costs a few thousand stroops; a fee anywhere near 1 XLM is a simulation
 *  gone wrong or an attempt to grief the account through the fee pool, and is refused rather than
 *  offered. Testnet gets 5 XLM: its per-KB rent and write price follows the live Soroban state size,
 *  which sits near its target there, so a real Aquarius deposit simulated at about 1.46 XLM on
 *  2026-12-21. Mainnet's state is far below its target. */
export const MAX_SOROBAN_EXIT_FEE_STROOPS: Readonly<Record<Network, number>> = {
  mainnet: 10_000_000, // 1 XLM
  testnet: 50_000_000, // 5 XLM
};

/** The Soroban fee ceiling for a transaction built under `networkPassphrase`. A passphrase that is
 *  neither network gets the stricter mainnet ceiling. */
export function maxSorobanExitFeeStroops(networkPassphrase: string): bigint {
  const network: Network =
    networkPassphrase === NETWORK_PASSPHRASES.testnet ? "testnet" : "mainnet";
  return BigInt(MAX_SOROBAN_EXIT_FEE_STROOPS[network]);
}
/** Ceiling on the inclusion fee one Soroban transaction bids. It leaves the per-transaction plan
 *  bound room for a real exit's resource fee, so the estimate keeps covering what a build charges. */
export const MAX_SOROBAN_INCLUSION_FEE_STROOPS = SOROBAN_EXIT_FEE_ESTIMATE_STROOPS / 10;
/** About one ledger: how long one read of the network's fee stats prices every Soroban build. */
export const SOROBAN_FEE_STATS_TTL_MS = 5_000;
/** Extra CPU instructions requested when simulating an exit. Protocols that accrue rewards by
 *  ledger time do slightly more work at execution than at simulation (an Aquarius withdraw ran
 *  21 instructions over its 15.1M budget), and the network rejects the whole transaction. */
export const EXIT_SIMULATION_CPU_LEEWAY = 1_000_000;
/** Ceiling on the outer fee of one fee-bump transaction: the sponsor pays the base fee for at
 *  most a full 100-operation inner transaction plus the fee-bump itself, never more. */
export const MAX_FEE_BUMP_STROOPS = (OP_BATCH_LIMIT + 1) * BASE_FEE_STROOPS;
/** What the fee sponsor will pay per UTC day, per inner transaction source, per API key, and in
 *  total. A reserve-locked account needs a handful of sponsored rounds to close; the totals keep
 *  the fee account's float from being spent faster than an operator can notice and top it up. */
export const FEE_BUMP_DAILY_BUDGET_PER_SOURCE_STROOPS = 25 * MAX_FEE_BUMP_STROOPS;
export const FEE_BUMP_DAILY_BUDGET_PER_KEY_STROOPS = 50_000_000; // 5 XLM
export const FEE_BUMP_DAILY_BUDGET_TOTAL_STROOPS = 200_000_000; // 20 XLM
/** Longest validity a co-signed or sponsored envelope may have left: the window every envelope
 *  is built with, plus slack for clock drift between the builder and the signer. */
export const MAX_SIGNED_VALIDITY_SECONDS = TX_TIMEOUT_SECONDS + 30;
export const MIN_MEDIATOR_FORWARD_STROOPS = 10_000_000n; // 1 XLM
/** Most XLM a co-signed forward may leave in the mediator. Less than this goes unnoticed, so that
 *  nobody can hold a close by sending the account a stroop at a time. */
export const MAX_MEDIATOR_LEFTOVER_STROOPS = 100_000n; // 0.01 XLM

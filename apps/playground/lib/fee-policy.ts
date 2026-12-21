// The API's fee rules the playground's sponsored close and Soroban calls rely on, restated because
// apps/playground never imports apps/api. tests/unit/fee-policy.test.ts pins each to the API
// constant it mirrors.

/** The API's `BASE_FEE_STROOPS`: what a close transaction bids per operation. */
export const CLOSE_FEE_PER_OPERATION_STROOPS = BigInt(100);

/** The API's `MAX_FEE_BUMP_STROOPS`: the most outer fee its sponsor signs for, a full
 *  100-operation inner transaction plus the fee-bump itself at the base fee. */
export const MAX_SPONSORED_FEE_STROOPS = BigInt(101) * CLOSE_FEE_PER_OPERATION_STROOPS;

/** The API's testnet `MAX_SOROBAN_EXIT_FEE_STROOPS` (5 XLM; mainnet stays at 1 XLM): the most a
 *  Soroban call may pay on testnet, the cap on the demo's own seeding calls and on a revoke the API
 *  builds. Testnet's per-KB rent and write price follows its live Soroban state size, which sits
 *  near the target, so a real Aquarius deposit simulated at about 1.46 XLM on 2026-12-21. */
export const MAX_SOROBAN_FEE_STROOPS = BigInt(50_000_000);

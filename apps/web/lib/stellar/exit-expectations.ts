import { Asset } from "@stellar/stellar-sdk";
import { NETWORK_PASSPHRASES, type Network } from "@/config/networks";
import {
  conversionContractsFor,
  EXIT_FUNCTIONS,
  exitContractsFor,
  registryContractsFor,
} from "@/lib/contract-registry";
import xbullAssetMap from "@/config/xbull-asset-map.json";
import type { AccountState } from "@/types/account";

/**
 * What the client can vouch for about a DeFi exit before signing it, taken from the account read
 * the user reviewed - the same honest footing `nativeBalance` and `accountSigners` stand on.
 *
 * - `exitContracts`: the pools, pairs, or vaults the analysis showed this account holds a
 *   position in, plus the bundled registry's routers for those protocols (an AMM withdrawal goes
 *   through the router, not the pair). An exit may invoke only one of these, so a transaction
 *   cannot call an arbitrary contract just because the API said so.
 * - `heldTokenContracts`: the Stellar Asset Contract of every asset the account holds (native
 *   XLM and each trustline). An exit's arguments and authorization tree may name these - a
 *   repay spends one, a withdrawal receives one.
 * - `positionTokenContracts`: the tokens of each position detection could read (an LP pair's
 *   two tokens), its share token (an Aquarius or Phoenix pool's, which a withdrawal returns to
 *   the pool) and its debt token (an FxDAO vault's stablecoin, which a repay burns). A
 *   withdrawal pays out or spends these, so the call may name them too - and nothing else.
 * - `shareTokenContracts` / `debtTokenContracts`: those share and debt tokens on their own. Each
 *   is a position's own token, never an asset the account holds for value, so `verify()` refuses
 *   an exit outright when the read names one that is (see there).
 * - `exitFunctions`: for each contract an exit may invoke, the one function that leaves that
 *   protocol (a Blend pool's `submit`, a Soroswap router's `remove_liquidity`). The contracts
 *   themselves come from the API's read, so this is what stops a hostile read from turning a
 *   whitelisted contract into an arbitrary call.
 *
 * - `conversionContracts`: the bundled registry's Soroswap aggregator/router, xBull's router and XOXNO's aggregator -
 *   the only contracts a token conversion may be entered through. From the registry alone, never the API.
 *
 * Empty inputs fail closed: with no account read, every exit is refused rather than trusted.
 */
export interface ExitExpectations {
  exitContracts: string[];
  heldTokenContracts: string[];
  positionTokenContracts: string[];
  exitFunctions: Record<string, string[]>;
  conversionContracts: string[];
  /** XLM's contract on this network: the one asset a token conversion may buy. */
  xlmContract: string;
  /** Every contract the bundled registry names on this network. */
  registryContracts: string[];
  /** XLM's contract and the contract of every classic asset the account holds, derived here. Only
   *  a registry contract may receive or spend these in an exit. */
  protectedTokenContracts: string[];
  /** xBull's router asset table from the bundle, index to token contract; empty off mainnet. */
  xbullAssets: Record<string, string>;
  /** Per position contract, its share or debt token: what leaving the position takes from the
   *  account. Not what it pays out. */
  ownTokensByContract: Record<string, string[]>;
  /** Per Blend pool, the tokens of the account read's `borrow` positions in that pool. */
  repayTokensByPool: Record<string, string[]>;
  /** Every position's share token (Aquarius, Phoenix). */
  shareTokenContracts: string[];
  /** Every position's debt token (FxDAO). */
  debtTokenContracts: string[];
}

function xbullAssetsFor(network: Network): Record<string, string> {
  return xbullAssetMap.network === network ? { ...xbullAssetMap.assets } : {};
}

export function exitExpectations(
  accountState: AccountState | null | undefined,
  network: Network
): ExitExpectations {
  if (!accountState) {
    return {
      exitContracts: [],
      conversionContracts: [],
      xlmContract: Asset.native().contractId(NETWORK_PASSPHRASES[network]),
      heldTokenContracts: [],
      positionTokenContracts: [],
      exitFunctions: {},
      registryContracts: registryContractsFor(network),
      protectedTokenContracts: [Asset.native().contractId(NETWORK_PASSPHRASES[network])],
      xbullAssets: xbullAssetsFor(network),
      ownTokensByContract: {},
      repayTokensByPool: {},
      shareTokenContracts: [],
      debtTokenContracts: [],
    };
  }
  const passphrase = NETWORK_PASSPHRASES[network];
  // A read with no positions section (an older session, a partial state) vouches for nothing.
  const positions = accountState.defiPositions?.positions ?? [];
  const trustlines = accountState.trustlines ?? [];
  // Besides the positions' own contracts, an exit may call the bundled registry's routers (an
  // AMM withdrawal goes through the router), backstops (Blend's queued withdrawal), and stakes
  // (Phoenix's unbond, a separate contract per pool), each pinned to its own functions; a
  // protocol that never calls one gets none.
  const protocols = positions.map((p) => p.protocol);
  const routers = exitContractsFor(network, protocols, "router");
  const backstops = exitContractsFor(network, protocols, "backstop");
  const stakes = exitContractsFor(network, protocols, "stake");
  const exitContracts = [
    ...new Set([
      ...positions.map((p) => p.contractAddress),
      ...routers.map((r) => r.address),
      ...backstops.map((b) => b.address),
      ...stakes.map((s) => s.address),
    ]),
  ];
  const exitFunctions: Record<string, string[]> = {};
  for (const p of positions) {
    exitFunctions[p.contractAddress] = [...EXIT_FUNCTIONS[p.protocol].position];
  }
  for (const r of routers) exitFunctions[r.address] = [...EXIT_FUNCTIONS[r.protocol].router];
  for (const b of backstops) exitFunctions[b.address] = [...EXIT_FUNCTIONS[b.protocol].backstop];
  for (const s of stakes) exitFunctions[s.address] = [...EXIT_FUNCTIONS[s.protocol].stake];
  // What leaving a position takes from the account: where the protocol keeps shares in a separate
  // contract, its share token, which a withdrawal returns under the account's authority; and for a
  // debt position, the token its repay burns.
  const ownTokens = (p: (typeof positions)[number]): string[] => [
    ...("shareToken" in p && p.shareToken ? [p.shareToken] : []),
    ...("debtToken" in p && p.debtToken ? [p.debtToken] : []),
  ];
  // An exit may name what the withdrawal pays out as well.
  const paidOut = (p: (typeof positions)[number]): string[] =>
    "tokens" in p && p.tokens ? p.tokens : [];
  const positionTokenContracts = [
    ...new Set(positions.flatMap((p) => [...paidOut(p), ...ownTokens(p)])),
  ];
  // The account's own balances: XLM and every trustline under their Stellar Asset Contracts, and
  // the Soroban tokens the analysis confirmed on the ledger (absent on older reads: nothing added).
  const heldTokenContracts = [
    ...new Set([
      Asset.native().contractId(passphrase),
      ...trustlines.map((tl) => new Asset(tl.code, tl.issuer).contractId(passphrase)),
      ...(accountState.sorobanTokens?.tokens ?? [])
        .filter((t) => /^C[A-Z2-7]{55}$/.test(t.contract) && /^[1-9]\d*$/.test(t.balance))
        .map((t) => t.contract),
    ]),
  ];
  const borrows = positions.filter((p) => p.protocol === "blend" && p.positionType === "borrow");
  return {
    exitContracts,
    heldTokenContracts,
    positionTokenContracts,
    exitFunctions,
    conversionContracts: conversionContractsFor(network),
    xlmContract: Asset.native().contractId(passphrase),
    registryContracts: registryContractsFor(network),
    protectedTokenContracts: [
      ...new Set([
        Asset.native().contractId(passphrase),
        ...trustlines.map((tl) => new Asset(tl.code, tl.issuer).contractId(passphrase)),
      ]),
    ],
    xbullAssets: xbullAssetsFor(network),
    ownTokensByContract: Object.fromEntries(
      positions.map((p) => [p.contractAddress, ownTokens(p)])
    ),
    repayTokensByPool: Object.fromEntries(
      borrows.map(({ contractAddress: pool }) => [
        pool,
        borrows.filter((b) => b.contractAddress === pool).map((b) => b.assetAddress),
      ])
    ),
    shareTokenContracts: [
      ...new Set(
        positions.flatMap((p) => ("shareToken" in p && p.shareToken ? [p.shareToken] : []))
      ),
    ],
    debtTokenContracts: [
      ...new Set(positions.flatMap((p) => ("debtToken" in p && p.debtToken ? [p.debtToken] : []))),
    ],
  };
}

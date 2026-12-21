import { NETWORK_PASSPHRASES, type Network } from "@/config/networks";

/** The most one Soroban transaction may pay, per network. Its fee comes from the API's simulation,
 *  the one field the client cannot predict or re-derive itself, so it is bounded rather than
 *  trusted outright. On mainnet a real call costs a few thousand stroops, and 1 XLM bounds what a
 *  wrong or hostile simulation could make the account pay to the fee pool. Testnet gets 5 XLM: its
 *  per-KB rent and write price follows the live Soroban state size, which sits near its target
 *  there, so a real Aquarius deposit simulated at about 1.46 XLM on 2026-12-21. Mirrors the API's
 *  own MAX_SOROBAN_EXIT_FEE_STROOPS. */
const MAX_SOROBAN_FEE_STROOPS: Readonly<Record<Network, bigint>> = {
  mainnet: BigInt(10_000_000),
  testnet: BigInt(50_000_000),
};

/** The Soroban fee ceiling on `network`; with no network named, the stricter mainnet ceiling. */
export function maxSorobanFeeStroops(network: Network | undefined): bigint {
  return MAX_SOROBAN_FEE_STROOPS[network ?? "mainnet"];
}

/** The Soroban fee ceiling for a transaction built under `networkPassphrase`. A passphrase that is
 *  neither network gets the stricter mainnet ceiling. */
export function maxSorobanFeeStroopsForPassphrase(networkPassphrase: string): bigint {
  return maxSorobanFeeStroops(
    networkPassphrase === NETWORK_PASSPHRASES.testnet ? "testnet" : "mainnet"
  );
}

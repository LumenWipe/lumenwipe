/**
 * The account read for when no Horizon-compatible provider answers: StellarIndex names the entries
 * and Stellar RPC proves them.
 *
 * Nothing the index says about an entry is used, only that it exists. Every listed entry is read
 * from the ledger, and together they must account for the account's own sub-entry count, so a
 * missing, extra or outdated entry refuses the read. A data entry is refused the same way: the
 * index does not list them. Claimable balances are not sub-entries, so no count can prove a list
 * of them, and this read has none to give.
 */

import { Asset, Keypair, SignerKey, xdr } from "@stellar/stellar-sdk";
import type { OpenOffer } from "@lumenwipe/types";
import { Logger } from "@nestjs/common";
import type { Network } from "@/config/networks";
import { stroopsToFixedXlm } from "@/lib/utils/amounts";
import type { ApiAccount, ApiBalance } from "./account-state";
import { poolShareTrustlineKey, RPC_LEDGER_KEY_LIMIT } from "./live-ledger";
import { sponsorOf, type RawLedgerReader } from "./pool-share-sponsors";
import { getRpcServer, pinRpcProvider } from "./rpc";
import { defaultIndexerClient, indexerHeaders, type IndexerClient } from "./soroban-tokens";
import { UpstreamError } from "./upstream-client";

const logger = new Logger("indexed-account");

export const ACCOUNT_INDEX_TIMEOUT_MS = 6_000;
/** Kept from the Horizon-compatible providers' share of the request, for the index and the RPC. */
export const ACCOUNT_INDEX_RESERVE_MS = 12_000;
/** The protocol's own cap on an account's sub-entries. */
const MAX_SUBENTRIES = 1_000;

const AUTH_IMMUTABLE = 4;
const TRUSTLINE_AUTHORIZED = 1;
const TRUSTLINE_MAINTAIN_LIABILITIES = 2;
const TRUSTLINE_CLAWBACK = 4;

export interface AccountIndex {
  indexer: IndexerClient;
  ledger: () => Promise<RawLedgerReader>;
}

export interface IndexedAccount {
  account: ApiAccount;
  openOffers: OpenOffer[];
  ledger: number;
}

/** Mainnet with a StellarIndex key, or null: no other network has a fallback. */
export function defaultAccountIndex(network: Network): AccountIndex | null {
  const indexer = network === "mainnet" ? defaultIndexerClient(network) : null;
  if (!indexer) return null;
  return {
    indexer,
    ledger: async () => {
      await pinRpcProvider(network);
      return getRpcServer(network);
    },
  };
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The keys of the entries the index lists for `address`, the account's own first. */
async function listedKeys(address: string, indexer: IndexerClient): Promise<xdr.LedgerKey[]> {
  const res = await indexer.fetch(`${indexer.baseUrl.replace(/\/$/, "")}/accounts/${address}`, {
    signal: AbortSignal.timeout(ACCOUNT_INDEX_TIMEOUT_MS),
    headers: indexerHeaders(indexer),
  });
  if (!res.ok) throw new Error(`the index answered ${res.status}`);
  const body: unknown = await res.json();
  const data = isRecord(body) ? body.data : undefined;
  if (!isRecord(data) || data.account_id !== address || data.exists !== true) {
    throw new Error("the index does not have the account");
  }
  // An empty list is left out of the answer. One left out by mistake fails the count.
  const { trustlines = [], offers = [] } = data;
  if (!Array.isArray(trustlines) || !Array.isArray(offers)) {
    throw new Error("the index sent a list that does not parse");
  }
  if (trustlines.length + offers.length > MAX_SUBENTRIES)
    throw new Error("the index lists too much");

  const accountId = Keypair.fromPublicKey(address).xdrAccountId();
  return [
    xdr.LedgerKey.account(new xdr.LedgerKeyAccount({ accountId })),
    ...trustlines.map((line: unknown) => trustlineKey(address, isRecord(line) ? line.asset : null)),
    ...offers.map((offer: unknown) => {
      const id = isRecord(offer) ? offer.offer_id : undefined;
      if (!Number.isSafeInteger(id)) throw new Error("the index sent an offer without an id");
      return xdr.LedgerKey.offer(
        new xdr.LedgerKeyOffer({ sellerId: accountId, offerId: BigInt(id as number) })
      );
    }),
  ];
}

/** `CODE-ISSUER`, or `pool:<hex id>` for a pool share. */
function trustlineKey(address: string, listed: unknown): xdr.LedgerKey {
  if (typeof listed !== "string") throw new Error("the index sent a trustline without an asset");
  if (listed.startsWith("pool:")) return poolShareTrustlineKey(address, listed.slice(5));
  const [code = "", issuer = "", ...rest] = listed.split("-");
  if (rest.length > 0) throw new Error("the index sent an asset that does not parse");
  return xdr.LedgerKey.trustline(
    new xdr.LedgerKeyTrustLine({
      accountId: Keypair.fromPublicKey(address).xdrAccountId(),
      asset: new Asset(code, issuer).toTrustLineXDRObject(),
    })
  );
}

interface LedgerEntry {
  value: xdr.LedgerEntryData;
  extXdr: unknown;
}

/** Every key's entry, in order. One ledger for all of them, and none missing. */
async function readEntries(
  server: RawLedgerReader,
  keys: xdr.LedgerKey[]
): Promise<{ entries: LedgerEntry[]; ledger: number }> {
  const wanted = [...new Map(keys.map((key) => [key.toXDR("base64"), key]))];
  const found = new Map<string, LedgerEntry>();
  const ledgers = new Set<unknown>();
  for (let i = 0; i < wanted.length; i += RPC_LEDGER_KEY_LIMIT) {
    const chunk = wanted.slice(i, i + RPC_LEDGER_KEY_LIMIT).map(([, key]) => key);
    const response = await server._getLedgerEntries(...chunk);
    if (!isRecord(response) || !Array.isArray(response.entries)) {
      throw new Error("the RPC sent no entries");
    }
    ledgers.add(response.latestLedger);
    for (const entry of response.entries as unknown[]) {
      if (!isRecord(entry) || typeof entry.key !== "string" || typeof entry.xdr !== "string") {
        throw new Error("the RPC sent an entry that does not parse");
      }
      found.set(entry.key, {
        value: xdr.LedgerEntryData.fromXDR(entry.xdr, "base64"),
        extXdr: entry.extXdr,
      });
    }
  }
  const [ledger] = ledgers;
  if (ledgers.size !== 1 || typeof ledger !== "number") {
    throw new Error("the entries come from more than one ledger");
  }
  const entries = wanted.map(([key]) => {
    const entry = found.get(key);
    if (!entry) throw new Error("the ledger does not hold an entry the index lists");
    return entry;
  });
  return { entries, ledger };
}

const SIGNER_TYPES: Record<xdr.SignerKey["type"], string> = {
  signerKeyTypeEd25519: "ed25519_public_key",
  signerKeyTypePreAuthTx: "preauth_tx",
  signerKeyTypeHashX: "sha256_hash",
  signerKeyTypeEd25519SignedPayload: "ed25519_signed_payload",
};

function assetOf(asset: xdr.Asset): string {
  const decoded = Asset.fromOperation(asset);
  return decoded.isNative() ? "native" : `${decoded.getCode()}:${decoded.getIssuer()}`;
}

function balanceOf(line: xdr.TrustLineEntry): ApiBalance {
  const liabilities = line.ext.type === "v1" ? line.ext.v1.liabilities.buying : 0n;
  const amounts = {
    balance: stroopsToFixedXlm(line.balance),
    limit: stroopsToFixedXlm(line.limit),
  };
  const { asset } = line;
  if (asset.type === "assetTypePoolShare") {
    return {
      ...amounts,
      asset_type: "liquidity_pool_shares",
      liquidity_pool_id: Buffer.from(asset.liquidityPoolId.value).toString("hex"),
    };
  }
  if (asset.type === "assetTypeNative") throw new Error("a trustline to the native asset");
  const [code = "", issuer = ""] = assetOf(asset).split(":");
  const authorized = (line.flags & TRUSTLINE_AUTHORIZED) !== 0;
  return {
    ...amounts,
    asset_type: code.length > 4 ? "credit_alphanum12" : "credit_alphanum4",
    asset_code: code,
    asset_issuer: issuer,
    buying_liabilities: stroopsToFixedXlm(liabilities),
    is_authorized: authorized,
    is_authorized_to_maintain_liabilities:
      authorized || (line.flags & TRUSTLINE_MAINTAIN_LIABILITIES) !== 0,
    is_clawback_enabled: (line.flags & TRUSTLINE_CLAWBACK) !== 0,
  };
}

/** Seven decimals, rounded to the nearest, as Horizon writes a price. */
function priceOf({ n, d }: xdr.Price): string {
  const denominator = BigInt(d);
  return stroopsToFixedXlm((BigInt(n) * 20_000_000n + denominator) / (2n * denominator));
}

function accountOf(
  address: string,
  { value, extXdr }: LedgerEntry,
  balances: ApiBalance[]
): ApiAccount {
  if (value.type !== "account") throw new Error("the account's key holds something else");
  const entry = value.account;
  const [master = 0, low = 0, med = 0, high = 0] = entry.thresholds.value;
  const v1 = entry.ext.type === "v1" ? entry.ext.v1 : null;
  const v2 = v1?.ext.type === "v2" ? v1.ext.v2 : null;
  const sponsor = sponsorOf(extXdr);
  return {
    sequence: entry.seqNum.toString(),
    subentry_count: entry.numSubEntries,
    thresholds: { low_threshold: low, med_threshold: med, high_threshold: high },
    signers: [
      ...entry.signers.map((s) => ({
        key: SignerKey.encodeSignerKey(s.key),
        weight: s.weight,
        type: SIGNER_TYPES[s.key.type],
      })),
      { key: address, weight: master, type: "ed25519_public_key" },
    ],
    balances: [...balances, { asset_type: "native", balance: stroopsToFixedXlm(entry.balance) }],
    data: {},
    flags: { auth_immutable: (entry.flags & AUTH_IMMUTABLE) !== 0 },
    ...(sponsor === null ? {} : { sponsor }),
    num_sponsoring: v2?.numSponsoring ?? 0,
    num_sponsored: v2?.numSponsored ?? 0,
  };
}

async function proveAccount(address: string, index: AccountIndex): Promise<IndexedAccount> {
  const [keys, server] = await Promise.all([listedKeys(address, index.indexer), index.ledger()]);
  const { entries, ledger } = await readEntries(server, keys);
  const [own, ...held] = entries;

  const balances: ApiBalance[] = [];
  const openOffers: OpenOffer[] = [];
  for (const { value } of held) {
    if (value.type === "trustline") balances.push(balanceOf(value.trustLine));
    else if (value.type === "offer") {
      const { offerId, selling, buying, amount, price } = value.offer;
      openOffers.push({
        id: offerId.toString(),
        selling: assetOf(selling),
        buying: assetOf(buying),
        amount: stroopsToFixedXlm(amount),
        price: priceOf(price),
      });
    } else throw new Error("the ledger holds an entry of another kind");
  }
  const account = accountOf(address, own!, balances);

  const poolShares = balances.filter((b) => b.asset_type === "liquidity_pool_shares").length;
  // A pool share counts as two sub-entries. The master key is a signer but not a sub-entry.
  const proven = held.length + poolShares + account.signers.length - 1;
  if (proven !== account.subentry_count) {
    throw new Error(`the list proves ${proven} of ${account.subentry_count} sub-entries`);
  }
  return { account, openOffers, ledger };
}

/** Any failure is the outage the caller already had: never an answer about the account, and in
 *  particular never "this account does not exist". */
export async function readIndexedAccount(
  address: string,
  index: AccountIndex
): Promise<IndexedAccount> {
  try {
    return await proveAccount(address, index);
  } catch (error) {
    logger.warn({
      message: "account index read refused",
      reason: error instanceof Error ? error.message : "unknown",
    });
    throw new UpstreamError("unavailable", "account-index");
  }
}

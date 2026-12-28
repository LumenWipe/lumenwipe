// Playground classic-tx submission via Horizon (testnet only). Horizon is the
// lag-free, single source of truth for classic accounts/sequences and submits
// synchronously, sidestepping the load-balanced Soroban RPC's stale-read /
// bad-seq / no-account failure modes.

import { networkStroops } from "./stroops";

/** The single source for the playground's Horizon base URL - imported rather than repeated,
 *  so pointing the playground at a different Horizon is a one-line change. */
export const HORIZON_TESTNET_URL =
  process.env.TESTNET_HORIZON_URL || "https://horizon-testnet.stellar.org";

/** The Soroban RPC lib/soroban-submit.ts simulates and sends through; sequences still come from
 *  Horizon above. */
export const SOROBAN_RPC_TESTNET_URL = "https://soroban-testnet.stellar.org";

export class TxSubmitError extends Error {
  constructor(
    message: string,
    public readonly resultCode: string | null
  ) {
    super(message);
    this.name = "TxSubmitError";
  }
}

const READ_TIMEOUT_MS = 15_000;
/** Horizon answers a submission within about 30 seconds, with a 504 when it is still pending. */
const SUBMIT_TIMEOUT_MS = 45_000;

const readAccount = (address: string): Promise<Response> =>
  fetch(`${HORIZON_TESTNET_URL}/accounts/${encodeURIComponent(address)}`, {
    headers: { Accept: "application/json" },
    cache: "no-store",
    signal: AbortSignal.timeout(READ_TIMEOUT_MS),
  });

/** Read the source account's current sequence from Horizon (zero indexing lag). */
export async function loadHorizonAccount(
  address: string
): Promise<{ sequenceNumber: () => string }> {
  const res = await readAccount(address);
  if (res.status === 404) throw new Error(`Account not found: ${address}`);
  if (!res.ok) throw new Error(`Horizon account fetch failed (${res.status})`);
  const json = (await res.json()) as { sequence: string };
  return { sequenceNumber: () => json.sequence };
}

/** An account's XLM as Horizon reports it: the balance, and the part its offers have committed. */
export interface NativeBalance {
  balance: string;
  sellingLiabilities: string;
}

interface HorizonAccountBalances {
  balances?: { asset_type?: string; balance?: string; selling_liabilities?: string }[];
}

/** The account's XLM; throws for a missing account or an unreadable answer. */
export async function loadNativeBalance(address: string): Promise<NativeBalance> {
  const res = await readAccount(address);
  if (!res.ok) throw new Error(`Horizon account fetch failed (${res.status})`);
  const json = (await res.json()) as HorizonAccountBalances;
  const native = json.balances?.find((b) => b.asset_type === "native");
  if (typeof native?.balance !== "string") throw new Error("Horizon account has no XLM balance");
  return { balance: native.balance, sellingLiabilities: native.selling_liabilities ?? "0" };
}

/** What decides how much XLM an account can spend: its balance and its reserve, read live. */
export interface ReserveState {
  /** The native balance, in stroops. */
  balanceStroops: bigint;
  /** XLM its offers have committed, in stroops. */
  sellingLiabilitiesStroops: bigint;
  subentryCount: number;
  numSponsoring: number;
  numSponsored: number;
  /** The latest ledger's base reserve, in stroops. */
  baseReserveStroops: bigint;
  /** The latest ledger's base fee per operation, in stroops. */
  baseFeeStroops: bigint;
}

interface HorizonAccountReserve extends HorizonAccountBalances {
  subentry_count?: unknown;
  num_sponsoring?: unknown;
  num_sponsored?: unknown;
}

interface HorizonLedgerPage {
  _embedded?: { records?: { base_reserve_in_stroops?: unknown; base_fee_in_stroops?: unknown }[] };
}

const isStroopCount = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v > 0;

/** The account's balance and reserve inputs, and the latest ledger's base reserve and fee. */
export async function loadReserveState(address: string): Promise<ReserveState> {
  const [accountRes, ledgerRes] = await Promise.all([
    readAccount(address),
    fetch(`${HORIZON_TESTNET_URL}/ledgers?order=desc&limit=1`, {
      headers: { Accept: "application/json" },
      cache: "no-store",
      signal: AbortSignal.timeout(READ_TIMEOUT_MS),
    }),
  ]);
  if (!accountRes.ok) throw new Error(`Horizon account fetch failed (${accountRes.status})`);
  if (!ledgerRes.ok) throw new Error(`Horizon ledger fetch failed (${ledgerRes.status})`);
  const account = (await accountRes.json()) as HorizonAccountReserve;
  const ledger = ((await ledgerRes.json()) as HorizonLedgerPage)._embedded?.records?.[0];
  const native = account.balances?.find((b) => b.asset_type === "native");
  const subentryCount = account.subentry_count;
  const numSponsoring = account.num_sponsoring ?? 0;
  const numSponsored = account.num_sponsored ?? 0;
  if (
    typeof native?.balance !== "string" ||
    !isCount(subentryCount) ||
    !isCount(numSponsoring) ||
    !isCount(numSponsored)
  ) {
    throw new Error("Horizon account has no readable reserve");
  }
  const reserve = ledger?.base_reserve_in_stroops;
  const fee = ledger?.base_fee_in_stroops;
  if (!isStroopCount(reserve) || !isStroopCount(fee)) {
    throw new Error("Horizon ledger has no readable base reserve or fee");
  }
  return {
    balanceStroops: networkStroops(native.balance),
    sellingLiabilitiesStroops: networkStroops(native.selling_liabilities ?? "0"),
    subentryCount,
    numSponsoring,
    numSponsored,
    baseReserveStroops: BigInt(reserve),
    baseFeeStroops: BigInt(fee),
  };
}

/** An account's signers and per-category thresholds, as the ledger holds them now. */
export interface SignerState {
  /** `type` uses the close API's names: Horizon's `sha256_hash` is `hash_x`. */
  signers: { key: string; type: string; weight: number }[];
  thresholds: { low: number; med: number; high: number };
}

interface HorizonAccountSigners {
  signers?: { key?: unknown; type?: unknown; weight?: unknown }[];
  thresholds?: { low_threshold?: unknown; med_threshold?: unknown; high_threshold?: unknown };
}

const isCount = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0;

/** The account's live signers and thresholds; throws for a missing account or an unreadable answer. */
export async function loadSignerState(address: string): Promise<SignerState> {
  const res = await readAccount(address);
  if (!res.ok) throw new Error(`Horizon account fetch failed (${res.status})`);
  const json = (await res.json()) as HorizonAccountSigners;
  const t = json.thresholds;
  if (!t || !isCount(t.low_threshold) || !isCount(t.med_threshold) || !isCount(t.high_threshold)) {
    throw new Error("Horizon account has no readable thresholds");
  }
  const signers = (json.signers ?? []).map((s) => {
    if (typeof s.key !== "string" || typeof s.type !== "string" || !isCount(s.weight)) {
      throw new Error("Horizon account has an unreadable signer");
    }
    return { key: s.key, type: s.type === "sha256_hash" ? "hash_x" : s.type, weight: s.weight };
  });
  return {
    signers,
    thresholds: { low: t.low_threshold, med: t.med_threshold, high: t.high_threshold },
  };
}

const TX_HASH = /^[0-9a-f]{64}$/;

/**
 * A transaction the network applied, read from Horizon by its hash: whether it succeeded and the
 * envelope it applied. Null for Horizon's 404 (not ingested yet, or unknown); any other failure
 * throws. The hash is one the playground computed from the envelope it signed.
 */
export async function loadLedgerTransaction(
  hash: string
): Promise<{ successful: boolean; envelopeXdr: string } | null> {
  const json = await readTransaction(hash);
  if (!json) return null;
  if (typeof json.successful !== "boolean" || typeof json.envelope_xdr !== "string") {
    throw new Error("Horizon returned an unreadable transaction");
  }
  return { successful: json.successful, envelopeXdr: json.envelope_xdr };
}

/** A confirmed transaction with its result, as a receipt reads it (lib/receipt.ts). */
export interface TransactionRecord {
  successful: boolean;
  envelopeXdr: string;
  resultXdr: string;
}

/** Like loadLedgerTransaction, with the result the network recorded. */
export async function loadTransactionRecord(hash: string): Promise<TransactionRecord | null> {
  const json = await readTransaction(hash);
  if (!json) return null;
  const { successful, envelope_xdr, result_xdr } = json;
  if (
    typeof successful !== "boolean" ||
    typeof envelope_xdr !== "string" ||
    typeof result_xdr !== "string"
  ) {
    throw new Error("Horizon returned an unreadable transaction");
  }
  return { successful, envelopeXdr: envelope_xdr, resultXdr: result_xdr };
}

async function readTransaction(hash: string): Promise<Record<string, unknown> | null> {
  if (!TX_HASH.test(hash)) throw new Error("Not a transaction hash");
  const res = await fetch(`${HORIZON_TESTNET_URL}/transactions/${hash}`, {
    headers: { Accept: "application/json" },
    cache: "no-store",
    signal: AbortSignal.timeout(READ_TIMEOUT_MS),
  });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`Horizon transaction fetch failed (${res.status})`);
  const json: unknown = await res.json();
  if (typeof json !== "object" || json === null) {
    throw new Error("Horizon returned an unreadable transaction");
  }
  return json as Record<string, unknown>;
}

/** False only for Horizon's 404; any other failure throws, so it is never read as "gone". */
export async function accountExists(address: string): Promise<boolean> {
  const res = await readAccount(address);
  if (res.status === 404) return false;
  if (!res.ok) throw new Error(`Horizon account fetch failed (${res.status})`);
  return true;
}

interface HorizonSubmitResponse {
  successful?: boolean;
  hash?: string;
  extras?: { result_codes?: { transaction?: string; operations?: string[] } };
}

/** Submit a signed classic transaction and wait for inclusion via Horizon. */
export async function submitClassicViaHorizon(signedXdr: string): Promise<{ txHash: string }> {
  const res = await fetch(`${HORIZON_TESTNET_URL}/transactions`, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      // The fallback server labels a long refusal as gzip when it is not, which loses its code.
      "Accept-Encoding": "identity",
    },
    body: new URLSearchParams({ tx: signedXdr }),
    signal: AbortSignal.timeout(SUBMIT_TIMEOUT_MS),
  });

  let json: HorizonSubmitResponse | null = null;
  try {
    json = (await res.json()) as HorizonSubmitResponse;
  } catch {
    json = null;
  }

  if (res.ok && json?.successful && json.hash) {
    return { txHash: json.hash };
  }

  if (res.status === 503 || res.status === 504) {
    throw new TxSubmitError(
      "The network is taking longer than usual to confirm. Please try again.",
      null
    );
  }

  const code = json?.extras?.result_codes?.transaction ?? null;
  throw new TxSubmitError(
    code ? `Transaction rejected: ${code}` : "Transaction rejected by the network.",
    code
  );
}

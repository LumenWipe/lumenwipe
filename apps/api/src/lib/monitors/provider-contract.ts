/**
 * The contract the API relies on from a Horizon-compatible provider, checked read-only: every
 * route, field and header below is one the close flow reads. See docs/monitoring-plan.md.
 *
 * Nothing that comes back from a provider is echoed, and a provider is named by its network and
 * list position only: this output lands in public logs, issues and alerts, and a hostname can
 * name a vendor or carry a key.
 */

import { randomBytes } from "node:crypto";
import { StrKey } from "@stellar/stellar-sdk";
import { createDeadline } from "@/common/deadline";
import { WELL_KNOWN_ISSUERS, type Network, type ProviderEndpoint } from "@/config/networks";
import { UpstreamError, upstreamGetJson } from "@/lib/stellar/upstream-client";

const REQUEST_BUDGET_MS = 30_000;

type FieldType = "string" | "number" | "boolean" | "object" | "array";
type Shape = Record<string, FieldType>;

const ACCOUNT: Shape = {
  sequence: "string",
  subentry_count: "number",
  thresholds: "object",
  "thresholds.low_threshold": "number",
  "thresholds.med_threshold": "number",
  "thresholds.high_threshold": "number",
  flags: "object",
  "flags.auth_immutable": "boolean",
  signers: "array",
  balances: "array",
  data: "object",
  num_sponsoring: "number",
  num_sponsored: "number",
};
const OFFER: Shape = {
  id: "string",
  seller: "string",
  selling: "object",
  buying: "object",
  amount: "string",
  price: "string",
};
const LISTED_ACCOUNT: Shape = { account_id: "string", ...ACCOUNT };
const OPERATION: Shape = { type: "string", source_account: "string" };
const CLAIMABLE_BALANCE: Shape = {
  id: "string",
  asset: "string",
  amount: "string",
  claimants: "array",
  "claimants.0.destination": "string",
};
/** The page size the API asks a list by sponsor for. Over a shorter page of accounts Horizon can take
 *  longer than over a full one, and then answers 503. */
const SPONSOR_PAGE = 200;
const PATH: Shape = { destination_amount: "string", path: "array" };
const ASSET_STATS: Shape = {
  num_claimable_balances: "number",
  num_liquidity_pools: "number",
  num_contracts: "number",
  accounts: "object",
  balances: "object",
  claimable_balances_amount: "string",
  liquidity_pools_amount: "string",
  contracts_amount: "string",
};

function typeOf(value: unknown): string {
  if (Array.isArray(value)) return "array";
  return value === null ? "null" : typeof value;
}

function fieldAt(record: unknown, path: string): unknown {
  return path
    .split(".")
    .reduce<unknown>((value, key) => (value as Record<string, unknown> | undefined)?.[key], record);
}

const sponsorOf = (record: unknown): unknown => fieldAt(record, "sponsor");

function listAt(record: unknown, path: string): unknown[] {
  const value = fieldAt(record, path);
  return Array.isArray(value) ? value : [];
}

/** Everyone an account's record names as paying for it, for one of its lines or for a signer. */
function sponsorsNamed(account: unknown): unknown[] {
  const entries = [account, ...listAt(account, "balances"), ...listAt(account, "signers")];
  return entries.map(sponsorOf).filter((sponsor) => sponsor !== undefined);
}

/** Whether the record can be one of those `sponsor` pays for. Horizon leaves out who pays for a pool
 *  share line or a data entry, and the API asks the ledger about those. */
function heldFor(sponsor: string, account: unknown): boolean {
  return (
    sponsorsNamed(account).includes(sponsor) ||
    listAt(account, "balances").some(
      (line) => fieldAt(line, "asset_type") === "liquidity_pool_shares"
    ) ||
    Object.keys(Object(fieldAt(account, "data"))).length > 0
  );
}

/** The sponsor the fewest of `accounts` share. The list of one that pays for millions of entries can
 *  take a provider longer than this check waits. */
function leastSharedSponsor(accounts: unknown[]): unknown {
  const shared = new Map<unknown, number>();
  for (const account of accounts) {
    for (const sponsor of new Set(sponsorsNamed(account))) {
      shared.set(sponsor, (shared.get(sponsor) ?? 0) + 1);
    }
  }
  return [...shared].sort(([, a], [, b]) => a - b)[0]?.[0];
}

/** One readable line per field that is not what the API reads. */
export function shapeDiff(record: unknown, shape: Shape): string[] {
  return Object.entries(shape).flatMap(([path, expected]) => {
    const actual = typeOf(fieldAt(record, path));
    if (actual === expected) return [];
    return actual === "undefined"
      ? [`missing ${path} (expected ${expected})`]
      : [`${path} is ${actual} (expected ${expected})`];
  });
}

export interface ContractResponse {
  body: unknown;
  hasLatestLedger: boolean;
}

/** One GET; null is a 404. */
export type ContractGet = (path: string) => Promise<ContractResponse | null>;

function recordsOf(body: unknown): unknown[] | null {
  const records = fieldAt(body, "_embedded.records");
  return Array.isArray(records) ? records : null;
}

class Check {
  readonly problems: string[] = [];

  constructor(private readonly get: ContractGet) {}

  /** `route` is the printed template; only `path` holds a real address. */
  private async read(route: string, path: string): Promise<ContractResponse | null> {
    try {
      const response = await this.get(path);
      if (response === null) this.problems.push(`${route}: answered 404`);
      return response;
    } catch (error) {
      const kind = error instanceof UpstreamError ? error.kind : "unavailable";
      this.problems.push(`${route}: no answer (${kind})`);
      return null;
    }
  }

  private fields(route: string, record: unknown, shape: Shape): void {
    this.problems.push(...shapeDiff(record, shape).map((line) => `${route}: ${line}`));
  }

  private ledgerHeader(route: string, response: ContractResponse): void {
    if (!response.hasLatestLedger) this.problems.push(`${route}: missing Latest-Ledger header`);
  }

  async record(route: string, path: string, shape: Shape, ledger: boolean): Promise<void> {
    const response = await this.read(route, path);
    if (!response) return;
    this.fields(route, response.body, shape);
    if (ledger) this.ledgerHeader(route, response);
  }

  /**
   * The page's records, the first held to `shape`. Only a discovery route may fail for being empty:
   * anything derived from a record can lose it between requests, when an offer is cancelled or a
   * balance claimed, so an empty page there is still held to the page's own contract.
   */
  async collection(
    route: string,
    path: string,
    shape: Shape,
    options: { ledger?: boolean; discovery?: boolean; unpaged?: boolean } = {}
  ): Promise<unknown[]> {
    const response = await this.read(route, path);
    if (!response) return [];
    if (options.ledger) this.ledgerHeader(route, response);
    const records = recordsOf(response.body);
    if (!records) {
      this.problems.push(`${route}: missing _embedded.records (expected array)`);
      return [];
    }
    const next = fieldAt(response.body, "_links.next.href");
    if (!options.unpaged && typeof next !== "string") {
      this.problems.push(`${route}: missing _links.next.href (expected string)`);
    } else if (!options.unpaged && records.length > 0 && !/[?&]cursor=[^&]/.test(String(next))) {
      this.problems.push(`${route}: _links.next.href has no cursor`);
    }
    if (records.length === 0) {
      if (options.discovery) this.problems.push(`${route}: no record to check against`);
      return [];
    }
    this.fields(route, records[0], shape);
    return records;
  }

  /** A list by sponsor: a record in it that `sponsor` does not pay for means the filter was ignored,
   *  or that the record no longer says who does. The API counts neither. */
  async listBySponsor(
    route: string,
    sponsor: string,
    shape: Shape,
    paidFor: (record: unknown) => boolean = (record) => sponsorOf(record) === sponsor,
    options: { discovery?: boolean } = {}
  ): Promise<void> {
    const path = `${route}=${sponsor}&order=asc&limit=${SPONSOR_PAGE}`;
    const records = await this.collection(route, path, shape, options);
    if (!records.every(paidFor)) {
      this.problems.push(`${route}: a record does not name the sponsor asked for`);
    }
  }

  /** A provider-supplied address, safe to put in a path; a claimant is always a G address. */
  address(route: string, field: string, value: unknown): string | undefined {
    if (typeof value !== "string") return undefined;
    if (StrKey.isValidEd25519PublicKey(value)) return value;
    this.problems.push(`${route}: ${field} is not a valid account address`);
    return undefined;
  }

  async notFound(route: string, path: string): Promise<void> {
    try {
      if ((await this.get(path)) !== null) this.problems.push(`${route}: expected 404`);
    } catch (error) {
      const kind = error instanceof UpstreamError ? error.kind : "unavailable";
      this.problems.push(`${route}: expected 404, got no answer (${kind})`);
    }
  }
}

/** Every way this provider departs from the contract; empty when it holds. */
export async function checkProviderContract(network: Network, get: ContractGet): Promise<string[]> {
  const check = new Check(get);
  const issuer = WELL_KNOWN_ISSUERS[network];

  const offers = await check.collection("/offers", "/offers?limit=200&order=desc", OFFER, {
    discovery: true,
  });
  const seller = check.address("/offers", "seller", fieldAt(offers[0], "seller"));
  if (seller) {
    await check.record("/accounts/{id}", `/accounts/${seller}`, ACCOUNT, true);
    await check.collection("/accounts/{id}/offers", `/accounts/${seller}/offers?limit=1`, OFFER, {
      ledger: true,
    });
    await check.collection(
      "/accounts/{id}/operations",
      `/accounts/${seller}/operations?limit=1&order=desc`,
      OPERATION
    );
  }

  const [balance] = await check.collection(
    "/claimable_balances",
    "/claimable_balances?limit=1&order=desc",
    CLAIMABLE_BALANCE,
    { discovery: true }
  );
  const claimant = check.address(
    "/claimable_balances",
    "claimants.0.destination",
    fieldAt(balance, "claimants.0.destination")
  );
  if (claimant) {
    await check.collection(
      "/claimable_balances?claimant",
      `/claimable_balances?claimant=${claimant}&limit=1`,
      CLAIMABLE_BALANCE,
      { ledger: true }
    );
  }
  // A balance need not have a sponsor, and the page is the contract here: any account will do.
  const creator = check.address("/claimable_balances", "sponsor", sponsorOf(balance)) ?? claimant;
  if (creator) {
    await check.listBySponsor("/claimable_balances?sponsor", creator, CLAIMABLE_BALANCE);
  }

  // Not a route the API reads: the holders of a widely held asset are where a sponsor is found. Its
  // list has that holder in it, so it cannot be empty.
  const holders = await check.collection(
    "/accounts?asset",
    `/accounts?asset=USDC:${issuer}&limit=50&order=desc`,
    LISTED_ACCOUNT,
    { discovery: true }
  );
  const payer = check.address("/accounts?asset", "sponsor", leastSharedSponsor(holders));
  if (payer) {
    const held = (record: unknown): boolean => heldFor(payer, record);
    await check.listBySponsor("/accounts?sponsor", payer, LISTED_ACCOUNT, held, {
      discovery: true,
    });
  } else if (holders.some((holder) => Number(fieldAt(holder, "num_sponsored")) > 0)) {
    check.problems.push("/accounts?asset: a sponsored account names no sponsor");
  }

  // The newest offers come and go, so the list may be empty by the time it is asked for.
  const offerPayer =
    check.address(
      "/offers",
      "sponsor",
      offers.map(sponsorOf).find((id) => id !== undefined)
    ) ?? creator;
  if (offerPayer) await check.listBySponsor("/offers?sponsor", offerPayer, OFFER);

  await check.collection(
    "/assets?asset_issuer",
    `/assets?asset_issuer=${issuer}&limit=1`,
    ASSET_STATS,
    { discovery: true, ledger: true }
  );
  await check.collection(
    "/paths/strict-send",
    "/paths/strict-send?source_asset_type=credit_alphanum4&source_asset_code=USDC" +
      `&source_asset_issuer=${issuer}&source_amount=1&destination_assets=native`,
    PATH,
    { unpaged: true }
  );
  await check.notFound(
    "/accounts/{unknown}",
    `/accounts/${StrKey.encodeEd25519PublicKey(randomBytes(32))}`
  );

  return check.problems;
}

/** Reads through the shared client. The URL and headers go no further than this function. */
function providerGet(provider: ProviderEndpoint, network: Network): ContractGet {
  return async (path) => {
    let hasLatestLedger = false;
    const body = await upstreamGetJson<unknown>(provider.url, path, {
      target: "horizon",
      network,
      headers: provider.headers,
      deadline: createDeadline(REQUEST_BUDGET_MS),
      notFoundIsNull: true,
      onHeaders: (headers) => {
        hasLatestLedger = /^\d+$/.test(headers.get("Latest-Ledger")?.trim() ?? "");
      },
    });
    return body === null ? null : { body, hasLatestLedger };
  };
}

export interface ProviderReport {
  label: string;
  problems: string[];
}

/** Checks each provider of the list, in order and apart. */
export async function checkProviders(
  network: Network,
  providers: readonly ProviderEndpoint[],
  makeGet: (provider: ProviderEndpoint) => ContractGet = (p) => providerGet(p, network)
): Promise<ProviderReport[]> {
  const reports: ProviderReport[] = [];
  for (const [i, provider] of providers.entries()) {
    reports.push({
      label: `${network} provider ${i + 1} of ${providers.length}`,
      problems: await checkProviderContract(network, makeGet(provider)),
    });
  }
  return reports;
}

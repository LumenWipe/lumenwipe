import { Keypair, xdr } from "@stellar/stellar-sdk";
import { Logger } from "@nestjs/common";
import { createDeadline, untilOver, type Deadline } from "@/common/deadline";
import { PATH_ROUTING_API_HEADERS, PATH_ROUTING_API_URLS } from "@/config/networks";
import type { Network } from "@/config/networks";
import { SPONSORED_RESERVES_LISTED_MAX } from "@/config/constants";
import { horizonGet, horizonPaginate, type HorizonDeps } from "@/lib/stellar/horizon-http";
import { readLedgerSponsors } from "@/lib/stellar/ledger-sponsors";
import { poolShareTrustlineKey } from "@/lib/stellar/live-ledger";
import { pinnedHorizonSource, type HorizonSource } from "@/lib/stellar/provider-failover";
import { getRpcServer } from "@/lib/stellar/rpc";
import { resolveDeadline, UpstreamError } from "@/lib/stellar/upstream-client";
import { horizonAssetToString } from "@/lib/utils/assets";
import { mapConcurrent } from "@/lib/utils/concurrency";
import { AccountStateChangedError } from "@/lib/utils/errors";
import type { SponsoredEntry } from "@lumenwipe/types";

const logger = new Logger("sponsorship");

const PAGE_LIMIT = 200;
/** Every page but the last moves on by one account or more. */
const MAX_OWNER_PAGES = 20;
const SELLER_READ_CONCURRENCY = 8;
const POOL_SHARES = "liquidity_pool_shares";
/** What the lists may take of a request, so that lists too long or too slow for it still leave the
 *  time to answer that they were not read. */
export const LISTING_BUDGET_MS = 15_000;

/** An entry another account holds. Nobody holds a claimable balance. */
export type OwnedEntry = Exclude<SponsoredEntry, { kind: "claimable_balance" }>;

/** The base reserves an entry costs its sponsor. A claimable balance costs one per claimant. */
export const RESERVES_PER_ENTRY: Record<OwnedEntry["kind"], number> = {
  account: 2,
  trustline: 1,
  pool_share_trustline: 2,
  offer: 1,
  data_entry: 1,
  signer: 1,
};

/** What an account's minimum balance is worked out from. */
export interface OwnerReserve {
  balanceLumens: string;
  numSubEntries: number;
  numSponsoring: number;
  numSponsored: number;
  /** XLM its open offers sell, which the network takes off what the account can spend. */
  sellingLiabilities: string;
}

export interface SponsoredOwner {
  reserve: OwnerReserve;
  /** Those of the entries asked about that are still sponsored. */
  sponsored: OwnedEntry[];
}

interface HorizonOwner {
  account_id: string;
  sponsor?: string;
  subentry_count: number;
  num_sponsoring?: number;
  num_sponsored?: number;
  balances: Array<{
    asset_type: string;
    asset_code?: string;
    asset_issuer?: string;
    liquidity_pool_id?: string;
    balance?: string;
    sponsor?: string;
    selling_liabilities?: string;
  }>;
  signers: Array<{ key: string; sponsor?: string }>;
  data?: Record<string, string>;
}

interface HorizonOffer {
  id: string | number;
  seller: string;
  sponsor?: string;
}

interface HorizonClaimableBalance {
  id: string;
  sponsor?: string;
  claimants: unknown[];
}

const seg = encodeURIComponent;

function listingDeadline(): Deadline {
  const request = resolveDeadline();
  const own = createDeadline(Math.min(request.remainingMs(), LISTING_BUDGET_MS));
  return { ...own, signal: AbortSignal.any([request.signal, own.signal]) };
}

/** A provider, and the time these reads have with it. */
type ListingSource = HorizonDeps & { deadline: Deadline };

/** The provider the account snapshot came from when there is one, the primary otherwise: these
 *  reads complete that snapshot, so they never move to another provider on their own. That is why
 *  they leave out the source's own retry policy, which is none while another provider can follow. */
function horizonOf(network: Network, explicit?: HorizonSource): ListingSource {
  const source: HorizonSource = explicit ??
    pinnedHorizonSource(network) ?? {
      baseUrl: PATH_ROUTING_API_URLS[network],
      headers: PATH_ROUTING_API_HEADERS[network],
    };
  const { baseUrl, headers, fetch } = source;
  return { baseUrl, network, headers, fetch, deadline: listingDeadline() };
}

/**
 * The last account of a page up to which the list is known to be whole, or null when nothing can
 * follow the page.
 *
 * Horizon fills a page from four tables (accounts, trustlines, signers, data entries). It takes up
 * to a page's worth of sponsored rows from each, and names every account once. An account with
 * several sponsored lines uses up several rows, so a table can run out of room before the page's
 * last account, and what it did not reach is missing from the page without a sign. Only the table
 * of accounts cannot: it has one row for each.
 */
function wholeUpTo(page: HorizonOwner[], sponsor: string): string | null {
  const rows = { trustline: 0, signer: 0, data: 0 };
  for (const owner of page) {
    // Horizon does not say who sponsors a pool share line or a data entry here. Counted as ours,
    // the worst they do is ask for the same accounts again.
    rows.trustline += owner.balances.filter(
      (b) => b.sponsor === sponsor || b.asset_type === POOL_SHARES
    ).length;
    rows.signer += owner.signers.filter((s) => s.sponsor === sponsor).length;
    rows.data += Object.keys(owner.data ?? {}).length;
    if (Object.values(rows).some((n) => n >= PAGE_LIMIT)) return owner.account_id;
  }
  return page.length >= PAGE_LIMIT ? (page.at(-1)?.account_id ?? null) : null;
}

/** Every account with an entry `sponsor` pays for, by address. One that holds only a sponsored
 *  offer is not in this list: Horizon keeps those apart. */
async function listOwners(
  sponsor: string,
  horizon: HorizonDeps
): Promise<Map<string, HorizonOwner>> {
  const owners = new Map<string, HorizonOwner>();
  const first = `/accounts?sponsor=${seg(sponsor)}&order=asc&limit=${PAGE_LIMIT}`;
  let path: string | null = first;
  for (let pages = 0; path !== null; pages++) {
    if (pages === MAX_OWNER_PAGES) throw new Error("the sponsored accounts take too many pages");
    const page: { _embedded?: { records?: HorizonOwner[] } } | null = await horizonGet(
      path,
      horizon
    );
    const records: HorizonOwner[] | undefined = page?._embedded?.records;
    if (!Array.isArray(records)) throw new UpstreamError("bad_response", "horizon");
    for (const owner of records) owners.set(owner.account_id, owner);
    const cursor = wholeUpTo(records, sponsor);
    path = cursor === null ? null : `${first}&cursor=${seg(cursor)}`;
  }
  return owners;
}

async function listOffers(sponsor: string, horizon: HorizonDeps): Promise<HorizonOffer[]> {
  const offers = await horizonPaginate<HorizonOffer>(
    `/offers?sponsor=${seg(sponsor)}&limit=${PAGE_LIMIT}`,
    horizon,
    PAGE_LIMIT,
    SPONSORED_RESERVES_LISTED_MAX
  );
  return offers.filter((offer) => offer.sponsor === sponsor);
}

async function listClaimableBalances(
  sponsor: string,
  horizon: HorizonDeps
): Promise<HorizonClaimableBalance[]> {
  const balances = await horizonPaginate<HorizonClaimableBalance>(
    `/claimable_balances?sponsor=${seg(sponsor)}&limit=${PAGE_LIMIT}`,
    horizon,
    PAGE_LIMIT,
    SPONSORED_RESERVES_LISTED_MAX
  );
  return balances.filter((balance) => balance.sponsor === sponsor);
}

const offerEntry = (offer: HorizonOffer): OwnedEntry => ({
  kind: "offer",
  owner: offer.seller,
  offerId: String(offer.id),
});

/** The entries Horizon's record of an account says `sponsor` pays for. */
function entriesNamed(owner: HorizonOwner, sponsor: string): OwnedEntry[] {
  const account = owner.account_id;
  return [
    ...(owner.sponsor === sponsor ? [{ kind: "account" as const, owner: account }] : []),
    ...owner.balances
      .filter((b) => b.sponsor === sponsor && b.asset_type !== POOL_SHARES)
      .map((b) => ({ kind: "trustline" as const, owner: account, asset: horizonAssetToString(b) })),
    ...owner.signers
      .filter((s) => s.sponsor === sponsor)
      .map((s) => ({ kind: "signer" as const, owner: account, signerKey: s.key })),
  ];
}

type LedgerEntryAsked = Extract<OwnedEntry, { kind: "pool_share_trustline" | "data_entry" }>;

/** The entries of an account whose sponsor Horizon's record leaves out. */
function entriesUnnamed(owner: HorizonOwner): LedgerEntryAsked[] {
  const account = owner.account_id;
  return [
    ...owner.balances
      .filter((b) => b.asset_type === POOL_SHARES)
      .map((b) => {
        if (!b.liquidity_pool_id) throw new UpstreamError("bad_response", "horizon");
        return {
          kind: "pool_share_trustline" as const,
          owner: account,
          poolId: b.liquidity_pool_id,
        };
      }),
    ...Object.keys(owner.data ?? {}).map((name) => ({
      kind: "data_entry" as const,
      owner: account,
      name,
    })),
  ];
}

function ledgerKey(entry: LedgerEntryAsked): xdr.LedgerKey {
  if (entry.kind === "pool_share_trustline")
    return poolShareTrustlineKey(entry.owner, entry.poolId);
  return xdr.LedgerKey.data(
    new xdr.LedgerKeyData({
      accountId: Keypair.fromPublicKey(entry.owner).xdrAccountId(),
      dataName: entry.name,
    })
  );
}

/** Which of `entries` the ledger says `sponsor` pays for. */
async function sponsoredOnLedger(
  sponsor: string,
  network: Network,
  entries: LedgerEntryAsked[],
  deadline: Deadline
): Promise<LedgerEntryAsked[]> {
  if (entries.length === 0) return [];
  const sponsors = await untilOver(
    readLedgerSponsors(getRpcServer(network), entries.map(ledgerKey)),
    deadline,
    () => {
      throw new UpstreamError("timeout", "rpc");
    }
  );
  return entries.filter((_, i) => sponsors[i] === sponsor);
}

export const reservesOf = (entries: OwnedEntry[]): number =>
  entries.reduce((sum, entry) => sum + RESERVES_PER_ENTRY[entry.kind], 0);

/**
 * Lists what `address` sponsors, and says whether that is all of it.
 *
 * Horizon keeps three lists by sponsor: the accounts that hold something sponsored, the offers and
 * the claimable balances. Each entry counts only when its own record names `address`. Together they
 * must account for every base reserve in `num_sponsoring`: a sponsored entry none of them showed
 * would fail the merge, so a total that falls short is reported as incomplete.
 *
 * @param numSponsoringKnown whether `numSponsoring` came from a read that actually succeeded. A
 * defaulted zero is not an answer: what is found is then always reported as incomplete.
 * @param buildsOnIt whether a round is built on the answer. Lists that add up to more than the
 * account's own count come from another ledger than it, as those of a node that is behind do right
 * after a claim. They cannot say what is left, and the round is refused as one on a changed account.
 * One that cannot be read refuses it as an outage.
 */
export async function enumerateSponsoredEntries(
  address: string,
  network: Network,
  numSponsoring: number,
  numSponsoringKnown: boolean,
  source?: HorizonSource,
  buildsOnIt = false
): Promise<{ sponsoredEntries: SponsoredEntry[]; sponsorshipEnumerationIncomplete: boolean }> {
  // A trustworthy zero is a complete answer on its own, and the one most accounts give.
  if (numSponsoringKnown && numSponsoring === 0) {
    return { sponsoredEntries: [], sponsorshipEnumerationIncomplete: false };
  }
  if (numSponsoring > SPONSORED_RESERVES_LISTED_MAX) {
    return { sponsoredEntries: [], sponsorshipEnumerationIncomplete: true };
  }
  try {
    const horizon = horizonOf(network, source);
    const [owners, offers, balances] = await Promise.all([
      listOwners(address, horizon),
      listOffers(address, horizon),
      listClaimableBalances(address, horizon),
    ]);
    const accounts = [...owners.values()];
    const owned = [
      ...accounts.flatMap((owner) => entriesNamed(owner, address)),
      ...offers.map(offerEntry),
    ];
    const claimants = balances.reduce((sum, balance) => sum + balance.claimants.length, 0);
    if (claimants + reservesOf(owned) < numSponsoring) {
      const unnamed = accounts.flatMap(entriesUnnamed);
      owned.push(...(await sponsoredOnLedger(address, network, unnamed, horizon.deadline)));
    }
    const listed = claimants + reservesOf(owned);
    if (buildsOnIt && numSponsoringKnown && listed > numSponsoring) {
      throw new AccountStateChangedError(`${numSponsoring} reserves sponsored, ${listed} listed`);
    }
    return {
      sponsoredEntries: [
        ...balances.map((b) => ({ kind: "claimable_balance" as const, balanceId: b.id })),
        ...owned,
      ],
      sponsorshipEnumerationIncomplete: !numSponsoringKnown || listed < numSponsoring,
    };
  } catch (error) {
    if (error instanceof AccountStateChangedError) throw error;
    // A client waits an outage out and asks for the round again. A blocker is the end of its close.
    if (buildsOnIt && error instanceof UpstreamError) throw error;
    // The account read every endpoint depends on is not lost for this: the account is answered as
    // one whose sponsorships could not be listed, and its close is blocked.
    logger.warn({
      message: "sponsored entries not listed",
      error: error instanceof Error ? error.message : String(error),
    });
    return { sponsoredEntries: [], sponsorshipEnumerationIncomplete: true };
  }
}

function keyOf(entry: OwnedEntry): string {
  const key =
    entry.kind === "trustline"
      ? entry.asset
      : entry.kind === "pool_share_trustline"
        ? entry.poolId
        : entry.kind === "offer"
          ? entry.offerId
          : entry.kind === "data_entry"
            ? entry.name
            : entry.kind === "signer"
              ? entry.signerKey
              : "";
  return `${entry.kind} ${entry.owner} ${key}`;
}

function reserveOf(owner: HorizonOwner): OwnerReserve {
  const native = owner.balances.find((b) => b.asset_type === "native");
  return {
    balanceLumens: native?.balance ?? "0",
    numSubEntries: owner.subentry_count,
    numSponsoring: owner.num_sponsoring ?? 0,
    numSponsored: owner.num_sponsored ?? 0,
    sellingLiabilities: native?.selling_liabilities ?? "0",
  };
}

/**
 * Asks again which of `entries` `sponsor` still pays for, with what each owner's reserve is worked
 * out from. An owner missing from the answer holds none of them any more. Throws when any of it
 * cannot be read: a list that was not read says nothing about who is missing from it.
 */
export async function readSponsoredOwners(
  sponsor: string,
  entries: OwnedEntry[],
  network: Network
): Promise<Map<string, SponsoredOwner>> {
  const horizon = horizonOf(network);
  const [owners, offers] = await Promise.all([
    listOwners(sponsor, horizon),
    entries.some((entry) => entry.kind === "offer") ? listOffers(sponsor, horizon) : [],
  ]);
  const sellers = new Set(offers.map((offer) => offer.seller).filter((id) => !owners.has(id)));
  const asked = new Set(entries.map(keyOf));
  const unnamed = [...owners.values()].flatMap(entriesUnnamed);
  const [onLedger, unlisted] = await Promise.all([
    sponsoredOnLedger(
      sponsor,
      network,
      unnamed.filter((entry) => asked.has(keyOf(entry))),
      horizon.deadline
    ),
    mapConcurrent([...sellers], SELLER_READ_CONCURRENCY, async (seller) => {
      const owner = await horizonGet<HorizonOwner>(`/accounts/${seg(seller)}`, horizon);
      // The list has just shown an offer of theirs: an account that is not there is another node's
      // answer, and not one about who still holds the offer.
      if (!owner) throw new UpstreamError("bad_response", "horizon");
      return owner;
    }),
  ]);
  for (const owner of unlisted) owners.set(owner.account_id, owner);

  const still = new Set(
    [
      ...[...owners.values()].flatMap((owner) => entriesNamed(owner, sponsor)),
      ...offers.map(offerEntry),
      ...onLedger,
    ].map(keyOf)
  );
  const answer = new Map<string, SponsoredOwner>();
  for (const entry of entries) {
    const owner = owners.get(entry.owner);
    if (!owner || !still.has(keyOf(entry))) continue;
    const held = answer.get(entry.owner) ?? { reserve: reserveOf(owner), sponsored: [] };
    held.sponsored.push(entry);
    answer.set(entry.owner, held);
  }
  return answer;
}

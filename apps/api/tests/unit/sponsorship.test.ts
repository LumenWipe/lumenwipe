import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import {
  Account,
  hash,
  Keypair,
  Networks,
  StrKey,
  TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";
import { Logger } from "@nestjs/common";
import { SPONSORED_RESERVES_LISTED_MAX } from "@/config/constants";
import { poolShareTrustlineKey } from "@/lib/stellar/live-ledger";
import { intentFromXdr } from "@/lib/stellar/intent/serialize";
import type { HorizonDeps } from "@/lib/stellar/horizon-http";
import type { HorizonSource } from "@/lib/stellar/provider-failover";
import * as providerFailover from "@/lib/stellar/provider-failover";
import * as rpcModule from "@/lib/stellar/rpc";
import {
  enumerateSponsoredEntries,
  LISTING_BUDGET_MS,
  readSponsoredOwners,
  RESERVES_PER_ENTRY,
} from "@/lib/stellar/sponsorship";
import { revokeSponsorshipOps } from "@/lib/stellar/tx-builder/sponsorship";
import { resetUpstreamHolds, UpstreamError } from "@/lib/stellar/upstream-client";
import { AccountStateChangedError } from "@/lib/utils/errors";
import type { SponsoredEntry } from "@lumenwipe/types";
import { virtualTime } from "./fixtures/virtual-time";
import { fakeFetch, neverAnswers } from "../support/fetch";

const SPONSOR = Keypair.random().publicKey();
const OTHER = Keypair.random().publicKey();
const ISSUER = Keypair.random().publicKey();
const USDC = `USDC:${ISSUER}`;
const POOL = "d714bc2e56f74a4a4de2e81284a35b6fe09582f081bf785fc698310895c2d845";

/** What an account holds, each entry with who pays its reserve: null for the account itself. */
interface Holder {
  id: string;
  sponsor?: string;
  lines?: Record<string, string | null>;
  pools?: Record<string, string | null>;
  signers?: Record<string, string | null>;
  data?: Record<string, string | null>;
  xlm?: string;
}

interface Ledger {
  holders?: Holder[];
  offers?: Array<{ id: number; seller: string; sponsor: string | null }>;
  balances?: Array<{ id: string; claimants: number; sponsor: string | null }>;
}

const named = (sponsor: string | null): { sponsor?: string } => (sponsor ? { sponsor } : {});

function accountRecord(holder: Holder): Record<string, unknown> {
  const sponsored = [holder.lines, holder.pools, holder.signers, holder.data].flatMap((kind) =>
    Object.values(kind ?? {})
  );
  return {
    id: holder.id,
    account_id: holder.id,
    subentry_count: sponsored.length,
    num_sponsoring: 0,
    num_sponsored: sponsored.filter(Boolean).length,
    ...named(holder.sponsor ?? null),
    balances: [
      ...Object.entries(holder.pools ?? {}).map(([id]) => ({
        asset_type: "liquidity_pool_shares",
        liquidity_pool_id: id,
        balance: "0.0000000",
      })),
      ...Object.entries(holder.lines ?? {}).map(([asset, sponsor]) => ({
        asset_type: "credit_alphanum4",
        asset_code: asset.split(":")[0],
        asset_issuer: asset.split(":")[1],
        balance: "1.0000000",
        ...named(sponsor),
      })),
      {
        asset_type: "native",
        balance: holder.xlm ?? "5.0000000",
        selling_liabilities: "0.0000000",
      },
    ],
    signers: [
      { key: holder.id, weight: 1, type: "ed25519_public_key" },
      ...Object.entries(holder.signers ?? {}).map(([key, sponsor]) => ({
        key,
        weight: 1,
        type: "ed25519_public_key",
        ...named(sponsor),
      })),
    ],
    data: Object.fromEntries(Object.keys(holder.data ?? {}).map((name) => [name, "eA=="])),
  };
}

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const page = (records: unknown[], next?: string): Response =>
  json({
    _embedded: { records },
    _links: next ? { next: { href: `https://x/?cursor=${next}` } } : {},
  });

/**
 * Answers as Horizon does. Its page of accounts by sponsor comes from four tables: up to `limit`
 * sponsored rows from each, then every account once, in order, up to `limit` of them.
 */
function horizon(ledger: Ledger): (url: string) => Response {
  const holders = [...(ledger.holders ?? [])].sort((a, b) => (a.id < b.id ? -1 : 1));
  return (url) => {
    const { pathname, searchParams } = new URL(url);
    const sponsor = searchParams.get("sponsor");
    const limit = Number(searchParams.get("limit") ?? 10);
    const cursor = searchParams.get("cursor") ?? "";
    if (pathname === "/accounts") {
      const rowsOf: Array<(h: Holder) => Array<string | null>> = [
        (h) => [h.sponsor ?? null],
        (h) => [...Object.values(h.lines ?? {}), ...Object.values(h.pools ?? {})],
        (h) => Object.values(h.signers ?? {}),
        (h) => Object.values(h.data ?? {}),
      ];
      const after = holders.filter((h) => h.id > cursor);
      const ids = new Set(
        rowsOf.flatMap((rows) =>
          after
            .flatMap((h) => rows(h).map((by) => ({ id: h.id, by })))
            .filter((row) => row.by === sponsor)
            .slice(0, limit)
            .map((row) => row.id)
        )
      );
      return page(
        after
          .filter((h) => ids.has(h.id))
          .slice(0, limit)
          .map(accountRecord),
        "links"
      );
    }
    if (pathname === "/offers") {
      const rows = (ledger.offers ?? []).filter(
        (o) => o.sponsor === sponsor && o.id > Number(cursor)
      );
      const records = rows.slice(0, limit);
      return page(
        records.map((o) => ({ id: String(o.id), seller: o.seller, ...named(o.sponsor) })),
        String(records.at(-1)?.id ?? cursor)
      );
    }
    if (pathname === "/claimable_balances") {
      const rows = (ledger.balances ?? []).filter((b) => b.sponsor === sponsor && b.id > cursor);
      const records = rows.slice(0, limit);
      return page(
        records.map((b) => ({
          id: b.id,
          ...named(b.sponsor),
          claimants: Array.from({ length: b.claimants }, () => ({ destination: OTHER })),
        })),
        records.at(-1)?.id ?? cursor
      );
    }
    const holder = holders.find((h) => pathname === `/accounts/${h.id}`);
    return holder ? json(accountRecord(holder)) : json({ status: 404 }, 404);
  };
}

/** The provider the code reads from, and what it was asked, without the host. */
function asking(answer: (url: string) => Response): { source: HorizonSource; asked: string[] } {
  const asked: string[] = [];
  const fetch = fakeFetch((url) => {
    asked.push(url.replace("https://horizon.test", ""));
    return answer(url);
  });
  return { source: { baseUrl: "https://horizon.test", network: "testnet", fetch }, asked };
}

const extOf = (sponsor: string | null): string =>
  (sponsor === null
    ? xdr.LedgerEntryExt.v0()
    : xdr.LedgerEntryExt.v1(
        new xdr.LedgerEntryExtensionV1({
          sponsoringId: Keypair.fromPublicKey(sponsor).xdrAccountId(),
          ext: xdr.LedgerEntryExtensionV1Ext.v0(),
        })
      )
  ).toXDR("base64");

const dataKey = (owner: string, name: string): string =>
  xdr.LedgerKey.data(
    new xdr.LedgerKeyData({
      accountId: Keypair.fromPublicKey(owner).xdrAccountId(),
      dataName: name,
    })
  ).toXDR("base64");

/** The ledger's own answer for the pool share lines and data entries of `holders`. */
function ledgerAnswers(holders: Holder[] = []): { asked: string[] } {
  const sponsors = new Map(
    holders.flatMap((h) => [
      ...Object.entries(h.pools ?? {}).map(
        ([id, by]) => [poolShareTrustlineKey(h.id, id).toXDR("base64"), by] as const
      ),
      ...Object.entries(h.data ?? {}).map(([name, by]) => [dataKey(h.id, name), by] as const),
    ])
  );
  const asked: string[] = [];
  spyOn(rpcModule, "getRpcServer").mockReturnValue({
    async _getLedgerEntries(...keys: xdr.LedgerKey[]) {
      const wanted = keys.map((key) => key.toXDR("base64"));
      asked.push(...wanted);
      return {
        entries: wanted
          .filter((key) => sponsors.has(key))
          .map((key) => ({ key, xdr: "AAAAAQ==", extXdr: extOf(sponsors.get(key) ?? null) })),
      };
    },
  } as unknown as ReturnType<typeof rpcModule.getRpcServer>);
  return { asked };
}

let clock: ReturnType<typeof virtualTime>;
beforeEach(() => {
  clock = virtualTime();
  resetUpstreamHolds();
  spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
});
afterEach(() => {
  clock.restore();
  mock.restore();
});

const address = (): string => Keypair.random().publicKey();
const enumerate = (
  ledger: Ledger,
  numSponsoring: number
): ReturnType<typeof enumerateSponsoredEntries> =>
  enumerateSponsoredEntries(
    SPONSOR,
    "testnet",
    numSponsoring,
    true,
    asking(horizon(ledger)).source
  );

test("enumerateSponsoredEntries › an account that sponsors nothing is not asked about", async () => {
  const { source, asked } = asking(horizon({}));
  expect(await enumerateSponsoredEntries(SPONSOR, "testnet", 0, true, source)).toEqual({
    sponsoredEntries: [],
    sponsorshipEnumerationIncomplete: false,
  });
  expect(asked).toEqual([]);
});

test("enumerateSponsoredEntries › more reserves than are ever listed is incomplete at once", async () => {
  const { source, asked } = asking(horizon({}));
  const tooMany = SPONSORED_RESERVES_LISTED_MAX + 1;
  expect(await enumerateSponsoredEntries(SPONSOR, "testnet", tooMany, true, source)).toEqual({
    sponsoredEntries: [],
    sponsorshipEnumerationIncomplete: true,
  });
  expect(asked).toEqual([]);
});

test("enumerateSponsoredEntries › every kind of entry is listed, and its reserves make the count", async () => {
  const [owner, fresh, signer] = [address(), address(), address()];
  const holders: Holder[] = [
    {
      id: owner,
      lines: { [USDC]: SPONSOR, [`EURC:${ISSUER}`]: null },
      pools: { [POOL]: SPONSOR },
      signers: { [signer]: SPONSOR, [address()]: null },
      data: { "odd/name #1?": SPONSOR, own: null },
    },
    { id: fresh, sponsor: SPONSOR },
  ];
  ledgerAnswers(holders);
  const { source, asked } = asking(
    horizon({
      holders,
      offers: [{ id: 7, seller: owner, sponsor: SPONSOR }],
      balances: [{ id: "00aa", claimants: 2, sponsor: SPONSOR }],
    })
  );

  // 2 for the account, 1 each for the line, the signer, the data entry and the offer, 2 for the
  // pool share line, and 1 per claimant of the balance.
  const result = await enumerateSponsoredEntries(SPONSOR, "testnet", 10, true, source);

  expect(result.sponsorshipEnumerationIncomplete).toBe(false);
  expect(result.sponsoredEntries).toHaveLength(7);
  expect(result.sponsoredEntries).toEqual(
    expect.arrayContaining<SponsoredEntry>([
      { kind: "claimable_balance", balanceId: "00aa" },
      { kind: "account", owner: fresh },
      { kind: "trustline", owner, asset: USDC },
      { kind: "pool_share_trustline", owner, poolId: POOL },
      { kind: "signer", owner, signerKey: signer },
      { kind: "offer", owner, offerId: "7" },
      { kind: "data_entry", owner, name: "odd/name #1?" },
    ])
  );
  expect(asked).toHaveLength(3);
  expect((await enumerate({ holders }, 11)).sponsorshipEnumerationIncomplete).toBe(true);
});

test("enumerateSponsoredEntries › the ledger is asked only when Horizon's own records fall short", async () => {
  const owner = address();
  const holders: Holder[] = [
    { id: owner, lines: { [USDC]: SPONSOR }, pools: { [POOL]: null }, data: { own: null } },
  ];
  const { asked } = ledgerAnswers(holders);

  const whole = await enumerate({ holders }, 1);
  expect(whole.sponsorshipEnumerationIncomplete).toBe(false);
  expect(asked).toEqual([]);

  const short = await enumerate({ holders }, 2);
  expect(short.sponsorshipEnumerationIncomplete).toBe(true);
  expect(short.sponsoredEntries).toEqual(whole.sponsoredEntries);
  expect(asked.sort()).toEqual(
    [dataKey(owner, "own"), poolShareTrustlineKey(owner, POOL).toXDR("base64")].sort()
  );
});

test("enumerateSponsoredEntries › an entry someone else pays for is not listed, and the reserves stay unexplained", async () => {
  const owner = address();
  const holders: Holder[] = [
    {
      id: owner,
      sponsor: OTHER,
      lines: { [USDC]: OTHER, [`EURC:${ISSUER}`]: SPONSOR },
      pools: { [POOL]: OTHER },
      signers: { [address()]: OTHER },
      data: { theirs: OTHER },
    },
  ];
  ledgerAnswers(holders);
  expect(await enumerate({ holders }, 3)).toEqual({
    sponsoredEntries: [{ kind: "trustline", owner, asset: `EURC:${ISSUER}` }],
    sponsorshipEnumerationIncomplete: true,
  });
});

test("enumerateSponsoredEntries › a provider that ignores the filter adds nothing", async () => {
  const owner = address();
  const { source } = asking((url) => {
    const { pathname } = new URL(url);
    if (pathname === "/accounts")
      return page([accountRecord({ id: owner, lines: { [USDC]: OTHER } })]);
    if (pathname === "/offers") return page([{ id: "1", seller: owner, sponsor: OTHER }]);
    return page([{ id: "00aa", sponsor: OTHER, claimants: [{}] }]);
  });
  expect(await enumerateSponsoredEntries(SPONSOR, "testnet", 1, true, source)).toEqual({
    sponsoredEntries: [],
    sponsorshipEnumerationIncomplete: true,
  });
});

test("enumerateSponsoredEntries › a claimable balance costs one reserve per claimant", async () => {
  const balances = [
    { id: "00aa", claimants: 1, sponsor: SPONSOR },
    { id: "00bb", claimants: 3, sponsor: SPONSOR },
  ];
  expect((await enumerate({ balances }, 4)).sponsorshipEnumerationIncomplete).toBe(false);
  expect((await enumerate({ balances }, 5)).sponsorshipEnumerationIncomplete).toBe(true);
});

test("enumerateSponsoredEntries › more than the account's record counts is not incomplete", async () => {
  const balances = [{ id: "00aa", claimants: 5, sponsor: SPONSOR }];
  expect((await enumerate({ balances }, 2)).sponsorshipEnumerationIncomplete).toBe(false);
});

test("enumerateSponsoredEntries › a round is not built on lists that add up to more than the account's count", async () => {
  const claimed = { id: "00aa", claimants: 1, sponsor: SPONSOR };
  const left = { id: "00bb", claimants: 1, sponsor: SPONSOR };
  const forRound = (
    balances: Ledger["balances"],
    known = true
  ): ReturnType<typeof enumerateSponsoredEntries> => {
    const { source } = asking(horizon({ balances }));
    return enumerateSponsoredEntries(SPONSOR, "testnet", 1, known, source, true);
  };
  // The node that answers has not seen the claim yet, and the account has.
  await expect(forRound([claimed, left])).rejects.toBeInstanceOf(AccountStateChangedError);
  expect((await forRound([left])).sponsoredEntries).toEqual([
    { kind: "claimable_balance", balanceId: "00bb" },
  ]);
  expect((await forRound([])).sponsorshipEnumerationIncomplete).toBe(true);
  expect((await forRound([claimed, left], false)).sponsorshipEnumerationIncomplete).toBe(true);
});

test("enumerateSponsoredEntries › without a count to hold them to, the entries are listed as incomplete", async () => {
  const balances = [{ id: "00aa", claimants: 1, sponsor: SPONSOR }];
  const { source } = asking(horizon({ balances }));
  expect(await enumerateSponsoredEntries(SPONSOR, "testnet", 0, false, source)).toEqual({
    sponsoredEntries: [{ kind: "claimable_balance", balanceId: "00aa" }],
    sponsorshipEnumerationIncomplete: true,
  });
});

/** The same numbers on every run. */
function sequence(seed: number): (below: number) => number {
  let state = seed;
  return (below) => {
    state = (state * 48271) % 2147483647;
    return state % below;
  };
}

test("enumerateSponsoredEntries › a pool share line is listed as one when Horizon names its sponsor too", async () => {
  const owner = address();
  const holders: Holder[] = [{ id: owner, pools: { [POOL]: SPONSOR } }];
  ledgerAnswers(holders);
  const record = accountRecord(holders[0]);
  const line = { asset_type: "liquidity_pool_shares", liquidity_pool_id: POOL, sponsor: SPONSOR };
  const { source } = asking((url) =>
    new URL(url).pathname === "/accounts" ? page([{ ...record, balances: [line] }]) : page([])
  );
  expect(await enumerateSponsoredEntries(SPONSOR, "testnet", 2, true, source)).toEqual({
    sponsoredEntries: [{ kind: "pool_share_trustline", owner, poolId: POOL }],
    sponsorshipEnumerationIncomplete: false,
  });
});

/** As many keys as asked for, each with an id of its own, all paid for by the sponsor. */
const sponsoredKeys = (count: number, name: (i: number) => string): Record<string, string> =>
  Object.fromEntries(Array.from({ length: count }, (_, i) => [name(i), SPONSOR]));
const poolId = (i: number): string => String(i).padStart(64, "0");

test("enumerateSponsoredEntries › a table that runs out of room in the middle of a page loses nobody", async () => {
  // Two entries each: the 200 rows of a page end with the 100th of 150 accounts.
  const twoOf: Array<[number, () => Omit<Holder, "id">]> = [
    [2, () => ({ lines: sponsoredKeys(2, (i) => `A${i}:${ISSUER}`) })],
    [4, () => ({ pools: sponsoredKeys(2, poolId) })],
    [2, () => ({ signers: sponsoredKeys(2, address) })],
    [2, () => ({ data: sponsoredKeys(2, (i) => `name ${i}`) })],
  ];
  for (const [reserves, held] of twoOf) {
    const holders = Array.from({ length: 150 }, (): Holder => ({ id: address(), ...held() }));
    ledgerAnswers(holders);
    const result = await enumerate({ holders }, 150 * reserves);
    expect(result.sponsorshipEnumerationIncomplete).toBe(false);
    expect(result.sponsoredEntries).toHaveLength(300);
  }
});

test("enumerateSponsoredEntries › a page full of accounts is not the last, with every table half empty", async () => {
  const holders = Array.from({ length: 300 }, (_, i): Holder => ({
    id: address(),
    ...(i % 2 === 0
      ? { lines: sponsoredKeys(1, () => USDC) }
      : { signers: sponsoredKeys(1, address) }),
  }));
  const { source, asked } = asking(horizon({ holders }));
  const result = await enumerateSponsoredEntries(SPONSOR, "testnet", 300, true, source);
  expect(result.sponsorshipEnumerationIncomplete).toBe(false);
  expect(result.sponsoredEntries).toHaveLength(300);
  expect(asked.filter((path) => path.startsWith("/accounts"))).toHaveLength(2);
});

test("enumerateSponsoredEntries › no account is lost between pages, however many entries each one holds", async () => {
  for (const [seed, shape] of [
    [1, { lines: 6, pools: 1, signers: 1, data: 1, account: 2 }],
    [2, { lines: 1, pools: 1, signers: 6, data: 1, account: 3 }],
    [3, { lines: 2, pools: 1, signers: 2, data: 7, account: 2 }],
    [4, { lines: 2, pools: 3, signers: 3, data: 3, account: 9 }],
  ] as const) {
    const next = sequence(seed);
    const entries = (count: number, name: (i: number) => string): Record<string, string | null> =>
      Object.fromEntries(
        Array.from({ length: next(count) }, (_, i) => [name(i), next(3) === 0 ? null : SPONSOR])
      );
    const holders = Array.from({ length: 450 }, (): Holder => ({
      id: StrKey.encodeEd25519PublicKey(Buffer.from(Array.from({ length: 32 }, () => next(256)))),
      ...(next(shape.account) === 0 ? { sponsor: SPONSOR } : {}),
      lines: entries(shape.lines, (i) => `A${i}:${ISSUER}`),
      pools: entries(shape.pools, poolId),
      signers: entries(shape.signers, address),
      data: entries(shape.data, (i) => `name ${i}`),
    }));
    ledgerAnswers(holders);
    const sponsored = (kind: Record<string, string | null> = {}): number =>
      Object.values(kind).filter(Boolean).length;
    const reserves = holders.reduce(
      (sum, h) =>
        sum +
        2 * ((h.sponsor ? 1 : 0) + sponsored(h.pools)) +
        sponsored(h.lines) +
        sponsored(h.signers) +
        sponsored(h.data),
      0
    );
    expect(reserves).toBeGreaterThan(400);

    const { sponsoredEntries, sponsorshipEnumerationIncomplete } = await enumerate(
      { holders },
      reserves
    );

    expect(sponsorshipEnumerationIncomplete).toBe(false);
    expect(
      sponsoredEntries.reduce(
        (n, e) => n + (e.kind === "claimable_balance" ? 1 : RESERVES_PER_ENTRY[e.kind]),
        0
      )
    ).toBe(reserves);
  }
});

test("enumerateSponsoredEntries › offers and balances are read to their last page", async () => {
  const seller = address();
  const offers = Array.from({ length: 401 }, (_, i) => ({ id: i + 1, seller, sponsor: SPONSOR }));
  const balances = Array.from({ length: 400 }, (_, i) => ({
    id: String(i).padStart(4, "0"),
    claimants: 1,
    sponsor: SPONSOR,
  }));
  const { source, asked } = asking(horizon({ offers, balances }));
  const result = await enumerateSponsoredEntries(SPONSOR, "testnet", 801, true, source);
  expect(result.sponsorshipEnumerationIncomplete).toBe(false);
  expect(result.sponsoredEntries).toHaveLength(801);
  // A full page says nothing about being the last, so 400 balances take a third, empty one.
  expect(asked.filter((path) => path.startsWith("/offers"))).toHaveLength(3);
  expect(asked.filter((path) => path.startsWith("/claimable_balances"))).toHaveLength(3);
});

test("enumerateSponsoredEntries › a provider that always has another page is left, as incomplete", async () => {
  const everyone = Array.from({ length: 200 }, () =>
    accountRecord({ id: address(), sponsor: SPONSOR })
  );
  const { source, asked } = asking((url) =>
    new URL(url).pathname === "/accounts" ? page(everyone) : page([])
  );
  const result = await enumerateSponsoredEntries(SPONSOR, "testnet", 400, true, source);
  expect(result).toEqual({ sponsoredEntries: [], sponsorshipEnumerationIncomplete: true });
  expect(asked.filter((path) => path.startsWith("/accounts"))).toHaveLength(20);
});

const LISTS = ["/accounts", "/offers", "/claimable_balances"] as const;

/** An account that sponsors something, each time with another of its lists that cannot be read, or is
 *  not one. */
function withABadList(): HorizonDeps[] {
  const good = horizon({ balances: [{ id: "00aa", claimants: 1, sponsor: SPONSOR }] });
  const bad: Array<() => Response> = [
    () => json({}, 503),
    () => json({}, 404),
    () => json({ detail: "not a list" }),
    () => json({ _embedded: {} }),
    () => new Response("<html>", { status: 200, headers: { "Content-Type": "text/html" } }),
  ];
  return LISTS.flatMap((list) =>
    bad.map(
      (answer) => asking((url) => (new URL(url).pathname === list ? answer() : good(url))).source
    )
  );
}

test("enumerateSponsoredEntries › a list that cannot be read, or is not one, makes it incomplete", async () => {
  for (const source of withABadList()) {
    expect(await enumerateSponsoredEntries(SPONSOR, "testnet", 1, true, source)).toEqual({
      sponsoredEntries: [],
      sponsorshipEnumerationIncomplete: true,
    });
  }
});

test("enumerateSponsoredEntries › a round is refused for the outage of a list, not for its sponsorships", async () => {
  for (const source of withABadList()) {
    const listed = enumerateSponsoredEntries(SPONSOR, "testnet", 1, true, source, true);
    await expect(listed).rejects.toBeInstanceOf(UpstreamError);
  }
});

test("enumerateSponsoredEntries › one failed answer per list is asked again", async () => {
  const failed = new Set<string>();
  const good = horizon({ balances: [{ id: "00aa", claimants: 1, sponsor: SPONSOR }] });
  const { source } = asking((url) => {
    const { pathname } = new URL(url);
    if (failed.has(pathname)) return good(url);
    failed.add(pathname);
    return json({}, 503);
  });
  const result = await enumerateSponsoredEntries(SPONSOR, "testnet", 1, true, source);
  expect([...failed].sort()).toEqual([...LISTS].sort());
  expect(result.sponsorshipEnumerationIncomplete).toBe(false);
});

test("enumerateSponsoredEntries › it is asked again also when the account's own read would not have been", async () => {
  // A provider that another one can follow is read without retries, and the account read hands over
  // the source it used.
  const once = { maxRetries: 0, perAttemptMs: 1_000 };
  const failed = new Set<string>();
  const good = horizon({ balances: [{ id: "00aa", claimants: 1, sponsor: SPONSOR }] });
  const { source, asked } = asking((url) => {
    const { pathname } = new URL(url);
    if (failed.has(pathname)) return good(url);
    failed.add(pathname);
    return json({}, 503);
  });
  const snapshotSource: HorizonDeps = { ...source, client: { policy: once } };
  const result = await enumerateSponsoredEntries(SPONSOR, "testnet", 1, true, snapshotSource);
  expect(result).toEqual({
    sponsoredEntries: [{ kind: "claimable_balance", balanceId: "00aa" }],
    sponsorshipEnumerationIncomplete: false,
  });
  expect(asked).toHaveLength(6);
});

test("enumerateSponsoredEntries › a list that never ends is left in time to answer without it", async () => {
  for (const list of LISTS) {
    const good = horizon({});
    const fetch = fakeFetch((url, init) =>
      new URL(url).pathname === list ? neverAnswers(url, init) : good(url)
    );
    const startedAt = clock.elapsed();
    expect(
      await enumerateSponsoredEntries(SPONSOR, "testnet", 1, true, {
        baseUrl: "https://horizon.test",
        network: "testnet",
        fetch,
      })
    ).toEqual({ sponsoredEntries: [], sponsorshipEnumerationIncomplete: true });
    expect(clock.elapsed() - startedAt).toBe(LISTING_BUDGET_MS);
  }
});

/** A ledger that takes the question and never answers it. */
function silentLedger(): void {
  spyOn(rpcModule, "getRpcServer").mockReturnValue({
    _getLedgerEntries: () => new Promise(() => undefined),
  } as unknown as ReturnType<typeof rpcModule.getRpcServer>);
}

test("enumerateSponsoredEntries › a ledger that does not answer is left in the same time as a list", async () => {
  silentLedger();
  const startedAt = clock.elapsed();
  expect(await enumerate({ holders: [{ id: address(), data: { theirs: SPONSOR } }] }, 1)).toEqual({
    sponsoredEntries: [],
    sponsorshipEnumerationIncomplete: true,
  });
  expect(clock.elapsed() - startedAt).toBe(LISTING_BUDGET_MS);
});

test("enumerateSponsoredEntries › a sponsor the ledger does not answer for makes it incomplete", async () => {
  const holders: Holder[] = [{ id: address(), data: { theirs: SPONSOR } }];
  ledgerAnswers([]);
  expect(await enumerate({ holders }, 1)).toEqual({
    sponsoredEntries: [],
    sponsorshipEnumerationIncomplete: true,
  });
});

test("enumerateSponsoredEntries › a pool share balance without a pool id makes it incomplete", async () => {
  const { asked } = ledgerAnswers([]);
  const record = accountRecord({ id: address() });
  const { source } = asking((url) =>
    new URL(url).pathname === "/accounts"
      ? page([{ ...record, balances: [{ asset_type: "liquidity_pool_shares", balance: "0" }] }])
      : page([])
  );
  expect(await enumerateSponsoredEntries(SPONSOR, "testnet", 2, true, source)).toEqual({
    sponsoredEntries: [],
    sponsorshipEnumerationIncomplete: true,
  });
  expect(asked).toEqual([]);
});

test("enumerateSponsoredEntries › a sponsored T or X signer is revoked under the strkey the read lists", async () => {
  const owner = address();
  const preAuth = StrKey.encodePreAuthTx(hash(Buffer.from("pre-auth signer")));
  const hashX = StrKey.encodeSha256Hash(hash(Buffer.from("hash-x signer")));
  const { sponsoredEntries } = await enumerate(
    { holders: [{ id: owner, signers: { [preAuth]: SPONSOR, [hashX]: SPONSOR } }] },
    2
  );
  expect(sponsoredEntries).toEqual([
    { kind: "signer", owner, signerKey: preAuth },
    { kind: "signer", owner, signerKey: hashX },
  ]);

  const builder = new TransactionBuilder(new Account(SPONSOR, "1"), {
    fee: "300",
    networkPassphrase: Networks.TESTNET,
  });
  for (const op of revokeSponsorshipOps(sponsoredEntries)) builder.addOperation(op);
  const intent = intentFromXdr(builder.setTimeout(60).build().toXDR(), Networks.TESTNET);
  expect(
    intent.operations.map((op) => (op.type === "revoke_sponsorship" ? op.signerKey : null))
  ).toEqual([preAuth, hashX]);
});

/** Reads the owners of `entries` again from the provider the request's snapshot came from. */
function readAgain(
  ledger: Ledger,
  entries: Parameters<typeof readSponsoredOwners>[1],
  answer = horizon(ledger)
): { owners: ReturnType<typeof readSponsoredOwners>; asked: string[] } {
  const { source, asked } = asking(answer);
  spyOn(providerFailover, "pinnedHorizonSource").mockReturnValue(source);
  return { owners: readSponsoredOwners(SPONSOR, entries, "testnet"), asked };
}

test("readSponsoredOwners › each owner's entries that are still sponsored, with what its reserve is worked out from", async () => {
  const [owner, signer] = [address(), address()];
  const holders: Holder[] = [
    {
      id: owner,
      xlm: "3.5000000",
      lines: { [USDC]: SPONSOR, [`EURC:${ISSUER}`]: OTHER },
      pools: { [POOL]: SPONSOR },
      signers: { [signer]: SPONSOR },
      data: { a: SPONSOR, b: null },
    },
  ];
  const { asked: ledger } = ledgerAnswers(holders);
  const still = [
    { kind: "trustline" as const, owner, asset: USDC },
    { kind: "pool_share_trustline" as const, owner, poolId: POOL },
    { kind: "signer" as const, owner, signerKey: signer },
    { kind: "data_entry" as const, owner, name: "a" },
  ];
  const { owners, asked } = readAgain({ holders }, [
    ...still,
    { kind: "account", owner },
    { kind: "trustline", owner, asset: `EURC:${ISSUER}` },
    { kind: "trustline", owner: address(), asset: USDC },
  ]);

  expect(await owners).toEqual(
    new Map([
      [
        owner,
        {
          reserve: {
            balanceLumens: "3.5000000",
            numSubEntries: 6,
            numSponsoring: 0,
            numSponsored: 5,
            sellingLiabilities: "0.0000000",
          },
          sponsored: still,
        },
      ],
    ])
  );
  // One list, and only the sponsors Horizon leaves out of it. No entry in question is an offer.
  expect(asked.map((path) => path.split("?")[0])).toEqual(["/accounts"]);
  expect(ledger).toHaveLength(2);
});

test("readSponsoredOwners › an entry is told apart from its neighbours of the same name", async () => {
  const [owner, neighbour] = [address(), address()];
  const holders: Holder[] = [
    { id: owner, lines: { [USDC]: OTHER }, data: { [USDC]: SPONSOR } },
    { id: neighbour, lines: { [USDC]: SPONSOR }, data: { own: null } },
  ];
  ledgerAnswers(holders);
  const { owners } = readAgain({ holders }, [
    { kind: "trustline", owner, asset: USDC },
    { kind: "data_entry", owner, name: USDC },
    { kind: "trustline", owner: neighbour, asset: USDC },
  ]);
  expect([...(await owners)].map(([id, { sponsored }]) => [id, sponsored])).toEqual([
    [owner, [{ kind: "data_entry", owner, name: USDC }]],
    [neighbour, [{ kind: "trustline", owner: neighbour, asset: USDC }]],
  ]);
});

test("readSponsoredOwners › an entry or an owner that is gone is not asked about", async () => {
  const owner = address();
  const holders: Holder[] = [{ id: owner, lines: { [USDC]: SPONSOR }, data: { own: null } }];
  const { asked } = ledgerAnswers(holders);
  const { owners } = readAgain({ holders }, [
    { kind: "trustline", owner, asset: USDC },
    { kind: "data_entry", owner, name: "deleted" },
    { kind: "pool_share_trustline", owner, poolId: POOL },
    { kind: "data_entry", owner: address(), name: "own" },
  ]);
  expect([...(await owners).values()].map(({ sponsored }) => sponsored)).toEqual([
    [{ kind: "trustline", owner, asset: USDC }],
  ]);
  expect(asked).toEqual([]);
});

test("readSponsoredOwners › an offer's seller that holds nothing else sponsored is read on its own", async () => {
  const [seller, gone] = [address(), address()];
  const { owners, asked } = readAgain(
    {
      holders: [{ id: seller, xlm: "9.0000000" }],
      offers: [
        { id: 7, seller, sponsor: SPONSOR },
        { id: 8, seller, sponsor: OTHER },
      ],
    },
    [
      { kind: "offer", owner: seller, offerId: "7" },
      { kind: "offer", owner: seller, offerId: "8" },
      { kind: "offer", owner: gone, offerId: "9" },
    ]
  );
  const read = await owners;
  expect([...read.keys()]).toEqual([seller]);
  expect(read.get(seller)?.reserve.balanceLumens).toBe("9.0000000");
  expect(read.get(seller)?.sponsored).toEqual([{ kind: "offer", owner: seller, offerId: "7" }]);
  expect(asked.slice(2)).toEqual([`/accounts/${seller}`]);
});

test("readSponsoredOwners › a seller whose offer is listed and whose account is not there fails the read", async () => {
  // Two nodes of one provider: the offer is still sponsored, so its owner is not one that is gone.
  const seller = address();
  const { owners } = readAgain({ offers: [{ id: 7, seller, sponsor: SPONSOR }] }, [
    { kind: "offer", owner: seller, offerId: "7" },
  ]);
  await expect(owners).rejects.toThrow(UpstreamError);
});

test("readSponsoredOwners › a ledger that does not answer fails it in the time of a list", async () => {
  const owner = address();
  silentLedger();
  const startedAt = clock.elapsed();
  const { owners } = readAgain({ holders: [{ id: owner, data: { a: SPONSOR } }] }, [
    { kind: "data_entry", owner, name: "a" },
  ]);
  await expect(owners).rejects.toThrow(UpstreamError);
  expect(clock.elapsed() - startedAt).toBe(LISTING_BUDGET_MS);
});

test("readSponsoredOwners › a list that cannot be read fails it: nobody is taken for gone", async () => {
  const owner = address();
  const holders: Holder[] = [{ id: owner, lines: { [USDC]: SPONSOR } }];
  const offers = [{ id: 7, seller: owner, sponsor: SPONSOR }];
  const good = horizon({ holders, offers });
  for (const list of ["/accounts", "/offers"]) {
    for (const answer of [() => json({}, 503), () => json({}), () => json({ _embedded: {} })]) {
      const { owners } = readAgain({}, [{ kind: "offer", owner, offerId: "7" }], (url) =>
        new URL(url).pathname === list ? answer() : good(url)
      );
      await expect(owners).rejects.toThrow();
    }
  }
});
